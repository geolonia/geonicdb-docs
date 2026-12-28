---
title: "Event Streaming"
description: "Real-time event streaming"
outline: deep
---
# WebSocket イベントストリーミング

GeonicDB は WebSocket によるリアルタイムのイベントストリーミングをサポートしています。エンティティの変更をリアルタイムで購読し、Web アプリケーションやダッシュボードに即座に反映させることができます。

## 目次


* [概要](#概要)
  
* [アーキテクチャと有効化](#アーキテクチャと有効化)
  
* [接続](#接続)
  
* [メッセージフォーマットとフィルタリング](#メッセージフォーマットとフィルタリング)
  
* [クライアント実装](#クライアント実装)
  
* [ベストプラクティス](#ベストプラクティス)
  
* [トラブルシューティング](#トラブルシューティング)
  
* [制約事項](#制約事項)

***

## 概要

イベントストリーミングは、既存の MongoDB Change Streams → EventBridge パイプラインに並行パスを追加し、エンティティの変更を WebSocket クライアントにブロードキャストします。

### WebSocket は NGSI-LD リーダーです（#2284）

**WebSocket 接続がストリーミングするのは NGSI-LD エンティティの変更のみです。NGSIv2 API を通じて行われた変更は、一切配信されません。**

これは、ソケットがすでに持つ性質から自然に導かれます。配信されるイベントはサブスクリプションの `@context` でコンパクト化された NGSI-LD の *normalized* 表現を持ち（#2026 / #2044）、`entityTypes` セレクターも同じ `@context` で正規化されます（#2055）。エンティティはプロトコルで分離されており（#964 — `POST /v2/entities` で作成されたエンティティは NGSI-LD の読み取りから不可視であり、その逆も同様です）、ソケットは *continuous read* であるため、同じ境界が適用されます。#2284 以前はこの境界が存在しなかったため、ブロードキャストフィルターはテナント、デプロイメント、エンティティタイプ、ID パターンを比較するものの、プロトコルを判定しておらず、NGSIv2 の書き込みが NGSI-LD サブスクリプションライバーに到達していました。これは、HTTP サブスクリプションで #2253 として解消された同じギャップの WebSocket 側の問題です。

影響：


* 変更をストリーミングするには、NGSI-LD API（`/ngsi-ld/v1/entities`、`/ngsi-ld/v1/entityOperations/*`）経由で書き込みを行ってください。NGSIv2 の書き込み側は、代わりに HTTP サブスクリプション（`/v2/subscriptions`）を使用できます。HTTP サブスクリプションは引き続き NGSIv2 の変更にマッチします。
  
* プロトコル分離以前に保存された（`protocol` フィールドを持たない）エンティティは NGSI-LD として扱われます。これは読み取り時の動作（[INTEROPERABILITY.md](../core-concepts/ngsiv2-vs-ngsild.md) 参照）と一致しており、それらの変更は引き続き配信されます。
  
* 認可は NGSI-LD エンティティの読み取りパスに基づいて設定されます。詳しくは、以下の「[WebSocket ポリシーは NGSI-LD 読み取りパスを許可する必要があります](#websocket-policies-must-permit-the-ngsi-ld-read-path-2284)」と [AUTH.md](../reference/auth.md#websocket-authorization-ws--get) を参照してください。

### 通知チャネルの比較

| Channel                  | Direction | Filtering                                                         | Latency |
| ------------------------ | --------- | ----------------------------------------------------------------- | ------- |
| HTTP Webhook (existing)  | Push      | Subscription conditions                                           | \~1 min |
| MQTT (existing)          | Push      | Subscription conditions                                           | \~1 min |
| WebSocket (this feature) | Push      | Tenant + entity type/ID pattern (**NGSI-LD changes only**, #2284) | \~1 min |

***

## アーキテクチャと有効化

### アーキテクチャ

```text
EventBridge ─┬─> SubscriptionMatcher -> SQS -> HTTP/MQTT  [existing]
             └─> WsBroadcastFunction -> API GW WebSocket -> client  [new]
```


* **接続状態**：DynamoDB（PAY\_PER\_REQUEST、TTL による自動クリーンアップ）
  
* **接続管理**：3 つの Lambda 関数（connect、disconnect、default）
  
* **ブロードキャスト**：Lambda 関数（`WsBroadcastEventRoute` 経由）— `direct`（EventBridge 非同期呼び出し）／
  `sqs`（EventBridge → `WsBroadcastQueue` → ESM バッチ）。**`dual` は持たない**（クライアント二重配信と
  `WsBroadcastContinued` 増幅を避ける。切替は 1 回のデプロイで、CFN 並列更新により数秒の欠落または
  短時間の二重配信がありうる — いずれも許容）。staging は `sqs`、production は当面 `direct`（#3819）

### デリバリーセマンティクス (#3679 / #4224)

WebSocket ブロードキャストは、`operationId` を持たないイベントに対して **ベストエフォート** です。Lambda ブロードキャスターは、制限された同時実行数 (`STREAMING.BROADCAST_CONCURRENCY`) で `connectionId` の昇順にファンアウトし、`getRemainingTimeInMillis()` が `STREAMING.BROADCAST_DEADLINE_MARGIN_MS` を下回った時点で新規送信の開始を停止します。

**`operationId` べき等性 (#4224)。** 変更イベントが `operationId` を持つ場合（Temporal / エンティティアウトボックス書き込み）、Lambda ブロードキャスターは `eventConsumerDeliveries`（`consumer: ws-broadcast`）にデリバリーを記録します。ファンアウトが成功した後、そのレコードは `completed` となり、同じ `operationId` が後から再配信されても `PostToConnection` は再実行されません。`PostToConnection` が（`Gone` 以外の理由で）拒否された場合、SQS / Lambda の再試行のために呼び出しが失敗し、次の試行がすぐに再取得できるようにバックオフなしでリースが解放されます。クライアントは同じ `operationId` のフレームを重複して受信する可能性があるため、そのフィールドで重複排除を行う必要があります。`operationId` を持たないイベント、専用デプロイメントのイベント、および `WsBroadcastContinued` のホップはこの台帳を使用しません（ホップをまたぐ継続はフォローアップ対応です）。

**継続処理 (#3173 / #3927 / #3926)。** このような停止が発生した場合、ブロードキャスターは Lambda の非同期リトライ（すべての接続に再送信し、既に配信済みの先頭部分を重複させ末尾に到達できない）には依存しません。元の変更イベントを、`continuation = { afterConnectionId, hop }` を付加して detail-type `WsBroadcastContinued` として同じ EventBridge バスに再パブリッシュします。

`afterConnectionId` は **ウォーターマーク** であり、このホップのリストの先頭から昇順で完全に処理が完了した最後の `connectionId` を示します。処理完了とは、送信済み（または開始後に gone / 失敗）、authz の Deny / スキップ、あるいはセッション無効 / ロールなしによるスキップを指します。送信されていない Permit を超えて進めてはならず（サイレントドロップ）、セッション再検証が一時的に失敗した接続 (`WS_DELIVERY_SESSION_CHECK_FAILED`) を超えて進めてもなりません。前処理（セッション / authz）は `STREAMING.BROADCAST_PREPROCESS_DEADLINE_MARGIN_MS` の下でより早く停止するため、許可された先頭部分にはペイロードビルドと `BROADCAST_DEADLINE_MARGIN_MS` を超えた後の最大 1 回の追加送信ウェーブ（`BROADCAST_CONCURRENCY`）のための予算が確保されます。コールドペイロードビルド自体もデリバリーマージン内で中断されます（最初の個別 `@context` を含む）。ページ中断の終端での単一の `continueBroadcast` 呼び出しが継続をパブリッシュします（送信中のヘルパーの途中からは行われません）。

**セッションの一時的失敗 (#3926)。** 一時的なセッションストアのエラーは完了とはみなされ **ません**。ブロードキャスターはその ID の手前でウォーターマークを停止し、同じホップ内のそれ以降の ID には PostToConnection を行わず（それらのセッションチェックが並列で完了していても）、次のホップがその ID からリトライできるよう継続をパブリッシュします。失敗を超えてカーソルを移動し同じホップで後続の ID を送信すると、リトライ時にそれらの ID が重複します（#3948 で計測済み）。同じ失敗が繰り返しゼロ進捗でリトライされる場合は `BROADCAST_CONTINUATION_MAX_HOPS`（および SQS の `maxReceiveCount` / DLQ）によって上限が設けられます。

このホップが既存のカーソルを超えて **ゼロ進捗** であり、かつ **デッドライン** による中断（セッション再試行ペンディングではない）の場合、ブロードキャスターは同じ `afterConnectionId` を再パブリッシュ **しません**（それを行うと `MAX_HOPS` に達するまでループしてしまうため）。代わりに `WS_BROADCAST_TRUNCATED` をログに記録してスローします。

WsBroadcast ルールが継続を受け取り、次の呼び出しではストレージ側カーソル（GSI `tenant-connection-index` / Mongo `{tenant, connectionId}` に対する `queryByTenantPage` — `connectionId > afterConnectionId`、ページサイズ `STREAMING.BROADCAST_CONNECTION_PAGE_SIZE`）でテナントの接続を読み込み、同じパス（セッション再検証 → 認可 → 送信）で残りを配信します。ワーカーごとにメモリ内に保持するページは 1 つのみです。マッチャーとルールプロセッサーは `WsBroadcastContinued` を購読しません。各ホップは EMF `WsBroadcastContinued`（未送信数）を出力します。EMF `WsConnectionQueryPages` は 1 回の呼び出し内のクエリ数です (#3926)。

`hop` が `STREAMING.BROADCAST_CONTINUATION_MAX_HOPS`（デフォルト 20。`0` で継続を無効化）に達した場合、既存のカーソル上でのゼロ進捗の場合、または再パブリッシュ自体が失敗した場合にのみ、ブロードキャスターは `WS_BROADCAST_TRUNCATED` をログに記録し、EMF `WsBroadcastTruncated` を出力し、非同期呼び出しがリトライされるようスローします（リトライはカーソルを含む同一イベントを再生します）。

影響：大規模なファンアウトの末尾セグメントは先頭よりも **遅れて** 配信されます（ホップごとに Lambda の起動とキューイング遅延が 1 回分加算されるため）。そのため、同じエンティティに対する後続のイベントよりも後に到達する可能性があり、接続ごとの順序保証は従来から行われていません。#3827 では、コンシューマー入口での **古いスナップショットのドロップ**（`(createdAt, version)` と現在の DB を比較）が追加されています。新しいスナップショットの後に古いスナップショットは適用されませんが、**デリバリーの競合により中間のライブイベントが依然としてスキップされる可能性があります**。すべての履歴値が必要なクライアントは Temporal API を使用してください。`version` を持たないイベントはマイグレーション中はフェイルオープンです。そのウィンドウは EventBridge / SQS の再配信と DLQ の保持期間（デフォルトテンプレートでは数日から約 2 週間程度）によって制限されています。新しいパブリッシャーは常に `version` を設定するため、レガシーのバージョンなしイベントはその保持期間後にパイプラインから消えます。ホップ開始後にオープンした接続は、`connectionId` がカーソルより後にソートされる場合のみ含まれます。クライアントは引き続き重複を許容する必要があります。`GoneException` を返す `PostToConnection` は、レコードを削除する前に `GetConnection` で検証されます (#3795)：`GetConnection` も `Gone` の場合 → レコード削除；接続が生きている場合 → もう一度送信（それでも `Gone` の場合 → レコード保持、失敗としてカウント）；`GetConnection` 自体が失敗した場合 → レコード保持、失敗としてカウント。それ以外の理由で失敗した `PostToConnection` は **再試行されません**。これは切り捨てが発生しないファンアウトと同じベストエフォートの挙動です。継続カーソルはファンアウトの到達範囲のみを追跡し、接続ごとの失敗は追跡しません（#3173 以前は、切り捨て時に Lambda の非同期リトライを通じて全員に再送信が行われ、そのような失敗は回復されましたが配信済みの先頭部分が重複していました）。クライアントはすべての接続がすべてのイベントを受信すると仮定してはなりません（スタンドアロンの `local-ws-server` パスはインプロセスであり、このガードのスコープ外です）。

デッドコネクションのクリーンアップ（`terminateConnections`）は同じデッドラインマージンを使用します。クリーンアップが中断した場合、未送信数とともに EMF `WsBroadcastCleanupTruncated` (#3688 / #3173 C5) を出力します。残った無効な接続は、後続のデリバリーのセッション再検証時に再試行されます。

### 同時実行数の上限とデリバリー遅延 (#3705 / #3819)

`WsBroadcastFunction` には予約済み同時実行数（`WsBroadcastReservedConcurrency`、ステージングでは `10`、本番では `20`）が設定されており、エンティティ変更のバーストによって大量の新しい MongoDB 接続が一度に開かれることを防ぎます。ステージングでは、`WsBroadcastEventRoute=sqs` によりイベントが `WsBroadcastQueue` を経由して ESM `MaximumConcurrency` をその予約済み同時実行数に等しく設定した状態でルーティングされます (#3768 / #3819。本番は別途カットオーバーまで `direct` のままです)。SQS パスでは、バッチ処理によりデリバリーレイテンシが約 **1〜2 秒** 増加する可能性があります。ダイレクトパスでは、上限を超えたイベントは Lambda の非同期呼び出しによりキューに入れられリトライされます（最大 6 時間、その後 DLQ へ）。通常の影響は **ライブ通知の遅延** です。イベントの配信は保証されていません。処理が追いつかない場合、Lambda は関数に渡す前に非同期キューからイベントをドロップする可能性があり、6 時間を超えたイベントは期限切れとなりライブ通知としてクライアントに届きません。そのため DLQ を確認してリプレイが必要になる場合があります。`ws-broadcast-event-age` アラームはダイレクトパスをカバーし、`sqs` パスでは `ws-broadcast-queue-age` / `ws-broadcast-dlq-inflow` がキューの遅延と DLQ へのインフローをカバーします。同じ同時実行パターンが ReactiveCore ルールアクション（`RuleProcessorReservedConcurrency`）にも適用されます。`docs/QUOTAS.md` を参照してください。

### ファンアウトの観測性 (#3688 / #3173 C5)

認可済み接続に到達した各ブロードキャストは、`GeonicDB` ネームスペースに EMF メトリクスを出力します：`WsBroadcastNotifiable` / `WsBroadcastSent` / `WsBroadcastFailed` / `WsBroadcastDuration`（ミリ秒）。CloudWatch アラーム `geonicdb-<env>-ws-broadcast-duration-p99` は、Lambda の `Duration` p99 が Timeout の 80%（Globals Timeout 30s の場合は 24000ms）を 3 回連続する 5 分間隔で超えた場合に発火します — これは `WsBroadcastTruncated` / Errors より前の早期シグナルです。詳細は `docs/QUOTAS.md`（fanout 観測性）を参照してください。

### 有効化

SAM テンプレート内の `EventStreamingEnabled` パラメータを `true` に設定し、デプロイします。

```bash
sam deploy -t infrastructure/template.yaml \
  --parameter-overrides EventStreamingEnabled=true
```

### 環境変数

| Variable                  | Description                                       |
| ------------------------- | ------------------------------------------------- |
| `EVENT_STREAMING_ENABLED` | Enable by setting to `true`                       |
| `WS_CONNECTIONS_TABLE`    | DynamoDB connections table name (auto-configured) |
| `WS_API_ENDPOINT`         | WebSocket API endpoint (auto-configured)          |

***

## 接続

### WebSocket URL

```text
wss://{api-id}.execute-api.{region}.amazonaws.com/{stage}?tenant={tenantName}
```

ローカル開発の場合：

```text
ws://localhost:3000?tenant={tenantName}
```

### クエリパラメータ

| Parameter    | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tenant`     | ✅        | Tenant name (equivalent to the `Fiware-Service` header)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `deployment` | No       | Deployment hostname for non-default deployments (#2867). When the shared execute-api WebSocket endpoint is used (as returned by `GET /sdk/v1/streaming`), clients on a dedicated deployment **must** pass the same hostname registered in the `deployments` table (e.g. `ee24n6hnas.geonicdb.geolonia.com`). Omitted = Host-based resolution (unknown execute-api Host falls back to the env default DB). When present, resolution is **strict**: unknown, reserved, over-length, or disabled hostnames are rejected (403/400), and lookup infrastructure failures return 503. The GeonicDB SDK adds this parameter automatically when discovery returns a `deployment` field. |

### 認証

認証はデフォルトで有効になっています（ローカル開発を目的とした明示的な `AUTH_ENABLED=false` の指定がある場合にのみ無効化されます）。有効な状態では、WebSocket 接続を確立するために認証トークンが必要です。トークンは以下の優先順位で抽出されます：


1. **`Authorization` ヘッダー（推奨）**：`Authorization: Bearer <token>` — 最もセキュアな方法
   
2. **`Sec-WebSocket-Protocol` ヘッダー（ブラウザ向け）**：`Sec-WebSocket-Protocol: access_token, <token>` — ブラウザクライアントが `Authorization` ヘッダーを設定できない場合に使用します

> **破壊的変更 (#1072)**：`?token=<token>` クエリパラメータは受け付けられなくなりました。URL はリバースプロキシ・WAF・ロードバランサーのアクセスログ、ブラウザの履歴、および `Referer` ヘッダーに漏洩する恐れがあります。以前に URL 経由でトークンを渡していたクライアントは、上記 2 つのヘッダー方式のいずれかに切り替えてください。


* REST API の `/auth/login` エンドポイントから取得した `accessToken` をトークンとしてそのまま使用してください。
  
* `super_admin` ロールは、WebSocket ストリーミングのために任意のアクティブなテナントに接続できます。注意：`super_admin` は REST 経由でデータ API（`/v2/*`、`/ngsi-ld/*`）にアクセスできませんが、運用監視を目的とした WebSocket イベントストリーミングは許可されています。非アクティブ化されたテナントへの接続は、`super_admin` を含むすべてのロールで拒否されます（#3543）。
  
* `tenant_admin` / `user` ロールは、自身のテナントにのみ接続できます。

| Condition                                                                                         | Result                                                                               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `AUTH_ENABLED=false`, no token                                                                    | ✅ Connection allowed                                                                 |
| `AUTH_ENABLED=true`, no token                                                                     | ❌ Connection rejected (1008)                                                         |
| `AUTH_ENABLED=true`, invalid token                                                                | ❌ Connection rejected (1008)                                                         |
| `AUTH_ENABLED=true`, valid token, own tenant                                                      | ✅ Connection allowed                                                                 |
| `AUTH_ENABLED=true`, valid token for non-deployment-admin (`tenant_admin` / `user`), other tenant | ❌ Connection rejected (1008)                                                         |
| `AUTH_ENABLED=true`, deployment admin (`super_admin` / `platform_admin`), any active tenant       | ✅ Connection allowed                                                                 |
| `AUTH_ENABLED=true`, valid token (any role), tenant deactivated                                   | ❌ Connection rejected (1008 on standalone, HTTP 403 on the AWS `$connect` handshake) |

**トークンの有効期限と失効（#3641）。** 接続を開いたトークンは、すべての配信時およびすべてのクライアントメッセージ受信時に再チェックされます（`AUTH_ENABLED=true` の場合のみ）。`exp` が過ぎたトークン、または接続が開かれた後に失効したトークン（`POST /auth/logout`、パスワード変更、メンバーシップ削除：`iat` がユーザーの `invalidatedBefore` より前）は、以降何も受信しません。スタンドアロンサーバーはコード `1008`（理由：`Token expired` / `Token revoked`）で接続を閉じます。AWS の場合、接続は API Gateway の `DeleteConnection` によって削除され（クローズコードなし）、クライアントメッセージは HTTP 401 を受け取ります。フェイルクローズ：記録された `exp` / `iat` のない接続レコード（このチェックが存在する前に開かれたもの）は、有効期限切れ・失効として扱われ再接続が必要です。また、失効ストアが読み取れない場合はイベントが配信されません（接続は維持されます）。失効の検索は `STREAMING.SESSION_REVOCATION_CACHE_TTL_MS`（5 秒）の間インプロセスでキャッシュされ、イベントごとにユーザーごとのストア読み取りを回避します。そのため、別プロセスによって書き込まれた失効情報がオープンな接続に反映されるまで最大でその時間がかかる場合があります（同一プロセスで処理されたログアウトは即座に反映されます）。ロールは持つが `userId` を持たない接続レコードも失効として扱われます。失効後の再ログインにより新しいトークンが発行され、影響を受けません。ロールの変更も失効を引き起こしますが（`invalidateAllUserTokens` が呼び出されます）、ユーザーの非アクティブ化（`isActive: false`）はしきい値を引き上げず、API キー / OAuth クライアントの失効はオープンな接続では再チェックされません（#3645 で追跡中）。

**テナントの非アクティブ化（#3543）。** `POST /admin/tenants/{tenantId}/deactivate`（および `PATCH /admin/tenants/{tenantId}` に `isActive: false` を指定した場合、テナントの削除、および暗号シュレッディング）は、テナントのオープンな接続を閉じようとします。この閉鎖はベストエフォートであり、失敗した場合でも非アクティブ化は成功します。スタンドアロンサーバーはコード `1008` と理由 `Tenant deactivated` で接続を閉じます。AWS の場合は API Gateway の `DeleteConnection` によって削除されますが、クローズコードや理由を伝えることができないため、クライアントには異常クロージャーとして表示されます。複数のスタンドアロンレプリカがある場合、リクエストを処理したレプリカのみが自身の接続を閉じます。これらのいずれかの理由で接続が開いたままになっても、何も受信されません。テナントの状態はすべての配信前にチェックされます（他のインスタンスは `CACHE.TENANT_TTL_MS` = 30 秒以内に変更を検知します）。`activate` 後、接続が閉じられたクライアントは再接続する必要があります。接続が開いたままだったクライアントは、アクティブ状態が検知されるとイベントの受信を再開します。

### 接続フロー


1. クライアントが WebSocket URL に接続します（`tenant` クエリパラメータは必須です。認証が有効な場合はトークンも必須です）
   
2. サーバーがトークンを検証し、テナントへのアクセス権を確認します（認証が有効な場合）
   
3. トークンに `cnf.jkt` クレーム（DPoP バウンドトークン）が含まれている場合、接続は `pending_dpop` 状態に入ります — クライアントは 5 秒以内に `dpop_bind` メッセージを送信する必要があります（後述の [DPoP バインディング](#dpop-binding-for-websocket) を参照）
   
4. サーバーが DynamoDB に接続を記録します（TTL：2 時間）
   
5. オプション：`subscribe` メッセージでフィルター条件を設定します
   
6. エンティティが変更されると、サーバーがクライアントにイベントをプッシュします

***

## メッセージフォーマットとフィルタリング

### クライアント → サーバー

#### subscribe（フィルター設定）

```json
{
  "action": "subscribe",
  "entityTypes": ["Room", "Sensor"],
  "idPattern": "urn:ngsi-ld:Room:.*",
  "@context": "https://example.org/my-context.jsonld"
}
```

| Field         | Type                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`      | string                    | `subscribe`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `entityTypes` | string\[]                 | Entity types to filter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `@context`    | string \| string\[] | **#2026.** JSON-LD `@context` used to render delivered events — the entity type and attribute names are compacted against it (ETSI GS CIM 009 clause 5.5.7), and the value is echoed back in each event's `@context` member. Omit it to get the core `@context` (names come through in stored form). Only URL strings (or an array of them, max 10 entries, 2048 chars each) are accepted; inline context objects are rejected so a single message cannot dictate unbounded resolution work. **It also governs `entityTypes` matching** — since #2055 the supplied `@context` is resolved once at `subscribe` time to expand `entityTypes` into the canonical stored form, so a term defined by a custom `@context` does change which entities match. `idPattern` alone is matched against the stored form verbatim. |
| `idPattern`   | string                    | Regular expression pattern for entity IDs. Omit the field to leave any existing ID filter untouched; send an **empty string** (`""`) to clear it and receive every entity ID again. Any other value is screened by the same ReDoS validation as every other regex entry point (max 200 chars, must compile, no quantified group containing an alternation or a nested quantifier — see SECURITY.md). Non-strings — including `null` — are rejected, matching how `entityTypes` is validated in the same message. A rejected value returns an error and leaves the existing subscription unchanged; the identical decision is made whether the broker runs on Lambda or standalone (#1931).                                                                                                                           |

##### サブスクリプション確認応答（#2055）

成功した場合、サーバーは次のように応答します：

```json
{ "type": "subscribed" }
```

**フィルターがアクティブになったと判断する前に、このフレームを待ってください。** `subscribe` の適用は非同期です。サーバーは、マッチングに使用される標準形式へ `entityTypes` を展開するために（ETSI GS CIM 009 第 5.5.7 条）、指定された `@context` を解決します。`subscribe` フレームとこの確認応答の間のウィンドウ内に発行されたイベントは、配信が保証されません。

`ping`/`pong` は代替バリアとして使用できないことに注意してください。受信メッセージは接続ごとに順次処理されないため、`subscribe` がまだ適用中であっても `pong` が返される場合があります。

拒否された `subscribe`（無効な `entityTypes` / `idPattern` / `@context`、または認可拒否）は、確認応答を送信せずに代わりに `{"type": "error", "message": "..."}` を返します。

#### dpop\_bind（DPoP 証明検証）

```json
{
  "action": "dpop_bind",
  "proof": "<DPoP proof JWT>"
}
```

DPoP バインドトークン（`cnf.jkt` を含む JWT）で接続する場合に必要です。接続から 5 秒以内に送信する必要があります。サーバーは証明の JWK Thumbprint がトークンの `cnf.jkt` クレームと一致することを検証し、`{"type": "dpop_verified"}` で応答します。検証が完了するまで、他のすべてのメッセージは `{"type": "error", "message": "DPoP proof required"}` で拒否されます。

詳細については、[AUTH.md — DPoP Token Binding](../reference/auth.md#dpop-token-binding-rfc-9449) を参照してください。

#### ping（キープアライブ）

```json
{
  "action": "ping"
}
```

サーバーは `{"type": "pong"}` を返します。10 分のアイドルタイムアウトを防ぐために、5 分ごとに ping を送信してください。

### サーバー → クライアント

#### エンティティ変更イベント

```json
{
  "type": "entityCreated",
  "tenant": "smartcity",
  "servicePath": "/",
  "entityId": "urn:ngsi-ld:Room:001",
  "entityType": "Room",
  "data": {
    "temperature": { "type": "Property", "value": 23.5 }
  },
  "changedAttributes": ["temperature"],
  "timestamp": "2024-01-01T00:00:00Z",
  "@context": "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context-v1.9.jsonld"
}
```

| Field               | Type                      | Description                                                                                                                                                                                                                                               |
| ------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`              | string                    | `entityCreated`, `entityUpdated`, `entityDeleted`                                                                                                                                                                                                         |
| `tenant`            | string                    | Tenant name                                                                                                                                                                                                                                               |
| `servicePath`       | string                    | Service path                                                                                                                                                                                                                                              |
| `entityId`          | string                    | Entity ID                                                                                                                                                                                                                                                 |
| `entityType`        | string \| string\[] | Entity type(s), compacted with the subscription `@context` (clause 5.5.7). **#2477:** a single type is a string; multi-type entities use a string array (Table 5.2.4 / same rule as GET).                                                                 |
| `data`              | object                    | Entity attributes in **NGSI-LD normalized representation** (clause 4.5.2). Attribute names are compacted with the subscription `@context`; sub-attributes appear inline; multi-attributes (clause 4.5.5) appear as an instance array carrying `datasetId` |
| `changedAttributes` | string\[]                 | Names of changed attributes (on update only)                                                                                                                                                                                                              |
| `timestamp`         | string                    | Event timestamp (ISO 8601)                                                                                                                                                                                                                                |
| `@context`          | string \| string\[] | **#2026.** The vocabulary `entityType` and the `data` keys were rendered with — the subscription `@context`, or the core `@context` when none was given                                                                                                   |
| `operationId`       | string (optional)         | **#4224.** Present only when the broker event carried an outbox `operationId`. Use it to recognize at-least-once redeliveries; omit the key entirely when absent                                                                                          |

> **#2026 / #2044 で変更。** イベントはかつてContext Broker内部の属性形式を持っていました。つまり、NGSIv2 スタイルの型名（`"Number"`、`"Text"`）、`metadata` ラッパー配下にネストされたサブ属性、解決用の `@context` を持たない完全修飾の属性名・型名、そして内部形式のマルチ属性インスタンスです。配信されるイベントは現在、**HTTP 通知と同じ表現レイヤー**を通るようになったため、`data` は NGSI-LD 正規化形式になります。エンベロープのキー自体は変更されておらず、`@context` は純粋に追加的なものです — それを無視するクライアントは引き続き動作します。

> **TTL 期限切れ時の `entityDeleted`（#1561）**: `expiresAt` を指定して作成されたエンティティは、期限が切れると `entityDeleted` も発火します — バックグラウンドの *expiry sweeper* が TTL 期限切れエンティティ（`expiresAt <= now`）を最大 1 分に 1 回引き取り、イベントを発行します。MongoDB 自身の TTL モニターはアプリケーション層の外でドキュメントを削除するため、そのままではクライアントが検知できなくなるためです。配信は他の変更イベントと同様にベストエフォートです。エンティティの引き取りから発行の間にスイープが失敗した場合、通知は失われる可能性があります（エンティティ自体は削除済みとしてマークされ、同じスイープ内で API 経由では不可視になります）。イベントは `expiresAt` 経過後すぐではなく、最大 \~1 分後に届くことを想定してください。
>
> **スナップショットのクローン / リストア（#1563）**: `POST /ngsi-ld/v1/snapshots/{id}/clone` は `EntityService` の外部（`replaceOne` / `insertOne`）でエンティティを書き込みます。現在は `createEventPublisher()` を通じて `entityCreated`（挿入）または `entityUpdated`（置換）を発行するようになったため、WebSocket / サブスクリプションの購読者がリストアを検知できます。ファンアウトのボリュームは、送信時に既存の通知ファンアウトクォータ（#1544）によって制限されます — クローンには個別の上限は追加されません。
>
> **意図的にイベントを発行しないパス（#1563）**: テナントのカスケード削除（`tenant-data-cleanup.service.ts`）および インデックス作成時の無効ジオドキュメントの検疫（`client.ts` 内の `quarantineInvalidGeoDocument`）は、設計上イベントなしのままです — 前者はテナント削除時の通知フラッドを避けるため、後者はビジネス上の変更ではなくインフラの修復処理であるためです。いずれの判断もコードコメントに記録されています。

### フィルタリング

フィルタリングは、以下の順序で 4 つの層に適用されます：

0\. **プロトコルフィルター (#2284、設定不可)** — **NGSI-LD** API を通じて行われた変更のみがブロードキャストされます。NGSIv2 の変更は、接続が考慮される前に破棄されます（`debug` レベルで `WS_DELIVERY_PROTOCOL_MISMATCH`）。[WebSocket は NGSI-LD リーダーである](#websocket-is-an-ngsi-ld-reader-2284) を参照してください。

1. **テナントフィルター (必須)** — 接続時に `tenant` クエリパラメーターを通じて自動的に適用されます。
   
2. **接続側の `subscribe` フィルター (省略可能)** — クライアントが受信内容を絞り込みます：
   
   * `entityTypes`：受信するエンティティタイプの配列
     
   * `idPattern`：`entityId` に対してマッチングされる正規表現
     
3. **XACML 認可フィルター** — 上記をすべて通過した各接続に対して、ブロードキャスターがアクティブな XACML ポリシーを実行します。イベントに対してサブジェクトが `Permit` されている接続にのみ配信されます。

#### XACML に対して利用可能なイベント単位のリソース属性 (#1107)

ブロードキャスターが配信を認可する際、以下のエンティティ単位のリソース属性を AuthzRequest に注入します：

| attributeId   | Source                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `entityType`  | event's entity type                                                                                                               |
| `entityId`    | event's entity ID                                                                                                                 |
| `entityOwner` | event entity's `createdBy` (the user who originally `POST`ed the entity)                                                          |
| `scope`       | event entity's `scope`, comma-joined — same matching semantics as entity-level checks and the list-query row filter (#1369/#1383) |

これにより、`entityOwner` に対して `${subject.userId}` テンプレート展開を使用した単一の XACML ポリシーで、「各ユーザーは自分が作成したエンティティのイベントのみを受信する」といった **ユーザー単位の配信フィルター** を記述できます。完全なポリシーの例については、[`docs/AUTH.md` — ブロードキャスト時のエンティティ単位属性](../reference/auth.md#per-entity-attributes-at-broadcast-time-1107--1383) を参照してください。

> 認証なしで書き込まれたエンティティ（または `createdBy` を設定しないレガシー / バッチパスを経由したもの）は、`owner` 属性を持たないイベントを発行します。オーナーベースのルールはそれらのイベントにマッチしないため、ポリシーを設計する際はそのフォールバックを考慮してください。

#### WebSocket ポリシーは NGSI-LD の読み取りパスを許可する必要があります (#2284)

`authorizeWs()` はすべての WebSocket の判定を `resource.path = /ngsi-ld/v1/entities` でフレーム化します。以前は `/v2/entities` を送信していましたが、これは同じソケット上での NGSI-LD 表現とセレクターの処理と矛盾していました。

**これは、NGSIv2 パスのグロブのみを通じて WebSocket アクセスを許可していたカスタムポリシーに対する破壊的変更です**（例：ターゲットが `{"attributeId": "path", "matchValue": "/v2/**"}` のルール）。そのようなルールは WebSocket リクエストのターゲットセットに含まれなくなるため、`Permit` が供給されず、サブスクリプションが拒否されます。ロールのデフォルト（`user`、`tenant_admin`）は `/v2/**` *および* `/ngsi-ld/**` を許可しているため、ロールデフォルトに依存するプリンシパルは影響を受けません。

マイグレーション：同じサブジェクトに対して `/ngsi-ld/**`、または具体的な `/ngsi-ld/v1/entities` にマッチするルールを追加（または拡張）し、既存の `entityType` / `entityOwner` / `scope` 条件はそのまま維持してください。影響を受けるポリシーを見つけるには、`subscribe` 時に次の警告を監視してください：

```json
{ "level": "WARN", "errorCode": "WS_AUTHZ_FRAME_MIGRATION_REQUIRED", "wsFramePath": "/ngsi-ld/v1/entities", "legacyFramePath": "/v2/entities" }
```

これは、NGSI-LD フレームでは `subscribe` が拒否されたが、旧 NGSIv2 フレームでは許可されていた場合、つまり拡張が必要なポリシーが存在する場合に発行されます。判定は依然として `Deny` のままです。レガシーフレームを尊重すると、NGSIv2 読み取りに制限されたプリンシパルが NGSI-LD エンティティを受信できてしまい、それが #2284 が閉じようとしている境界です。

**逆方向には警告ではなくマイグレーションが必要です。** `/v2/**` グロブを通じて WebSocket 配信を *制限* していたポリシー（例：「このユーザーが作成したエンティティのみ」）も、新しいフレームではターゲット外になります。この場合、ロールデフォルトの `Permit` が残るため、ソケットは **テナント内のそのタイプのすべてのエンティティ** を受信します。

このケースに対して、明示的なレガシー `Deny` を尊重する経過的なセーフティネットがかつて存在していました。**これは [#2326](https://github.com/geolonia/geonicdb/issues/2326) で削除されました**。マイグレーションが完了し、対応する警告が一度も観測されなかったためです。**`/v2/**` のみにスコープされた制限ポリシーは、WebSocket 配信を制限しなくなりました。`/ngsi-ld/**` に再スコープしてください。**

***

## クライアント実装

### JavaScript SDK（推奨）

GeonicDB JavaScript SDK は、WebSocket イベントストリーミングを使用する最もシンプルな方法を提供します。認証、トークンの更新、DPoP バインディング、および再接続を自動的に処理します。

```bash
npm install @geolonia/geonicdb-sdk
```

```javascript
import GeonicDB from '@geolonia/geonicdb-sdk';

const db = new GeonicDB({
  apiKey: 'your-api-key',
  tenant: 'smartcity',
  baseUrl: 'https://your-geonicdb.example.com'
});

// Subscribe to entity types
db.subscribe({ entityTypes: ['Room', 'Sensor'] });

// Listen for events
db.on('entityCreated', function(event) { console.log('Created:', event.entityId); });
db.on('entityUpdated', function(event) { console.log('Updated:', event.entityId); });

// Connection lifecycle events
db.on('connected', function() { console.log('Connected'); });
db.on('disconnected', function() { console.log('Disconnected — reconnecting...'); });
db.on('reconnecting', function(info) { console.log('Attempt', info.attempt, 'in', info.delay, 'ms'); });
db.on('error', function(err) { console.error(err.message); });

// Connect (authentication and DPoP binding are automatic)
db.connect();

// Check connection state after the connected event
db.on('connected', function() {
  if (db.isConnected()) { console.log('WebSocket is open'); }
});

// Force reconnect only when needed (e.g., after resuming from background)
// db.reconnect();
```

Bearer JWT 認証（例：ログインフロー後）の場合は、`setCredentials()` を使用してクレデンシャルを注入します。

```javascript
import GeonicDB from '@geolonia/geonicdb-sdk';

const db = new GeonicDB({ tenant: 'my-tenant', baseUrl: 'https://...' });

db.setCredentials({
  token: auth.accessToken,
  tokenType: 'Bearer',
  expiresIn: auth.expiresIn,
  refreshToken: auth.refreshToken
});

db.on('tokenRefresh', function(creds) {
  // Sync new tokens to your storage
  saveAuth(creds.token, creds.refreshToken);
});

db.subscribe({ entityTypes: ['Room'] });
db.connect();
```

完全な API リファレンスについては、SDK のドキュメントを参照してください。

### クイックスタート（生の WebSocket、最小限のセットアップ）

認証なしの最小限の接続例：

```html
<!DOCTYPE html>
<html>
<head>
  <title>GeonicDB WebSocket Quick Start</title>
</head>
<body>
  <h1>Real-time Event Monitor</h1>
  <div id="events"></div>

  <script>
    const ws = new WebSocket('ws://localhost:3000?tenant=demo');

    ws.onopen = () => {
      console.log('✅ Connected');

      // Subscribe to specific entity types
      ws.send(JSON.stringify({
        action: 'subscribe',
        entityTypes: ['Room', 'Sensor']
      }));
    };

    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      // Control frames carry no entityId/data, so they must not go down the
      // entity-event path. `dpop_verified` acknowledges a `dpop_bind`.
      if (data.type === 'pong' || data.type === 'dpop_verified') return;
      // #2055: the subscription filter is now active on the server.
      if (data.type === 'subscribed') {
        console.log('✅ Subscription active');
        return;
      }
      // `error` covers every server-side rejection, not just `subscribe`.
      if (data.type === 'error') {
        console.error('❌ WebSocket error:', data.message);
        return;
      }

      // Display event on screen
      const eventDiv = document.createElement('div');
      eventDiv.textContent = `${data.type}: ${data.entityId} - ${JSON.stringify(data.data)}`;
      document.getElementById('events').appendChild(eventDiv);
    };

    ws.onerror = (error) => console.error('❌ Error:', error);
    ws.onclose = () => console.log('🔌 Disconnected');
  </script>
</body>
</html>
```

### React + TypeScript

```typescript
import { useEffect, useRef, useState } from 'react';

// Control frames carry no entity payload — keep them out of the entity event type.
// `subscribed` (#2055) means the subscription filter is now active on the server;
// `dpop_verified` acknowledges a successful `dpop_bind`; `error` covers every
// server-side rejection (invalid JSON, DPoP failures, a rejected `subscribe`,
// unknown action), so do not label it as subscribe-specific.
interface ControlFrame {
  type: 'pong' | 'subscribed' | 'dpop_verified' | 'error';
  message?: string;
}

interface EntityEvent {
  type: 'entityCreated' | 'entityUpdated' | 'entityDeleted';
  tenant: string;
  entityId: string;
  entityType: string | string[];  // #2477: multi-type is string[]
  data: Record<string, any>;
  entity?: Record<string, any>;  // Complete NGSI-LD entity ({ id, type, ...data }). Undefined for some delete events.
  changedAttributes?: string[];
  timestamp: string;
  '@context'?: string | string[];  // #2026: vocabulary the names were rendered with
  operationId?: string;  // #4224: outbox write id when present — dedupe redeliveries
}

interface UseGeonicDBWebSocketOptions {
  wsUrl: string;
  tenant: string;
  token?: string;
  entityTypes?: string[];
  onEvent?: (event: EntityEvent) => void;
  /** #2055: fired once the server has activated the subscription filter. */
  onSubscribed?: () => void;
}

export function useGeonicDBWebSocket({
  wsUrl,
  tenant,
  token,
  entityTypes,
  onEvent,
  onSubscribed
}: UseGeonicDBWebSocketOptions) {
  const wsRef = useRef<WebSocket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const keepAliveIntervalRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    const url = `${wsUrl}?tenant=${tenant}`;

    // Send the authentication token via the Sec-WebSocket-Protocol header (browser-compatible)
    const protocols = token ? ['access_token', token] : undefined;
    const ws = new WebSocket(url, protocols);
    wsRef.current = ws;

    ws.onopen = () => {
      console.log('✅ WebSocket connected');
      setIsConnected(true);

      // Configure filters
      if (entityTypes) {
        ws.send(JSON.stringify({
          action: 'subscribe',
          entityTypes
        }));
      }

      // Keep-alive (every 5 minutes)
      keepAliveIntervalRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ action: 'ping' }));
        }
      }, 5 * 60 * 1000);
    };

    ws.onmessage = (event) => {
      const data: ControlFrame | EntityEvent = JSON.parse(event.data);

      // Control frames first — they have no entity payload, so passing them to
      // onEvent would append `undefined` entity ids to the caller's event list.
      if (data.type === 'pong' || data.type === 'dpop_verified') return;
      if (data.type === 'subscribed') {
        onSubscribed?.();
        return;
      }
      if (data.type === 'error') {
        console.error('❌ WebSocket error:', (data as ControlFrame).message);
        return;
      }

      onEvent?.(data as EntityEvent);
    };

    ws.onerror = (error) => {
      console.error('❌ WebSocket error:', error);
    };

    ws.onclose = (event) => {
      console.log('🔌 WebSocket disconnected:', event.code, event.reason);
      setIsConnected(false);
      if (keepAliveIntervalRef.current) {
        clearInterval(keepAliveIntervalRef.current);
      }
    };

    // Cleanup
    return () => {
      if (keepAliveIntervalRef.current) {
        clearInterval(keepAliveIntervalRef.current);
      }
      ws.close();
    };
    // `onSubscribed` is captured by the `onmessage` closure, so it belongs here —
    // otherwise a re-rendered parent's new callback never sees the ACK.
  }, [wsUrl, tenant, token, entityTypes, onEvent, onSubscribed]);

  return { isConnected };
}

// Usage example
function RoomMonitor() {
  const [events, setEvents] = useState<EntityEvent[]>([]);

  const { isConnected } = useGeonicDBWebSocket({
    wsUrl: 'ws://localhost:3000',
    tenant: 'demo',
    entityTypes: ['Room'],
    onEvent: (event) => {
      setEvents(prev => [event, ...prev].slice(0, 100)); // Keep only the latest 100 events
    }
  });

  return (
    <div>
      <h1>Room Monitor {isConnected ? '🟢' : '🔴'}</h1>
      <ul>
        {events.map((event, i) => (
          <li key={i}>
            {event.type}: {event.entityId} - {JSON.stringify(event.data)}
          </li>
        ))}
      </ul>
    </div>
  );
}
```

### JavaScript（認証あり）

```javascript
// Obtain a token
async function login(username, password) {
  const response = await fetch('https://your-api.example.com/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Fiware-Service': 'demo'
    },
    body: JSON.stringify({ username, password })
  });

  const data = await response.json();
  return data.accessToken;
}

// WebSocket connection
async function connectWebSocket(tenant, token) {
  const wsUrl = `wss://your-api.execute-api.ap-northeast-1.amazonaws.com/prod?tenant=${tenant}`;
  // If the Authorization header cannot be used, send the token via Sec-WebSocket-Protocol
  const ws = new WebSocket(wsUrl, ['access_token', token]);

  ws.onopen = () => {
    console.log('✅ Authenticated connection established');

    // Filter by entity type
    ws.send(JSON.stringify({
      action: 'subscribe',
      entityTypes: ['Vehicle', 'Sensor']
    }));

    // Keep-alive (every 5 minutes)
    setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ action: 'ping' }));
      }
    }, 5 * 60 * 1000);
  };

  ws.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.type !== 'pong') {
      console.log('📩 Event received:', data);
    }
  };

  ws.onclose = (event) => {
    if (event.code === 1008) {
      console.error('❌ Authentication error: token is invalid or expired');
    } else {
      console.log('🔌 Disconnected:', event.code, event.reason);
    }
  };

  return ws;
}

// Usage example
(async () => {
  const token = await login('user@example.com', 'password123');
  const ws = await connectWebSocket('demo', token);
})();
```

### Python

```python
import asyncio
import json
import websockets

async def stream_events():
    token = "your-access-token"  # Add the token when authentication is enabled
    uri = "wss://{api-id}.execute-api.{region}.amazonaws.com/{stage}?tenant=smartcity"
    headers = {"Authorization": f"Bearer {token}"}

    async with websockets.connect(uri, extra_headers=headers) as ws:
        # Configure subscription
        await ws.send(json.dumps({
            "action": "subscribe",
            "entityTypes": ["Room"]
        }))

        # Event receive loop
        async for message in ws:
            event = json.loads(message)
            if event.get('type') != 'pong':
                print(f"{event['type']}: {event['entityId']}", event['data'])

asyncio.run(stream_events())
```

### wscat（デバッグ用）

```bash
# Connect (when authentication is enabled, send the token via the Authorization header)
wscat -c "wss://{api-id}.execute-api.{region}.amazonaws.com/{stage}?tenant=smartcity" -H "Authorization: Bearer YOUR_TOKEN"

# Configure filters
> {"action": "subscribe", "entityTypes": ["Room"]}

# Keep-alive
> {"action": "ping"}
```

***

## WebSocket 向け DPoP バインディング

DPoP バインドトークンを使用した WebSocket 接続では、接続後にプルーフ検証ステップが必要です。WebSocket プロトコルは初期ハンドシェイク後のカスタムヘッダーをサポートしていないため、DPoP プルーフは接続確立後にメッセージとして送信されます。

### フロー

```text
Client                               Server
  │  WS Connect (token with cnf.jkt)    │
  │ ──────────────────────────────────►  │
  │  Connection accepted (pending_dpop)  │
  │ ◄──────────────────────────────────  │
  │                                      │
  │  { action: "dpop_bind",             │
  │    proof: "<DPoP proof JWT>" }      │
  │ ──────────────────────────────────►  │  ← Must be sent within 5 seconds
  │  { type: "dpop_verified" }          │
  │ ◄──────────────────────────────────  │
  │                                      │
  │  { action: "subscribe", ... }       │  ← Now allowed
  │ ──────────────────────────────────►  │
```

### 状態

| State          | Description                          | Allowed Messages          |
| -------------- | ------------------------------------ | ------------------------- |
| `pending_dpop` | Awaiting DPoP proof after connection | `dpop_bind` only          |
| `verified`     | DPoP proof verified successfully     | `subscribe`, `ping`, etc. |

`dpop_bind` メッセージが 5 秒以内に受信されない場合、接続は切断されます。

***

## ベストプラクティス

### 1. 再接続ロジック

> **注意**：JavaScript SDK を使用している場合、指数バックオフによる再接続機能が組み込まれています。`db.reconnect()` を使用して強制的に再接続するか、`reconnecting` イベントをリッスンして再接続の試行を追跡してください。以下の例は、生の WebSocket 実装向けです。

指数バックオフを用いた堅牢な再接続を実装する：

```javascript
class GeonicDBWebSocket {
  constructor(config) {
    this.config = config;
    this.reconnectDelay = 1000; // Initial delay: 1 second
    this.maxReconnectDelay = 30000; // Maximum delay: 30 seconds
    this.shouldReconnect = true;
  }

  connect() {
    const url = `${this.config.wsUrl}?tenant=${this.config.tenant}`;
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      console.log('✅ Connected');
      this.reconnectDelay = 1000; // Reset delay
    };

    this.ws.onclose = () => {
      if (this.shouldReconnect) {
        console.log(`🔄 Reconnecting in ${this.reconnectDelay}ms...`);
        setTimeout(() => this.connect(), this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
      }
    };
  }

  disconnect() {
    this.shouldReconnect = false;
    this.ws.close();
  }
}
```

### 2. キープアライブ

10 分間のアイドルタイムアウトを防ぐために、5 分ごとに ping を送信します：

```javascript
setInterval(() => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: 'ping' }));
  }
}, 5 * 60 * 1000);
```

### 3. イベント処理の最適化

大量のイベントを受信する場合は、デバウンスを使用して UI の更新を最適化します：

```javascript
import { debounce } from 'lodash';

const debouncedUpdate = debounce((event) => {
  updateUI(event);
}, 100);

ws.onmessage = (event) => {
  const data = JSON.parse(event.data);
  debouncedUpdate(data);
};
```

### 4. セキュリティ

**トークンの安全な管理：**

```javascript
// ❌ Bad example: storing in local storage
localStorage.setItem('token', token);

// ✅ Good example: keeping in memory
let tokenCache = null;

async function getToken() {
  if (!tokenCache || isTokenExpired(tokenCache)) {
    tokenCache = await fetchNewToken();
  }
  return tokenCache;
}
```

**トークンの有効期限管理：**

```javascript
function isTokenExpired(token, bufferSeconds = 60) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    const expiresAt = payload.exp * 1000;
    return expiresAt < Date.now() + (bufferSeconds * 1000);
  } catch {
    return true;
  }
}
```

### 5. メモリ管理

メモリリークを防ぐために、イベント履歴の上限を設定します：

```javascript
const MAX_EVENTS = 1000;
if (events.length > MAX_EVENTS) {
  events = events.slice(0, MAX_EVENTS);
}

// Cleanup
onUnmounted(() => {
  clearInterval(keepAliveInterval);
  ws.close();
});
```

***

## トラブルシューティング

### 1. 接続拒否（1008 エラー）

**原因：**

* トークンが無効または期限切れ
  
* テナントへのアクセス権限がない
  
* 認証が有効な状態（デフォルト）でトークンが提供されていない
  
* テナントが無効化されている（#3543）。スタンドアロン環境では、既存の接続は 1008 とメッセージ `Tenant deactivated` で切断され、再接続は 1008（`Access denied`）で切断されます。AWS 環境では、既存の接続はクローズコードや理由なしに API Gateway によって削除され、再接続は `$connect` ハンドシェイク時に HTTP 403 で失敗します（1008 の `CloseEvent` はありません）。そのため、以下の例における `reason` チェックはスタンドアロン環境にのみ適用されます。テナントが有効化された後に再接続してください。JavaScript SDK を使用する場合、この分岐は不要です。SDK はいかなるクローズ時にも再接続を行い、各試行の前に現在のトークンをクリアして `ensureToken()` を呼び出します。これによりトークンの更新または取得が行われる場合があります。テナントが非アクティブの間はすべての試行が拒否されますが、テナントが有効化されると、10 回の試行以内（約 3 分）であれば SDK が自動的に再接続します。それ以降は `db.reconnect()` を呼び出してください。

**解決策：**

```javascript
ws.onclose = (event) => {
  if (event.code === 1008) {
    if (event.reason === 'Tenant deactivated') {
      // Standalone only (#3543). A new token does not help. Reconnect after the tenant is activated.
      console.error('Tenant is deactivated');
      return;
    }
    console.error('Authentication error: please check your token');
    // Re-obtain the token and reconnect
    getNewToken().then(token => reconnect(token));
  }
};
```

### 2. 10 分後に接続が切断される

**原因：** キープアライブ（ping）メッセージが送信されていません。

**解決策：**

```javascript
// Send a ping every 5 minutes
setInterval(() => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ action: 'ping' }));
  }
}, 5 * 60 * 1000);
```

### 3. イベントが受信できない

**原因：**

* **変更が NGSIv2 API（#2284）経由で書き込まれた** — WebSocket は NGSI-LD の変更のみをストリーミングします
  
* フィルターが厳しすぎる
  
* テナントが間違っている
  
* カスタム XACML ポリシーが `/v2/**` のみに読み取りアクセスを許可している（[#2284 移行](#websocket-policies-must-permit-the-ngsi-ld-read-path-2284) を参照 — WebSocket を対象としなくなったため、`Permit` が付与されません）
  
* エンティティの作成・更新が実際には行われていない

**解決策：**

```javascript
// Debug: log all messages
ws.onmessage = (event) => {
  console.log('Received:', event.data);
  const data = JSON.parse(event.data);
  // ...
};

// Relax filters
ws.send(JSON.stringify({
  action: 'subscribe',
  // Do not specify entityTypes or idPattern
}));
```

### 4. ローカル開発環境で接続できない

**原因：**

* ローカルサーバーが起動していない
  
* WebSocket の URL が正しくない

**解決策：**

```bash
# Start the local server
npm start

# Use ws:// locally (not wss://)
const wsUrl = 'ws://localhost:3000?tenant=demo';
```

### 5. デバッグ

WebSocket 接続や送受信メッセージは、ブラウザの開発者ツールの「ネットワーク」タブで確認できます。

```javascript
class DebugWebSocket {
  constructor(url) {
    this.ws = new WebSocket(url);

    this.ws.onopen = () => console.log('🟢 [WebSocket] OPEN');
    this.ws.onmessage = (e) => console.log('📥 [WebSocket] MESSAGE:', e.data);
    this.ws.onerror = (e) => console.error('🔴 [WebSocket] ERROR:', e);
    this.ws.onclose = (e) => console.log('🔌 [WebSocket] CLOSE:', e.code, e.reason);
  }

  send(data) {
    console.log('📤 [WebSocket] SEND:', data);
    this.ws.send(data);
  }
}
```

***

## 制約事項

| Item                   | Value         | Description                                                     |
| ---------------------- | ------------- | --------------------------------------------------------------- |
| Idle timeout           | 10 minutes    | Clients must send a ping every 5 minutes                        |
| Concurrent connections | 500 (default) | Can be increased via AWS Support                                |
| Frame size             | 128KB         | Large entities require truncation                               |
| Latency                | \~1 minute    | Depends on the MongoDB Change Stream polling interval           |
| API protocol           | NGSI-LD only  | Changes written through the NGSIv2 API are not streamed (#2284) |
| Connection TTL         | 2 hours       | Automatically cleaned up by DynamoDB TTL                        |
| Local development      | Supported     | Available via local WebSocket server                            |

### マルチデプロイメントルーティング (#1304)

ホスト名ルーティングされたデプロイメント（マルチサブドメイン構成）に対応するため、イベントと接続レコードにデプロイメント情報が付与される:


* **イベントスキーマ**: `EntityChangeEvent` / `RuleNotificationEvent` に `deployment?: { hostname: string }` フィールドが追加された（`undefined` = env デフォルト DB）。発行時に発生元デプロイメントが自動付与され、背景ワーカー（購読 matcher / notifier / rules / WS broadcaster）がこのホスト名で正しい DB に対して処理する
  
* **WS 接続レコード**: `$connect` 時に `Host` ヘッダー、または `#2867` の `?deployment=` クエリパラメータからデプロイメントを解決し、接続レコードに `hostname` を保存する。broadcaster はイベントの発生元デプロイメントと接続の `hostname` が一致する接続にのみ配信する（デフォルト同士も一致扱い — 既存接続と後方互換）。認可（XACML）もそのデプロイメントの DB に対して評価される
  
* **SDK ディスカバリ** (#2867): `GET /sdk/v1/streaming` はリクエスト `Host` が非 default デプロイメントに解決できる場合、レスポンスに `deployment` フィールド（hostname）を含める。SDK は `$connect` URL に `?deployment=` を自動付与する
  
* **未知ホストの WS 接続**: `?deployment=` 省略時は Host ベース。HTTP と異なり 404 にせずデフォルト扱いで受け入れる（現状 WS は raw `execute-api` ドメインが唯一の経路のため）。**`?deployment=` 明示時は strict** — unknown / 予約語 / 超過長は拒否 (#2867)
  
* **lookup 一時障害時の WS $connect** (#1306): デプロイメント解決がインフラ障害（`error`）で失敗した場合は fail-closed で **503** を返して接続を拒否する（デフォルト DB へフォールバックして誤った DB のデータを配信しないため）。Host ベースで未登録ホスト（`not_found`）はデフォルト扱いのまま。**`?deployment=` 明示時の unknown/not\_found は 403**
  
* **背景ワーカーの lookup 障害耐性** (#1306): EventBridge 駆動ワーカー（rules / WS broadcaster）と SQS 駆動 notifier は、lookup 一時障害イベントを再試行し、リトライ超過分を `<stack>-worker-dlq`（EventBridge 系）/ 通知 DLQ（SQS 系）に退避する。standalone 経路は有限リトライ後に skip する（再配信機構なし）
  
* **制限**: デプロイメント DB への直接 DB 書き込み（API 非経由）は WS 配信されない（change stream バックアップはデフォルト DB のみ）

***

## 関連ドキュメント


* JavaScript SDK - SDK API リファレンス（ブラウザアプリケーションに推奨）
  
* [API 共通仕様](../api-reference/endpoints.md) - REST API ドキュメント
  
* [認証と認可](../reference/auth.md) - 認証設定
  
* 開発ガイド - ローカル開発とデプロイメント
