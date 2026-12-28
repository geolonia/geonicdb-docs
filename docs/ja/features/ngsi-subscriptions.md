---
title: "NGSI Subscriptions"
description: "HTTP Webhook subscriptions for entity change notifications"
outline: deep
---
# サブスクリプション

GeonicDB のサブスクリプション機能を使用すると、エンティティの変更をリアルタイムで監視し、外部システムに自動的に通知できます。

## 目次


* [概要](#概要)
  
* [サブスクリプションの仕組み](#サブスクリプションの仕組み)
  
* [通知メソッド](#通知メソッド)
  
* [条件とフィルタリング](#条件とフィルタリング)
  
* [実用的な例](#practical-examples)
  
* [ベストプラクティス](#ベストプラクティス)
  
* [アクセス制御と所有権（GeonicDB 拡張）](#アクセス制御と所有権geonicdb-拡張)
  
* [トラブルシューティング](#トラブルシューティング)

***

## 概要

サブスクリプションはエンティティの作成・更新・削除を監視し、定義した条件を満たした場合に指定したエンドポイントへ通知を送信します。

### 主なユースケース


* **センサーデータの監視**：温度・湿度などの閾値超過を検知する
  
* **位置情報の追跡**：車両やデバイスの位置変化を追跡する
  
* **イベント駆動アーキテクチャ**：エンティティの変更によってトリガーされる自動処理
  
* **データ統合**：他のシステムへのリアルタイムデータ配信

### サポートされている API

| API     | Endpoint                    | Support |
| ------- | --------------------------- | ------- |
| NGSIv2  | `/v2/subscriptions`         | ✅       |
| NGSI-LD | `/ngsi-ld/v1/subscriptions` | ✅       |

> **Note (#1304 / #2337)**: ホスト名ルーティングされたデプロイメント（マルチサブドメイン構成の専用 DB）でも購読は発火します。API 経由のエンティティ変更はリクエストスコープでイベントを発行し、発生元デプロイメントの情報（`deployment.hostname`）を運んで背景ワーカーが正しい DB に対してマッチング・通知・状態更新を行います。**制限**: デプロイメント DB への直接 DB 書き込み（API を経由しない変更）はイベントを発火しません。AWS は EventBridge が一次ソース。Standalone の購読は `LocalEventBusPublisher` 一本で、Change Stream は ReactiveCore Rules 専用 — 物理削除で `fullDocument` が取れない Change Stream を購読の一次ソースにすると tenant が `'unknown'` になり沈黙する (#2337)。また、デプロイメント行の登録・有効化はキャッシュ（最大 30 秒。DynamoDB 障害時は最大 5 分 30 秒）の反映後にワーカーへ届きます。

***

## サブスクリプションの仕組み

```text
1. Entity creation/update/delete (via API), published by EntityService through `IEventPublisher`
   — AWS: EventBridge → matcher Lambda
   — Standalone default DB: `LocalEventBusPublisher` → `emitEntityChangeForSubscription` (#2337)
   — Standalone deployment DB: `LocalEventBusPublisher` → `emitEntityChangeForDeploymentWorkers` → subscription workers (#1304)
   — or, for TTL-expired entities (`expiresAt`), claimed and published by the expiry sweeper (#1561)
   ↓
2. SubscriptionMatcher searches for subscriptions matching the conditions
   ↓
3. Notification message is sent to the SQS queue
   ↓
4. NotificationSender sends an HTTP/MQTT notification to the external endpoint
```

**レイテンシ**： API 経由の通常のエンティティ作成・更新・削除はほぼ即時です。TTL による有効期限切れの場合は、`EntityDeleted` 通知がこのパイプラインに入るまでに、有効期限スイーパーのポーリング間隔（`ENTITY_EXPIRY.SWEEP_INTERVAL_SECONDS`、[QUOTAS.md](../saas/quotas.md#ttl-失効-expiresat-expiry-sweeper1561) 参照）の最大約 1 分が加算されます。

### EntityDeleted トゥームストーンと `previousAttributes`

（#2439 / #2631 / #2671）

NGSI-LD の削除通知は、削除された属性を `urn:ngsi-ld:null` トゥームストーンとしてレンダリングします
（また、`attributeDeleted` トリガーを発火する場合もあります）。どちらも `EntityDeleted` イベントに対する
`EntityChangeEvent.changes.previousAttributes` が必要です。

| Source of `EntityDeleted`                                                                                                   | Supplies `previousAttributes`?                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API delete / purge via `EntityService` (`deleteEntity`, …) (#2337)                                                          | Yes — attributes read before delete                                                                                                                                                                                                                                                  |
| TTL expiry via `EntityExpiryService` ([#1561](https://github.com/geolonia/geonicdb/issues/1561))                            | Yes — claimed document before soft-delete                                                                                                                                                                                                                                            |
| MongoDB Change Stream pre-image (`changeStreamPreAndPostImages`, [#1411](https://github.com/geolonia/geonicdb/issues/1411)) | **Not used.** The CDC `ChangeStreamProcessorFunction` and pre-image enablement were removed in [#1560](https://github.com/geolonia/geonicdb/issues/1560); resurrecting them would double-publish. On standalone, Change Stream remains Rules-only (`CHANGE_STREAM` in `defaults.ts`) |

**[#2631](https://github.com/geolonia/geonicdb/issues/2631) の判断**： #1411 / change-stream の配線が無効な場合にトゥームストーンが静かに無効化されるという前提は、**現在の main では成立しません**。Context Broker起動時に検出できるランタイムフラグは存在せず、プリイメージの依存関係が欠如している場合のサブスクリプション作成時の 4xx もありません。TTL 削除の可観測性は #1561 スイーパーですでにフェイルラウドになっており、`publishFailures > 0` の場合は Lambda の呼び出しが失敗し、`ExpirySweeperErrorsAlarm` が発火します（[QUOTAS.md](../saas/quotas.md#ttl-失効-expiresat-expiry-sweeper1561) 参照）。

**可観測性フォローアップ（[#2671](https://github.com/geolonia/geonicdb/issues/2671)）**： `EntityDeleted` イベントが `previousAttributes` **なし**で届いた場合（パブリッシャーのバグ、または将来の発行箇所）、マッチャーおよびスタンドアロン通知機能は **warn** をログに記録するため、トゥームストーンや `attributeDeleted` が無音で空になることはありません。空オブジェクト `{}` （属性を持たないエンティティ）は有効であり、**warn は記録されません**。なお、単一エンティティの `safePublishEntityChangeEvent` は（スイーパーとは異なり）依然として `logger.error` のみでパブリッシュ失敗を握り潰します — #2671 でトラッキング中です。

***

## 通知メソッド

### HTTP Webhook

通知を標準の HTTP POST リクエストとして送信します。

**サブスクリプション作成の例：**

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{
    "description": "Room temperature monitoring",
    "subject": {
      "entities": [{ "idPattern": ".*", "type": "Room" }],
      "condition": {
        "attrs": ["temperature"],
        "expression": { "q": "temperature>25" }
      }
    },
    "notification": {
      "http": { "url": "https://webhook.example.com/notify" },
      "attrs": ["temperature", "pressure"]
    },
    "expires": "2030-12-31T23:59:59.000Z",
    "throttling": 5
  }'
```

**通知ペイロードの例：**

```json
{
  "subscriptionId": "sub123",
  "data": [
    {
      "id": "Room1",
      "type": "Room",
      "temperature": {
        "type": "Number",
        "value": 26.5,
        "metadata": {}
      },
      "pressure": {
        "type": "Number",
        "value": 1013.25,
        "metadata": {}
      }
    }
  ]
}
```

> 上記の例は **NGSIv2** のボディです。NGSI-LD サブスクリプションは、ETSI の `Notification`
> （`id` / `type: "Notification"` / `notification.format` で選択された表現における `data[]`）を配信します。詳細は
> [Notification Body Shape](#notification-body-shape-ngsi-ld-vs-ngsiv2-1765) を参照してください。

### httpCustom（カスタムテンプレート）

HTTP メソッド、ヘッダー、ペイロードのカスタマイズを可能にします。

**サブスクリプション作成の例：**

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{
    "description": "Custom notification template",
    "subject": {
      "entities": [{ "type": "Room" }],
      "condition": { "attrs": ["temperature"] }
    },
    "notification": {
      "httpCustom": {
        "url": "https://api.example.com/events",
        "method": "PUT",
        "headers": {
          "X-Api-Key": "secret-key",
          "Content-Type": "application/json"
        },
        "qs": {
          "entityId": "${id}",
          "temp": "${temperature}"
        },
        "payload": "{\"room\": \"${id}\", \"temp\": ${temperature}, \"timestamp\": \"${timestamp}\"}"
      }
    }
  }'
```

**マクロ置換：**

| Macro            | Substituted value                                              |
| ---------------- | -------------------------------------------------------------- |
| `${id}`          | Entity ID                                                      |
| `${type}`        | Entity type                                                    |
| `${temperature}` | Attribute value (extracts `.value` from normalized attributes) |

存在しない属性は文字列 `null` に置き換えられます。

#### httpCustom.json（型を保持するテンプレート）

`payload` は文字列テンプレートであるため、置換されたすべての値は文字列になります。**属性の型を保持**する必要がある場合（数値は数値のまま、真偽値は真偽値のまま）は、代わりに `httpCustom.json` を使用してください（FIWARE Orion との互換性）。`json` はオブジェクトまたは配列のテンプレートを受け付け、`payload` とは**相互排他**です。

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{
    "subject": { "entities": [{ "type": "Room" }] },
    "notification": {
      "httpCustom": {
        "url": "https://api.example.com/events",
        "json": {
          "room": "${id}",
          "temp": "${temperature}",
          "active": "${active}",
          "unit": "celsius"
        }
      }
    }
  }'
```

置換ルール：


* **単独マクロ値**（`"${temperature}"`）：属性値は元の JSON 型のまま展開されます（数値 → 数値、真偽値 → 真偽値、オブジェクト／配列 → オブジェクト／配列）。属性が存在しない場合は `null` になります。
  
* **部分マクロ値**（`"prefix-${id}"`）：常に文字列を生成します。
  
* **キーは置換されません** — キー内のマクロ（`"${id}": ...`）は `400` エラーで拒否されます。
  
* テンプレートは作成時に検証されます。シリアライズ後のサイズが `MAX_PAYLOAD_LENGTH` 以下、ネストの深さが `MAX_JSON_DEPTH` 以下である必要があり、違反した場合は `400` エラーで拒否されます。
  
* 通知はデフォルトで `Content-Type: application/json` で送信されます。これは `receiverInfo`（カスタムヘッダー）で上書きできます。

上記のサブスクリプションに対して配信されるボディの例（temperature = 25.5、active = true）：

```json
{ "room": "Room1", "temp": 25.5, "active": true, "unit": "celsius" }
```

### MQTT

MQTT ブローカーにメッセージをパブリッシュします。

**Context Broker宛先ポリシー (#3587):** Context Broker URL（NGSIv2 では `notification.mqtt.url` / `mqttCustom.url`、NGSI-LD では `notification.endpoint.uri`）は、HTTP 通知 URL と同じ SSRF ポリシーを通過します。`mqtt://` および `mqtts://` のみが受け付けられます。プライベート、ループバック、リンクローカル（`169.254.169.254` を含む）、CGNAT、または IPv6 ULA アドレス上のContext Brokerは、作成および更新時に `400` で拒否されます。10 進数または 16 進数で記述された IPv4（`mqtt://2852039166`）は、チェック前に正規化されます。配信時にContext Brokerのホスト名は **1 回**解決され、解決された IP がチェックされ、TCP 接続はその IP に対して行われます。そのため、DNS リバインディングによって内部アドレスにリダイレクトされることはありません。`mqtts` は TLS SNI として元のホスト名を保持するため、証明書は引き続きそのホスト名に対して検証されます。ブロックされたContext Brokerを指している保存済みサブスクリプションは、配信に失敗し、接続されません。

**サブスクリプション作成の例：**

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{
    "description": "MQTT notification",
    "subject": {
      "entities": [{ "type": "Sensor" }],
      "condition": { "attrs": ["value"] }
    },
    "notification": {
      "mqtt": {
        "url": "mqtt://broker.example.com:1883",
        "topic": "sensors/room/temperature",
        "qos": 1,
        "user": "username",
        "passwd": "password"
      },
      "attrs": ["value"]
    }
  }'
```

**MQTT 設定：**

| Field    | Description                               | Default |
| -------- | ----------------------------------------- | ------- |
| `url`    | MQTT broker URL (`mqtt://` or `mqtts://`) | -       |
| `topic`  | Topic to publish to                       | -       |
| `qos`    | QoS level (0, 1, 2)                       | 0       |
| `retain` | Message retain flag                       | false   |
| `user`   | Authentication username                   | -       |
| `passwd` | Authentication password                   | -       |

### Web Push (#3014)

VAPID を使用して、同じ NGSI 通知 JSON ボディをブラウザの Push Service（FCM / Mozilla / Apple など）に配信します。**GeonicDB 拡張機能** — FIWARE Orion または ETSI Endpoint の一部ではありません。

**フィールドマッピング（ブラウザ ↔ API）：**

| Browser `PushSubscription.toJSON()` | NGSIv2 `notification.webpush`         | NGSI-LD `notification.endpoint` |
| ----------------------------------- | ------------------------------------- | ------------------------------- |
| `endpoint`                          | `url`                                 | `uri`                           |
| `keys.p256dh`                       | `keys.p256dh`                         | `webpush.keys.p256dh`           |
| `keys.auth`                         | `keys.auth`                           | `webpush.keys.auth`             |
| —                                   | `ttl` / `urgency` / `topic` (RFC8030) | same under `webpush`            |

**例（NGSIv2）：**

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{
    "description": "Web Push notification",
    "subject": {
      "entities": [{ "type": "Sensor" }],
      "condition": { "attrs": ["value"] }
    },
    "notification": {
      "webpush": {
        "url": "https://fcm.googleapis.com/fcm/send/....",
        "keys": {
          "p256dh": "<87-char base64url>",
          "auth": "<22-char base64url>"
        },
        "ttl": 86400,
        "urgency": "normal"
      }
    }
  }'
```

**例（NGSI-LD — GeonicDB 拡張機能）：**

```json
{
  "type": "Subscription",
  "entities": [{ "type": "Sensor" }],
  "notification": {
    "endpoint": {
      "uri": "https://fcm.googleapis.com/fcm/send/....",
      "protocol": "webpush",
      "webpush": {
        "keys": { "p256dh": "...", "auth": "..." }
      }
    }
  }
}
```

**デプロイ時の VAPID キー**（デプロイメント全体のグローバル設定）：ENV.md を参照 —
`WEBPUSH_VAPID_PUBLIC_KEY` / `WEBPUSH_VAPID_PRIVATE_KEY` / `WEBPUSH_VAPID_SUBJECT`
（ステージング/本番：`geonicdb-<env>` JSON シークレット（`resolveWebPushVapidSecrets()` 経由、#3033）；
SAM プレーンパラメータはフォールバック）。
公開鍵の探索：`GET /.well-known/webpush-vapid-key` → `{ "publicKey": "..." }`
（未設定の場合は 503）。

**失敗時の処理（#3014 Q6）：**

* Push Service の `404` / `410` → 非一時的エラー；サブスクリプションドキュメントの `status` が `failed` になります
  （エンドポイントが消滅 / 購読解除済み）。
  
* `413` → 非一時的エラー；該当メッセージのみ破棄 — サブスクリプションは**削除しない**。
  
* `401` / `403` → 非一時的エラー；サブスクリプションを永続的な失敗状態に**マークしない**。
  
* その他の 4xx は `408` / `429` を除き非一時的エラーです。5xx およびネットワークエラーは HTTP と同様にリトライします。

**GET レスポンス：** `keys.auth` は `******` としてマスクされます（MQTT の `passwd` と同様）。`keys.p256dh` はそのまま返されます。NGSI-LD レスポンスは `endpoint.webpush` を公開しますが、`endpoint.protocol` は**公開しません**（`webpush` の存在により Web Push を判断してください）。`csourceSubscriptions` は `webpush` を `400` で拒否します。

#### アプリ実装フロー（#3060）

上記の API はワイヤーフォーマットのみをカバーしています。PWA/ブラウザクライアントは次のように組み合わせます：


1. アプリのオリジンに**Service Worker を登録**します：`await navigator.serviceWorker.register('/sw.js')`。
   
2. `PushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` を使用して **Push を購読**します。`applicationServerKey` は `GET /.well-known/webpush-vapid-key` から取得したデプロイメントの VAPID 公開鍵を `Uint8Array` に変換したものです（RFC 8291）。
   
3. **`PushSubscription.toJSON()` を変換**して、上記フィールドマッピングテーブルに従い `notification.webpush`（NGSIv2）または `endpoint.webpush`（NGSI-LD）に変換し、サブスクリプションを `POST` します。
   
4. **`sw.js` で `push` イベントを処理** — NGSI 通知ボディは `event.data.json()` として届きます；`self.registration.showNotification(...)` を呼び出して OS レベルの通知を表示します。

`@geolonia/geonicdb-sdk` は、`db.registerWebPushSubscription({ protocol, ... })`（#3092）としてアプリの全フローを実装しています — ブラウザの購読処理と冪等な GeonicDB の作成（localStorage バックエンド；VAPID ローテーションは `PATCH` 経由で更新）。デフォルトでは

localStorage のキーは `baseUrl` + `tenant` + `protocol` のみでスコープされ、ログインプリンシパル（`logout()` ではクリアされません）はスコープに含まれません。複数のユーザーが 1 つのプロファイルを共有する**共有ブラウザ / キオスク**環境では、後からの登録が以前のユーザーの `subscriptionId` を再利用し、新しい `subject` / `entities` を無視する可能性があります。SDK はプリンシパルを**自動的に分離しない**ため、呼び出し元はデフォルトのスコープを含む明示的な `storageKey` を渡す必要があります（例：`buildWebPushSubscriptionStorageKey(baseUrl, tenant, protocol)` に `:${userId}:${filterId}` を付加する）。これにより、共有ブラウザのユーザー*および*個別のフィルターが分離されます（#3097）。メールが利用できない場合（API キーセッション）は、`userId` にアプリ管理の安定した ID を使用してください。HTTP 507（`QuotaExceededError`）は、プランのサブスクリプション猶予上限を超えたことを意味します。未使用のサブスクリプションを削除するかプランを変更した後にのみ再試行してください。ブラウザの `unsubscribeWebPush()` だけでは GeonicDB ドキュメントは削除されません。低レベルの構成要素は `db.subscribeWebPush()` + `toNgsiv2WebPushNotification()` / `toNgsiLdWebPushEndpoint()` および `db.unsubscribeWebPush()` です。コードを含む完全なウォークスルーについては、SDK.md → Web Push 通知 を参照してください。

### NGSI-LD の `notification` はクローズド構造です（#2066）

上記の `http` / `httpCustom` / `mqtt` 通知スタイルおよびそのネストされたフィールド（`httpCustom.json`、MQTT の `qos` / `retain` / `user` / `passwd` など）は **NGSIv2 専用**です。NGSI-LD サブスクリプションは単一の `notification.endpoint` オブジェクト（`uri` / `accept` / `receiverInfo` / `notifierInfo` — [API\_NGSILD.md → Create Subscription](../api-reference/ngsild.md#create-subscription) を参照）を持ち、別の `mqtt` フィールドではなく `endpoint.uri` の `mqtt://` / `mqtts://` スキームで MQTT 配信を選択します。NGSI-LD MQTT ペイロードは、`endpoint.receiverInfo` に `MQTT-QoS` / `MQTT-Version`（大文字小文字を区別しない）以外のエントリが少なくとも 1 つ存在する場合を除き、トップレベルの Notification のままです。その場合、メッセージは第 7.2 条の `{"metadata","body"}` エンベロープになります（#3341）。これら 2 つのキーのみの場合は従来のペイロードが維持されます。NGSIv2 MQTT ペイロードは変更されません。**Web Push** は、同じ `endpoint` オブジェクト上の GeonicDB 拡張です（`webpush`；オプションの書き込み専用 `protocol: "webpush"`）。公開 GET レスポンスには `protocol` は含まれません。

\#2066 以降、`POST` / `PATCH /ngsi-ld/v1/subscriptions` は、**ETSI GS CIM 009 Table 5.2.14-1 で定義されていない `notification` のメンバー**を `400 BadRequestData` で拒否します。ただし、`endpoint` 上で明示的に宣言された GeonicDB 拡張（`webpush` / `protocol`、#3014）は例外です。NGSIv2 形式の `notification.httpCustom` / `notification.http` / `notification.mqtt` を NGSI-LD エンドポイントに送信すると、#2066 以前の動作（Zod のデフォルト（strip）バリデーションによって未知のキーが静かに除去され、リクエストが `201` / `204` で成功し、カスタム配信設定が跡形もなく削除されていた）とは異なり、即座に失敗するようになります。サブスクリプションの**トップレベル** JSON-LD 語彙拡張には影響しません。クローズドになるのは `notification` のみです。

`POST` / `PATCH /ngsi-ld/v1/csourceSubscriptions` も同様の動作をします。コンテキストソースサブスクリプションはまったく同じリクエストスキーマを再利用するため、クローズドな `notification` はそちらにも適用されます。

***

## 条件とフィルタリング

### NGSI-LD 通知トリガー

`notificationTrigger` を指定しない変更駆動型の NGSI-LD サブスクリプションは、`["attributeCreated", "attributeUpdated"]` を使用します。単一サブスクリプションおよびリスト応答では、トリガーが保存されていないサブスクリプションに対してこれらのデフォルト値が返されます。定期的なサブスクリプションは、API が返すトリガー配列に関わらず、`timeInterval` に従って配信を行います。

デフォルトのペアおよび明示的に設定された `attributeCreated` または `attributeUpdated` は、同じ属性レベルのマッチングを使用します。監視対象の属性を持つエンティティの作成は `attributeCreated` として扱われます。システムタイムスタンプのみを変更する書き込みを含め、同一の内容で属性を上書きした場合は `attributeUpdated` として扱われません。これは [ETSI TS 104 175 §10.5.7](https://www.etsi.org/deliver/etsi_ts/104100_104199/104175/01.01.01_60/ts_104175v010101p.pdf) の変更定義に従っています。

アップグレードの前に、削除イベント、型のみに影響するエンティティの変更、または属性を持たないエンティティの作成に依存する既存のサブスクリプションにパッチを適用してください。デフォルトのペアと必要なトリガーを含めてください。たとえば、このボディは属性の作成および更新通知を維持しつつ、エンティティ削除通知を追加します。`Content-Type: application/json` と、サブスクリプションで使用したものと同じテナントおよび JSON-LD コンテキストヘッダーを付けて、`PATCH /ngsi-ld/v1/subscriptions/{subscriptionId}` に送信してください。

```json
{
  "notificationTrigger": ["attributeCreated", "attributeUpdated", "entityDeleted"]
}
```

属性の削除には `attributeDeleted` を、属性を持たないエンティティの作成には `entityCreated` を追加してください。型のみの更新には `entityUpdated` を追加してください。明示的なトリガー配列は、以前の配列を置き換えます。コンパクト IRI を監視するレガシーサブスクリプションについては、`watchedAttributes` を展開済みの URI と元の `@context` で PATCH し、正規名が保存されるようにしてください。

NGSI-LD エンティティ ID を繰り返すバッチアップサートは、書き込みが成功するたびに個別の通知を生成することがあります。受信側では各通知を個別に処理してください。フィルター述語およびペイロードは、対応する書き込みのコミット済み状態を使用します。既存のスロットリングおよびエンティティ生成ガードが適用されます。イベントがパブリッシャーの予算を超える場合、Context Brokerは現在のスナップショットを保持し、まず以前の値を変更済みのインスタンスに絞り込みます。それでも以前の値が予算を超える場合は、それらを含まずにレンダリングできるサブスクリプションのみに配信が制限されます。現在のスナップショットが予算を超える場合、Context Brokerはその発生をドロップし、オーバーサイズイベントとして記録します。

配信はプライマリ上の物理 MongoDB ドキュメントをチェックし、サブスクリプション作成者がキャプチャされた状態と現在の行の両方を読み取れることを要件とします。以前の値または削除トゥームストーンの配信には、以前のスナップショットへの読み取りアクセスも必要です。削除済み、期限切れ、または置き換えられた物理ドキュメントは、キューに入った発生から通知を生成できません。Lambda は失敗したドキュメントルックアップを既存のキューを通じてリトライします。スタンドアロンは最大 3 回までルックアップをリトライし、ルックアップが利用不能のままであればドロップされた発生として記録します。

1 秒の共有デッドラインは、キュー待機やキールックアップを含む繰り返しのバッチ暗号処理全体をカバーします。Context Brokerはそのデッドライン内で、コミット済みスナップショットに対する一時的な失敗を最大 3 回リトライできます。欠落したスナップショットをログに記録し、コミット済みの書き込み結果を保持します。

ローカルバッチアップサートで繰り返される ID には、`tenant`、`servicePath`、および `entityId` に対する準備済みの MongoDB ユニークインデックス `idx_entity_unique_v3` が必要です。アップグレードの前に、重複する論理 ID を解消し、完全なユニークインデックスを構築し、Context Brokerロールがエンティティコレクションに対して `listIndexes` を実行できることを確認してください。インデックスが利用できない場合、バッチは 207 レスポンス内の影響を受けた項目に対して `ServiceUnavailable` を報告し、確認済みの成功があればそれを含めます。

古いサブスクリプション専用の発生フォーマットをすでに出力している環境からアップグレードする場合は、古いプロデューサーを一時停止し、切り替える前に古いコンシューマーで保留中の発生イベントをドレインしてください。新しいコンシューマーは、すべての発生にドキュメント ID フィールドが含まれていることを要求します。

### エンティティ仕様

**特定の ID：**

```json
{
  "subject": {
    "entities": [
      { "id": "Room1", "type": "Room" }
    ]
  }
}
```

**ID パターン（正規表現）：**

```json
{
  "subject": {
    "entities": [
      { "idPattern": "Room.*", "type": "Room" }
    ]
  }
}
```

**全エンティティ：**

```json
{
  "subject": {
    "entities": [
      { "idPattern": ".*" }
    ]
  }
}
```

> **パターンの制限。** `idPattern` および `typePattern` は、通知パス上のエンティティ ID と型に対して評価されます。そのため、壊滅的なバックトラッキングを引き起こしやすいパターンは、サブスクリプション作成時に `400 BadRequest` で拒否されます。これには、ネストされた量指定子（`(a+)+`）および**量指定されたグループ内の選択肢**（`^(a|aa)+$`、`^((a|aa))+$`）が含まれます。完全なルールセットについては、「Regex Pattern Validation (ReDoS)」を参照してください。文字クラスおよび量指定なしのグループは影響を受けません。`^urn:ngsi-ld:(Room|Vehicle):[0-9]+$` や `Room[0-9]+` は受け入れられます。

**型パターン（正規表現）：**

```json
{
  "subject": {
    "entities": [
      { "idPattern": ".*", "typePattern": "Sensor.*" }
    ]
  }
}
```

`typePattern` は両方の API で受け入れられます。**NGSI-LD サブスクリプションでは、`type` と `typePattern` は
相互に排他的ではありません**。`EntitySelectorSchema` は*少なくとも 1 つ*のセレクタを要求し、両方が指定された場合、マッチャーは `type` の完全一致と `typePattern` の正規表現を **AND** で評価します。両方とも `GET` で保持されるため（#2067）、取得したサブスクリプションはフィルタを緩めることなく再送信できます。AND セマンティクスは確定した設計です（#2105）。NGSIv2 では仕様で規定された排他性（「両方を同時に使用することはできない」 — 両方を指定すると `400 BadRequest` が返される）が維持されますが、NGSI-LD では `typePattern` が GeonicDB 拡張であるため、両方を AND フィルタとして受け入れます。コンテキストソースサブスクリプション（`/csourceSubscriptions`）は同じセレクタを共有し、同じルールを適用します（#2105）。`typePattern` は登録されたエンティティ型に対して AND で評価され、`typePattern` のみのセレクタも受け入れられ、`typePattern` は `idPattern` と同じ作成時の ReDoS 検証を受けます。登録された型は FQN として保存されるため（#1800）、パターンは保存された FQN と、サブスクリプションのマッチングボキャブラリー（書き込み時の `@context`（`contextRef`。サブスクリプションが属性名（#1900）**または `entities[].typePattern` セレクタ**（#2117）を保存するときに記録される）、またはそれ以外の場合はコアコンテキスト）で短縮されたタームの両方に対して照合されます。#2117 より前は、エンティティのみの csource サブスクリプションは `contextRef` を記録しなかったため、カスタムボキャブラリーに対して書かれた短縮名の `typePattern` は一致できませんでした（回避策はサブスクリプションに属性名を与えることでした）。常に `matchJsonldContext` を保存する通常のサブスクリプション（#1680）との非対称性は解消されました。`entities` のみを変更する `PATCH` は、属性名を保存するサブスクリプションの `contextRef` を上書きしません。その値はレスポンスでこれらの逐語的な名前を短縮する方法を制御するためです。通知の `@context`（`jsonldContext`）はマッチングには使用されず（#2040）、このパス上のコンテキスト解決はリモートドキュメントを取得せず（#1680）、`type` を宣言しない登録エンティティ仕様は `typePattern` によって絞り込まれません（パターン対パターンの `idPattern` のケースと同じ失敗方向）。NGSIv2 ではこれは仕様の一部です。NGSI-LD サブスクリプション（`entities[].typePattern`）では **GeonicDB 拡張**です — ETSI の `EntitySelector` には `typePattern` がありません。`type` とは異なり、`typePattern` は `@context` によりタームとして展開**されません**（#1657）。型が正規 FQN 形式（`@context` によって絶対 IRI にマッピングされたターム）で保存されている NGSI-LD エンティティの場合、パターンは保存された FQN と、サブスクリプション自身の `@context`（この目的のために作成・更新時に保存される（#1680））で短縮されたタームの**両方**に対して照合されます。したがって、短縮名（例：`Sensor.*`）に対して書かれたパターンは、マッピングコンテキストを通じて作成されたエンティティとの照合を維持します。

> **NGSI-LD の `GET` は各エンティティセレクタを保存された形式で返します（#2067）。** 以前は、`typePattern` がレスポンスで `type` に折りたたまれており、型制約が全くないセレクタは `type: "*"` という作成された値でレンダリングされていました。どちらもラウンドトリップを歪めていました。取得したサブスクリプションボディを新しい `POST` として再送信すると、`^Sensor` のようなパターンがリテラルの型名 `^Sensor` に変換されてしまっていました。現在の `GET` は実際に保存されたセレクタ（`id` / `idPattern` / `type` / `typePattern`）を返し、型セレクタが指定されていない場合は `type` を完全に省略します。

### 条件式（q パラメータ）

**比較演算子：**

| Operator | Description              | Example            |
| -------- | ------------------------ | ------------------ |
| `>`      | Greater than             | `temperature>25`   |
| `<`      | Less than                | `temperature<10`   |
| `>=`     | Greater than or equal to | `temperature>=20`  |
| `<=`     | Less than or equal to    | `temperature<=30`  |
| `==`     | Equal to                 | `status==active`   |
| `!=`     | Not equal to             | `status!=inactive` |

**論理演算子：**

| Operator | Description | Example                      |
| -------- | ----------- | ---------------------------- |
| `;`      | AND         | `temperature>20;humidity<80` |
| `,`      | OR          | `type==Room,type==Building`  |

**例：**

```json
{
  "subject": {
    "condition": {
      "attrs": ["temperature"],
      "expression": {
        "q": "temperature>25;temperature<40"
      }
    }
  }
}
```

### ジオフィルタリング (geoQ)

NGSI-LD サブスクリプションは `geoQ` も受け付けます。これは **`GET /ngsi-ld/v1/entities` と同じジオエンジン**（`georel` / `geometry` / `coordinates`、省略可能な `geoproperty` はデフォルトで `location`）を使って評価されます。

```json
{
  "type": "Subscription",
  "entities": [{ "type": "Incident" }],
  "geoQ": {
    "georel": "near;maxDistance==1000",
    "geometry": "Point",
    "coordinates": [139.6503, 35.6762]
  },
  "notification": {
    "endpoint": { "uri": "https://example.com/hook" }
  }
}
```

`coordinates` には文字列（`"139.6503,35.6762"`）または GeoJSON 形式の配列を指定できます。仕様が `LineString` / `Polygon` に使用するネスト形式（`[[[138,34],[141,34],[141,37],[138,34]]]`）も含みます。`geoQ.geometry` は GeoJSON の 6 種類すべてのジオメトリタイプ（`Point`、`MultiPoint`、`LineString`、`MultiLineString`、`Polygon`、`MultiPolygon`）をサポートしています（#1696）。`Multi*` バリアントはネストされた GeoJSON 座標をそのまま保持し、`GET` でも同じネスト配列形式で返却されるため、取得した `geoQ` は変更なく `PATCH` で書き戻せます。`Polygon` のリングは閉じている必要があります。つまり、すべての要素において最初と最後の位置が等しく（3 要素の `[lng, lat, alt]` 形式を使用する場合は高度も含む）（#1644）、穴を持つポリゴン（リングが 2 つ以上）は `400` で拒否されます。

NGSIv2 サブスクリプションは NGSIv2 の軸順序（`coords` は `lat,lng`）を維持します。これは `GET /v2/entities?coords=` の正規化と同じ方法で処理されるため、サブスクリプションと同等の検索結果が一致します。軸順序はサブスクリプションの**作成元** API によって決定され、サブスクリプション作成時に記録されます。このフィールドが存在する前に作成されたサブスクリプションは、推測されるのではなく、`geoQ` 述語がスキップされ（ジオフィルタリングなしで通知されます）。

サブスクリプションの更新では、送信したメンバーのみが置き換えられます。`q` を含む `PATCH` は保存済みの `geoQ` をそのまま保持し、逆も同様です。`geoQ` はオブジェクト全体として置き換えられるため、`geoproperty` を省略すると継承されるのではなくクリアされます。`q: ""` を送信すると属性フィルターが削除されます。

**同時更新（#1593）**：部分更新ではマージの前に保存済みの subject/notification を読み取る必要があるため、`PATCH` は**楽観的同時実行制御**を使用します。書き込みは読み取った `modifiedAt` の値によってガードされ、競合に負けた書き込み側は再読み取りして再試行します。`SUBSCRIPTION.MAX_UPDATE_RETRIES` 回の試行後もまだ確定できない場合（同一サブスクリプションへの持続的な同時書き込み）、リクエストは **`409 Conflict`** で失敗し、クライアントは再試行する必要があります。このガードがなければ、同時に行われた 2 つの `PATCH` がどちらも `2xx` を返し、後の書き込みが前の書き込みをサイレントに破棄していました。配信統計は 2 フェーズで書き込まれるため、このガードの**対象外**であることに注意してください。`notification.timesSent` と `notification.lastNotification` は送信直前に記録されます（ETSI GS CIM 009 条項 5.8.6）。`notification.status` / `lastSuccess` / `lastFailure` / `timesFailed` はエンドポイントの応答後に書き込まれます。これらは結果整合性です。送信前の書き込みが失敗しても通知は送信され、カウンターが 1 だけ少なくなります。また、どちらかの書き込みと同タイミングで `PATCH` が来た場合、1 インクリメントを失う可能性があります。

### q / geoQ / scopeQ が通知をフィルタリングする仕組み

`q`、`geoQ`、および（NGSI-LD のみ）`scopeQ` は、どのサブスクリプションが存在するかだけでなく、**どのエンティティの変更が通知をトリガーするか**を制限します。`q: "severity>100"`、`geoQ` ポリゴン、または `scopeQ: "/Madrid/#"` を持つサブスクリプションは、その述語を満たすエンティティへの変更に対してのみ通知されます。

セマンティクスと現在の制限：

| Aspect                          | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Evaluation                      | The changed entity is re-evaluated against the same MongoDB predicate builder used by `GET /ngsi-ld/v1/entities`, so the **predicate semantics** (operators, geo handling, scope rules) are identical to search. Results can still differ from a concurrent search because the predicate is evaluated against current state while the notification payload comes from the event — see **Ordering** / **Timing** below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Invalid `q` / `geoQ` / `scopeQ` | **NGSI-LD only**: rejected at create/update time with `400` (`georel` enum, coordinate bounds, `georel`+`geometry`+`coordinates` must be given together; `scopeQ` runs through the same `parseScopeQuery` used at evaluation time). NGSIv2 subscriptions are not strictly validated, because the predicate builder does not yet implement NGSIv2's `lat,lon` `coords` order or its `attr:value` `q` form (`scopeQ` does not exist in NGSIv2). Subscriptions whose expression cannot be parsed at evaluation time are notified **without** filtering, and the failure is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Delete events                   | `EntityDeleted` is **not** filtered by `q` / `geoQ`. The entity no longer exists, so the predicate cannot be evaluated; suppressing the event would silently hide deletions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `noLongerMatching`              | Not implemented as a distinct transition — a subscription is notified while its predicate matches, and stops being notified when it does not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Ordering                        | Entity-change consumers (subscription matcher, ReactiveCore rules, WebSocket broadcast) drop **stale** events whose `(createdAt, version)` is older than the entity's current DB generation (#3827). This prevents an out-of-order older snapshot from being delivered last. **Intermediate values may be omitted** when events race; the current state is carried by a later event. Use the Temporal API for audit/history. Separately, because the subscription predicate is evaluated against current state while the payload comes from the event, rapid consecutive updates can still deliver a payload that no longer satisfies the filter, or (in the reverse order) suppress the change that did match. Orion-LD, which evaluates in-line, does not have that predicate/payload gap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Duplicates                      | Notifications are at-least-once. On a transient failure the event is redelivered; SQS FIFO de-duplication absorbs re-sends inside a 5-minute window, so a redelivery later than that can duplicate an already-sent notification. On the **entity-change** path (which uses `claimNotificationSlot`), matcher fanout processes deliverable subscriptions in chunks (`MATCHER_FANOUT_CHUNK_SIZE`); a partial `SendMessageBatch` failure within a chunk releases and reclaims **only the failed subscriptions** — successful entries (including those in earlier chunks) keep their window and are not re-sent on that retry (#3678 / #3173 C1 / #3928). Semantics are unchanged from the pre-chunk path. Rule-triggered notifications do not claim; a partial batch failure rethrows after the send attempt and EventBridge may redeliver the whole event, with SQS FIFO deduplication absorbing duplicates inside the window. On the **Lambda notification-sender** path (#3925 / #3947), **1 invocation = 1 notification** (`BatchSize: 1`); the same subscription is serialized by FIFO group. Records that share a FIFO `MessageGroupId` are still processed sequentially within the group; after a failure or deadline deferral, remaining unprocessed records in the same group are returned in `batchItemFailures` (groups are concurrent up to `NOTIFICATION.MAX_CONCURRENT`). A 30s HTTP timeout failure is not retried in-process when remaining time is insufficient — SQS redelivery (Visibility 120s) is the retry, and 3 receives go to DLQ; fast transient failures still get up to 4 in-process attempts. Successful records in other groups are not re-sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Timing                          | The predicate is evaluated against the entity's state at evaluation time. A change applied between publication and evaluation can flip the decision. If the entity is gone (deleted / TTL-expired / soft-deleted) by then, the predicate is treated as **not evaluable** and the notification is sent rather than silently dropped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Encrypted tenants               | Encrypted entities store their attributes in an opaque envelope, so a `q` predicate (and a `geoQ` on a non-`location` GeoProperty) cannot be evaluated. Such subscriptions are notified **without** filtering, and this is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `!=` and `!attr`                | Evaluated exactly as `GET /entities` does, where a missing attribute satisfies `!=`. Orion-LD treats comparisons against a missing attribute as false, so results can differ for these operators                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Rule-triggered notifications    | ReactiveCore rules always name their target subscriptions explicitly (`subscriptionIds`), and on that path `q` / `geoQ` are **not** applied — the rule's own condition (CEL) decides which entities fire                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cost bound                      | Evaluations are de-duplicated per unique expression per event and capped (`SUBSCRIPTION.MAX_EXPRESSION_EVALUATIONS_PER_EVENT`); at most `SUBSCRIPTION.MAX_CONCURRENT_EXPRESSION_EVALUATIONS` run concurrently. Beyond the cap, subscriptions are notified without filtering and the truncation is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| servicePath                     | A subscription is matched only against entity changes in the **same** servicePath (exact match), on both the AWS and standalone paths (#1587)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Creation boundary               | A change that **occurred before the subscription was created** is never notified, even when its asynchronous matching happens to run after the subscription exists (#2068). ETSI GS CIM 009 clause 5.8.6 sends notifications only while the subscription is `active`, and a subscription that did not exist at change time was not active. The guard compares the change's occurrence time with the subscription's `createdAt` and is enforced in `matchesSubscription`, the single chokepoint shared by the AWS and standalone paths. Fail-open: a legacy subscription without `createdAt`, an event without a timestamp, or an exact tie is still notified. On standalone, subscription events take the occurrence time from `EntityService`'s publisher payload (#2337). Change Stream `wallTime` remains the timestamp source only for rules. Rule-triggered notifications (explicit `subscriptionIds`) are not subject to this boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| throttling / cooldown           | `throttling` (FIWARE, min seconds) and `cooldown` (GeonicDB extension) are both enforced on the entity-change notification path (#1589). Enforcement is an **atomic claim**: at match time (after `q`/`geoQ`) the broker does one `findOneAndUpdate` that both checks the window and stamps the window clock, so only the winning event of a burst is delivered — the check and the record cannot race. **Windowless subscriptions** (neither `throttling` nor `cooldown`, or a non-positive value) claim with a primary read only — no write — so deletion races are still detected without amplifying subscription updates (#3928). If you PATCH `throttling`/`cooldown` onto a previously windowless subscription, the window starts from the first delivery after that PATCH (at most one extra notification right after the change). **The window clock is a dedicated server-only field** (`lastThrottledAt` for throttling, `lastTriggered` for cooldown), intentionally separate from the FIWARE display field `notification.lastNotification`: this keeps delivery retries from refreshing the window, and prevents a client-supplied `lastNotification` from poisoning the guard. `notification.lastNotification` remains the spec-visible "last notification timestamp" and, together with `timesSent`, is stamped immediately before the send by `recordNotificationAttempt` (ETSI GS CIM 009 clause 5.8.6 places those steps before the response is classified; the stamp advances even for rule-triggered notifications, which are not claimed/throttled). If that write fails the send still proceeds and the counter is short by one. The outcome recorder then writes `notification.status` / `lastSuccess` / `lastFailure` / `timesFailed` after the response. Neither write touches the window clock, so a successful delivery and its retries do not refresh the window (the AWS and standalone paths behave identically). The clock is stamped at claim time (just before delivery); if delivery then **fails** the window is **released** (the clock is cleared) so a retry or the next event can re-claim — a send failure does not burn the window (AWS path retries the event; standalone reopens for the next event). The residual lossy case is a process crash between claim and release; monitor delivery health via `notification.status` / `lastFailure`. Both are a **single per-subscription budget**: rule-triggered notifications go through the explicit-`subscriptionIds` path and are not claimed/throttled |

### スコープフィルタリング（scopeQ）とラウンドトリップ専用フィールド（temporalQ / lang）

`scopeQ`（NGSI-LD のみ）は保存され、`GET` で返され、**通知フィルターとして評価されます**。これは `q` / `geoQ` と同様の方法で、`GET /ngsi-ld/v1/entities?scopeQ=` と同じ `parseScopeQuery` 述語ビルダーを使用します。`scopeQ: "/Madrid/#"` を持つサブスクリプションは、`scope` が一致するエンティティへの変更に対してのみ通知されます。作成・更新時に `q` / `geoQ` と同様に検証され（不正な `scopeQ` は `400` で拒否されます）、上記の表で説明したコスト制限 / 重複排除 / フェイルオープンの動作に同様に参加します（`q` / `geoQ` と同じ式ごとのキャッシュキーに組み込まれます）。

`temporalQ` と `lang` は受け付けられ、永続化され、`GET` で返されますが、通知マッチングには**適用されません**（#1588）。これは意図的な設計であり、後で解消すべきギャップではありません。


* `temporalQ` は**履歴を取得する**ための時間範囲（`timerel` / `timeAt` / `endTimeAt`）を表します。単一の変更通知イベントには比較対象となる「時間範囲」が存在しないため、イベントごとの述語としては意味を持ちません。
  
* `lang` はエンティティ返却時にどの `LanguageProperty` 値を選択するかを示すレンダリングヒントであり、変更が満たすかどうかの条件ではありません。

### 通知属性フィルタリング

**特定の属性のみを通知する：**

```json
{
  "notification": {
    "attrs": ["temperature", "humidity"]
  }
}
```

**特定の属性を除外する：**

```json
{
  "notification": {
    "exceptAttrs": ["metadata", "internalId"]
  }
}
```

**変更された属性のみを通知する：**

```json
{
  "notification": {
    "onlyChangedAttrs": true
  }
}
```

**統合 NGSI-LD プロジェクション（`pick` / `omit`）：**

ETSI GS CIM 009（条項 4.21）に従い、`notification.pick` は含める属性を選択し、
`notification.omit` は除外する属性を選択します。これらは、レガシーの `attributes`（包含）/ `exceptAttrs`（除外）セレクターとまったく同様に通知ペイロードに適用されます：

```json
{
  "notification": {
    "pick": ["temperature", "humidity"]
  }
}
```

```json
{
  "notification": {
    "omit": ["metadata", "internalId"]
  }
}
```

**レスポンスのシリアライズ（非対称性に注意）：** `GET` / `List` レスポンスは、作成時にどのエイリアスが使用されたかに関わらず、常に ETSI の正規フィールド名でストアされたプロジェクションをシリアライズします：


* **包含**プロジェクションは `notification.attributes` として返される（`pick` ではない）；
  
* **除外**プロジェクションは `notification.omit` として返される（`exceptAttrs` ではない）。

つまり、`pick` を使用してサブスクリプションを作成したクライアントは、レスポンスの `notification.attributes` の下で選択内容を確認でき、`exceptAttrs` を使用したクライアントは `notification.omit` の下で確認できます。どちらのレスポンスフィールド名も受信時に受け付けられ（同じ内部の包含 / 除外プロジェクションにマッピングされる）、`GET` → 編集 → `PATCH` のラウンドトリップでプロジェクションが保持されます。

**`PATCH` でのプロジェクションのクリア（JSON Merge Patch、#1635）：**

サブスクリプションの更新は JSON Merge Patch（RFC 7396 / ETSI GS CIM 009 条項 5.8.2）に従います。通知プロジェクションセレクター（`pick` / `omit` / `attributes` / `attrs` / `exceptAttrs`）については、3 つの状態があります：

| PATCH input                                 | Effect                                                                             |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| selector **omitted**                        | keep the existing projection (endpoint/format-only updates never widen delivery)   |
| selector = **array**                        | replace the projection (include ↔ exclude switch allowed)                          |
| selector = **`null`** (e.g. `"pick": null`) | **clear** the projection — the subscription goes back to delivering all attributes |

```json
PATCH /ngsi-ld/v1/subscriptions/{id}
{
  "notification": {
    "pick": null,
    "endpoint": { "uri": "http://receiver.example.com/notify" }
  }
}
```

`null` は*クリア*シグナルであるため、包含 / 除外の排他チェックから免除されます。つまり、`pick: null` を `omit` の値と一緒に送信することで、同一リクエスト内で包含プロジェクションをクリアしながら除外プロジェクションを設定できます。空配列 `[]` はクリア手段では**ありません**（すべてのセレクターには空でない配列が必要です）— クリアには `null` を使用してください。これがなければ、一度設定したプロジェクションはサブスクリプションを削除して再作成しなければ削除できません。

### Subscription @context を使った通知 `type` のレンダリング（NGSI-LD、#1687）

NGSI-LD サブスクリプションでは、通知 `data[]` 内の各エンティティの `type` は、ETSI GS CIM 009 §5.5.7 の「出力時にコンパクト化すること」ルールに従い、**サブスクリプション自身の `@context`**（作成／更新時に保存されたもの）を使ってレンダリングされます。正規の FQN 形式（term 定義によってマッピングされた絶対 IRI。#1657 参照）で保存された type は、配信前に**短い term へコンパクト化**されます。これはエンティティ変更通知およびルールトリガー通知の両方に適用されます。配信時にサブスクリプションの `@context` を解決できない場合は、フォールバックとして FQN が送信されます。ベア（コア `@vocab`）の type は従来どおり変更なしで配信されます。

> **⚠️ 破壊的変更（受信側、#1687）**：絶対 IRI にマッピングされた type については、従来の通知では `data[].type` に FQN が含まれていましたが、現在はコンパクト化された短い term が含まれます。FQN で分岐している受信クライアント（例：geonicdb-cli / geonicdb-pulse）は見直しが必要です — #1725 で追跡中。WebSocket イベントストリーミングパスは現時点では**コンパクト化されておらず**、保存された（FQN）形式のまま配信されます。

### 複数 type の `data[].type`

（NGSI-LD、#2477）

エンティティが複数の Entity Types を持つ場合（clause 4.16 / Table 5.2.4）、通知ペイロードの `data[].type` は `GET /ngsi-ld/v1/entities/{id}` と同じルールに従い、**文字列の JSON 配列**としてレンダリングされます。type が 1 つの場合は、1 要素の配列ではなく文字列のままです。

> **⚠️ 破壊的変更（受信側、#2477）**：`data[].type` が常に文字列であると仮定しているクライアントは、複数 type のエンティティで動作が壊れます。`type` は `string | string[]` として扱ってください（WebSocket イベントの `entityType` も同様です — [EVENT\_STREAMING.md](./subscriptions.md) を参照）。

### 通知の `jsonldContext` (NGSI-LD、#1847 / #1801)

NGSI-LD Subscription には、通知用のトップレベル `jsonldContext` を指定できます。これは
**dereferenceable URI 文字列** (ETSI Table 5.2.12-1: `String | Dereferenceable URI | 0..1`)
で、通知送出時に使う `@context` を明示的に上書きするためのフィールドです。


* `jsonldContext` 未指定時は、購読自体の `@context` で初期化されます (clause 5.8.1.4)
  
* 指定値が不正な URI の場合は `400 BadRequestData`
  
* URI が取得不能な場合は `504 LdContextNotAvailable`
  
* レスポンス (`GET /ngsi-ld/v1/subscriptions*`) では、`jsonldContext` が**文字列のときのみ**返ります
  
* **リクエストの `@context` が 2 要素以上の配列またはインライン object の場合は、それを `ImplicitlyCreated` の
  `@context` として自ホストに払い出し、その serve URL (`<base>/ngsi-ld/v1/jsonldContexts/<localId>`)
  で初期化します (#2250)**。clause 5.13.1 が定める動作そのもので — "when a client creates a
  subscription using an `@context` that is an array, and the broker has to notify with
  Content-Type `application/json`, then the broker needs this `@context` array to be hosted at a
  URL" — Table 5.2.12-1 の型 (Dereferenceable URI) を満たすための手段です。**URI 1 個だけの配列は
  既に dereferenceable なので払い出さず、その URL へ畳みます (#2344)**。**照合用の語彙
  (`matchJsonldContext`) は生の値のまま**保たれ、型セレクタの照合は変わりません。
  \#2250 以前は配列またはインライン object をそのまま保存していたため、URI として表現できず
  レスポンスから `jsonldContext` が**丸ごと省略**されていました (0..1 optional)。
  それ以前に作られた購読 (配列を保持したままの legacy doc) は、いまも応答では省略されます
  
* **`PATCH` で適用した `@context` も既定値になります (#2029 / #2040)**。clause 5.8.1.4 は
  "If not present, the `jsonldContext` field **shall be initialized** with the `@context`
  applicable for the Subscription" と定めており、**保存フィールドへの初期化**です。したがって
  `PATCH /ngsi-ld/v1/subscriptions/{id}` にリクエスト `@context` が付いていて `jsonldContext` が
  まだ未設定なら、**body の内容に依らず** (`entities` / `watchedAttributes` / `q` / `description`
  いずれの PATCH でも) その値で初期化されます。#2040 以前は `entities` を含む PATCH の場合だけ
  照合用フィールド経由で効いており、`watchedAttributes` だけの PATCH では通知が core / FQN の
  まま残っていました
  
* **初期化は一度だけです (init-once)**。既に設定済みの `jsonldContext` は、明示指定した値でも
  初期化された値でも、後続の PATCH で上書きされません — clause 5.8.1.4 前段が
  "shall be the one **specified in** the `jsonldContext` field" と明示値の優先を定めており、
  後段の "If not present, …" は明示値を破壊する根拠にならないためです。語彙を切り替えるときは
  `jsonldContext` を明示的に PATCH してください
  
* **core のみを宣言した PATCH (および `application/json` の PATCH) は語彙を変えません**。
  core のみの `@context` は「ユーザー用語を運ばない」ため保存対象になりません (#1620)。
  ここで保存値を消す実装にすると「説明だけ直す PATCH で通知語彙が core に戻る」という silent な
  副作用になります
  
* 初期化された値は **`GET /ngsi-ld/v1/subscriptions/{id}` で返ります (#2041)**。clause 5.8.3.5 は
  clause 5.2.12 のとおり購読を返すよう定めており、初期化済みのフィールドはその一部です。
  これにより「通知は独自語彙で来るのに、購読を読んでも通知語彙が判らない」という非対称が解消します
  (文字列のときのみ返る規則は上記のとおり)
  
* 規則は 2 箇所に集約されています: 書き込み側 (初期化) が `resolveJsonldContextInit`、
  読み取り側 (既定値の解決) が `resolveNotificationJsonldContext` — どちらも
  `src/core/subscriptions/notification-context.ts`。**封筒の `@context`・型名の compaction・
  属性名の compaction がすべて同じ値**を使います
  
* **通知語彙の初期化は照合語彙 (`matchJsonldContext`) を書き換えません。** 照合語彙が更新されるのは
  `entities` を含む PATCH の場合だけです (#1801 の既存挙動)。通知語彙を初期化する際、
  照合語彙が未設定なら core で固定します。照合語彙は `typePattern` の照合候補
  (保存 FQN + その語彙での短縮名) を決めるため、ここに通知語彙が漏れると**過剰マッチ**に
  なります (#1801 が分離した目的)
  
* **`@context` のみを送る `PATCH` は従来どおり `400 BadRequestData` です。** 通知語彙の初期化は
  「更新可能なメンバ」ではないため、更新メンバが 1 つも無い body は初期化も行わずに拒否されます
  
* **本修正以前に `entities` を含む PATCH で語彙を切り替えた既存購読**は、通知は引き続きその語彙
  ですが (読み取り側フォールバック)、`GET` では `jsonldContext` が省略されたままです。次に
  独自語彙付きの PATCH を受けた時点で初期化されます (能動的なマイグレーションは行いません)
  
* **`csourceSubscriptions` でも同じフィールドが使えます (#2025)**。
  `POST` / `PATCH /ngsi-ld/v1/csourceSubscriptions` は `jsonldContext` を保存し、`GET` で返し、
  `ContextSourceNotification` の封筒に適用します。未指定なら購読作成・更新時の `@context` が
  既定になります (通常購読と同じ写像)

### 通知ボディの形状（NGSI-LD vs NGSIv2、#1765）

通知ボディは、イベントのプロトコルではなく、**サブスクリプション**のプロトコルに基づいて構築されます。

**NGSI-LD サブスクリプション**は、ETSI `Notification`（GS CIM 009 条項 5.2.13）を配信します。その必須メンバーは `id`（URI — GeonicDB は配信ごとに `urn:ngsi-ld:Notification:<uuid>` を生成します）、`type`（`"Notification"`）、`subscriptionId`、`notifiedAt`、および `data` です。`data[]` 内の各エンティティは、`notification.format` で選択された NGSI-LD 表現（デフォルトは `normalized`、条項 5.2.14 に基づく）でレンダリングされます：

| `notification.format`  | `data[]` attribute shape                                                                                                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normalized` (default) | `{"temperature": {"type": "Property", "value": 32.5}}` — attribute `type` is `Property` / `Relationship` (with `object`) / `GeoProperty` / `LanguageProperty` …                                                                                                                                                                             |
| `concise`              | `{"temperature": 32.5}`, or `{"value": 32.5, "<subAttr>": …}` when sub-attributes are present (sub-attribute rendering itself is still normalized — see the known gaps below)                                                                                                                                                               |
| `keyValues`            | `{"temperature": 32.5}` — values only, no type information or sub-attributes. Multi-attributes become a `dataset` map: `{"temperature": {"dataset": {"@none": 32.5, "urn:ngsi-ld:Dataset:a": 30.1}}}` (clause 4.5.4, #1930). `simplified` is accepted as the ETSI synonym (Table 5.2.14.1-1, #2103) and normalized to `keyValues` on intake |

`showChanges` は、`normalized` / `concise` において型固有の previous-member（前の**値/オブジェクト**、アンラップ済み）を追加します。`keyValues` はサブ属性を表現できないため、すべての previous-member はそこでは省略されます。

**マルチ属性**の場合、previous-member は `datasetId` によって対応付けられ、**インスタンスごと**に付与されます（ETSI GS CIM 009 条項 4.5.2.3 では `previousValue` を Property インスタンスのメンバーとして定義し、条項 4.5.5 ではインスタンスを `datasetId` で識別します — 配列の位置では識別しません、#1813）：


* 変更前から `datasetId` が存在していたインスタンスには、独自の previous-member が付与されます。
  
* **新規**のインスタンス（同じ `datasetId` に対応するものが存在しない）には previous-member が付与**されません** — 存在しなかったものに対して「以前の値」はないためです。
  
* 値が変化しなかったインスタンスにも、現在の値と同じ previous-member が付与されます。これは、`changedAttributes` が属性名レベルの粒度しか持たず、省略すると #1813 が修正した「何も変化していないように見える」というギャップが再発するためです。
  
* 形状は**現在**の状態に従います。属性が現在単一インスタンスであれば、出力は単一オブジェクトのままとなり、配列に変換されません。

| Attribute type                     | Previous-member                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Property`                         | `previousValue`                                                                                  |
| `GeoProperty`                      | `previousValue` (no dedicated name in ETSI Table 5.2.7)                                          |
| `TemporalProperty`                 | `previousValue` (fallback; clause 4.8 defines no previous-member)                                |
| `Relationship`                     | `previousObject`                                                                                 |
| `LanguageProperty`                 | `previousLanguageMap`                                                                            |
| `VocabProperty` (`vocab` shape)    | `previousVocab`                                                                                  |
| `VocabProperty` (`vocabMap` shape) | `previousVocabMap` (**GeonicDB extension**; `vocabMap` itself is not defined in ETSI GS CIM 009) |
| `ListProperty`                     | `previousValueList`                                                                              |
| `ListRelationship`                 | `previousObjectList`                                                                             |
| `JsonProperty`                     | `previousJson`                                                                                   |

`VocabProperty` の場合、previous-member の名前は**古いインスタンスの形状**から決定されます。以前の `vocab` 値には `previousVocab` が、以前の `vocabMap` 値には `previousVocabMap` が使用されます。

**NGSIv2 サブスクリプション**は Orion 互換のボディを維持します — NGSIv2 表現（属性 `type` は値の型：`Number` / `Text` / … ）における `subscriptionId` + `data[]` — で、`id` / `type` の Notification エンベロープは**ありません**。`notifiedAt` と `triggerReason` は、このパスにおける GeonicDB の拡張機能です。

`protocol` フィールドが存在する前（#1570）に作成されたサブスクリプションにはプロトコルが設定されていません。これらはいずれかの形式に推測されることなく、レガシー（内部）形式のまま変更なく配信されます。

Lambda パイプライン（`matcher` → SQS → `notifier`）とスタンドアロンのインプロセスサービス（`npm start` / E2E）という 2 つの配信ルートはいずれも、エンティティ変更通知およびルールトリガー通知の両方に対して、**同じ**共有関数（`formatNotificationData` / `buildNotificationBody`）を通じてボディを構築します。これにより、2 つのルート間で動作が乖離することはありません。

### HTTP 配信トランスポート（#2932）

アウトバウンド HTTP 通知（エンティティサブスクリプション、CSource サブスクリプション、および ReactiveCore の `webhook` アクション）は `pinnedRequest` を使用します。Context Brokerはエンドポイントのホストを**一度だけ**解決し、SSRF ブロックリストに対してアドレスを検証してから、TCP 接続をその IP に固定します。これにより、チェックと接続の間で DNS リバインディングが発生しても内部アドレスに到達できなくなります。

**リダイレクトは追従されません。** `3xx` レスポンスは配信失敗とみなされ（ETSI GS CIM 009 V1.8.1 条項 5.8.6 では `200 OK` 以外のステータスをすべて失敗として扱います）、一時的なエラーとして**再試行されません**。受信側が別の URL を必要とする場合は、その URL をサブスクリプション / webhook の設定に直接指定してください — 最初のホップからの `301`/`302`/`307`/`308` に依存しないでください。

### マッチングにおけるプロトコル分離 (#2253)

上記の段落はボディの*形状*に関するものです。マッチング自体は別の問題であり、#2253 までは `protocol` をまったく参照していませんでした。候補となるサブスクリプションは `tenant` + `servicePath` + `entityTypes` + `status` のみで選択されていました。エンティティはプロトコルで分離されており (#964 — NGSIv2 API 経由で作成されたエンティティは NGSI-LD の読み取りからは見えず、その逆も同様です)、**その境界を越えるのは変更イベントだけでした**。つまり、`POST /v2/entities` 経由で `Room` を作成すると、`Room` を監視している NGSI-LD サブスクリプションに通知が送られ、逆方向も同様でした。エラーは発生しませんでしたが、受信側は自分自身では読み取れないエンティティの ID、タイプ、属性値を知ることになっていました。

マッチングでは、サブスクリプションの `protocol` (作成時に記録されます、#1570) と変更イベントのプロトコルを比較するようになりました。サブスクリプションは、作成時に使用した API 経由で行われた変更に対してのみ発火します。このルールは 2 つの層で適用されます。`findMatchingSubscriptions` における MongoDB のプッシュダウンと、両方のデリバリールートで共有されるアプリケーション層のガードです。プッシュダウン単体では、呼び出し元がプロトコルを渡し忘れた瞬間に制約が静かに緩んでしまうため、このような 2 層構成となっています。

**#1570 より前に作成されたサブスクリプションには `protocol` が記録されておらず、両方のプロトコルに対してマッチングされ続けます。** どの API がそれらを作成したかを復元する方法はなく、どちらかを選ぶと、誤った側のデリバリーが静かに停止してしまいます。これはまさにこの変更が防ごうとしている種類の事故であり、影響範囲はより大きくなります。プロトコル境界を越えることは認可境界を越えることにはなりません (デリバリーされる行は引き続き作成者の読み取り述語を満たします、後述)。そのため、これらのドキュメントをフェイルオープンのままにしておくコストは、デリバリーを止めるよりも低くなります。意図した API を通じてそのようなサブスクリプションを再作成するだけで、分離の適用対象に入れることができます。

### コンテキストソース登録通知 (CSource サブスクリプション、#1837)

NGSI-LD コンテキストソース登録サブスクリプション (`/ngsi-ld/v1/csourceSubscriptions`) の変更通知では、`"Notification"` ではなく `type: "ContextSourceNotification"` (ETSI GS CIM 009 Table 5.3.2-1) が使用されます。`Ngsild-Trigger` ヘッダーは引き続き変更クラス (`csourceRegistration-created|updated|deleted`) を示し、`id` は既存の GeonicDB プレフィックス規約 (`urn:ngsi-ld:Notification:`) に基づく有効な URI であり続けます。

**サブスクリプション作成時の初期通知 (#1764)。** `csourceSubscription` を作成すると、**マッチするすでに登録済みのコンテキストソース登録それぞれに対して 1 件の通知が送信**されます (ETSI GS CIM 009 clause 5.11.7)。これがなければ、サブスクリプションライバーは次の登録変更まで何も知ることができず、既存のコンテキストソースが見えないままになります。初期通知は変更通知のパスを再利用するため、同じマッチングルール、行レベルの読み取りリダクション (#2133)、日次通知クォータ (#1544)、`@context` の選択 (#2025) が適用されます。デリバリーはファイアアンドフォーゲットです。初期通知が失敗しても `201` はロールバックされません。

**既知のギャップ** (#1765 では対処されず、別途トラッキング中)：

| Gap                                                                                                                                                                                                                                                                                                          | Issue                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `concise` is not fully concise: it drops the reserved sub-attributes `unitCode` / `observedAt` / `datasetId`, and renders user-defined sub-attributes in normalized form (a sub-Property should collapse to its bare value). Not notification-specific — `GET /entities?format=concise` behaves the same way | [#1779](https://github.com/geolonia/geonicdb/issues/1779) |

以下の 2 つのギャップは、Epic [#1979](https://github.com/geolonia/geonicdb/issues/1979) の PR-F によって解消され、以下の「Notification `@context`」および「NGSIv2 `attrsFormat`」に記載されています。NGSIv2 の `attrsFormat` が通知ボディに適用されるようになり ([#1780](https://github.com/geolonia/geonicdb/issues/1780))、NGSI-LD 通知は `@context` を持つようになりました ([#1841](https://github.com/geolonia/geonicdb/issues/1841) / [#1781](https://github.com/geolonia/geonicdb/issues/1781))。

### 通知の `@context` (#1841)

ETSI GS CIM 009 clause 5.8.1.4 は、サブスクリプションの `jsonldContext` を付与して通知を送信することを要求しています。指定がない場合、**そのフィールドはサブスクリプションに適用される `@context`** (clause 5.5.5 — 最低限コアの `@context`) **で初期化されます**。仕様が書き込み (「**初期化**されなければならない」) を義務付けているため、GeonicDB は作成時、およびリクエストの `@context` を含む任意の `PATCH` 時に初期化を行います。これは **`PATCH` に含まれるメンバーに関わらず** (#2040)、かつフィールドがまだ未設定の場合に限ります (#2029 / #2041)。GeonicDB はこれを `notification.endpoint.accept` に基づいて選択し、厳密に 1 回だけデリバリーします。

| `accept`                                                                                          | Delivery                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application/ld+json`                                                                             | `@context` member in the notification body                                                                                                                                                                                                                 |
| `application/json` (default)                                                                      | `Link` header (`rel="http://www.w3.org/ns/json-ld#context"`)                                                                                                                                                                                               |
| `application/geo+json`                                                                            | body `@context` by default; `Link` header when `receiverInfo` carries `Prefer: body=json` (clause 6.3.8)                                                                                                                                                   |
| MQTT without `receiverInfo` (or empty)                                                            | `@context` member in the body (backward compatible; MQTT has no headers)                                                                                                                                                                                   |
| MQTT whose `receiverInfo` has an entry other than `MQTT-QoS` / `MQTT-Version` (#3341, clause 7.2) | message is `{"metadata","body"}`. `application/json`: `@context` as `metadata.Link`. `application/ld+json`: `@context` on `body`. `application/geo+json`: same Prefer rule as HTTP, carried in `metadata`. Those two keys alone do not select the envelope |
| `httpCustom` (`payload` / `json`)                                                                 | neither — the body is user-defined, so claiming a `@context` for it would be wrong                                                                                                                                                                         |

両方が同時に送信されることはありません。真実のソースが 2 つあると、受信側がアクティブな `@context` について不一致を起こす可能性があるためです (リクエスト側の clause 6.3.5「No mixes」と同じ理由です)。これにより、GeonicDB 自体が付与するコンテキストが制約されます。`notification.endpoint.receiverInfo` は独自の `Link` ヘッダーを追加することがあり、それは生成されたコンテキストの `Link` に追記されます (置き換えではありません)。

`jsonldContext` 自体は、単一の逆参照可能な URI 文字列のみを受け付けます。サブスクリプションリクエストの `@context` における 1 要素の URI 配列はその URI に折り畳まれます (#2344)。これはすでに逆参照可能であるため、`ImplicitlyCreated` のコピーは作成されません。インラインオブジェクトや、混在または複数 URL の配列は、`jsonldContext` が省略された場合に使用されるサブスクリプションリクエストの `@context` を通じてのみ通知パスに到達できます。このようなコンテキストは `Link` ヘッダーに完全な形で収めることができないため、`application/json` であっても本文に配置されます。URL 部分だけを出力すると、インラインで定義された用語が静かに失われてしまうためです。

### GeoJSON 通知 (`accept: application/geo+json`

) — #1762

ETSI TS 104 175 の第 5.2.6.9.1 条は、Notification の `data` メンバーを「NGSI-LD Entity\[] または FeatureCollection」と定義しています。`notification.endpoint.accept: application/geo+json` を指定すると、GeonicDB は通常の `Notification` を送信し、その `data` は GeoJSON の `FeatureCollection` となります（MIME タイプと `@context` の配置については第 6.3.8 条を参照）。

```json
{
  "id": "urn:ngsi-ld:Notification:...",
  "type": "Notification",
  "subscriptionId": "urn:ngsi-ld:Subscription:...",
  "notifiedAt": "2026-08-11T00:00:00.000Z",
  "triggerReason": "entityCreated",
  "data": {
    "type": "FeatureCollection",
    "features": [
      {
        "type": "Feature",
        "id": "urn:ngsi-ld:Store:001",
        "geometry": { "type": "Point", "coordinates": [139.6503, 35.6762] },
        "properties": {
          "type": "Store",
          "temperature": { "type": "Property", "value": 25.5 },
          "location": { "type": "GeoProperty", "value": { "type": "Point", "coordinates": [139.6503, 35.6762] } }
        }
      }
    ],
    "@context": "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context-v1.9.jsonld"
  }
}
```

形状に関する注意事項：


* **破壊的変更 (#3732)**：以前は `FeatureCollection` がトップレベルであり、`subscriptionId` / `notifiedAt` は外部メンバーでした。受信側は `body.features` の代わりに `body.data.features`（および `body.data["@context"]`）を読み取る必要があります。`id` と `type: "Notification"` が追加されました。
  
* **破壊的変更 (#3732)、その 2**：`notification.format` が未設定（デフォルト `normalized`）の場合、`features[].properties` の値が簡易値から正規化属性（`{"type":"Property","value":...}`）に変わります。以前の簡易値を維持するには、サブスクリプションに `notification.format: "keyValues"` を設定してください。
  
* `@context` は `Notification` ではなく `FeatureCollection` の内部に配置されます。`receiverInfo` に `Prefer: body=json` を指定した場合、ボディからは省略され `Link` ヘッダーとして送信されます。ただし、解決済みの `@context` にインラインオブジェクト（単独または配列内の混在）が含まれる場合は例外です。`Link` ではそれを伝達できないため、どの用語もサイレントに削除されないよう `data["@context"]` に保持されます。
  
* `features[].properties` は `notification.format` に従います。`normalized`（デフォルト）および `concise` は、`showChanges` の `previous*` メンバーや `entityDeleted` の `deletedAt` を含め、他の通知と同じ属性表現を使用します。`keyValues` は簡易値を返します。
  
* Feature の `geometry` は `location` 属性から取得されます。`location` を持たないエンティティ（または削除済みのエンティティ）は `"geometry": null` となります（RFC 7946 に準拠）。`location` は `properties` にも残ります。
  
* `properties` 内の属性名およびエンティティタイプは、他のすべての通知表現と同様に（第 5.5.7 条）、通知の `@context` を使用してコンパクト化されます。

`accept: application/geo+json` を指定した MQTT エンドポイントは同じボディを受信します。`receiverInfo` がない場合、または `MQTT-QoS` / `MQTT-Version` のみの場合、それがパブリッシュされるメッセージとなります。その他の `receiverInfo` エントリがある場合は第 7.2 条のエンベロープの `body` となり、第 6.3.8 条の `Link` ブランチは HTTP ヘッダーの代わりに `metadata.Link` になります (#3341)。

`ContextSourceNotification`（`csourceSubscriptions` の登録変更通知）も同じルールに従います (#2025)。`@context` はサブスクリプションの `jsonldContext`、または csource サブスクリプションの作成・更新時に適用された `@context` となり、`endpoint.accept` は上記と同様にボディと `Link` ヘッダーのどちらを使用するかを選択します。#2025 以前は、`accept` に関わらず、常にコアの `@context` がボディに含まれていました。

`notification.format` は **受け入れられて保存されますが、`ContextSourceNotification` のボディには影響しません** (#2159)。表 5.3.2-1 では `data[]` を `CSourceRegistration` の配列（カーディナリティ 1）として定義しており、`normalized` / `concise` / `keyValues` はエンティティ表現（第 4.5 条）です。これらが選択対象となる登録レンダリングは存在しません。3 つの値はいずれも受け入れられ（`simplified` は取り込み時に `keyValues` へ正規化されます、#2103）、`GET` によってそのまま返されます。通知ボディはすべての場合において完全な登録ドキュメントとなります。#2159 以前は、共有の `NotificationParams` スキーマおよび OpenAPI ドキュメントで `concise` が宣言されているにもかかわらず、サービスレイヤーが `400` で拒否していました。

`data[]` 内の属性名は同じ `@context` を使用してコンパクト化されます（第 5.5.7 条、#1788）。そのため、通知とその `@context` を使用して発行した `GET` では、属性名のスペルが同一になります。完全修飾 IRI として保存されている名前はコンパクト化され、ベアの保存名はそのまま残されます（変更イベントはエンティティの `attrNameForm` を持たないため、展開すると従来の短縮名が IRI に変わってしまう可能性があります）。これはエンティティの `type` のコンパクト化がすでに従っているルールと同じです。

NGSIv2 サブスクリプションは `@context` メンバーや `Link` ヘッダーを受け取りません。

### NGSIv2 `attrsFormat` (#1780)

`attrsFormat` は通知ボディの形式を選択し、NGSIv2 HTTP 通知の `Ngsiv2-AttrsFormat` ヘッダーにも反映されます。

| `attrsFormat`          | `data[]` element                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `normalized` (default) | `{"id": ..., "type": ..., "temperature": {"type": "Number", "value": 25}}`                          |
| `keyValues`            | `{"id": ..., "type": ..., "temperature": 25}`                                                       |
| `values`               | `[25]` — values only, ordered by `notification.attrs` (attribute name order when `attrs` is absent) |

`protocol` フィールドが存在する前に作成されたサブスクリプション (#1570) は、レガシーの normalized 形式のまま残されます。これらのサブスクリプションは API プロトコルを判別できず、推測によってボディを書き換えると受信側が既にパースしている内容に影響を与えるためです。同様の理由から、これらは引き続き `Ngsiv2-AttrsFormat: normalized` を受け取ります。

`httpCustom`（`payload` / `json`）でボディを定義する場合、ヘッダーは `custom` となり、Orion の仕様と一致します（「テキストベースまたは JSON ペイロードを使用する場合 ... `Ngsiv2-AttrsFormat` ヘッダーは `custom` に設定される」）。

**NGSI-LD サブスクリプションはこのヘッダーを受け取りません。** このヘッダーの語彙（`normalized` / `keyValues` / `values`）は NGSIv2 のものであり、NGSI-LD の表現形式（`normalized` / `concise` / `keyValues`）を表すために使用すると受信側に誤った情報を与えることになります。#1780 以前は、すべての通知でハードコードされた `normalized` とともにこのヘッダーが送信されており、NGSI-LD 通知が NGSIv2 の normalized 形式であると誤って主張していました。

### 通知におけるリンクエンティティの取得（`notification.join` / `

joinLevel`

、NGSI-LD、#2104）

ETSI GS CIM 009 の表 5.2.14.1-1 では、`join` と `joinLevel` を NotificationParams のメンバーとして定義しています。これらは、エンティティ読み取り時のクエリパラメーター `join` / `joinLevel`（条項 4.5.23）と同じセマンティクスで、**通知ペイロード内のリンクエンティティの取得**を制御します。

| Member      | Values                     | Default | Effect on the notification `data`                                                                                                                                                                                                            |
| ----------- | -------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `join`      | `inline`, `flat`, `@none`  | `@none` | `inline`: each Relationship gains an `entity` / `entityList` member holding the target(s) in the notification's own representation format. `flat`: the targets are appended to `data` as independent entities. `@none`: nothing is resolved. |
| `joinLevel` | positive integer (max `5`) | `1`     | Recursion depth. Only meaningful together with `join` — `joinLevel` alone resolves nothing.                                                                                                                                                  |

```json
{
  "type": "Subscription",
  "entities": [{ "type": "Room" }],
  "notification": {
    "format": "normalized",
    "join": "inline",
    "joinLevel": 1,
    "endpoint": { "uri": "http://example.com/notify" }
  }
}
```

両メンバーは `GET /ngsi-ld/v1/subscriptions{,/{id}}` によって永続化および返却されます。未設定のメンバーはデフォルト値で**マテリアライズされない**ため、join を要求したことのないサブスクリプションには `"join": "@none"` がその表現に追加されません。

解決処理はエンティティ読み取りと同じコードパスを経由するため、`ListRelationship`（`objectList`）、`object` 配列を持つ `Relationship`、および複数属性インスタンスもすべて走査されます（#2225）。また、`keyValues` ペイロードは、サブメンバーを追加するのではなく、Relationship の値をターゲットの簡略表現（条項 4.5.3 EXAMPLE 9 / EXAMPLE 17）で置き換えます。

> **`subscription.datasetId` と `notification.join`（#3668）。** サブスクリプションに `datasetId` が指定されている場合、join は選択された Attribute インスタンスのみを辿ります（`GET ...?datasetId=&join=` と同じルール）。一致しない Relationship ターゲットは `join=flat` 配下に追加されず、インラインレンダリングの上限にもカウントされません。このフィルターは再帰的な各 `joinLevel` にも適用されます。

> **認可。** リンクエンティティはサブスクリプションが宣言していないターゲットであるため、**サブスクリプション作成者**の行レベル読み取り述語によってフィルタリングされます。この述語は、CSource 通知パスが使用するヘルパー（#2133）と同じものを使って導出され、HTTP join（#2213）と同じ `entityType` を自由に扱うルールに従います。述語が決定できない場合（`createdBy` が存在しない、作成者が削除・非アクティブ化されているかテナント内のアクティブなメンバーシップを持たない、テナントが解決不可能、またはユーザードキュメントを持たないクレデンシャルで作成されたサブスクリプション — API キーの `createdBy` は `apikey:<keyId>`、OAuth クライアントの場合はクライアント ID）、join の結果はリンクエンティティ **0 件**となり、通知は埋め込みデータなしで配信されます。`join` は追加の表現であるため、通知が送信されるかどうかを変えてはなりません。詳細は [AUTH.md](../reference/auth.md) を参照してください。
>
> **両配信パスに適用されます。** join は、Lambda マッチャーとスタンドアロン通知サービスの両方で使用される共有ヘルパーによって適用されます。エンティティ変更通知および ReactiveCore ルール通知のいずれにも対応します。NGSIv2 サブスクリプション（および `protocol` が指定されていない #1570 以前のサブスクリプション）は変更されません — `join` は NGSI-LD のメンバーです。
>
> **解決の失敗によって通知が抑制されることはありません。** リンクエンティティの解決はデータベースを読み取るため、一時的に失敗する可能性があります。共有ヘルパーはこれらの失敗を吸収し、**join 適用前**のペイロードで通知を配信します（`NOTIFICATION_JOIN_RESOLUTION_FAILED` としてログ記録）。これは、上述の述語が決定不能な場合にリンクエンティティを 0 件として扱い、配信を中断しないことと同じ理由です。`join` は追加の表現であり、この方向での失敗はデータを秘匿するものであって、決して露出させるものではありません。

### 作成・更新時のフィールドバリデーション

ETSI GS CIM 009（条項 4.21 / 5.8.1）に従い、一部のサブスクリプションフィールドは組み合わせることができません。これらは（意味が未定義のサブスクリプションを作成するのではなく）作成・更新時に `400 BadRequest` で拒否されます。

| Rule                                                                                                  | Reason                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `throttling` ⊥ `timeInterval`                                                                         | These are distinct operating modes: `throttling` sets a minimum interval between change-triggered notifications, `timeInterval` sends periodic notifications.    |
| `watchedAttributes` ⊥ `timeInterval`                                                                  | A `timeInterval` subscription is **periodic-only** — entity changes never trigger it — so watching attributes would have no effect (ETSI GS CIM 009 clause 5.8). |
| At most one include selector (`notification.pick` / `notification.attributes` / `notification.attrs`) | The include-style attribute selectors are mutually exclusive; `pick` and `attributes`/`attrs` map to the same internal include projection.                       |
| At most one exclude selector (`notification.omit` / `notification.exceptAttrs`)                       | The exclude-style attribute selectors are mutually exclusive; `omit` and `exceptAttrs` map to the same internal exclude projection.                              |
| Include ⊥ exclude                                                                                     | An include selector cannot be combined with an exclude selector (`pick`/`omit` are mutually exclusive per clause 4.21).                                          |

***

## 実践的な例

### 例 1：温度しきい値モニタリング

高温アラートを送信するサブスクリプション：

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -d '{
    "description": "High temperature alert",
    "subject": {
      "entities": [{ "type": "TemperatureSensor" }],
      "condition": {
        "attrs": ["temperature"],
        "expression": { "q": "temperature>35" }
      }
    },
    "notification": {
      "http": { "url": "https://alerts.example.com/high-temp" },
      "attrs": ["temperature", "location"]
    }
  }'
```

### 例 2：車両位置追跡

車両の位置変化を追跡する：

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: fleet" \
  -d '{
    "description": "Vehicle location tracking",
    "subject": {
      "entities": [{ "idPattern": "Vehicle.*", "type": "Vehicle" }],
      "condition": { "attrs": ["location"] }
    },
    "notification": {
      "http": { "url": "https://tracking.example.com/update" },
      "attrs": ["location", "speed", "status"],
      "attrsFormat": "keyValues"
    }
  }'
```

### 例 3：カスタムペイロード（Slack 通知）

Slack Webhook にカスタムフォーマットの通知を送信する：

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -d '{
    "description": "Slack notification for alerts",
    "subject": {
      "entities": [{ "type": "Alert" }],
      "condition": { "attrs": ["severity"] }
    },
    "notification": {
      "httpCustom": {
        "url": "https://hooks.slack.com/services/YOUR/WEBHOOK/URL",
        "method": "POST",
        "headers": { "Content-Type": "application/json" },
        "payload": "{\"text\": \"⚠️ Alert: ${id} - Severity: ${severity}\"}"
      }
    }
  }'
```

### 例 4：MQTT センサーデータ配信

センサーデータを MQTT ブローカーに配信する：

```bash
curl -X POST http://localhost:3000/v2/subscriptions \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: iot" \
  -d '{
    "description": "Sensor data to MQTT",
    "subject": {
      "entities": [{ "type": "Sensor" }],
      "condition": { "attrs": ["value"] }
    },
    "notification": {
      "mqtt": {
        "url": "mqtts://broker.hivemq.com:8883",
        "topic": "sensors/${type}/${id}",
        "qos": 1
      },
      "attrsFormat": "keyValues"
    }
  }'
```

***

## ベストプラクティス

### 大きな属性値と EventBridge のサイズ (#3833)

エンティティ変更イベントは AWS EventBridge を経由して送信されます（PutEvents はエントリあたり 256 KiB 以下、GeonicDB では約 10% の安全マージンを設けています）。イベントの `Detail` には `currentAttributes` / `previousAttributes` が含まれます。ペイロードがこの上限を超える場合、GeonicDB は通常の処理においてイベントを破棄するのではなく、**デグレード**します。具体的には、属性の本体を除去し（まず `previousAttributes`、次に `currentAttributes` の順）、`previousAttributesOmitted` / `attributesOmitted` を設定します。コンシューマーは必要に応じてデータベースから現在のエンティティを再読み込みします。それでもエンベロープだけで予算を超える場合（異常ケース）、イベントは破棄・拒否され、`EntityChangePublishFailures` としてカウントされます。

`attributesOmitted` が設定されている場合、コンシューマーはデータベースから**現在の**エンティティを再読み込みします。その状態は、コンシューマーが実行される前に別の書き込みが行われていた場合、変更イベントが発行された時点より新しいことがあります。`previousAttributes` が除去されている場合、ReactiveCore ルールは復元された `previousEntity` を取得**しません**。再読み込みが失敗した場合——エンティティが存在しない、または**一時的な DB エラー**——配信は**スキップ**されます（フェイルクローズ——空の属性マップが「完全なクリア」として送信されることはありません）。そして `EntityChangeHydrateFailures` としてカウントされます。コンシューマーはハイドレート失敗で同じイベントを再試行するためにスローしません。ミスはその EMF メトリクス / ログでのみ確認できます。

**通知ペイロードのサイズ（SQS 256 KiB、マッチャー / Lambda パスのみ）：** ハイドレート後も、サブスクリプションの通知本文が AWS SQS のメッセージあたりの上限（`SUBSCRIPTION.MATCHER_SQS_BATCH_MAX_BYTES`）を超える場合があります。その場合、マッチャーはその通知を**エンキューしません**。警告をログに記録し、`NotificationPayloadTooLarge` を発行し、そのサブスクリプションのイベント配信をスキップします。**スタンドアロン**（`npm start` / ローカル）は HTTP で直接配信し、この SQS 予算によるスキップは**適用されません**——HTTP パスに収まるオーバーサイズの本文はそのまま送信されます。

大きなエンティティ（1 MiB ドキュメント制限内）に対する影響：


* `entityCreated` / `entityUpdated` / `entityDeleted`、および `changedAttributes` から派生した `attributeUpdated` / `entityChanged` の通知は引き続き発火します（ハイドレートが成功した場合、マッチャーパスでは通知本文が SQS に収まる場合も含む）。
  
* **デグレード時の属性レベルトリガー：** パブリッシャーは、いずれかの属性スナップショットを除去する前に、完全なペイロードから `changes.notificationTriggers` にスタンプします。NGSI-LD の作成および更新では、通常、作成・更新された属性名と `watchedAttributes` マッチング用のエイリアスマッピングが保持されます。両スナップショットを削除した後もイベントが予算を超える場合、パブリッシャーはまずエイリアスを削除し、変更された属性のウォッチドトリガー分類と復元された名前のみを保持します。それでも予算を超える場合は、詳細なメタデータを削除してイベントを再測定します。作成時は元のイベントの名前を引き続き使用できます。それ以外の場合、マッチャーはイベントレベルのトリガー情報にフォールバックします。これにより、混合更新においてウォッチされた属性の通知が追加または抑制される場合があります。詳細な分類のないレガシーおよび変更ストリームイベントは、`changedAttributes` のみが残る場合に `attributeUpdated` にフォールバックすることがあります。
  
* 配信対象として選択された属性インスタンスに必要な以前の値が存在しない場合、`showChanges` の更新は抑制されます。この確認の前に、属性および `datasetId` のプロジェクションが適用されます。
  
* 属性削除通知には、削除された属性とインスタンスデータが必要です。その情報を持たないレガシーイベントは `attributeDeleted` をトリガーしません。明示的な `entityDeleted` 通知は、以前の属性が利用できない場合、エンティティの識別情報のみを持つことがあります。
  
* **マッチャーパスでは、SQS 256 KiB 予算を超える通知ペイロードは配信されません**（上記参照）。スタンドアロンの HTTP 配信はその SQS 予算に縛られません。

**推奨：** 大きなブロブ（画像、ファイル）はオブジェクトストレージ（S3 など）に保存し、エンティティには URL のみを格納してください——これは FIWARE / Smart Data Models の一般的なパターンです（`image` を URI として使用）。数百キロバイトの base64 ペイロードを属性に格納すると、ドキュメントが 1 MiB 以下であっても、ストレージ、リスト読み込み、時系列履歴、通知に負荷がかかります。

### 1. 条件を適切に設定する

**❌ 悪い例：すべてのエンティティを監視する**

```json
{
  "subject": {
    "entities": [{ "idPattern": ".*" }],
    "condition": { "attrs": [] }
  }
}
```

通知の量が過大になり、システムに負荷がかかります。

**✅ 良い例：特定のタイプと条件に絞り込む**

```json
{
  "subject": {
    "entities": [{ "type": "Sensor" }],
    "condition": {
      "attrs": ["temperature"],
      "expression": { "q": "temperature>25" }
    }
  }
}
```

### 2. スロットリングの設定

過剰な通知を防ぐために `throttling`（秒単位）を設定します：

```json
{
  "throttling": 60
}
```

これにより、同じエンティティの変更通知が 60 秒に 1 回に制限されます。

### 3. 有効期限の設定

テスト用サブスクリプションに `expires` を設定します：

```json
{
  "expires": "2026-12-31T23:59:59.000Z"
}
```

### 4. 変更された属性のみを通知する

不要な通知を削減します：

```json
{
  "notification": {
    "onlyChangedAttrs": true
  }
}
```

### 5. ステータス管理

通知を一時的に停止するには `inactive` に設定します：

```bash
curl -X PATCH http://localhost:3000/v2/subscriptions/{id} \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{ "status": "inactive" }'
```

### 6. エラーハンドリング

通知先のエンドポイントで以下を実装してください：

* **2xx ステータスコードを返す**：成功を示すため
  
* **リトライロジック**：一時的な障害に対応するため
  
* **タイムアウト設定**：30 秒以内に応答する（`NOTIFICATION.TIMEOUT_MS`）。Lambda 送信者はその HTTP タイムアウトを維持し、残りの呼び出し時間が不十分な場合はそれ以上の試行を開始しません（#3925 / #1544）

***

## アクセス制御と所有権（GeonicDB 拡張）

> **注意**：`super_admin` はデータ API であるサブスクリプションエンドポイント（`/v2/subscriptions`、`/ngsi-ld/v1/subscriptions`）にアクセスできません。代わりに `tenant_admin` または `user` ロールを使用してください。

認証が有効な環境では、サブスクリプションに対して所有権ベースのアクセス制御が適用されます。

### 動作


* サブスクリプションが作成されると、認証済みユーザーの ID が `createdBy` フィールドに記録されます。
  
* **更新（PATCH）および削除（DELETE）** は、以下のいずれかの条件を満たすユーザーのみが実行できます：
  
  * サブスクリプションの作成者（`createdBy` が一致する）
    
  * `tenant_admin` ロール
    
* 上記の条件を満たさない場合、**404 Not Found** が返されます（#2189）。`403` を返すと、読み取れないプリンシパルに対してサブスクリプションの存在が確認されてしまいます。読み取りパスはサブスクリプションを非表示にするため（#2140 参照）、書き込みパスで `403` を返すとその存在が漏洩します（**存在オラクル**）。`404` は「そのようなドキュメントは存在しない」と区別できません。
  
* **`createdBy` が存在しない**サブスクリプション（このフィールドが導入される前に作成されたもの）も、更新および削除において非管理者に対して **404 Not Found** を返します（#2161）。`tenant_admin` はそれらのドキュメントを引き続き管理できます。

> **`super_admin` はここでの抜け道にはなりません。** サービス層の所有権チェックは `super_admin` をスキップしますが、認証が有効な場合、そのロールはこれらのエンドポイントに到達しません：`SUPER_ADMIN_DATA_API_DENY_FENCE`（`policy.defaults.ts`）は、カスタムポリシーでは解除できない deny-overrides フェンスとして、`super_admin` に対して `/v2/**` および `/ngsi-ld/**` をハード拒否します。これはプラットフォーム管理者がテナントデータに触れないようにするためです。サブスクリプションおよび登録を実際に管理できる管理者ロールは **`tenant_admin`** です。（`AUTH_ENABLED=false` の場合、すべてのリクエストは合成的な `super_admin` となりフェンスは適用されませんが、その場合は所有権の強制自体も存在しません。）
> 

* **取得（GET）および一覧表示（LIST）** は所有権チェックの対象ではなく、作成者によるフィルタリングは行われません。しかし、それはテナント内のすべてのドキュメントが表示されることを意味するわけでは**ありません**。#2140 以降、読み取りは行レベルの読み取りプレディケートを通過します：プリンシパルが読み取れないエンティティタイプのみを宣言するサブスクリプションは完全に非表示になり（by-id では 404、一覧およびカウントから除外、通知エンドポイント URL も含む）、読み取れないタイプセレクターは混合サブスクリプションから除去されます。
  
* **デリバリーは作成者の読み取りプレディケートによってフィルタリングされます（#2205）。** 上記の #2140 は *サブスクリプションドキュメント
* が表示されるかどうかを決定しますが、サブスクリプションが配信するエンティティについては何も定めていません。サブスクリプションの書き込みはサブスクリプションリソースパスをフレームとして認可されるため、`GET /ngsi-ld/v1/entities` を制限するポリシーはサブスクリプション作成には一切適用されません。つまり、あるタイプへのアクセスを拒否されたサブジェクトがそのタイプをサブスクリプションライブし、通知として受け取ることができてしまいます。そのため、すべての通知はデリバリー時に作成者の行レベル読み取りプレディケートによってフィルタリングされ、`entityType`、`entityOwner`、`scope` の 3 つの次元すべてにわたって実際のエンティティに対して評価されます。不変条件は：**作成者 P が `GET /ngsi-ld/v1/entities` で参照できない行は、P のサブスクリプションには配信されない**、というものです。これにより、長年存在していた 2 つのギャップも解消されます。制限が強化される前に作成されたサブスクリプションは `PATCH` 時だけでなく毎回のデリバリー時に再評価され、`scope` / `entityOwner` の次元も具体的なタイプセレクターに適用されます。
  ユーザードキュメントを持たない作成者（**API キーおよび OAuth クライアント**）は、自身にバインドされたポリシーに対して評価されます（#2282）：サブスクリプションは作成者のプリンシパル種別（`createdByRole`）を保存し、プレディケートはクレデンシャルドキュメントから導出されます。`policyId` は**ライブ**で読み取られるため、キーの再バインドは次のデリバリーから有効になります。プリンシパル種別は `createdBy` の形状から推定されることはなく、API キー ID のように見えるユーザー ID がクレデンシャルのポリシーで評価されることはありません。
  プレディケートを決定できない場合、デリバリーは**停止**します（フェイルクローズ、`securityEvent` 警告ログ付き）。条件はプリンシパル種別によって異なります。**すべての**作成者に共通：非アクティブ化されたテナントへの通知（#3543、`AUTH_ENABLED=false` の場合も含む）、`createdBy` が保存されていない（レガシードキュメント）、テナントが解決不可、またはエンティティ読み取りを完全に拒否するプレディケート。**ユーザー**作成者にはさらに：アクティブなユーザーに解決できない作成者（削除済み / 非アクティブ化済み）、または通知先テナントにアクティブなメンバーシップがない場合。**クレデンシャル**作成者（`api_key` / `oauth_client`）にはユーザーおよびメンバーシップの条件は適用されません。代わりに：`createdByRole` が保存されていない（#2282 以前に書き込まれたサブスクリプション）、またはクレデンシャルドキュメントが存在しない、失効している（`isActive: false`）、もしくは別のテナントに属している場合。`AUTH_ENABLED=false` の場合はプレディケート自体が存在せず、デリバリーは無制限となり、HTTP 読み取りパスと一致します。

> **注意**：同じ所有権バリデーションがレジストレーション（`/v2/registrations`、`/ngsi-ld/v1/csourceRegistrations`）にも適用され、#2188 以降はコンテキストソースサブスクリプション（`/ngsi-ld/v1/csourceSubscriptions`）にも適用されます。同じ契約はカスタムデータモデル（`/custom-data-models`）にも #2198 以降適用されます。4 つすべてに共通：管理者バイパス、`createdBy` が存在しない → `404`。**所有者の不一致は、サブスクリプション / レジストレーション / csource サブスクリプションでは `404`（#2189）ですが、カスタムデータモデルでは `403` のままです**。カスタムデータモデルは行レベルの読み取りプレディケートの対象ではないため、制限された呼び出し元が `GET` でその存在を確認でき、閉じるべき `404` 対 `403` の存在オラクルは存在しません。

### サブスクリプション書き込みに対する XACML 属性ベース制御（#1104 / #2005）

すべてのサブスクリプション**書き込み**（作成と更新の両方、3 つのサブスクリプションリソースすべて）において、XACML PIP はサブスクリプションターゲット属性を `AuthzRequest.resource` に注入し、きめ細かなポリシー制御を可能にします：

| Resource                     | Create                                  | Update                                        |
| ---------------------------- | --------------------------------------- | --------------------------------------------- |
| NGSI-LD subscriptions        | `POST /ngsi-ld/v1/subscriptions`        | `PATCH /ngsi-ld/v1/subscriptions/{id}`        |
| Context source subscriptions | `POST /ngsi-ld/v1/csourceSubscriptions` | `PATCH /ngsi-ld/v1/csourceSubscriptions/{id}` |
| NGSIv2 subscriptions         | `POST /v2/subscriptions`                | `PATCH /v2/subscriptions/{id}`                |

| Resource attribute     | Source field (NGSI-LD / csource) | Source field (NGSIv2)                                             | Example use                                                                                                 |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `entityType`           | `entities[].type`                | `subject.entities[].type`                                         | "Anonymous can subscribe only to `ActivityLog`"                                                             |
| `entityId`             | `entities[].id`                  | `subject.entities[].id`                                           | Restrict to specific entity IDs                                                                             |
| `entityIdPattern`      | `entities[].idPattern`           | `subject.entities[].idPattern`                                    | Restrict by id pattern                                                                                      |
| `notificationEndpoint` | `notification.endpoint.uri`      | `notification.http` / `httpCustom` / `mqtt` / `mqttCustom` `.url` | "Notifications may only be posted to `https://*.example.com/**`" — defence against SSRF / data exfiltration |

`entities[]` に複数の要素が含まれる場合、書き込みが成功するには**すべての要素が Permit である必要があります**（all-Permit セマンティクス）。タイプまたは id パターンが 1 つでも一致しない場合、リクエスト全体が `403 Forbidden` で拒否されます。

サブスクリプションは継続的な読み取りであるため、更新は**更新後の有効値**に対して評価されます：リクエストボディが宣言した値、またはボディがその値に触れていない場合はすでに保存されている値です。これにより、制限された呼び出し元は許可されたサブスクリプションを制限されたタイプに切り替えることも、他のフィールドのみを編集することで現在制限されているサブスクリプションを維持することもできません。制限されたサブスクリプションを許可されたタイプに絞り込むことは許可されています。

> リテラル `body.type === "Subscription"` は `entityType` には**伝播されません**。ポリシーはラッパーオブジェクトの type ではなく、`entities[].type` をターゲットにする必要があります。
>
> `path` を `/ngsi-ld/v1/subscriptions` に完全一致させるポリシーは、作成呼び出しのみをカバーします。更新もカバーするにはグロブ（`/ngsi-ld/v1/subscriptions**`）を使用してください。`*` は `/` を越えません。

認証と認可の詳細については、[AUTH.md § Subscription PIP attributes](../reference/auth.md#subscription-pip-attributes) を参照してください。

***

## トラブルシューティング

### 1. 通知が配信されない

**原因：**

* 条件式が一致しない
  
* 通知先 URL に到達できない
  
* サブスクリプションが `inactive` になっているか、有効期限が切れている
  
* テナントが無効化されている（#3543）。テナントが非アクティブの間は、あらゆる種類の通知（変更駆動、定期的、コンテキストソース、Web Push）が停止します。サブスクリプションの `status` は変更されないため、サブスクリプション自体を変更することなく `POST /admin/tenants/{tenantId}/activate` を実行すると配信が再開されます
  
* テナントの 1 日あたりの通知ファンアウトクォータ（`maxNotificationsPerDay`、#1544）が当日分を使い切った場合 — [QUOTAS.md](../saas/quotas.md#notification-fan-out-quota-1544) を参照してください。これにより、個々の通知は（警告ログおよび `notificationQuotaExceeded` メトリクスとともに）ドロップされますが、サブスクリプション自体には影響せず、HTTP エラーも返されません。配信はトリガーとなった API リクエストの外部で行われるためです。**`remaining: 0` かつ `limit > 0`** の場合は、次の UTC 午前 0 時に自動的にリセットされます（カウンターは UTC 日単位のバケットです）。**`limit: 0` はそのテナントに対する明示的かつ永続的な停止**を意味し、自動的にはリセットされず、`PUT /admin/tenants/{tenantId}/quotas` によるクォータ変更が必要です
  
* **変更が別の API プロトコルを通じて行われた（#2253）。** `/ngsi-ld/v1/subscriptions` を通じて作成されたサブスクリプションは NGSI-LD エンティティの変更に対してのみ発火し、`/v2/subscriptions` を通じて作成されたものは NGSIv2 の変更に対してのみ発火します。エンティティの書き込みに使用している API を通じてサブスクリプションを再作成してください。（#1570 以前に作成されたサブスクリプションはこの制限の対象外であり、両方に一致します。）
  
* **作成者がエンティティを読み取れない（#2205）。** 配信はサブスクリプション作成者の行レベル読み取りプレディケートによってフィルタリングされるため、そのプリンシパルが `GET /ngsi-ld/v1/entities` で参照できない行は配信もされません。API キーおよび OAuth クライアントの作成者は、それぞれにバインドされたポリシー（#2282）に基づいて評価されます。プレディケートが決定できない場合、配信は完全に停止します。停止の条件は作成者の種類によって異なります。すべての作成者の場合：`createdBy` が保存されていないレガシーサブスクリプション。**ユーザー**作成者の場合：アクティブなユーザーとして解決できなくなった作成者、またはテナント内にアクティブなメンバーシップを持たない作成者。**クレデンシャル**作成者の場合：`createdByRole` が保存されていない、またはクレデンシャルが失効・削除されているか別のテナントのものである（ユーザーおよびメンバーシップの条件はクレデンシャル作成者には適用されません）。サーバーログには `subscriptionId` とともに `errorCode: SUBSCRIPTION_NOTIFICATION_RLS_DENIED`（プレディケートが拒否）または `SUBSCRIPTION_NOTIFICATION_RLS_SKIPPED`（プレディケートが決定不能）が記録されます。

**確認方法：**

```bash
# Check subscription details
curl http://localhost:3000/v2/subscriptions/{id} \
  -H "Fiware-Service: demo"

# Check status, expires, and lastNotification

# Check today's notification quota usage for the tenant
curl http://localhost:3000/admin/tenants/{tenantId}/quotas \
  -H "Authorization: Bearer {token}"
# → currentUsage.notifications.day: { used, limit, remaining, usagePercent, date }
```

**解決策：**

* 条件式をテストする：エンティティを手動で更新し、条件が満たされていることを確認する
  
* 通知 URL をテストする：`curl` を使用して直接到達可能であることを確認する
  
* ステータスを `active` に変更する
  
* `currentUsage.notifications.day.remaining` が `0` の場合、UTC 午前 0 時に自動的に配信が再開されます。プランの上限を超えた継続的な需要がある場合は、`customQuotas.rateLimit.maxNotificationsPerDay` のオーバーライドをリクエストしてください

### 2. 通知が重複する

**原因：**

* `throttling` が設定されていない
  
* 複数のサブスクリプションが同じエンティティを監視している

**解決策：**

```bash
# Configure throttling
curl -X PATCH http://localhost:3000/v2/subscriptions/{id} \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: demo" \
  -d '{ "throttling": 30 }'

# Check the subscription list
curl http://localhost:3000/v2/subscriptions \
  -H "Fiware-Service: demo"
```

### 3. 通知ペイロードが期待どおりでない

**原因：**

* `attrs` フィルターが正しく設定されていない
  
* `attrsFormat` が適切でない
  
* `httpCustom` のマクロ構文が正しくない

**確認方法：**

```bash
# Check subscription configuration
curl http://localhost:3000/v2/subscriptions/{id} \
  -H "Fiware-Service: demo" | jq '.notification'
```

**解決策：**

* `attrs` を更新して必要な属性を含める
  
* `attrsFormat` を `normalized` または `keyValues` に変更する
  
* `httpCustom` のマクロ構文を確認する（`${attrName}` は属性名と一致している必要がある）

### 4. MQTT 通知が送信されない

**原因：**

* MQTT ブローカーに接続できない
  
* Context Brokerのホスト名がプライベート／内部アドレスに解決される。接続前に配信が拒否される（#3587、[MQTT](#mqtt) 参照）。パブリックContext Brokerは影響を受けない
  
* 認証情報が正しくない
  
* トピック名が無効である

**確認方法：**

```bash
# Test the connection to the MQTT broker (using mosquitto_sub)
mosquitto_sub -h broker.example.com -p 1883 -t "sensors/#" -u username -P password
```

**解決策：**

* MQTT ブローカーの URL 、ポート、および認証情報を確認する
  
* トピック名に特殊文字が含まれていないか確認する
  
* QoS レベルを 0 に下げることを試みる

### 5. サブスクリプションが自動的に非アクティブになる

**原因：**

* 通知の送信先が `NOTIFICATION_AUTO_PAUSE_AFTER_MS`（デフォルト 1 時間）の間、一時的なエラー（5xx 、429 、タイムアウト）を返し続け、正常な配信が行われない場合（#3080）。その後 GeonicDB はサブスクリプションの `status` を `inactive` に設定し、`autoDisabledAt`（GeonicDB 拡張）を記録することで、Context Brokerによる自動一時停止と手動一時停止を区別できるようにする。
  
* `404` ／ `410` を返す Web Push の送信先は、`status` を `inactive` ではなく `failed` に設定する（#3014）。

**確認方法：**

* サブスクリプションを `GET` する：`status` が `inactive`（NGSI-LD では `paused` として表示）であり、`autoDisabledAt` が存在している
  
* CloudWatch メトリクス `GeonicDB/SubscriptionAutoPaused` ／アラーム `subscription-auto-paused`

**解決策：**

* 通知の送信先を修正して 2xx で応答するようにする
  
* サブスクリプションを `active` に戻す（NGSIv2 では `status: "active"` を指定して `PATCH` し、NGSI-LD では `isActive: true` を指定する）。これにより `autoDisabledAt` と連続失敗カウントがクリアされる

### ファンアウトの可観測性（#3688 ／ #3173 C5）

SubscriptionMatcher （Lambda パス）は、ファンアウト試行ごとに EMF メトリクスを出力する：`GeonicDB` ネームスペース内の `SubscriptionMatcherNotifiable` ／ `Sent` ／ `Failed` ／ `SqsBatchFailed` ／ `Duration`（ミリ秒）。アラーム `geonicdb-<env>-subscription-matcher-duration-p99` は、Lambda の `Duration` p99 がタイムアウトの 80% （Globals Timeout 30s で 24000ms ）を 3 回連続する 5 分間で超えた場合に発火し、既存の `subscription-matcher-errors`（15 分間の Errors ）アラームより早期の警告シグナルとなる。メトリクス名としきい値は `docs/QUOTAS.md`（fanout 観測性）に記載されている。スタンドアロン（`npm start` ／ E2E ）はプロセス内配信を使用するため、これらのメトリクスは出力されない。

***

## 関連ドキュメント


* [API Common Specification](../api-reference/endpoints.md) - REST API ドキュメント
  
* [API\_NGSIV2.md](../api-reference/ngsiv2.md) - NGSIv2 サブスクリプション API リファレンス
  
* [API\_NGSILD.md](../api-reference/ngsild.md) - NGSI-LD サブスクリプション API リファレンス
  
* [EVENT\_STREAMING.md](./subscriptions.md) - WebSocket イベントストリーミング
