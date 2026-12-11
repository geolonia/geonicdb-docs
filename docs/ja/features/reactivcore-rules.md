---
title: "ReactiveCore Rules"
description: "Reactive automation rules based on entity changes"
outline: deep
---
# ReactiveCore Rules

GeonicDB の **ReactiveCore Rules** は、エンティティの変更を自動的に検出し、定義されたルールに基づいてアクションを実行するリアクティブ自動化機能です。Change Streams を介して MongoDB の変更をリアルタイムで監視し、ルールの条件に一致した際に自動処理を実行します。

## 目次


* [概要](#overview)
  
  * [主要機能](#主要機能)
    
  * [有効化](#有効化)
    
  * [ローカル開発環境でのテスト](#ローカル開発環境でのテスト)
    
  * [使用例](#use-cases)
    
* [アーキテクチャ](#アーキテクチャ)
  
* [ルール構造](#ルール構造)
  
* [条件](#条件)
  
* [アクション](#アクション)
  
* [テンプレート変数](#template-variables)
  
* [Rules API](#rules-api)
  
* [例](#examples)
  
* [制限事項](#limitations)
  
* [トラブルシューティング](#トラブルシューティング)

***

## 概要

### 主要機能


* **自動エンティティ処理**: エンティティの作成、更新、削除を検出し、自動的にアクションを実行
  
* **柔軟な条件設定**: 属性値、パターンマッチング、変更検出、時間範囲、エンティティタイプに基づいた条件を指定
  
* **複数のアクションをサポート**: 派生エンティティの作成、属性の更新、属性の削除、通知の送信、Webhook の呼び出し
  
* **テンプレート変数**: `${entity.id}`、`${attribute.temperature.value}` などを使用して動的に値を参照
  
* **優先度制御**: 複数のルールがマッチした場合、優先度の昇順で実行
  
* **テナント分離**: テナントごとに独立したルール管理

### 有効化

環境変数で ReactiveCore Rules を有効化します(デフォルトでは無効)。

```bash
export RULES_ENABLED=true
```

> **注意 (#1304)**: ホスト名ルーティングされたデプロイメント(マルチサブドメイン構成の専用 DB)でもルールは実行されます。API 経由のエンティティ変更はリクエストスコープでイベントを発行し、発生元デプロイメントの情報(`deployment.hostname`)を運んで rules ワーカーが正しい DB のルールを評価・実行します(アクションによる派生エンティティも同じ DB に作成されます)。**制限**: デプロイメント DB への直接 DB 書き込み(API を経由しない変更)はルールをトリガーしません — change stream によるバックアップ監視はデフォルト DB のみです。

### ローカル開発環境でのテスト

以下の手順に従って、ローカル開発環境で ReactiveCore Rules を試してください。

#### 1. ローカルサーバーを起動する

ローカルサーバーを起動します。MongoDB は自動的にレプリカセットモードで起動し、Change Stream Watcher も自動的に有効になります。

```bash
npm start
```

起動時には、以下のような出力が表示されます。

```text
━━━ ReactiveCore Rules - Change Stream Started ━━━
Watching for entity changes...
```

エンティティの変更が自動的に監視され、ルールの実行準備が整いました。

#### 2. ルールを作成する

Rules API を使用してルールを作成します。

```bash
# Rule to create a warning entity when a temperature sensor exceeds 30 degrees
curl -X POST "http://localhost:3000/rules" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <accessToken>" \
  -d '{
    "name": "High Temperature Alert",
    "description": "Automatically create a warning entity when temperature exceeds 30 degrees",
    "conditions": [
      {
        "type": "entityType",
        "entityTypes": ["TemperatureSensor"]
      },
      {
        "type": "value",
        "attributeName": "temperature",
        "operator": ">",
        "value": 30
      }
    ],
    "actions": [
      {
        "type": "createEntity",
        "entityId": "urn:ngsi-ld:Alert:${entity.id}",
        "entityType": "Alert",
        "attributes": {
          "severity": "high",
          "message": "Temperature exceeded 30°C",
          "sourceEntity": "${entity.id}"
        }
      }
    ],
    "priority": 10
  }'
```

#### 3. エンティティを作成または更新してルールをトリガーする

Entity API を使用してエンティティを作成します。

```bash
# Create a sensor with a temperature of 31 degrees (rule will be triggered)
curl -X POST "http://localhost:3000/v2/entities" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: test" \
  -d '{
    "id": "urn:ngsi-ld:TemperatureSensor:001",
    "type": "TemperatureSensor",
    "temperature": {
      "value": 31,
      "type": "Number"
    }
  }'
```

#### 4. Change Stream の出力を確認する

`npm start` を実行しているターミナルには、以下のような出力が表示されます。

```text
━━━ Entity Change Detected ━━━
Event: entity.created
Entity: urn:ngsi-ld:TemperatureSensor:001 (TemperatureSensor)
Changed attributes: temperature
Executing ReactiveCore Rules...
✓ Rules processed successfully
```

#### 5. 派生エンティティが作成されたことを確認する

```bash
# Verify that the alert entity was automatically created
curl -X GET "http://localhost:3000/v2/entities?type=Alert" \
  -H "Fiware-Service: test"
```

レスポンス例:

```json
[
  {
    "id": "urn:ngsi-ld:Alert:urn:ngsi-ld:TemperatureSensor:001",
    "type": "Alert",
    "severity": {
      "type": "Property",
      "value": "high",
      "metadata": {}
    },
    "message": {
      "type": "Property",
      "value": "Temperature exceeded 30°C",
      "metadata": {}
    },
    "sourceEntity": {
      "type": "Relationship",
      "object": "urn:ngsi-ld:TemperatureSensor:001",
      "metadata": {}
    }
  }
]
```

#### 注記


* **自動起動**: `npm start` を実行するだけで MongoDB (レプリカセットモード) と Change Stream Watcher が自動的に起動します。
  
* **レプリカセットモード**: MongoDB は Change Stream が必要とするためレプリカセットモードで起動します (Change Stream はスタンドアロン MongoDB モードでは動作しません)。
  
* **Resume Token**: サーバーを停止して再起動しても、Change Stream の処理は停止した場所から再開されます (resume token は MongoDB に保存されます)。
  
* **リアルタイム処理**: エンティティが作成または更新されると、Change Stream は即座にルールを実行します。
  
* **バックグラウンド実行**: Change Stream は HTTP サーバーと並行してバックグラウンドで実行されます。

### ユースケース


1. **派生エンティティの自動生成**: センサーデータから集約エンティティを自動的に作成
   
2. **属性の自動計算**: 温度と湿度から不快指数を自動的に計算して追加
   
3. **閾値監視**: 温度が 30 度を超えたら警告属性を自動的に追加
   
4. **時間ベースの処理**: 営業時間外にステータス属性を自動的に更新
   
5. **Webhook 統合**: エンティティの変更を外部システムに自動的に通知

***

## アーキテクチャ

```text
┌─────────────────────────────────────────────────────────────┐
│                    Entity Change Event                       │
│          (EntityCreated, EntityUpdated, EntityDeleted)       │
└───────────────────────────┬─────────────────────────────────┘
                            │
                            │ EntityService publishes to EventBridge
                            │ (#1119: Rule firing migrated from
                            │  scheduled change-stream to EventBridge;
                            │  #1560: the CDC worker was removed, so
                            │  EntityService is the single publisher)
                            │
┌───────────────────────────▼─────────────────────────────────┐
│              Rule Processor Handler (Lambda)                 │
│              src/handlers/rules/processor.ts                 │
│                                                              │
│  - Consumes EventBridgeRule for                              │
│    EntityCreated / EntityUpdated / EntityDeleted             │
│  - Forwards EntityChangeEvent to RuleEngineService           │
│                                                              │
│  Local / standalone:                                         │
│    local-server.ts watches the MongoDB Change Stream and     │
│    invokes RuleEngineService directly. The E2E suite reuses  │
│    the production handler via `@rules-auto-fire` hook for    │
│    parity between local and Lambda paths.                    │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│                   RuleEngineService                          │
│            src/core/rules/rule-engine.service.ts             │
│                                                              │
│  1. Retrieves active rules for the tenant                    │
│  2. Evaluates conditions for each rule                       │
│     - evaluateCondition() (recursive)                       │
│     - value, pattern, change, time, entityType              │
│     - and, or, not (logical operators)                      │
│  3. Sorts matched rules by priority                          │
│  4. Executes actions for each rule sequentially              │
│     - executeAction()                                       │
│     - createEntity, updateAttribute, deleteAttribute        │
│     - sendNotification, webhook, appendToTemporal           │
└───────────────────────────┬─────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────┐
│                  Action Execution                            │
│                                                              │
│  - EntityService: entity operations                          │
│  - TemporalService: time-series data recording              │
│  - HTTP Client: Webhook invocation                           │
│  - EventBridge: subscription notification delivery           │
└─────────────────────────────────────────────────────────────┘
```

### 処理フロー


1. **エンティティ変更検出**
   
   * Lambda 上:`EntityService` は `EntityCreated/Updated/Deleted` を EventBridge に直接公開します。`RuleProcessorFunction` は EventBridgeRule によって起動され、`EntityChangeEvent` を構築します
     
   * ローカル / スタンドアロン上:`local-server.ts` は MongoDB Change Stream を追跡し、**ReactiveCore Rules** 用に同じ `EntityChangeEvent` をプロセス内で構築します。サブスクリプション通知は `EntityService` → `LocalEventBusPublisher` → `emitEntityChangeForSubscription` (#2337) を使用し、AWS EventBridge パスと同じリッチペイロード(`previousAttributes` を含む)を生成します。Change Stream はもはやサブスクリプションソースではありません — 物理削除には `fullDocument` がないため、そのパスはテナントを `'unknown'` に設定し、`entityDeleted` / `attributeDeleted` 通知を暗黙的に破棄していました
     
   * **#3827**:ルール評価の前に、共有コンシューマーの入口は、`(createdAt, version)` が DB 内のエンティティよりも古い**古い**イベントを破棄します。これにより、順序が乱れた古いスナップショットがアクション(ライトバックを含む)を駆動することを防ぎます。配信が競合すると中間イベントが省略される場合があります。履歴には Temporal を使用してください。`version` を持たないレガシーイベントは引き続き処理されます(移行中はフェイルオープン)
     
   * **#1560**:レガシーの `ChangeStreamProcessorFunction` は削除されました。これは change-stream 由来のイベントを同じ EventBridge ファンアウトに再公開していたため、`EntityService` が直接公開を開始すると(#738)、すべての `insert`/`update`/`delete` がルールとサブスクリプションを**2回**発火させることになりました。実際には 2026-03-08 以降 100% 失敗していました(再開トークンが oplog ウィンドウを超えて期限切れになり、ハンドラーにリカバリーパスがなかった)ため、重複は実現しませんでした — 壊れていることだけがそれを防いでいました。AWS 上では、`EntityService` → `IEventPublisher` が現在唯一のパブリッシャーです。ローカル/スタンドアロンでは、`LocalEventBusPublisher` がデフォルト DB のサブスクリプションソースであり、Change Stream はルール専用のままなので 2 つのパスは分離されたままです(#2337 / #1304)。リグレッションガード(`tests/unit/infrastructure/single-entity-event-publisher.test.ts`)は、2 番目の EventBridge パブリッシャーが再出現することを禁止します
     

2\. **ルール評価**

* テナントと servicePath のアクティブなルールを**2つの境界付きフレーム**で取得します(#3957):
  
  * **グローバルフレーム**(`tenantId: null`):`RULE_ENGINE.MAX_GLOBAL_RULE_FETCH_PER_EVENT` / `MAX_GLOBAL_RULE_EVALUATIONS_PER_EVENT` まで
    
  * **テナントフレーム**(テナント固有):`RULE_ENGINE.MAX_TENANT_RULE_FETCH_PER_EVENT` / `MAX_TENANT_RULE_EVALUATIONS_PER_EVENT` まで
    
* 各フレーム内で、選択順序は `priority` 昇順、次に `ruleId` 昇順(決定論的なタイブレーク)
  
* フレームの上限を超えるルールは**警告付きでスキップされます**(フェイルクローズ)。フレームが過剰に登録されている場合、低優先度 / 高 `ruleId` ルールの永続的なスキップが予想されます — アクティブなルールを減らすか、発火する必要があるルールの**数値 `priority` を下げてください**(小さい値 = 高優先度)
  
* **#3957 / dual-write**:`hasActiveAppendToTemporalRule`(Entity API temporal dual-write スキップ)は、同じ境界付きフレーム内のルールのみを検査します。上限外の `appendToTemporal` ルールは dual-write を抑制しません — そうしなければ、ルールも dual-write も履歴を記録しません
  
* テナントルールの洪水はグローバルフレームを枯渇させることはできません(逆も同様)。別のテナントのイベントは、そのテナント独自のフレームを独立してロードします
  
* 各**選択された**ルールの条件を評価します(AND 結合)
  
* マッチしたルールを `priority`、次に `ruleId` でソートします

3\. **アクション実行**

* 各ルールのアクションを順次実行します
  
* テンプレート変数を実際の値に置換します
  
* エラーが発生した場合でも、他のアクションは実行を継続します

***

## ルール構造

### ルールインターフェース

```typescript
interface Rule {
  ruleId: string;           // Unique identifier for the rule
  name: string;             // Rule name
  description?: string;     // Description
  tenantId: string | null;  // Tenant ID (null = applies to all tenants)
  servicePath: string;      // Service path (e.g., "/sensors")
  conditions: RuleConditionUnion[];  // Array of conditions (AND-joined)
  actions: RuleActionUnion[];        // Array of actions (executed sequentially)
  isActive: boolean;        // Enabled/disabled
  priority: number;         // Priority (lower value = higher priority)
  cooldownSeconds?: number; // Cooldown period (seconds) - prevents infinite loops
  createdAt: Date;
  updatedAt: Date;
}
```

### 基本的なルールの例

```json
{
  "name": "High Temperature Warning",
  "description": "Add a warning attribute when temperature exceeds 30 degrees",
  "servicePath": "/sensors",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">",
      "value": 30
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "alert",
      "value": "HIGH_TEMPERATURE"
    }
  ],
  "isActive": true,
  "priority": 10
}
```

***

## 条件

条件は、ルールが一致するかどうかを決定します。複数の条件は AND 結合されます。

### JSON-LD 語彙 (`@context`

) — GeonicDB 拡張 (#1973)

`POST /rules` および `PATCH /rules/{ruleId}` は、オプションの `@context` を受け付けます(リクエストボディ内、または JSON-LD `Link` ヘッダーとして。両方が提供された場合はボディが優先されます)。これは**ルール自身の条件名がどの語彙で記述されているか**を宣言します。

重要な理由:NGSI-LD エンティティは、属性名とエンティティタイプの *正規* 形式で保存されます(書き込み側の `@context` を通じて展開されます)。ルールが異なる用語で同じ IRI を綴る場合 — 例えば、ルールでは `warmth`、書き込み側では `temperature` で、両方とも `https://example.org/vocab/temp` にマッピングされる場合 — `@context` がなければ**暗黙的に決して発火しません**。エラーは発生せず、ルールは単にマッチしません。

```json
{
  "@context": { "warmth": "https://example.org/vocab/temp" },
  "name": "High temperature warning",
  "conditions": [{ "type": "change", "attributeName": "warmth" }],
  "actions": [ /* ... */ ]
}
```

GeonicDB が `@context` で行うこと:


* 作成/更新時に、各条件の `attributeName`(`value` / `pattern` / `change`)と `entityTypes`(`entityType`)の正規形式が計算され、逐語的な値とともに `canonicalAttributeName` / `canonicalEntityTypes` として保存されます。ネストされた `and` / `or` / `not` ツリーも走査されます。
  
* 評価時には、マッチングは両側で**逐語的 ∪ 正規**を使用します。`@context` なしで作成されたルールは正規形式を持たず、以前と全く同じ動作をします — この変更は厳密な上位集合なので、**既存のルールにバックフィルは不要**です。
  
* これら2つのフィールドは**サーバー計算**です。クライアントがこれらに対して送信した値は破棄され、再計算されます。
  
* \*\*`@context` 自体がルールに保存されます。\*\*後の更新で `conditions` を `@context` を提供せずに置き換える場合、保存されたものが再利用されます(`supplied ?? stored`)。これがなければ、ルールを `GET` して、そのまま `PATCH` で戻す — `@context` は `GET` レスポンスの一部ではありません — と、暗黙的に正規形式が削除され、ルールは他の語彙のエンティティで全くエラーなしに発火しなくなります。これはまた、`@context` の概念を持たないエントリポイント(MCP `config` ツール)がルールをダウングレードすることなく更新できることも意味します。
  
* `PATCH` で `@context` を提供すると、それと一緒に送信する条件について保存されたものが置き換えられます。これはリクエストが `@context` を**宣言**したかどうかで決まり、何に解決されたかではありません — したがって、コアコンテキストのみを宣言すると、暗黙的にそれに負けるのではなく、保存された語彙がクリアされます。これがルールをコア語彙に戻す唯一の方法です。
  
* `PATCH` は、それと一緒に送信する `conditions` および/または `actions` に `@context` を適用します。`conditions` または `actions` のどちらも**なしで** `@context` を送信すると、暗黙的に無視されるのではなく `400` で拒否されます(#2260 は、`actions` が独自の正規形式を獲得したときに、これを「`conditions` なし」から拡大しました — そうでなければ、`conditions` にも触れずにアクションの語彙をリダイレクトする方法がありませんでした)。
  
* ボディ `@context` と `Link` ヘッダーの両方が存在する場合、**ボディが優先されます — ボディがコアコンテキストのみを宣言する場合も含めて**。優先順位は、ボディが `@context` を持っているかどうかで決まり、非コア語彙に解決されたかどうかではありません。
  
* **`@context` の解決中の `400` 失敗 — そしてそれらのみ — がこのエンドポイント独自のエラー語彙で報告されます**(`{"error": "BadRequest"}`)、これは `/rules` からの他のすべての `400` と一致します。`400` でないものは、そのステータス**と** NGSI-LD エラー識別子の両方を保持します:到達不可能な `@context` は `504` を `{"error": "https://uri.etsi.org/ngsi-ld/errors/LdContextNotAvailable"}` とともに返し、アウトバウンドレート制限は `429` を返します。これらを `400` に折り畳むと、クライアントは「あなたの入力が間違っている」と「後で再試行してください」を区別できなくなります。
  
* エンティティレベルのフィールド名 `"id"` および `"type"`(`value` / `pattern` 条件で使用可能)は決して正規化されません — これらは属性ではなく、エンティティ自体をアドレスします。
  
* `celExpression` 条件は書き換えられません:式は不透明な文字列であり、構造化された属性名フィールドではありません。
  
* **アクションも正規化されます(#2260)**、同じルール `@context` と、上記の条件と同じサーバー計算/逐語的保存パターンを使用します:`updateAttribute` / `deleteAttribute` `attributeName`(→ `canonicalAttributeName`)、`createEntity` `entityType`(→ `canonicalEntityType`)およびその `attributes` オブジェクトのキー(→ `canonicalAttributeNames`、実際に異なるキーのみを保持する逐語的キー → 正規キーマップ)、および `appendToTemporal` `attributes`(→ `canonicalAttributeNames`)。条件マッチングとは異なり、書き込みには逐語的 ∪ 正規の和集合ではなく**単一の**保存形式が必要です — **NGSI-LD** エンティティをターゲットとする `createEntity` / `updateAttribute` / `deleteAttribute` / `appendToTemporal` は、正規形式が存在する場合はそれを使用し、逐語的にフォールバックします。**NGSIv2** のターゲットでは常に逐語的を使用します。なぜなら、NGSIv2 には `@context` の概念がなく、そこで正規化すると属性が NGSIv2 API から到達不可能になるからです。`${...}` テンプレートを含む値(例:`${entity.type}`)は決して折り畳まれません — テンプレートはアクション実行時に展開され、展開結果はすでにトリガーエンティティの保存された(正規)値なので、リテラルテンプレート文字列を折り畳むのは無意味です。`sendNotification` / `webhook` にはエンティティ属性名やタイプが含まれないため、影響を受けません。`webhook` アクションの `body` は任意の JSON であり、エンティティ属性ではないため、折り畳まれません。逐語的は変更されずに保存されるため、`GET /rules/{ruleId}` → 未修正の `PATCH` ラウンドトリップはデータを失わず、条件がすでに持っていたラウンドトリップ保証と一致します。

ReactiveCore Rules は GeonicDB 拡張であるため、`/rules` は `@context` ソースを `Content-Type` に結びつける ETSI GS CIM 009 条項 6.3.5 のルールに拘束されません。ボディはデフォルトの `application/json` コンテンツタイプで受け付けられます。

### 条件タイプ

| Type            | Description                                   | Use Case                                         |
| --------------- | --------------------------------------------- | ------------------------------------------------ |
| `value`         | Attribute value comparison                    | `temperature > 30`                               |
| `pattern`       | Regular expression match                      | `name matches "Sensor.*"`                        |
| `change`        | Whether an attribute has changed              | `temperature was updated`                        |
| `time`          | Time range check                              | `09:00 to 18:00`                                 |
| `entityType`    | Entity type                                   | `["Sensor", "Actuator"]`                         |
| `eventType`     | Trigger event type (CREATE / UPDATE / DELETE) | `["create"]`, `["create", "delete"]`             |
| `celExpression` | CEL expression                                | Complex calculations, multi-attribute evaluation |
| `and`           | Logical AND                                   | All conditions are true                          |
| `or`            | Logical OR                                    | At least one condition is true                   |
| `not`           | Logical NOT                                   | Condition is false                               |

### 1. Value Condition

属性の値を比較します。エンティティ属性名に加えて、エンティティレベルのフィールド `"id"` と `"type"` も `attributeName` に指定できます。

> **NGSI-LD マルチ属性 (GeonicDB 拡張、#2785):** 属性が複数のインスタンス (`datasetId`) を持つ場合、値 / パターン条件は `resolveDefaultInstance` によって選択された**デフォルトインスタンス**(`datasetId` なし、それ以外は最初のインスタンス)を評価します。これは GeonicDB のルール評価規則であり、NGSI-LD の `options=keyValues` とは同一ではありません。`options=keyValues` は `dataset` 構造内のすべてのデータセット(`@none` を含む)を表現する可能性があります。デフォルト以外のインスタンスの更新でも変更イベントが発生し、`change` 条件(名前の一致)を満たすことができますが、`${attribute.<name>.value}` と CEL の `attribute.<name>.value` は常にデフォルトインスタンスを読み取ります。インスタンスごとのセレクタ(例: `${attribute.x@datasetId}`)はスコープ外です。

```typescript
interface ValueCondition {
  type: 'value';
  attributeName: string;  // Attribute name, or "id" / "type"
  operator: '==' | '!=' | '>' | '<' | '>=' | '<=';
  value: string | number | boolean;
}
```

**例**:

```json
{
  "type": "value",
  "attributeName": "temperature",
  "operator": ">",
  "value": 30
}
```

エンティティ ID によるフィルタリングの例:

```json
{
  "type": "value",
  "attributeName": "id",
  "operator": "==",
  "value": "urn:ngsi-ld:Sensor:001"
}
```

### 2. Pattern Condition

属性値を正規表現と照合します。エンティティ属性名に加えて、エンティティレベルのフィールド `"id"` と `"type"` も `attributeName` に指定できます。

```typescript
interface PatternCondition {
  type: 'pattern';
  attributeName: string;  // Attribute name, or "id" / "type"
  pattern: string;  // Regular expression pattern
}
```

**例**:

```json
{
  "type": "pattern",
  "attributeName": "name",
  "pattern": "^Sensor.*"
}
```

パターンによるエンティティ ID のフィルタリングの例:

```json
{
  "type": "pattern",
  "attributeName": "id",
  "pattern": "urn:ngsi-ld:WaterLevelSensor:.*"
}
```

### 3. Change Condition

特定の属性が変更されたかどうかをチェックします。

```typescript
interface ChangeCondition {
  type: 'change';
  attributeName: string;
}
```

**例**:

```json
{
  "type": "change",
  "attributeName": "status"
}
```

### 4. Time Condition

現在時刻が指定された範囲内に収まっているかどうかをチェックします。

```typescript
interface TimeCondition {
  type: 'time';
  startTime?: string;  // "HH:mm" format
  endTime?: string;    // "HH:mm" format
  timezone?: string;   // IANA timezone (e.g., "Asia/Tokyo")
}
```

**例**:

```json
{
  "type": "time",
  "startTime": "09:00",
  "endTime": "18:00",
  "timezone": "Asia/Tokyo"
}
```

### 5. Entity Type Condition

エンティティタイプをチェックします。

```typescript
interface EntityTypeCondition {
  type: 'entityType';
  entityTypes: string[];  // List of matching types
}
```

**例**:

```json
{
  "type": "entityType",
  "entityTypes": ["TemperatureSensor", "HumiditySensor"]
}
```

**型名の表記ゆれ (#2125)**: 照合は NGSI-LD core 語彙で正規化してから行われます。短縮名
`TemperatureSensor` と、それが展開される `https://uri.etsi.org/ngsi-ld/default-context/TemperatureSensor`
は**同一の型**として扱われ、どちらの表記で書いてもマッチします
(ETSI GS CIM 009 clause 4.4 の `@vocab` フォールバック)。別の名前空間の同名 IRI
(例 `https://example.org/vocab/TemperatureSensor`) は別の型であり、マッチしません。

同じ正規化はループ検出 (action が trigger と同じ型のエンティティを作る自己発火の防止) にも
適用されます。なお Rules API には `@context` の受け口が無いため、テナント固有の `@context` が
定義する term (core 語彙にない写像) は解決されません (#1973)。

### 6. Event Type Condition

変更を引き起こしたトリガーイベントでフィルタリングします。内部イベント名(`EntityCreated` / `EntityUpdated` / `EntityDeleted`)を小文字のトークン `create` / `update` / `delete` にマッピングします。

```typescript
interface EventTypeCondition {
  type: 'eventType';
  eventTypes: Array<'create' | 'update' | 'delete'>;
}
```

**ユースケース**:


* エンティティ作成時にのみアクションを実行する(例:`GeoJSON` が作成されたときにのみ `ActivityLog` を書き込む)
  
* 削除時にのみクリーンアップを実行する
  
* 更新によって引き起こされるカスケード書き込みをスキップする

**例**:

作成のみ:

```json
{
  "type": "eventType",
  "eventTypes": ["create"]
}
```

作成または削除(更新を除外):

```json
{
  "type": "eventType",
  "eventTypes": ["create", "delete"]
}
```

`entityType` と組み合わせて特定のタイプにスコープを絞る:

```json
{
  "type": "and",
  "conditions": [
    { "type": "eventType",  "eventTypes": ["create"] },
    { "type": "entityType", "entityTypes": ["GeoJSON"] }
  ]
}
```

> **注意**: UPDATE イベントでの属性レベルのフィルタリングについては、`change` と組み合わせて使用してください(例:`{type: "change", attributeName: "status"}`)。CREATE / DELETE の場合、`changedAttributes` は undefined であるため、`change` は常に false と評価されます。

### 7. CEL 式条件

[Common Expression Language (CEL)](https://github.com/google/cel-spec) を使用した柔軟な条件式。複雑な計算、文字列操作、複数の属性の組み合わせ評価をサポートします。

```typescript
interface CelExpressionCondition {
  type: 'celExpression';
  expression: string;  // CEL expression (max 1000 characters)
}
```

**包含のネスト制限 (#3656)**: 包含マクロ(`all` / `exists` / `exists_one` / `map` / `filter`)は最大 2 レベルまでネスト可能です(`RULE_ENGINE.CEL_MAX_COMPREHENSION_DEPTH`)。これは、反復回数がレベルごとに乗算され、CEL 評価が同期的であるためです。ネストはマクロ本体でのみカウントされます(レシーバーは一度だけ評価されます)。`cel.bind(v, value, expr)` でバインドされた変数は、参照されるたびに `value` のネスト深度をカウントするため、`cel.bind` でネスト制限を回避することはできません。

**評価バジェット (#3958)**: ネスト深度とは独立して、各**ルール評価**は CEL コストバジェット(`RULE_ENGINE.CEL_EVALUATION_BUDGET_PER_RULE`、デフォルト 100,000)を共有します。課金には以下が含まれます:


* 包含の反復ごとに **1**(量化子 / map / filter ループステップ)
  
* `==` / `!=` / `in` / `<` / `<=` / `>` / `>=` および `+` 連結(list / map / bytes / 長い文字列)に対するコンテナオペランドの**input-size**(**ネストされたコンテナは再帰的に課金される**ため、大きなリストを外側のリストでラップしてもバジェットを回避できません。スカラーおよび `CEL_EVALUATION_STRING_COST_THRESHOLD` 未満の短い文字列はサイズコストを追加しません — 反復がそれらをカバーします。長い文字列は文字数によって課金され、長い共通プレフィックスをたどる順序付き文字列比較も含まれます)。インデックス(`[]`)は O(1) でありサイズ課金されません
  
* サイズ依存メソッド(`contains` / `startsWith` / `endsWith` / `indexOf` / `lastIndexOf` / `matches` / `split` / `join` / `lowerAscii` / `upperAscii` / `trim` / `size` / `substring` / bytes `at` / `json` / `hex` / `base64` / `string` / timestamp タイムゾーンメソッド(`getHours(tz)` など))およびグローバル関数(`size` / `bytes` / `string` / `double` / `int` / `uint` / `bool` / `duration` / `timestamp`)に対する**string-scan / decode / parse** コスト、さらに GeonicDB `within()`(ポリゴンリング長は GeoJSON 検証の**前に**課金されるため、`||` によって吸収される未閉鎖リングの例外ではバジェットを回避できません)
  
* **ランタイムコンテキストリリース**: 各評価後、`cel.bind` / 包含 `OverlayContext` 親参照(`#parent` / `iterValue` / `accuValue`)はクリアされるため、キャッシュされたクロージャが最後の入力を保持することはできません
  
* **既知の制限(フェイルクローズド)**: 長さが異なるリストの等価性は、CEL が長さチェック後に false を返せる場合でも `size(a)+size(b)` を課金します。バジェットより長い属性リストに対する深度 1 のルールは発火を停止する可能性があります。`duration(string)` / `timestamp(string)` / `getHours(tz)`(および関連ゲッター)へのタイムゾーン引数に対して **`CEL_EVALUATION_TEMPORAL_PARSE_MAX_LENGTH` (64) より長い時間文字列引数**は、基礎となるパーサー / `toLocaleString` が実行される**前に**即座にバジェット超過を強制します(cel-js duration バックトラッキングと無効なタイムゾーン ID は、それ以外の場合、超線形であり `|| true` によって吸収される可能性があります)

深度 2 の純粋な二重反復は √100000 ≈ 315 要素付近で制限されます。大きなリストを比較する深度 2 の式(例: L=315 で A/B が 50,000 要素)は、反復回数だけで収まる場合でもサイズ課金によってバジェットを超過します。バジェットが超過すると、条件は**評価不可能**として扱われます(#3656 と同じフェイルクローズドラッチ): ルールは発火せず、ラップする `not` もそれを発火に反転できません。**破壊的変更**: (1) 大きな属性リスト(100,000 要素以上)に対する深度 1 のルールで以前は評価されていたものが、スキップされる可能性があります。(2) 64 文字より長い `duration` / `timestamp` / タイムゾーン文字列(病的な数字のみまたはジャンクタイムゾーン ID を含む)を渡すルールは、評価時にスキップされます。無制限の包含または無制限の時間文字列に依存するのではなく、属性値のフィルタリング / ページング、短い Go スタイルの duration(`"1h30m"`)、ISO-8601 timestamps、短い IANA タイムゾーン ID(`"UTC"`、`"Asia/Tokyo"`)を優先するか、ルール間で作業を分割してください。

**値増殖制限 (#3662)**: ネスト深度とは独立して、CEL 式は静的に `size ≤ b + s·S + Σ e_k·E_k` として推定されます(S = `attribute.*` などの自由入力、E\_k = map 反復シンボル)。cel-js が入力依存サイズを乗算できる唯一の場所は、`map`/`filter` 累積と `list.join(sep)` です。これらの乗数は**入力非依存**でなければなりません:


* **`join(sep)`**: `sep` は定数(リテラルのみ)でなければなりません。`xs.join(attribute.y.value)` は拒否されます。
  
* **`map` 変換**: 変換は、自身の反復変数とリテラルのみに依存できます。`xs.map(a, a + attribute.y.value)` は拒否されます。述語位置(`all` / `exists` / `filter` 述語 / `map` のオプション述語)は、依然として自由入力を参照できます。
  
* **フィールド / インデックスアクセス**(`.k`、`[0]`): 親式のサイズ推定を継承します(係数のリセットはありません)。したがって、`cel.bind` 内で `{"k": v+v}.k` をチェーンすると依然として倍増します。
  
* 任意のノードで有効係数 `s+Σe` が `RULE_ENGINE.CEL_MAX_VALUE_GROWTH_FACTOR` (64) を超える場合、または join/map 乗数が入力依存の場合、式は拒否されます。要素ごとに 64 文字以上のリテラルを追加すると(例: `xs.map(a, a + "<64 chars>")`、係数 `1+64`)、係数を超過します。63 文字はまだ通過するギリギリのラインです。
  
* 空の `map` 変換(`""` / `[]` / `{}`)でも要素サイズ ≥ 1 としてカウントされるため、後続の `join`/`map` で係数をゼロにすることはできません。
  
* バイトおよび数値リテラルは、その長さ / 桁数を定数項に寄与します(したがって、`string(b"…")` は長い定数を係数を超えて密輸することはできません)。
  
* リスト / マップリテラルは、コンテナコスト `CEL_VALUE_CONTAINER_WEIGHT + elementCount` を追加します(デフォルトウェイト 4。空の `[]` / `{}` はウェイトとしてカウントされます)。`timestamp` / `duration` は同じウェイトを使用します(V8 Date/object 対 char サイズ)。13 個のシングルトンラッパーの深いネストは拒否されます。12 がギリギリのラインです。`.map(c, [c])` のチェーンは各ステップで (weight+2) を乗算します(3 チェーンは拒否、2 は許可)。
  
* `string(<入力非依存>)` および `now()` は、少なくとも 24 文字と推定されます(int64/double / ISO-8601 上限)。
  
* 固定サイズの結果を返す関数(`size` / `int` / `double` / `getHours` / GeonicDB `distance` / `within` / `dayOfWeek` など)は、定数サイズとして許可リストに登録されています。未知の関数名は拒否されます(フェイルクローズド)。
  
* **既知の制限**: (1) 係数は UTF-16 コードユニットベースです。UTF-8 / `upperAscii` はバイトを最大約 4 倍に膨張させる可能性があります。(2) `string(<入力依存数値>)` は、int/double を要素ごとに最大 24 文字に拡張できます(例: int64 入力に対する `xs.map(a, string(a))`)。


* 包含深度または値増殖制限のいずれかを超える式を持つルールの作成または更新は、`400` で拒否されます。
  
* 評価バジェット(#3958)は**ランタイムのみ**(属性リストの長さは作成時に不明): 作成 / 更新は依然として深度 2 の式を受け入れます。過大な入力は評価時にスキップされます。
  
* 制限を超える式で**既に保存されている**ルールは、ロード時に拒否されません: その条件が**評価される**とき、式はスキップされ(マッチしないものとして扱われ)、`unevaluableConditionEncountered` が設定されるため、ラップする `not` がそれを発火に反転することはできず、警告がログに記録されます。このようなルールは、よりフラットな式で再保存してください。同じ評価不可能ラッチは、評価バジェットが超過した場合(#3958)にも適用されます。

**`matches()` ReDoS ガード (#3935)**: CEL `string.matches(string)` は、同じ `validateRegexPattern` / `compileStoredRegex` チェック(#1948)および `SECURITY.MAX_REGEX_INPUT_LENGTH` (1024) のレシーバー長上限によって保護されています。後方参照を介して次数 3+ の重複反復チェーンを形成するパターン — 例: `(.*)(.*)\1x`、`^(\d+)(\d+)\1$` — は、他の ReDoS の影響を受けやすいパターンと同じ方法で拒否されます。


* **作成 / 更新**: `validateRegexPattern` に失敗する**リテラル**パターンは、`400` で拒否されます。動的パターン(`x.matches(attribute.p.value)`)は受け入れられます。ランタイムレイヤーがそれらを保護します。
  
* **評価**: 安全でないパターンまたは長すぎるレシーバーは、評価不可能として扱われます。ルールは `unevaluableConditionEncountered` を設定するため、ラップする `not` / そうでなければマッチする `or` の兄弟は発火**できません**。オペレーターは警告 `Rule contains an unevaluable condition`(および `CEL matches() rejected as unevaluable` と `reason`)を監視し、式を安全なリテラルまたは `pattern` 条件に書き換える必要があります。ルールごとの matches レシーバーバジェットを超える式(包含内の長いテキスト属性、多数の `||` マッチ)は、`pattern` 条件または `startsWith`/`contains` に書き換えるか、ターゲットリストを絞り込む必要があります。
  
* **移行**: 保存された `celExpression` ルールで `matches(...)` を検査します。安全でないリテラルを `validateRegexPattern` を通過するパターンに置き換えます(後方参照を固定長 / 非重複形式に展開するか、`pattern` 条件を使用します)。編集後に再保存してください。レガシーの安全でないリテラルは、修正されるまで発火しません(フェイルクローズド)。
  
* **残存リスク**: 次数 2 チェーンは #3643 に従って引き続き許可され、`MAX_REGEX_INPUT_LENGTH` (1024) によって呼び出しごとに制限されます。包含 / `||` チェーンがそのコストを乗算するのを防ぐために、各**ルール評価**には累積 matches レシーバーバジェット `RULE_ENGINE.CEL_MATCHES_RECEIVER_BUDGET_PER_RULE` (2048 文字。空のレシーバーは 1 としてカウント)があります。これを超えるとルールは評価不可能になります(フェイルクローズド、`reason: matches receiver budget exceeded` を伴う `CEL matches() rejected as unevaluable` を警告)。残存: 1 つのルールは、評価ごとに最大 2 つの 1024 文字の次数 2 マッチを費やすことができます。イベントごとに評価されるルールの数は、このガードによって制限されません。

#### CEL コンテキスト変数

| Variable                          | Description                                                                                  | Example                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `entity.id`                       | Entity ID                                                                                    | `"urn:ngsi-ld:Device:001"`                         |
| `entity.type`                     | Entity type                                                                                  | `"Device"`                                         |
| `attribute.<name>.value`          | Current attribute value (default instance for multi-attribute; GeonicDB extension, #2785)    | `attribute.temperature.value` → `35`               |
| `attribute.<name>.type`           | Current attribute type                                                                       | `attribute.temperature.type` → `"Number"`          |
| `previous.attribute.<name>.value` | Pre-change attribute value (default instance for multi-attribute; GeonicDB extension, #2785) | `previous.attribute.temperature.value` → `25`      |
| `previous.attribute.<name>.type`  | Pre-change attribute type                                                                    | `previous.attribute.temperature.type` → `"Number"` |

イベントタイプ別の `previous` のセマンティクス:

| Event           | `previous.attribute`             |
| --------------- | -------------------------------- |
| `EntityCreated` | Empty object — no previous state |
| `EntityUpdated` | Pre-update attributes snapshot   |
| `EntityDeleted` | Final attributes before deletion |

> **ヒント — `has()` でガード**: 属性が前の状態に存在しない可能性がある場合(例: `EntityCreated` 時、または新しく追加された属性の場合)、`has()` でアクセスをラップします:
>
> ```text
> has(previous.attribute.temperature) && previous.attribute.temperature.value <= 30 && attribute.temperature.value > 30
> ```
>
> 欠落しているキーに対して `has()` なしで直接アクセスすると、評価エラーが発生し、`false` として捕捉され処理されます。

#### 例

**属性値の比較:**

```json
{
  "type": "celExpression",
  "expression": "attribute.temperature.value > 30"
}
```

**複数の属性の組み合わせ:**

```json
{
  "type": "celExpression",
  "expression": "attribute.temperature.value > 30 && attribute.status.value == \"active\""
}
```

**不快指数の計算:**

```json
{
  "type": "celExpression",
  "expression": "0.81 * attribute.temperature.value + 0.01 * attribute.humidity.value * (0.99 * attribute.temperature.value - 14.3) + 46.3 > 75"
}
```

**エンティティ ID/type の条件:**

```json
{
  "type": "celExpression",
  "expression": "entity.type == \"Device\" && entity.id.startsWith(\"urn:ngsi-ld:Device:\")"
}
```

**閾値の横断(値が閾値を超えた瞬間のみ発火):**

```json
{
  "type": "celExpression",
  "expression": "has(previous.attribute.temperature) && previous.attribute.temperature.value <= 30 && attribute.temperature.value > 30"
}
```

冪等な更新(同じ値を再書き込み)は発火しません。これは `previous.attribute.temperature.value` が既に > 30 であるためです。

**状態遷移(例: `draft` → `published`):**

```json
{
  "type": "celExpression",
  "expression": "has(previous.attribute.status) && previous.attribute.status.value == \"draft\" && attribute.status.value == \"published\""
}
```

**新しく追加された属性の検出:**

```json
{
  "type": "celExpression",
  "expression": "!has(previous.attribute.description) && has(attribute.description)"
}
```

**型変更の検出(例: Text → Number):**

```json
{
  "type": "celExpression",
  "expression": "has(previous.attribute.reading) && previous.attribute.reading.type == \"Text\" && attribute.reading.type == \"Number\""
}
```

#### カスタム関数

CEL 式では以下のカスタム関数が利用可能です。これらは IoT およびスマートシティのユースケースで一般的に必要とされる地理空間計算および時間ベースの条件評価をサポートします。

##### `distance(location1, location2)` — 2 点間の距離(メートル単位)

Haversine 公式を使用した大圏距離の計算。入力は GeoJSON Point オブジェクトで、出力はメートル(Number)です。

```json
{
  "type": "celExpression",
  "expression": "distance(attribute.location.value, {\"type\": \"Point\", \"coordinates\": [139.6503, 35.6762]}) < 1000"
}
```

##### `within(location, polygon)` — ポリゴン内の点チェック

Ray casting アルゴリズムを使用したポイント・イン・ポリゴン判定。入力は GeoJSON Point と GeoJSON Polygon で、出力は Boolean です。外側のリングのみがサポートされます(穴/内側のリングはサポートされません)。また、外側のリングは閉じている必要があります(開始座標と終了座標が同じでなければなりません)。

```json
{
  "type": "celExpression",
  "expression": "within(attribute.location.value, {\"type\": \"Polygon\", \"coordinates\": [[[139.6, 35.6], [139.8, 35.6], [139.8, 35.8], [139.6, 35.8], [139.6, 35.6]]]})"
}
```

ジオフェンス退出を検出するには否定演算子を使用します:

```json
{
  "type": "celExpression",
  "expression": "!within(attribute.location.value, {\"type\": \"Polygon\", \"coordinates\": [[[139.6, 35.6], [139.8, 35.6], [139.8, 35.8], [139.6, 35.8], [139.6, 35.6]]]})"
}
```

##### `now()` — 現在時刻 (ISO 8601 文字列)

現在の UTC 時刻を ISO 8601 文字列として返します。

```json
{
  "type": "celExpression",
  "expression": "now() > attribute.createdAt.value"
}
```

##### `dayOfWeek()` — 現在の曜日 (0-6、日曜日=0)

UTC ベースの曜日を数値で返します (0=日曜日、1=月曜日、...、6=土曜日)。

```json
{
  "type": "celExpression",
  "expression": "dayOfWeek() >= 1 && dayOfWeek() <= 5 && attribute.temperature.value > 30"
}
```

##### 関数の組み合わせ

カスタム関数は、他の CEL 演算子やコンテキスト変数と自由に組み合わせることができます:

```json
{
  "type": "celExpression",
  "expression": "distance(attribute.location.value, {\"type\": \"Point\", \"coordinates\": [139.7671, 35.6812]}) < 5000 && dayOfWeek() >= 1 && dayOfWeek() <= 5"
}
```

#### 制限事項


* 式の最大長: 1000 文字
  
* CEL はチューリング不完全です (ループや再帰がありません) ので、無限ループのリスクはありません
  
* 式はブール値を返す必要があります (ブール値以外の結果は false として扱われます)
  
* 評価エラーが発生した場合、条件は false として扱われます (例外はスローされません)
  
* カスタム関数は既存の CEL 評価タイムアウト (100ms) 内で実行されます
  
* カスタム関数への無効な入力 (例: 無効な GeoJSON) はエラーになり、条件は false として扱われます

### 8. Logical Conditions

#### AND 条件

すべての子条件が真のときに真となります。

```json
{
  "type": "and",
  "conditions": [
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">",
      "value": 30
    },
    {
      "type": "value",
      "attributeName": "humidity",
      "operator": "<",
      "value": 40
    }
  ]
}
```

#### OR 条件

少なくとも1つの子条件が真のときに真となります。

```json
{
  "type": "or",
  "conditions": [
    {
      "type": "value",
      "attributeName": "status",
      "operator": "==",
      "value": "critical"
    },
    {
      "type": "value",
      "attributeName": "status",
      "operator": "==",
      "value": "error"
    }
  ]
}
```

#### NOT 条件

子条件が偽のときに真となります。

```json
{
  "type": "not",
  "condition": {
    "type": "value",
    "attributeName": "enabled",
    "operator": "==",
    "value": false
  }
}
```

***

## アクション

条件が一致したときに実行される操作です。

### アクションタイプ

| Type               | Description                | Use Case                              |
| ------------------ | -------------------------- | ------------------------------------- |
| `createEntity`     | Create a new entity        | Generate derived entities             |
| `updateAttribute`  | Update an attribute        | Add calculated results                |
| `deleteAttribute`  | Delete an attribute        | Remove unnecessary attributes         |
| `sendNotification` | Send a notification        | Notify via subscription               |
| `webhook`          | Invoke a Webhook           | Integrate with external systems       |
| `appendToTemporal` | Append to the Temporal API | Automatically record time-series data |

### 1. Entity 作成アクション

新しい Entity を作成します。

```typescript
interface CreateEntityAction {
  type: 'createEntity';
  entityId: string;               // Supports template variables
  entityType: string;             // Supports template variables
  attributes: Record<string, unknown>;  // Supports template variables
  protocol?: 'ngsiv2' | 'ngsild';  // Target protocol (default: inherit from trigger)
  servicePath?: string;              // Target servicePath (supports ${...} templates; validated
                           // against /^\/[\w/]*$/ at creation and again after substitution.
                           // For ngsild targets it is forced to '/' unless set explicitly — #1605)
  scope?: string[];                  // Target scope for ngsild (static values only — the API schema
                                     // rejects `${...}` templates; see NgsiLdScopeStringSchema)
}
```

**例**: 温度センサーデータから集約 Entity を作成

```json
{
  "type": "createEntity",
  "entityId": "summary-${entity.id}",
  "entityType": "TemperatureSummary",
  "attributes": {
    "sensorId": "${entity.id}",
    "currentTemperature": "${attribute.temperature.value}",
    "timestamp": "${attribute.temperature.metadata.timestamp.value}"
  }
}
```

**例**: クロスプロトコル — NGSIv2 センサーから NGSI-LD アラートを作成

```json
{
  "type": "createEntity",
  "entityId": "urn:ngsi-ld:Alert:${entity.id}",
  "entityType": "Alert",
  "protocol": "ngsild",
  "scope": ["${trigger.servicePath}"],
  "attributes": {
    "severity": { "type": "Property", "value": "high" },
    "source": { "type": "Relationship", "value": "${entity.id}" }
  }
}
```

### 2. Attribute 更新アクション

既存の Entity の Attribute を更新します。

```typescript
interface UpdateAttributeAction {
  type: 'updateAttribute';
  entityId: string;        // Supports template variables
  attributeName: string;
  value: unknown;          // Supports template variables
  protocol?: 'ngsiv2' | 'ngsild';  // Target protocol (default: inherit from trigger)
  servicePath?: string;    // Target servicePath (supports ${...} templates; validated
                           // against /^\/[\w/]*$/ at creation and again after substitution.
                           // For ngsild targets it is forced to '/' unless set explicitly — #1605)
  scope?: string[];        // Target scope for ngsild (static values only — schema rejects `${...}`).
                           // Applied to the entity ONLY when explicitly set (never auto-derived);
                           // an empty array is ignored rather than clearing the entity's scope
}
```

**例**: 高温警告フラグを追加

```json
{
  "type": "updateAttribute",
  "entityId": "${entity.id}",
  "attributeName": "highTemperatureAlert",
  "value": true
}
```

**例**: クロスプロトコル — 以前の `createEntity` アクションで作成された NGSI-LD ミラー Entity を更新

```json
{
  "type": "updateAttribute",
  "entityId": "urn:ngsi-ld:Alert:${entity.id}",
  "attributeName": "acknowledged",
  "value": true,
  "protocol": "ngsild"
}
```

> **`servicePath`/`scope` の解決は `createEntity` と共有されます (#1606)**: アクションが NGSI-LD をターゲットとし、明示的に `servicePath` を設定しない場合、ターゲット `servicePath` は `'/'` に強制されます — これは `createEntity` (#1605) と同じです。なぜなら、それが HTTP NGSI-LD API が Entity を検索する場所だからです。これがないと、同じルールエンジンによって作成された NGSI-LD ミラーをターゲットとする `updateAttribute`/`deleteAttribute` アクションは、それを見つけることができません (`NotFoundError`)。なぜなら、*トリガーの* servicePath で検索し続けるからです。以下の「自動 servicePath ↔ scope マッピング」を参照してください — 同じテーブルがここにも適用されます。

### 3. Delete Attribute Action

エンティティから属性を削除します。

```typescript
interface DeleteAttributeAction {
  type: 'deleteAttribute';
  entityId: string;        // Supports template variables
  attributeName: string;
  protocol?: 'ngsiv2' | 'ngsild';  // Target protocol (default: inherit from trigger)
  servicePath?: string;    // Target servicePath (supports ${...} templates; validated
                           // against /^\/[\w/]*$/ at creation and again after substitution.
                           // For ngsild targets it is forced to '/' unless set explicitly — #1605)
  scope?: string[];        // Target scope for ngsild (static values only — schema rejects `${...}`; used only for
                           // servicePath auto-mapping — deleteAttribute does not itself modify scope)
}
```

**例**: 警告フラグを削除する

```json
{
  "type": "deleteAttribute",
  "entityId": "${entity.id}",
  "attributeName": "highTemperatureAlert"
}
```

### 4. Send Notification Action

サブスクリプション経由で通知を送信します。指定したサブスクリプションの通知エンドポイントにカスタムデータを送信できます。

#### インターフェース

```typescript
interface SendNotificationAction {
  type: 'sendNotification';
  subscriptionId?: string;        // Single subscription ID
  subscriptionIds?: string[];     // Multiple subscription IDs
  message?: string;               // Optional message
  notificationData?: Record<string, unknown>;  // Custom data
}
```

**注意:** `subscriptionId` または `subscriptionIds` の少なくとも 1 つを指定する必要があります。

#### 例

**単一サブスクリプションへの通知:**

```json
{
  "type": "sendNotification",
  "subscriptionId": "urn:ngsi-ld:Subscription:sub001",
  "message": "High temperature detected"
}
```

**複数サブスクリプションへの通知:**

```json
{
  "type": "sendNotification",
  "subscriptionIds": ["urn:ngsi-ld:Subscription:sub001", "urn:ngsi-ld:Subscription:sub002"],
  "notificationData": {
    "alertLevel": "high",
    "sensorId": "${entity.id}",
    "temperature": "${attribute.temperature.value}"
  }
}
```

#### テンプレート変数

`notificationData` で以下のテンプレート変数を使用できます:

* `${entity.id}` - エンティティ ID
  
* `${entity.type}` - エンティティタイプ
  
* `${attribute.<name>.value}` - 属性値
  
* `${attribute.<name>.metadata.<metaName>.value}` - 属性メタデータ値

#### 制限事項


* カスタムデータのサイズは 200 KB 以下である必要があります (EventBridge の制限)
  
* 指定するサブスクリプション ID は同一テナント内に存在する必要があります
  
* 存在しないサブスクリプション ID は警告ログと共にスキップされます

### 5. Webhook Action

外部 HTTP エンドポイントを呼び出します。

```typescript
interface WebhookAction {
  type: 'webhook';
  url: string;                        // Supports template variables
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;   // Supports template variables
  body?: unknown;                     // Supports template variables
}
```

**例**: 温度データを外部 API に送信する

```json
{
  "type": "webhook",
  "url": "https://api.example.com/temperature-alerts",
  "method": "POST",
  "headers": {
    "Authorization": "Bearer token123",
    "Content-Type": "application/json"
  },
  "body": {
    "sensorId": "${entity.id}",
    "temperature": "${attribute.temperature.value}",
    "timestamp": "${attribute.temperature.metadata.timestamp.value}"
  }
}
```

送信 `webhook` 呼び出しは、サブスクリプション通知と同じ `pinnedRequest` トランスポートを使用します
(#2932): DNS はリバインディングに対してピン留めされ、**HTTP リダイレクトは追跡されません**(` 3xx` はアクションを失敗させます)。`url` を最終エンドポイントに指定してください。

### 6. Append to Temporal Action

エンティティ属性データを Temporal API(時系列データベース)に自動的に追加します。内部的には `TemporalService.recordEntityChange()` を呼び出して Time Series Collection にデータを記録します。

#### インターフェース

```typescript
interface AppendToTemporalAction {
  type: 'appendToTemporal';
  attributes?: string[];  // Attribute names to record. Omitted: prefer changedAttributeSelectors
  // (instance-level diff) from the entity change event; legacy events without selectors
  // fall back to changedAttributes (name-level = all instances of those attributes).
}
```

#### 例

**特定の属性のみを記録:**

```json
{
  "type": "appendToTemporal",
  "attributes": ["temperature", "humidity"]
}
```

**変更された属性を自動的に記録(attributes を省略):**

```json
{
  "type": "appendToTemporal"
}
```

#### 動作の詳細


* `attributes` が指定された場合:指定された属性のみが Temporal API に記録されます
  
  * **ハイブリッドインスタンス選択(#2818):** 名前付き属性がトリガーの `changedAttributeSelectors`(`{ name, datasetId? }`)に含まれる場合、それらのインスタンスのみが記録されます(差分)。`attributes` にリストされているが、トリガー差分には**含まれていない**名前は、完全属性スナップショット(すべてのインスタンス — 単純な名前セレクター)として記録されます。
    
* `attributes` が省略された場合:エンティティ変更イベントの `changedAttributeSelectors` を優先します(インスタンスレベルの差分)。セレクターのないレガシーイベントは `changedAttributes` にフォールバックします(名前レベル = それらの属性のすべてのインスタンス)。
  
* Temporal 入力は、イベントの展開されていない `currentAttributes`(複数属性配列が保持されている)から構築されます。ルール条件評価は依然としてデフォルトインスタンスに集約されます(`resolveDefaultInstance`)が、その集約された `context.entity` は temporal には**渡されません**。
  
* 属性が `observedAt` メタデータを持つ場合、その値がタイムスタンプとして使用されます。それ以外の場合は現在時刻が使用されます
  
* データは Time Series Collection に追加されます(既存のデータは保持されます)
  
* **`TEMPORAL_ENTITY_DUAL_WRITE` との相互作用(#2508 / #2527):** この環境フラグが `true` の場合、Entity API も Temporal Evolution に二重書き込みを行います(Core API の create/update/replace/batch write パスおよび**削除パス**で削除トゥームストーンとして)。**テナントに有効な `appendToTemporal` ルールがある場合、二重書き込みはスキップされます**(ルールが優先 — 属性サブセット / 条件セマンティクスを含む)。チェックは粗粒度です(tenant + servicePath; ルールのエンティティタイプ条件はスキップ判定では評価されません)。EntityExpiryService による TTL 期限切れ(GC)も、フラグが有効な場合はトゥームストーンとして二重書き込みされます(#2780)。

#### ユースケース


1. **IoT センサーデータの自動アーカイブ**:温度や湿度センサーの値が更新されるたびに、時系列データとして自動的に記録します
   
2. **閾値違反時のスナップショット記録**:特定の条件が満たされた場合にのみ時系列データを記録します(条件と組み合わせて使用)
   
3. **選択的属性記録**:すべての属性ではなく、特定の属性のみを効率的に記録します

***

## クロスプロトコルエンティティ作成

ルールエンジンはプロトコル境界を越えたエンティティ作成をサポートします — たとえば、NGSIv2 センサーの変更が NGSI-LD エンティティの作成をトリガーすることができ、その逆も可能です。

### 概要

GeonicDB はプロトコル分離を強制します:NGSIv2 エンティティは NGSIv2 API 経由でのみアクセス可能で、NGSI-LD エンティティは NGSI-LD API 経由でのみアクセス可能です。ルールエンジンは、アクションがトリガーエンティティのプロトコルとは異なるターゲット `protocol` を指定できるようにすることで、このギャップを埋めます。

### クロスプロトコルのアクションフィールド

| Field         | Actions                                                                                                                                                                                                            | Type                         | Default                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `protocol`    | createEntity, updateAttribute, deleteAttribute                                                                                                                                                                     | `'ngsiv2' \| 'ngsild'` | Inherited from trigger                                                                                         |
| `servicePath` | createEntity, updateAttribute, deleteAttribute                                                                                                                                                                     | `string`                     | Inherited/auto-mapped for ngsiv2 targets; **forced to `'/'` for ngsild targets unless explicitly set** (#1605) |
| `scope`       | createEntity (applied to the created entity); updateAttribute (**applied only when explicitly set on the action** — never auto-derived); deleteAttribute (used only for `servicePath` auto-mapping, never applied) | `string[]`                   | createEntity: inherited or auto-mapped / updateAttribute: explicit only                                        |

>

### ⚠️ セキュリティ: クロスプロトコル配置は認可境界を変更します
>
> **NGSI-LD 認可は `scope` によって表現され、`servicePath` ではありません。** NGSI-LD API は
> `resource.servicePath` を `'/'` に固定します(`policy.pip.ts`; #964 を参照)。そのため、`servicePath` でグループを制限するポリシーは **NGSI-LD エンティティを保護しません** — これらのルールが作成するミラーも含まれます。
> 非ルート NGSIv2 トリガーから作成されたミラーは現在 `servicePath: '/'` に配置されます(#1605 — そうしなければ HTTP API が全くアクセスできません)。`servicePath` でデータを分割しているテナントは、そのデータを制限し続けるために **scope ベース** のポリシーを追加する必要があります。エンジンは非ルートトリガーパスからターゲットを再配置するたびに `metric: RuleCrossProtocolRelocation`(WARN)をログに記録するため、この変更は観測可能です。
>
> **`updateAttribute` の `scope` は置換であり、`scope` は認可属性です。**
> そのため `updateAttribute` は **アクションが明示的に設定した場合のみ** `scope` を適用します — トリガーから自動導出されることはありません。自動導出を行うと、「1つの属性を更新」することで既存のエンティティが静かに再分類されてしまいます(例えば、`['/private/hr']` でスコープされたエンティティが `/foo` のルールで触れられると `['/foo']` になり、その後 `/private/**` をキーとする `Deny` ルールと行レベルフィルタが適用されなくなります)。
> HTTP パスとは異なり、ルールエンジンにはスコープ遷移のための認可チェックポイントがありません。
>
> **ルールエンジンはアンビエント権限で動作します** — 書き込むエンティティに対して XACML 評価を実行しません。ルールを作成できるプリンシパルは、したがって **同じテナント** 内の任意のエンティティにアクセスできます(テナント分離自体はバイパスできません: `service` は常にトリガーから取得されます)。それに応じて `POST /rules` を制限してください。エンジンレベルのエンティティごとの認可は別途追跡されています。
>
> **#1606**: `updateAttribute`/`deleteAttribute` は `servicePath`/`scope` を `createEntity` と全く同じ関数で解決します(別個の/重複したロジックはありません)。これは #1605 により重要です: このルールエンジンによって作成された NGSI-LD エンティティは、アクションが明示的にオーバーライドしない限り常に `servicePath: '/'` に存在します — そのため、そのエンティティをターゲットとする後続の `updateAttribute`/`deleteAttribute` は同じ `'/'` に解決される必要があり、そうでないと静かに検索に失敗します(`NotFoundError`、`metric: 'RuleActionFailure'` でログ記録 — 下記の「観測可能性」を参照)。

### servicePath ↔ scope の自動マッピング

プロトコルを跨ぐ際、階層システムは自動的にマッピングされます:

| Direction              | Condition                    | Mapping                                                     |
| ---------------------- | ---------------------------- | ----------------------------------------------------------- |
| NGSIv2 → NGSI-LD       | trigger `servicePath != '/'` | `scope = [trigger.servicePath]`, target `servicePath = '/'` |
| NGSI-LD → NGSIv2       | `scope` has elements         | `servicePath = scope[0]`                                    |
| Root servicePath `'/'` | (always)                     | No scope generated                                          |

アクションに明示的な `servicePath` または `scope` があれば、自動マッピングをオーバーライドします。テンプレート変数(`${trigger.servicePath}`、`${trigger.scope}`)をカスタムマッピングロジックに使用できます。

> **NGSI-LD エンティティは、アクションが明示的にオーバーライドしない限り常に `servicePath: '/'` に作成されます(#1605)。**
> NGSI-LD HTTP API には `Fiware-ServicePath` の概念がありません — 常にルートパスで読み書きします(`tenant.middleware.ts` の `apiType: 'ngsild'` ハンドリング、#964 による: 「servicePath と scope は独立した概念」)。NGSI-LD エンティティの階層は `scope` を通じて排他的に表現されます。`protocol: "ngsild"` の `createEntity` アクションが非ルート `servicePath` を明示的に設定すると、結果のエンティティは **`GET`/`DELETE /ngsi-ld/v1/entities/{id}` から到達不可能** になります(`servicePath: '/'` のみ読み取る)。内部的には完全に可視ですが(例: MCP ツール経由)。`servicePath` をデフォルトのままにし、`scope`(トリガーの `servicePath` から自動マッピング、または明示的に設定)を使用して階層を代わりに保持することを推奨します。

### 例: NGSIv2 センサー → NGSI-LD アラート

```json
{
  "name": "Cross-protocol temperature alert",
  "conditions": [
    { "type": "entityType", "entityTypes": ["TemperatureSensor"] },
    { "type": "value", "attributeName": "temperature", "operator": ">", "value": 35 }
  ],
  "actions": [{
    "type": "createEntity",
    "protocol": "ngsild",
    "entityId": "urn:ngsi-ld:Alert:heat-${entity.id}",
    "entityType": "Alert",
    "scope": ["${trigger.servicePath}"],
    "attributes": {
      "severity": { "type": "Property", "value": "high" },
      "source": { "type": "Relationship", "value": "${entity.id}" },
      "temperature": { "type": "Property", "value": "${attribute.temperature.value}" }
    }
  }]
}
```

### 例: NGSI-LD エンティティ → NGSIv2 ミラー

```json
{
  "name": "NGSI-LD to NGSIv2 mirror",
  "conditions": [
    { "type": "entityType", "entityTypes": ["Device"] }
  ],
  "actions": [{
    "type": "createEntity",
    "protocol": "ngsiv2",
    "entityId": "v2-${entity.id}",
    "entityType": "DeviceMirror",
    "attributes": {
      "source": "${entity.id}",
      "status": "mirrored"
    }
  }]
}
```

### 制限事項


* **複数のスコープ**: scope → servicePath のマッピング時、servicePath は単一の文字列であるため、最初の要素 (`scope[0]`) のみが使用されます
  
* **ルート servicePath**: `'/'` は scope にマッピングされません (NGSI-LD では意味的な意味を持たないため)
  
* **後方互換性**: `protocol` が省略された場合、アクションはトリガーエンティティのプロトコルを継承します (既存の動作)
  
* **NGSI-LD servicePath は強制的に `'/'` になります**: `protocol: "ngsild"` の `createEntity` アクションの場合、`servicePath` はトリガーの servicePath に関わらずデフォルトで `'/'` になります — 階層は代わりに `scope` を介して表現する必要があります。このようなアクションでルート以外の `servicePath` を明示的に設定することは可能ですが、NGSI-LD HTTP API からエンティティにアクセスできなくなります (#1605)

***

## テンプレート変数

動的変数をアクション値に埋め込むことができます。

### 構文

`${path.to.value}` の形式で記述します。

### 利用可能なパス

| Path                                       | Description                                                                       | Example                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `${entity.id}`                             | Entity ID                                                                         | `"Sensor001"`                                                |
| `${entity.type}`                           | Entity type                                                                       | `"TemperatureSensor"`                                        |
| `${attribute.<name>.value}`                | Attribute value (default instance for multi-attribute; GeonicDB extension, #2785) | `${attribute.temperature.value}` → `25.5`                    |
| `${attribute.<name>.type}`                 | Attribute type                                                                    | `${attribute.temperature.type}` → `"Number"`                 |
| `${attribute.<name>.metadata.<key>.value}` | Metadata value                                                                    | `${attribute.temperature.metadata.unit.value}` → `"Celsius"` |
| `${trigger.protocol}`                      | Trigger entity's protocol                                                         | `"ngsiv2"` or `"ngsild"`                                     |
| `${trigger.servicePath}`                   | Trigger entity's servicePath                                                      | `"/Madrid/Sensors"`                                          |
| `${trigger.scope}`                         | Trigger entity's scope array (JSON)                                               | `["/Madrid/Sensors"]`                                        |
| `${trigger.service}`                       | Trigger entity's tenant service                                                   | `"smartcity"`                                                |

### 例

#### 派生エンティティ ID の生成

```json
{
  "entityId": "summary-${entity.id}"
}
```

`entity.id` が `"Sensor001"` の場合、これは `"summary-Sensor001"` になります。

#### 属性値のコピー

```json
{
  "attributes": {
    "originalTemperature": "${attribute.temperature.value}",
    "sensor": "${entity.id}"
  }
}
```

#### 動的 Webhook URL

```json
{
  "url": "https://api.example.com/sensors/${entity.id}/alerts"
}
```

### テンプレート関数

パス解決に加えて、アクションテンプレートは `${name(args)}` の形式で純粋関数の小さなホワイトリストを呼び出すことができます。サーバーの実時刻をスタンプしたり、派生エンティティで一意の ID を生成したりするのに便利です(例:追記専用の `ActivityLog` レコード)。

| Function                     | Returns                                | Example                                  |
| ---------------------------- | -------------------------------------- | ---------------------------------------- |
| `${now()}` / `${now('iso')}` | ISO 8601 timestamp (ms precision, UTC) | `"2026-05-02T01:23:45.678Z"`             |
| `${now('unix')}`             | UNIX timestamp in seconds              | `"1746148225"`                           |
| `${now('unix-ms')}`          | UNIX timestamp in milliseconds         | `"1746148225678"`                        |
| `${uuid()}`                  | RFC 4122 v4 UUID                       | `"6f1c43b8-7c5e-4f12-9a2b-2d3a4f5c6e7d"` |

**注意事項**


* 関数は **ルール発火ごとに** 評価されます — すべてのイベントは新しい値を生成します(したがって、`${uuid()}` は派生エンティティごとに真に一意であり、`${now()}` はルール登録時ではなく評価時の瞬間を反映します)。
  
* 引数パーサーは、単純なカンマ区切りのリテラル文字列(`'iso'`、`"unix"`)のみを処理します。ネストされた式、数値演算、および `${now(entity.id)}` のような参照はサポートされていません — これらは代わりに CEL の `celExpression` 条件で計算し、結果をエンティティ属性として表示してください。
  
* 未知の関数名とサポートされていない引数値は、プレースホルダーテキストをそのまま残します(例:`${notAFunction()}` はリテラルのまま)。警告がログに記録されるため、ルール作成者はタイプミスを修正できます。
  
* パス解決と関数呼び出しは共存します:`https://example.com/log?id=${uuid()}&entity=${entity.id}` は期待通りに機能します。

#### 追記専用 ActivityLog の例

```json
{
  "type": "createEntity",
  "entityId": "urn:ngsi-ld:ActivityLog:${uuid()}",
  "entityType": "ActivityLog",
  "attributes": {
    "target": "${entity.id}",
    "action": "create",
    "createdAt": "${now()}"
  }
}
```

すべてのエンティティ作成イベントは、新しい `ActivityLog` インスタンスを生成します — entityId の衝突やクールダウンの競合はありません。

***

## Rules API

### ルールのリスト

```http
GET /rules
Authorization: Bearer <accessToken>
```

**認証**: XACML ポリシーベース (`tenant_admin` ロールが必要。認証が有効な場合(デフォルト)、`super_admin` は `/rules*` エンドポイントにアクセスできません)

**クエリパラメータ**

| Parameter     | Description                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit`       | Number of results to retrieve (default: 20, max: 100)                                                                                                                                                                                                                                                                                                                                     |
| `offset`      | Offset (default: 0)                                                                                                                                                                                                                                                                                                                                                                       |
| `servicePath` | Filter by service path. Must match `/^\/[\w/]*$/` (a single, non-hierarchical path — see "servicePath syntax" below); `400 Bad Request` otherwise (#1607). **If omitted, defaults to the servicePath authorization was evaluated against** — the resolved `Fiware-ServicePath` (default `/`) — rather than matching every servicePath (#2259; see "servicePath default resolution" below) |
| `isActive`    | Filter by enabled/disabled (`true` / `false`)                                                                                                                                                                                                                                                                                                                                             |

**レスポンス**: `200 OK`

```json
[
  {
    "ruleId": "high-temperature-alert",
    "name": "High Temperature Warning",
    "description": "Add a warning attribute when temperature exceeds 30 degrees",
    "tenantId": "smartcity",
    "servicePath": "/sensors",
    "conditions": [...],
    "actions": [...],
    "isActive": true,
    "priority": 10,
    "createdAt": "2026-02-10T00:00:00.000Z",
    "updatedAt": "2026-02-10T00:00:00.000Z"
  }
]
```

**レスポンスヘッダー**


* `X-Total-Count`: 結果の総数
  
* `Link`: ページネーションリンク

### ルールを作成

```http
POST /rules
Authorization: Bearer <accessToken>
Content-Type: application/json
```

**リクエストボディ**

```json
{
  "ruleId": "high-temperature-alert",
  "name": "High Temperature Warning",
  "description": "Add a warning attribute when temperature exceeds 30 degrees",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">",
      "value": 30
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "alert",
      "value": "HIGH_TEMPERATURE"
    }
  ],
  "priority": 10
}
```

ルールの `servicePath` は、`servicePath` クエリパラメータまたは `Fiware-ServicePath` ヘッダーから取得されます(クエリパラメータが優先されます)。どちらも指定されていない場合は、デフォルトで `/` になります。

**レスポンス**: `201 Created` / `400 Bad Request`(`servicePath` の検証に失敗した場合。以下の「servicePath 構文」を参照)

#### servicePath 構文 (#1607)

ルールの `servicePath` は `/^\/[\w/]*$/` に一致する必要があります — 先頭の `/` の後に、任意の数の英数字、アンダースコア、および `/` が続きます。**ハイフンやその他の句読点は許可されません**。また、単一の非階層的なパスである必要があります(カンマ区切りの複数パスや末尾の `/#` は不可)。`POST /rules` と `GET /rules?servicePath=...` の両方で、この検証が適用されます(NGSIv2 データ書き込みで使用されるのと同じ検証 `parseServicePathHeader()` を介して)。

これは、一般的な NGSIv2 書き込みパス検証よりも厳格な点が 1 つあります。階層的な `/#` は、`parseServicePathHeader()` がそれをリテラルパスセグメントとして受け入れる場合でも、明示的に拒否されます。ルールは常に正確に 1 つの `servicePath` に一致します — `rule.repository.ts` の `findActiveRulesForTenant()` と `listRules` フィルタは、どちらも**完全な文字列の等価性**で比較し、プレフィックス/階層では比較しません — したがって、`/#` で終わる、またはカンマ区切りの `servicePath` は、実際には受信エンティティの変更と一致することはありません。これを受け入れると、作成時に大声で失敗する代わりに、決して発火しないルール(`POST /rules`)や常に空を返すリストフィルタ(`GET /rules`)が静かに生成されます。

\*\*ルールの `servicePath` は、トリガーを意図した NGSIv2 書き込みで使用される `Fiware-ServicePath` と完全に一致する必要があります。\*\*たとえば、`servicePath: "/sensors"` で作成されたルールは、トリガーイベントが `servicePath: "/sensors"` を持つエンティティ変更に対してのみ発火します — `/sensors/indoor`、`/`、または省略(デフォルトは `/`)では発火しません。

#### servicePath デフォルト解決 (#2259)

`/rules` は、リクエストの*有効な* `servicePath` を、認可と実際の操作の両方で同じ方法で解決します — 2 つの独立してデフォルト化された入力ではなく、**単一の**解決ポイント(`resolveRulesRequestServicePath`)です。リクエストが値を宣言している場合(`servicePath` クエリパラメータ)、それは検証され(上記の「servicePath 構文」を参照)、両方に使用されます。宣言していない場合、両方とも `Fiware-ServicePath` から解決された servicePath(デフォルトは `/`)にフォールバックします — これは XACML ポリシーエンジンがリクエストに対して評価するのと同じ値です。

**破壊的変更**: #2259 以前、`servicePath` クエリパラメータなしの `GET /rules` は**すべての** servicePath からルールを返していましたが、認可は依然として `Fiware-ServicePath` 派生の単一の値に対して評価されていました — `servicePath` スコープの Deny ポリシーは、単にクエリパラメータを省略することでバイパスできました。`GET /rules` は、パラメータが省略された場合、その単一の解決された servicePath のルールのみを返すようになりました。異なる servicePath の下のルールを表示するには、`?servicePath=...`(または一致する `Fiware-ServicePath` ヘッダー)を明示的に渡します — その同じ値が認可でも評価されます。`POST /rules`(新しいルールが保存される servicePath)は、すでに持っていたのと同じ優先順位を維持します(クエリパラメータ、なければヘッダー、なければ `/`)が、1 つの例外があります。**明示的に空の** `?servicePath=` は、「提供されていない」ではなく「ルートパス `/`」を意味するようになりました。以前は空の値が `Fiware-ServicePath` にフォールスルーしていましたが、両側が 1 つの解決ポイントを経由するため、リストフィルタが常に読み取ってきた方法(#1607)と同じ方法で読み取られるようになりました。認可はその同じ `/` に対して評価されるため、これによって 2 つが分離されることはありません。

#### ID によるオペレーションは、ルールの保存された servicePath に対して認可される (#2283)

上記の解決は、*クライアント*が servicePath を提供するオペレーション(`GET /rules`、`POST /rules`)をカバーしています。ID によるオペレーション — `GET`、`PATCH`、`DELETE /rules/{ruleId}` および `POST /rules/{ruleId}/activate|deactivate` — はそうではありません。ルールはすでに存在しているため、その servicePath は**ルールに保存されているもの**です。

したがって、これらのオペレーションは**2 回**認可されます:


1. パスレベルで、リクエストから解決された servicePath に対して(以前と同様)、および
   
2. ルールレベルで、ルールがロードされた後、書き込み前にデータベースから読み取られた `rule.servicePath` に対して。

両方が許可する必要があります。`servicePath: /secret` で拒否されたプリンシパルは、`Fiware-ServicePath: /open`(または `?servicePath=/open`)を送信することで、`/secret` の下に保存されたルールを読み取ったり変更したりできなくなりました — #2283 以前、ID による検索は `ruleId` + `tenantId` のみでフィルタリングしていたため、認可は操作されるルールとは関係のない servicePath を評価していました。

ルールレベルのチェックは `RuleService` にあるため、HTTP API、MCP `config` ツール、および

A2A `config` スキル。`404` の動作は変更なし:呼び出し元のテナントに存在しないルールは引き続き `404` を返し、存在するが許可されていないルールは `403` を返します — ID による クエリ自体は servicePath でフィルタリング**されない**ため、クライアントは自分自身のルールを取得するためにヘッダーを一致させる必要はありません。

> **制限 — `servicePath` スコープのポリシーは ID によるルートを制約しません。** `GET`/`PATCH`/`DELETE` `/rules/{ruleId}` および activate/deactivate ルートは、`ruleId` (+ テナント) のみでルールを検索します。これらは servicePath でフィルタリングすることはありませんが、これらのルートの認可は*リクエスト*が解決した servicePath に対して評価されます。したがって、`/open` で許可されたプリンシパルは、`ruleId` を指定することで `/secret` に保存されたルールを読み取りまたは削除できます。これは上記で修正されたものとは異なる根本原因です — ルールの servicePath はクライアント提供のものではなく保存された値であるため、これを閉じるにはエンティティレベルの認可(読み込まれたルール自身の `servicePath` に対して評価)が必要であり、エンティティの `checkEntityOwnership` と同じ形式です。[#2283](https://github.com/geolonia/geonicdb/issues/2283) で追跡されています。

MCP `config` ツールの `rules`/`list` アクションと A2A `config` スキルの `rules`/`list` アクションは同じルールに従います:省略された `servicePath` 引数は、すべての servicePath からルールを返すのではなく、その呼び出しの認可が評価された servicePath にデフォルト設定されます。

### ルールの取得

```http
GET /rules/:ruleId
Authorization: Bearer <accessToken>
```

**レスポンス**: `200 OK` / `404 Not Found`

### ルールの更新

```http
PATCH /rules/:ruleId
Authorization: Bearer <accessToken>
Content-Type: application/json
```

**リクエストボディ**

```json
{
  "name": "Updated rule name",
  "description": "Updated description",
  "conditions": [...],
  "actions": [...],
  "priority": 5
}
```

**レスポンス**: `204 No Content` / `404 Not Found`

### ルールの削除

```http
DELETE /rules/:ruleId
Authorization: Bearer <accessToken>
```

**レスポンス**: `204 No Content` / `404 Not Found`

### ルールの有効化/無効化

```http
POST /rules/:ruleId/activate
POST /rules/:ruleId/deactivate
Authorization: Bearer <accessToken>
```

**レスポンス**: `200 OK` / `404 Not Found`

***

## 例

### 例 1: 高温アラート

温度が 30 度を超えたときに、警告属性を自動的に追加します。

```json
{
  "ruleId": "high-temperature-alert",
  "name": "High Temperature Alert",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">",
      "value": 30
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "alert",
      "value": "HIGH_TEMPERATURE"
    },
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "alertTimestamp",
      "value": "${attribute.temperature.metadata.timestamp.value}"
    }
  ],
  "priority": 10
}
```

### 例 2: 営業時間外の自動ステータス更新

営業時間外(18:00 から 09:00)にステータスを自動的に「closed」に設定します。

```json
{
  "ruleId": "after-hours-status",
  "name": "After-Hours Status",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["Store"]
    },
    {
      "type": "or",
      "conditions": [
        {
          "type": "time",
          "startTime": "18:00",
          "endTime": "23:59",
          "timezone": "Asia/Tokyo"
        },
        {
          "type": "time",
          "startTime": "00:00",
          "endTime": "09:00",
          "timezone": "Asia/Tokyo"
        }
      ]
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "status",
      "value": "closed"
    }
  ],
  "priority": 5
}
```

### 例 3: 派生エンティティの自動生成

センサーデータから日次サマリーエンティティを自動的に生成します。

```json
{
  "ruleId": "daily-summary",
  "name": "Daily Summary Generation",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "change",
      "attributeName": "temperature"
    }
  ],
  "actions": [
    {
      "type": "createEntity",
      "entityId": "summary-${entity.id}",
      "entityType": "DailySummary",
      "attributes": {
        "sensorId": "${entity.id}",
        "sensorType": "${entity.type}",
        "currentTemperature": "${attribute.temperature.value}",
        "unit": "${attribute.temperature.metadata.unit.value}",
        "timestamp": "${attribute.temperature.metadata.timestamp.value}"
      }
    }
  ],
  "priority": 20
}
```

### 例 4: 外部 API への Webhook 通知

温度変化を外部監視システムに通知します。

```json
{
  "ruleId": "external-monitoring",
  "name": "External Monitoring Notification",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "change",
      "attributeName": "temperature"
    }
  ],
  "actions": [
    {
      "type": "webhook",
      "url": "https://monitoring.example.com/api/sensors/${entity.id}/events",
      "method": "POST",
      "headers": {
        "Authorization": "Bearer YOUR_API_TOKEN",
        "X-Sensor-Type": "${entity.type}"
      },
      "body": {
        "event": "temperature_change",
        "sensorId": "${entity.id}",
        "temperature": "${attribute.temperature.value}",
        "unit": "celsius",
        "timestamp": "${attribute.temperature.metadata.timestamp.value}"
      }
    }
  ],
  "priority": 15
}
```

### 例 5: 複雑な条件 (AND + OR)

温度が 30 度以上、AND 湿度が 80% 以上、OR 時刻が 12:00 から 15:00 の間のいずれかの場合に警告を発行します。

```json
{
  "ruleId": "complex-alert",
  "name": "Complex Condition Alert",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["WeatherStation"]
    },
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">=",
      "value": 30
    },
    {
      "type": "or",
      "conditions": [
        {
          "type": "value",
          "attributeName": "humidity",
          "operator": ">=",
          "value": 80
        },
        {
          "type": "time",
          "startTime": "12:00",
          "endTime": "15:00",
          "timezone": "Asia/Tokyo"
        }
      ]
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "heatIndexAlert",
      "value": "EXTREME"
    }
  ],
  "priority": 5
}
```

### 例 6: 不快指数による熱中症アラート通知 (CEL 式 + 通知)

温度と湿度から **不快指数** をリアルタイムで評価し、閾値を超えたときにサブスクリプション経由で通知を送信する実用的な例です。

**不快指数の計算式:**

```text
DI = 0.81 × T + 0.01 × H × (0.99 × T − 14.3) + 46.3
```


* T: 温度 (°C)
  
* H: 相対湿度 (%)

**不快指数の参考レベル:**

| Discomfort Index | Perceived sensation                |
| ---------------- | ---------------------------------- |
| \~55             | Cold                               |
| 55\~60           | Chilly                             |
| 60\~65           | No particular sensation            |
| 65\~70           | Comfortable                        |
| 70\~75           | Not hot                            |
| **75\~80**       | **Somewhat hot** ← Alert threshold |
| 80\~85           | Hot with perspiration              |
| 85\~             | Unbearably hot                     |

#### ステップ 1: 通知サブスクリプションを作成する

まず、アラート通知を受信するためのサブスクリプションを作成します。

```bash
# Create an NGSIv2 subscription
curl -X POST "http://localhost:3000/v2/subscriptions" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -H "Authorization: Bearer <accessToken>" \
  -d '{
    "description": "Discomfort index alert notification",
    "subject": {
      "entities": [
        { "idPattern": ".*", "type": "WeatherStation" }
      ],
      "condition": {
        "attrs": ["temperature", "humidity"]
      }
    },
    "notification": {
      "http": {
        "url": "https://alerts.example.com/discomfort-index"
      },
      "attrs": ["temperature", "humidity", "discomfortLevel"]
    }
  }'
```

レスポンスの `Location` ヘッダーからサブスクリプション ID を取得します (例: `urn:ngsi-ld:Subscription:abc123`)。

#### ステップ 2: 不快指数アラートルールを作成する

CEL 式を使用して不快指数を計算し、75 を超えたときにアクションを実行するルールを作成します。

```bash
curl -X POST "http://localhost:3000/rules" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -H "Authorization: Bearer <accessToken>" \
  -d '{
    "ruleId": "discomfort-index-alert",
    "name": "Discomfort Index Alert",
    "description": "Set a warning level and send a notification when the discomfort index exceeds 75",
    "conditions": [
      {
        "type": "entityType",
        "entityTypes": ["WeatherStation"]
      },
      {
        "type": "or",
        "conditions": [
          { "type": "change", "attributeName": "temperature" },
          { "type": "change", "attributeName": "humidity" }
        ]
      },
      {
        "type": "celExpression",
        "expression": "0.81 * attribute.temperature.value + 0.01 * attribute.humidity.value * (0.99 * attribute.temperature.value - 14.3) + 46.3 > 75"
      }
    ],
    "actions": [
      {
        "type": "updateAttribute",
        "entityId": "${entity.id}",
        "attributeName": "discomfortLevel",
        "value": "WARNING"
      },
      {
        "type": "sendNotification",
        "subscriptionId": "urn:ngsi-ld:Subscription:abc123",
        "message": "Discomfort index has exceeded the threshold",
        "notificationData": {
          "alertType": "DISCOMFORT_INDEX",
          "stationId": "${entity.id}",
          "temperature": "${attribute.temperature.value}",
          "humidity": "${attribute.humidity.value}",
          "level": "WARNING"
        }
      }
    ],
    "priority": 10,
    "cooldownSeconds": 600
  }'
```

**このルールの重要ポイント:**


* **条件 1 (entityType)**: `WeatherStation` 型のエンティティのみを対象とする
  
* **条件 2 (or + change)**: `temperature` または `humidity` が変更された場合のみ評価する(不要な再評価を回避)
  
* **条件 3 (celExpression)**: 不快指数の計算式を CEL で直接記述し、75 を超えているかチェックする
  
* **アクション 1 (updateAttribute)**: エンティティに `discomfortLevel` 属性を追加する
  
* **アクション 2 (sendNotification)**: サブスクリプション経由でアラート通知を送信する
  
* **cooldownSeconds: 600**: 10 分間のクールダウンにより、通知の過剰な送信を防止する

#### ステップ 3: 危険レベル(DI > 80)の Webhook 通知ルールを追加する

不快指数がさらに高くなった場合に Webhook 経由で緊急通知を送信する追加ルールを作成します。

```json
{
  "ruleId": "discomfort-index-danger",
  "name": "Discomfort Index Danger Alert",
  "description": "Send an emergency notification when the discomfort index exceeds 80",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["WeatherStation"]
    },
    {
      "type": "celExpression",
      "expression": "0.81 * attribute.temperature.value + 0.01 * attribute.humidity.value * (0.99 * attribute.temperature.value - 14.3) + 46.3 > 80"
    }
  ],
  "actions": [
    {
      "type": "updateAttribute",
      "entityId": "${entity.id}",
      "attributeName": "discomfortLevel",
      "value": "DANGER"
    },
    {
      "type": "webhook",
      "url": "https://api.example.com/emergency/heatstroke-alert",
      "method": "POST",
      "headers": {
        "Content-Type": "application/json",
        "Authorization": "Bearer YOUR_API_TOKEN"
      },
      "body": {
        "severity": "DANGER",
        "stationId": "${entity.id}",
        "stationType": "${entity.type}",
        "temperature": "${attribute.temperature.value}",
        "humidity": "${attribute.humidity.value}",
        "message": "Heat stroke danger level: Temperature ${attribute.temperature.value}°C, Humidity ${attribute.humidity.value}%"
      }
    }
  ],
  "priority": 5,
  "cooldownSeconds": 300
}
```

**注意:** このルールは `priority: 5` であり、Example 6 の `priority: 10` よりも優先度が高くなっています。そのため、DI > 80 の場合、`DANGER` が先に設定され、その後の `WARNING` の更新によって上書きされないように注意が必要です。同じエンティティに対して両方のルールがマッチする場合、優先度の昇順で実行されるため、順序は `DANGER` → `WARNING` となります。これを避けるために、WARNING ルールの CEL 式に上限の条件を追加してください:

```json
{
  "type": "celExpression",
  "expression": "0.81 * attribute.temperature.value + 0.01 * attribute.humidity.value * (0.99 * attribute.temperature.value - 14.3) + 46.3 > 75 && 0.81 * attribute.temperature.value + 0.01 * attribute.humidity.value * (0.99 * attribute.temperature.value - 14.3) + 46.3 <= 80"
}
```

#### ステップ 4: 動作を検証する

```bash
# Temperature 27°C, Humidity 75% → Discomfort index ≈ 77.5 (WARNING)
curl -X POST "http://localhost:3000/v2/entities" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -d '{
    "id": "urn:ngsi-ld:WeatherStation:shibuya-001",
    "type": "WeatherStation",
    "temperature": { "value": 27, "type": "Number" },
    "humidity": { "value": 75, "type": "Number" },
    "location": { "value": "35.6595,139.7004", "type": "Text" }
  }'

# Verify that discomfortLevel was automatically added
curl -s "http://localhost:3000/v2/entities/urn:ngsi-ld:WeatherStation:shibuya-001" \
  -H "Fiware-Service: smartcity" | jq '.discomfortLevel'
# → { "type": "Text", "value": "WARNING", "metadata": {} }

# Update temperature to 33°C → Discomfort index ≈ 86.8 (DANGER)
curl -X PATCH "http://localhost:3000/v2/entities/urn:ngsi-ld:WeatherStation:shibuya-001/attrs" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -d '{
    "temperature": { "value": 33, "type": "Number" }
  }'

# Verify that discomfortLevel was updated to DANGER
curl -s "http://localhost:3000/v2/entities/urn:ngsi-ld:WeatherStation:shibuya-001" \
  -H "Fiware-Service: smartcity" | jq '.discomfortLevel'
# → { "type": "Text", "value": "DANGER", "metadata": {} }
```

***

## 無限ループ防止

ReactiveCore Rules は、ルールが無限ループに陥るのを防ぐために、複数の保護メカニズムを実装しています。

### 1. Action Entity Type Exclusion (Self-Trigger Prevention)

**制限**: ルールのアクションによって作成されるエンティティタイプは、同じルールのトリガー対象から**自動的に除外**されます。

**動作**:

* ルールのアクション(`createEntity`)によって作成されるエンティティタイプを抽出
  
* 変更イベントのエンティティタイプがアクションで指定されたタイプと一致する場合、そのルールの実行がブロックされます

**例**:

```json
{
  "ruleId": "sensor-alert-rule",
  "name": "Temperature Sensor Warning",
  "conditions": [
    {
      "type": "entityType",
      "entityTypes": ["TemperatureSensor"]
    },
    {
      "type": "value",
      "attributeName": "temperature",
      "operator": ">",
      "value": 30
    }
  ],
  "actions": [
    {
      "type": "createEntity",
      "entityId": "Alert:${entity.id}",
      "entityType": "Alert",  // ← Creates an Alert entity
      "attributes": {
        "severity": "high"
      }
    }
  ]
}
```

このルール:

* ✅ `TemperatureSensor` エンティティの変更時に実行されます
  
* ❌ `Alert` エンティティの変更時には実行されません(自己トリガー防止)

**利点**:

* ルールが作成したエンティティによって再トリガーされることを防ぎます
  
* 意図しない連鎖反応を自動的に防止します
  
* 明示的な条件設定なしでループを回避します

### 2. Execution Counter (Per Entity, Per Time Window)

**制限**: 単一のエンティティに対して、単一のルールは **1 分あたり最大 10 回**まで実行できます。

```typescript
// Default configuration (src/config/defaults.ts)
RULE_ENGINE.MAX_EXECUTIONS_PER_WINDOW = 10;  // Maximum executions
RULE_ENGINE.EXECUTION_WINDOW_SECONDS = 60;   // Time window (seconds)
```

**動作**:

* ルールごと、エンティティごとに実行回数を追跡します
  
* 時間ウィンドウ内で最大値に達した場合、それ以降の実行をブロックします
  
* カウンターは時間ウィンドウが期限切れになると自動的にリセットされます

### 3. Loop Detection (Circular Rule Chains)

**制限**: ルール実行チェーンの深さは最大 **5 レベル**に制限されています。

```typescript
// Default configuration (src/config/defaults.ts)
RULE_ENGINE.MAX_CHAIN_DEPTH = 5;
```

**動作**:

* ルール A → エンティティ更新 → ルール B → エンティティ更新 → ルール C のようなチェーンを追跡します
  
* 実行チェーン内で同じルールが 2 回現れた場合(循環)、実行がブロックされます
  
* チェーンの深さが最大値を超えた場合、実行がブロックされます

**例**:

```text
Rule A (temperature sensor) → creates Alert entity
  → Rule B (Alert) → creates notification entity
    → Rule C (notification) → creates log entity
      → Rule D (log) → ... (OK: up to depth 5)
        → Rule E (Alert) → triggers Rule B (NG: circular detected)
```

### 4. Cooldown Period

各ルールには **最小実行間隔** を設定できます。

```json
{
  "ruleId": "temperature-alert",
  "name": "Temperature Alert",
  "conditions": [ ... ],
  "actions": [ ... ],
  "cooldownSeconds": 300  // 5-minute cooldown
}
```

**デフォルト値**: `cooldownSeconds` が指定されていない場合、デフォルトで **60 秒** のクールダウンが適用されます。

```typescript
// Default configuration (src/config/defaults.ts)
RULE_ENGINE.DEFAULT_COOLDOWN_SECONDS = 60;
```

**動作**:

* ルールごとにエンティティごとの最終実行時刻を追跡
  
* クールダウン期間内の場合は実行をブロック
  
* クールダウン期間が経過すると再度実行可能になる

**ユースケース**:

* 頻繁に変化するセンサーデータのアラート通知制御
  
* 過剰な Webhook 呼び出しの防止
  
* 外部システムへの負荷軽減

> **クールダウンはアクション結果に関係なく消費される (#1606)**: クールダウン/実行ウィンドウカウンターは、ルールが実行対象として選択されるとすぐに (`trackExecution()`) 更新され、これはアクションが実行される *前* です。ルール内のすべてのアクションが失敗し続ける場合(例えば、誤って設定された `entityId` テンプレートや、存在しないクロスプロトコルターゲット)でも、ルールはマッチングイベントごとにクールダウンを消費します — 実際には何も起こらなかったからといって、すぐに再試行されることはありません。現在、実行履歴(発火ごとの成功/失敗)をクエリできる機能はありません。ルールが何度も静かに失敗していることを検出するには、`metric: 'RuleActionFailure'` / `metric: 'RuleExecutionFailure'` 構造化ログフィールド(以下の「アクション実行エラー」を参照)を使用してください。クエリ可能な履歴は #1606 のフォローアップとして追跡されています。

### ループ防止のベストプラクティス


1. **エンティティタイプを明確に区別する**: アクションエンティティタイプ除外機能が自動的に適用されます

   ```json
   // Rule 1: Sensor → creates Alert entity
   {
     "conditions": [{"type": "entityType", "entityTypes": ["Sensor"]}],
     "actions": [{"type": "createEntity", "entityType": "Alert", ...}]
   }
   // Changes to Alert entities will not trigger this rule (automatically excluded)
   ```

2\. **Change 条件を使用する**: 属性が実際に変更されたときにのみトリガーします

```json
{
  "type": "change",
  "attributeName": "temperature"
}
```

3\. **cooldownSeconds を設定する**: 高頻度実行が予想される場合は、適切なクールダウンを設定します

```json
{
  "cooldownSeconds": 300  // 5 minutes
}
```

4\. **ルール優先度を適切に設定する**: 意図しない連鎖を防ぐために実行順序を制御します

***

## 制限事項

### テナントの非アクティブ化 (#3596)

テナントが非アクティブ化されている間 (`POST /admin/tenants/{tenantId}/deactivate` または `isActive: false` での `PATCH`)、ReactiveCore Rules はそのテナントに対して**評価されません** — `webhook`、`createEntity`、`updateAttribute`、`deleteAttribute`、`appendToTemporal`、`sendNotification` を含みます。ルールドキュメントは `isActive` / `status` を保持します。何も取り消されません。`activate` 後、次のエンティティ変更イベントで評価が自動的に再開されます。他のインスタンス (および RuleProcessor Lambda コンテナ) は、`CACHE.TENANT_TTL_MS` (30秒) 以内に変更を観測します。

### 現在の制限事項


1. **トランザクションなし**: 複数のアクションの実行中にエラーが発生した場合、ロールバックは実行されません
   
2. **条件評価のパフォーマンス**: ルールの数が多い場合、評価に時間がかかる可能性があります
   
3. **テンプレート変数の型チェックなし**: ランタイムエラーが発生する可能性があります

### パフォーマンスに関する考慮事項


* ルールが多い場合、エンティティ変更ごとの処理時間が増加します
  
* 不要なルールを無効化します (`isActive: false`)
  
* 実行順序を最適化するために優先度を適切に設定します
  
* 高頻度で変更されるエンティティに対してルールを設定する際は注意が必要です
  
* **ループ防止**: 無限ループは、アクションエンティティタイプの除外、実行カウンター、ループ検出、クールダウン期間のメカニズムによって自動的に防止されます

***

## トラブルシューティング

### ルールが実行されない

**チェックリスト**:


1. `RULES_ENABLED=true` が設定されていますか?
   
2. ルールが有効になっていますか (`isActive: true`)?
   
3. 条件が正しくマッチしていますか (特にエンティティタイプ)?
   
4. servicePath は一致していますか?
   
5. Change Stream Handler は実行されていますか?
   
6. テナントはアクティブですか? (非アクティブ化されたテナントはすべてのルール評価をスキップします — #3596)

**デバッグ**:

ログを確認してください。

```bash
# Search for RuleEngineService logs
grep "RuleEngineService" /var/log/lambda.log
```

### テンプレート変数が展開されない

**チェックリスト**:


1. 変数パスは正しいですか (例: `${entity.id}`、`${attribute.temperature.value}`)?
   
2. 参照されている属性は存在しますか?
   
3. 大文字と小文字の違いに注意してください

**例**:


* ❌ `${Entity.ID}` → ✅ `${entity.id}`
  
* ❌ `${temperature.value}` → ✅ `${attribute.temperature.value}`

### Webhook の失敗

**チェックリスト**:


1. URL は正しいですか?
   
2. 外部 API に到達できますか (ネットワーク、ファイアウォール)?
   
3. Authorization ヘッダーは正しいですか?
   
4. Content-Type は正しいですか?
   
5. リクエストボディのフォーマットは正しいですか?

**デバッグ**:

エラーメッセージのログを確認してください。

```bash
# Search for Webhook errors
grep "Webhook execution failed" /var/log/lambda.log
```

### 無限ループ

あるルールのアクションが別のルールの条件に一致し、無限ループを引き起こす可能性があります。

**対策**:


1. ルール条件を慎重に設計する
   
2. `change` 条件を使用して、特定の属性変更時にのみトリガーする
   
3. エンティティタイプを分離する(例:派生エンティティには異なるタイプを使用する)

### アクション実行エラー

**チェックリスト**:


1. エンティティ ID は存在するか(updateAttribute、deleteAttribute の場合)?
   
2. 属性名は正しいか?
   
3. 値の型は正しいか(例:数値属性に文字列値を設定していないか)?
   
4. tenant と servicePath は正しいか?NGSI-LD を対象とするクロスプロトコルの `updateAttribute`/`deleteAttribute` では、アクションが明示的にオーバーライドしない限り、ターゲット `servicePath` は `'/'` に強制されることを忘れないでください(#1605/#1606)—上記の「クロスプロトコルエンティティ作成」を参照してください。

**可観測性(#1606)**:アクション/ルール実行の失敗は構造化エラーとしてログに記録されます(暗黙的に無視されません)—1 つのアクションの失敗が他のアクション/ルールの実行を停止させることはありませんが、各失敗は以下の情報とともにログに記録されます:


* `logger.error('Failed to execute action', { ruleId, actionType, entityId, error, metric: 'RuleActionFailure' })` —アクション単位の失敗(例:`servicePath` 解決の誤りによる `NotFoundError`)。ここでの `entityId` は*生の*、テンプレート展開前のアクション定義値です。解決された entityId とターゲット `servicePath`/`protocol` は、`executeUpdateAttributeAction`/`executeDeleteAttributeAction` の内部から別途ログに記録されます(`logger.info('Updating entity
  attribute', ...)` / `logger.info('Deleting entity attribute', ...)`)。これは変更呼び出しの直前に行われます。
  
* `logger.error('Failed to execute rule actions', { ruleId, error, metric: 'RuleExecutionFailure' })` — ルールレベルの失敗(例:アクション単位の try/catch の外側で発生した予期しない例外)。

失敗しているルールを見つけるには、ログで `metric: "RuleActionFailure"` または `metric: "RuleExecutionFailure"` を検索してください。専用のルール実行履歴コレクション/API はまだ存在しません—これはログベースの可観測性のみです。

***

## 技術仕様 (GeonicDB Rule Specification v1.0)

**ステータス**: ドラフト
**バージョン**: 1.0.0
**最終更新**: 2026-02-10
**著者**: GeonicDB Development Team

### 概要

このドキュメントは、NGSI ベースのコンテキストブローカーにおけるエンティティ変更を処理するための GeonicDB Rule Engine フォーマットを規定します。この仕様は、Event-Condition-Action (ECA) パターンに従った JSON ベースのルールフォーマットを定義し、IoT およびスマートシティアプリケーション向けに最適化されています。

### 1. はじめに

#### 1.1 目的

GeonicDB Rule Engine は、FIWARE 互換のコンテキストブローカーにおけるエンティティ変更の自動処理を可能にします。ルールは、エンティティが作成、更新、または削除されたときにアクションをトリガーする条件を定義します。

#### 1.2 設計原則


* **JSON Format**: すべてのルールは標準 JSON を使用して定義されます
  
* **ECA Pattern**: リアクティブ処理のための Event-Condition-Action アーキテクチャ
  
* **NGSI-Aware**: NGSI エンティティ属性とメタデータのネイティブサポート
  
* **Composable**: 論理演算子(AND、OR、NOT)をサポートし、任意のネストが可能な条件
  
* **Type-Safe**: 条件とアクションのための判別共用体型
  
* **Template-Driven**: `${...}` 構文を使用した動的値置換

#### 1.3 用語


* **Rule**: 条件とアクションから構成される完全な定義
  
* **Condition**: エンティティに対して true または false に評価される述語
  
* **Action**: すべてのルール条件が満たされたときに実行される操作
  
* **Entity Change Event**: エンティティの作成、更新、または削除の通知
  
* **Template Variable**: 実行時のエンティティ値に解決されるプレースホルダー

### 2. Conformance

#### 2.1 適合性レベル

実装は、REQUIRED としてマークされたすべての機能を実装している場合、**適合**しています。

OPTIONAL としてマークされた機能は、実装者の裁量で実装してもかまいません (MAY)。

#### 2.2 必須機能

適合実装は以下を満たさなければなりません (MUST):


1. セクション 4 で定義されたすべての条件タイプをサポートする
   
2. セクション 5 で定義されたすべてのアクションタイプをサポートする
   
3. セクション 6 で定義されたテンプレート変数の置換をサポートする
   
4. セクション 7 で定義されたループ防止メカニズムを実装する
   
5. ネストされた論理演算子に対して再帰的に条件を評価する
   
6. 指定された順序でアクションを順次実行する
   
7. セクション 8 の JSON Schema に対してルールを検証する

#### 2.3 オプション機能

適合実装は以下を行ってもかまいません (MAY):


1. 追加のカスタム条件タイプをサポートする
   
2. 追加のカスタムアクションタイプをサポートする
   
3. 拡張テンプレート変数パスを提供する
   
4. カスタムループ防止戦略を実装する

### 3. JSON Schema

GeonicDB Rule Specification v1.0 の完全な JSON Schema は仕様ドキュメントで利用できます。すべてのルールはこのスキーマに対して検証されなければなりません (MUST)。

主な検証ルール:

* `ruleId`、`name`、`tenantId`、`servicePath`、`conditions`、`actions`、`isActive`、および `priority` は REQUIRED フィールドです
  
* `conditions` 配列には少なくとも 1 つの条件が含まれていなければなりません (MUST)
  
* `actions` 配列には少なくとも 1 つのアクションが含まれていなければなりません (MUST)
  
* `cooldownSeconds` が指定されている場合は、正の整数でなければなりません (MUST)
  
* `servicePath` は `/` で始まらなければなりません (MUST)

完全な JSON Schema 定義については、正式な仕様ドキュメントのセクション 8 を参照してください。

### 4. Versioning

#### 4.1 バージョン形式

この仕様は Semantic Versioning 2.0.0 (<https://semver.org/>) に従います:


* **MAJOR**: 互換性のない変更(例:条件/アクションタイプの削除)
  
* **MINOR**: 後方互換性のある追加(例:新しい条件/アクションタイプ)
  
* **PATCH**: 後方互換性のある修正(例:明確化、タイポ修正)

現在のバージョン:**1.0.0**

#### 4.2 互換性

ルールは、`specVersion` フィールドを使用して、準拠する仕様バージョンを宣言してもかまいません (MAY):

```json
{
  "specVersion": "1.0.0",
  "ruleId": "...",
  ...
}
```

#### 4.3 非推奨ポリシー

機能が非推奨になった場合:

1. 機能はドキュメントで DEPRECATED としてマークされます
   
2. 機能は少なくとも 1 つの MAJOR バージョンの間は機能し続けます
   
3. 非推奨警告はログに記録されるべきです (SHOULD)
   
4. 移行ガイドが提供されなければなりません (MUST)

### 参考文献


* **FIWARE NGSI-v2 Specification**: <https://fiware.github.io/specifications/ngsiv2/stable/>
  
* **FIWARE NGSI-LD Specification**: <https://www.etsi.org/deliver/etsi_gs/CIM/001_099/009/>
  
* **JSON Schema Draft 7**: <http://json-schema.org/draft-07/schema#>
  
* **Semantic Versioning 2.0.0**: <https://semver.org/>
  
* **IANA Time Zone Database**: <https://www.iana.org/time-zones>
  
* **ECMAScript Regular Expressions**: <https://tc39.es/ecma262/#sec-regexp-regular-expression-objects>

### 謝辞

本仕様書は Geolonia Inc. の GeonicDB チームによって開発されました。以下からインスピレーションを得ています。

* FIWARE Complex Event Processing (Proton CEP)
  
* json-rules-engine (CacheControl)
  
* AWS EventBridge Rules
  
* Common Expression Language (CEL)

**License**: GNU Affero General Public License v3.0 (AGPL-3.0)
**Copyright**: © 2026 Geolonia Inc.

***

## 関連ドキュメント


* [API Common Specification](../api-reference/endpoints.md) - 一般的な API 仕様
  
* [Authentication & Authorization](../reference/auth.md) - 管理 API と認証要件の詳細
  
* [API Specification](../api-reference/endpoints.md) - すべてのエンドポイント一覧
  
* Development Guide - HTTP ステータスコードの詳細
