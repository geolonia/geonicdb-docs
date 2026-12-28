---
title: "tools.json"
description: "AI tool definitions (tools.json)"
outline: deep
---
# AI インテグレーション

GeonicDB は、AI エージェント（Claude、GPT-4、Gemini など）が API を簡単に利用できるよう、複数の AI 向けインターフェースを提供しています。

## エンドポイント一覧

| Endpoint                          | Format              | Description                                                 |
| --------------------------------- | ------------------- | ----------------------------------------------------------- |
| `GET /llms.txt`                   | Markdown (llms.txt) | API documentation for LLMs                                  |
| `GET /tools.json`                 | JSON                | Claude Tool Use / OpenAI Function Calling compatible schema |
| `GET /.well-known/ai-plugin.json` | JSON                | AI plugin manifest                                          |
| `GET /openapi.json`               | JSON                | OpenAPI 3.0 specification                                   |
| `GET /api.json`                   | JSON                | API reference                                               |

## Tool Use スキーマ（`/tools.json`

）

Claude Tool Use および OpenAI Function Calling と互換性のあるツール定義を提供します。

### 利用可能なツール（22 ツール：粗粒度 5 つ＋細粒度 17 つ、#3921）

粗粒度ツールは `action` と `resource` を使って操作を選択します。細粒度ツールはアクションセットを絞り込み、同じハンドラーを呼び出します。非管理者は MCP の `tools/list` で `admin` / `admin_*` を参照できません（呼び出すと SDK が無効化されるか -32602 が返ります）。セルフサービスは HTTP `/me` を使用します。`admin:users` または `admin:policies` を持つ `oauth_client` は `tools/list` で管理者ツールを**参照できます**（裁定 9）が、**すべての** admin / `admin_*` 呼び出しは拒否されます（`requireAdminRole` / サービス層のロールチェック — HTTP Admin API と同様）。代わりに HTTP Admin API（`/admin/users`、`/admin/policies`）を使用してください。

| Tool Name                                                                                                    | Resource                                      | Action                                                                                                                                                               | Description                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entities`                                                                                                   | entities (default), types, attributes         | list, get, create, update, delete, replace, search\_by\_location, search\_by\_attribute, get\_info, get\_all, append, patch\_all, patch                              | IoT entity, type, and attribute management                                                                                                                                                                                                                                                                                                                                                                      |
| `batch`                                                                                                      | -                                             | create, upsert, update, merge, delete, query, purge                                                                                                                  | Bulk entity operations (up to 1,000 items)                                                                                                                                                                                                                                                                                                                                                                      |
| `temporal`                                                                                                   | -                                             | get, query, create, delete, add\_attributes, delete\_attribute, merge, modify\_instance, delete\_instance, batch\_create, batch\_upsert, batch\_delete, batch\_query | Time-series data management                                                                                                                                                                                                                                                                                                                                                                                     |
| `config`                                                                                                     | rules, jsonld\_contexts, custom\_data\_models | list, get, create, update, delete, activate, deactivate, generate\_template, list\_missing\_types                                                                    | ReactiveCore Rules, JSON-LD context, and custom data model management (including template generation). `list_missing_types` lists live entity types with no active data model (read-only, #3477). The Smart Data Models catalog (`data_models`) and CADDE configuration (`cadde_config`) are **not** exposed here — the catalog is A2A-only and CADDE is super\_admin-only via the HTTP Admin API / CLI (#2209) |
| `admin`                                                                                                      | users, policies                               | list, get, create, update, delete, activate, deactivate, unlock, change\_password                                                                                    | User and XACML policy management (authentication required; hidden from non-admin tools/list). Tenant administration is **not** exposed here — the MCP tool has no `tenants` resource; use the HTTP Admin API (`/admin/tenants`) (#2229)                                                                                                                                                                         |
| `entities_query`, `entities_get`, `schema_discover`, `entities_create`, `entities_update`, `entities_delete` | subset of entities/types/attributes           | fixed per tool                                                                                                                                                       | Fine-grained entity / schema ops                                                                                                                                                                                                                                                                                                                                                                                |
| `batch_write`, `batch_delete`                                                                                | -                                             | create/upsert/update/merge · delete/purge                                                                                                                            | Fine-grained batch                                                                                                                                                                                                                                                                                                                                                                                              |
| `temporal_query`, `temporal_write`, `temporal_delete`                                                        | -                                             | fixed per tool                                                                                                                                                       | Fine-grained temporal                                                                                                                                                                                                                                                                                                                                                                                           |
| `config_read`, `config_write`, `config_delete`                                                               | same as config                                | fixed per tool                                                                                                                                                       | Fine-grained config (not hidden)                                                                                                                                                                                                                                                                                                                                                                                |
| `admin_read`, `admin_write`, `admin_delete`                                                                  | users, policies                               | fixed per tool                                                                                                                                                       | Fine-grained admin (hidden from non-admins)                                                                                                                                                                                                                                                                                                                                                                     |

### 時系列表現パラメーター（#2032 / #2033）

`temporal` ツールは HTTP Temporal API と同じ表現パラメーターを受け付け、そのレスポンスは HTTP と**同じ表現レイヤー**を経由します（#2033）：

| Parameter            | Description                                                                                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format`             | `temporalValues` (simplified temporal representation, ETSI clause 4.5.9) or `aggregatedValues` (clause 4.5.19; requires `aggrMethods`). Takes precedence over `options` (clause 6.3.12).                     |
| `options`            | Comma-separated: `temporalValues` / `simplified` / `aggregatedValues` / `sysAttrs`. Unknown tokens are rejected.                                                                                             |
| `aggrMethods`        | `totalCount`, `distinctCount`, `sum`, `avg`, `min`, `max`, `stddev`, `sumsq` (comma-separated).                                                                                                              |
| `aggrPeriodDuration` | ISO 8601 duration for the aggregation period (e.g. `PT1H`). Optional (ETSI Table 5.2.21-1 cardinality 0..1); when omitted it defaults to `PT0S`, a single period spanning the whole time range of the query. |

### Temporal マルチインスタンス `values[]` 書き込みエンベロープ（#2717）

MCP の `temporal` は、ETSI GS CIM 009 条項 4.5.9 の簡略化された時系列表現（`{ type, values: [...] }`）を反映したマルチインスタンスの省略表記を受け付けます：

```json
{
  "temperature": {
    "type": "Property",
    "values": [
      { "value": 22.5, "observedAt": "2026-01-01T00:00:00Z" },
      { "value": 23.0, "observedAt": "2026-01-01T01:00:00Z", "datasetId": "urn:ngsi-ld:Dataset:1" }
    ]
  }
}
```


* 親オブジェクトのキー：**`type`（省略可）と `values`（必須）のみ**。その他の親キー（`observedAt`、`datasetId`、`unitCode` など）を指定すると、実行可能なメッセージとともに **400** が返ります（#2717）。
  
* `observedAt` / `datasetId` は親ではなく、**各インスタンス**に設定してください。
  
* `unitCode` / その他の予約済みメタデータは、MCP temporal の書き込みパス（単一属性またはインスタンス）では**未実装**です。#2722 で追跡中。

### MCP `temporal` バッチアクションおよび DB タイムアウト中断（#2542）

`batch_create` / `batch_upsert` / `batch_delete` は HTTP temporal バッチエンドポイントとサービスを共有しており、**DB タイムアウト中断**（GeonicDB 拡張）も含まれます。要素の処理中にデータベースクエリのタイムアウト（`maxTimeMS` 超過、`ServiceUnavailable`）が発生すると、**未試行**の残りの要素は中断され、`errors` 配列に次のように返されます。

```json
{
  "success": ["urn:ngsi-ld:Sensor:1"],
  "errors": [
    { "entityId": "urn:ngsi-ld:Sensor:2", "error": "operation exceeded time limit" },
    { "entityId": "urn:ngsi-ld:Sensor:3", "error": "Not attempted: an earlier entity in this batch timed out at the database, so processing stopped before this entity was tried. Retry these entity IDs later." }
  ]
}
```

`Not attempted:` プレフィックスは、未試行の要素と実際にタイムアウトした要素（ドライバー由来のメッセージを持つ）を区別するためのものです。`success` に列挙されたエンティティはコミット済みです。**`errors` に列挙された entityId のみを再試行してください**。`batch_create` / `batch_upsert` の場合、時系列の書き込みは追記専用であるため、すでに成功したエンティティを再送すると時系列インスタンスが重複します。`batch_delete` の場合、すでに削除済みのエンティティを再送すると、単純に「見つからない」と報告されます（データの重複はありません）。HTTP API は `207 Multi-Status` として同じ分割結果を ProblemDetails 形式のエラー（`type`：`https://uri.etsi.org/ngsi-ld/errors/ServiceUnavailable`、同じ `detail` テキスト）とともに返します。

### Temporal `modify_instance` と属性タイプ (#2311)

HTTP `PATCH /ngsi-ld/v1/temporal/entities/{entityId}/attrs/{attrName}/{instanceId}` (ETSI GS CIM 009 条項 5.6.14) はボディの `type` を受け付け、属性インスタンスのタイプを置き換えます (`input.type ?? oldDoc.type`)。MCP の `temporal` ツールはそのフィールドを `type` ではなく **`attrType`** として公開しています：

| Parameter  | Meaning                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `type`     | Entity type **filter** (query / batch\_query). Never written as an attribute type.                                                    |
| `attrType` | Attribute type for `modify_instance` (`Property`, `Relationship`, `GeoProperty`, …). Validated with the same schema as the HTTP body. |

`modify_instance` に `type: "FuelProbe"` を渡しても、属性タイプをエンティティタイプ名に**書き換えてはなりません**。既存の属性タイプを維持する場合 (部分更新) は `attrType` を省略してください。

A2A はこの操作を実装していません。

MCP/A2A を共有表現レイヤー経由でルーティングすることの影響 (**以前の生の出力に依存していたクライアントには破壊的変更**):


* システム時間属性 (`createdAt` / `modifiedAt` / `expiresAt`) は、`options=sysAttrs` が要求された場合 (条項 6.3.11) に**のみ**返されます。以前は無条件に返されていました。
  
* 内部の `attrNameForm` マーカーは出力されなくなりました — これは API コントラクトの一部ではありませんでした。
  
* `instanceId` は**引き続き**返されます：これは条項 4.5.7 で定義された表現メンバーであり、インスタンスの変更・削除操作 (条項 5.6.14) に必要です。
  
* 属性名とタイプ名は条項 5.5.7 のコンパクション処理を経ます。MCP/A2A はリクエストの `@context` を提供しないため、絶対 IRI として保存された名前は完全修飾 URI としてレンダリングされます (条項 5.5.7 のフォールバック)。これは HTTP がコアのみの `@context` リクエストに対して行う動作と同じです。

A2A の `temporal` スキルは、`get` / `query` / `list` アクションに対して同じ形式を返します。

**Temporal リクエストパラメーターはすべてのエントリーポイントで同一に解釈されます (#2099 / #2156)。**
HTTP、MCP の `temporal.get` / `query` / `batch_query`、および A2A の `temporal.get` / `query` / `list` は、`timerel` / `timeAt` / `endTimeAt` / `timeproperty` / `lastN` / `attrs` / `format` / `options` / `aggrMethods` /
`aggrPeriodDuration` をすべて同じリゾルバー経由でルーティングするため、いずれも暗黙的に無視されることはありません。A2A クライアント向けに特筆すべき 2 つの影響があります：


* **存在しないエンティティへの `temporal.get` は明示的なエラーになります** (`Entity not found: <id>`)。以前は空の `entities` 配列を持つ `200` が返されており、「見つからない」と「読み取れない」を区別できませんでした。
  
* **切り捨ては報告されます。** デフォルトの `lastN` 上限によって属性の履歴が切り捨てられた場合、HTTP API は `NGSILD-Warning: 199 …` を設定します。MCP と A2A にはヘッダーがないため、同じ内容はレスポンスオブジェクトの `warnings` 配列として返されます。これが存在しない場合は、何も切り捨てられていないことを意味します。

`sysAttrs` は A2A ではブール値として引き続き機能し、`options: "sysAttrs"` (ETSI GS CIM 009 条項 6.3.11) も受け付けられます。

### NGSI-LD 属性タイプの自動検出

MCP ツールは属性値から NGSI-LD タイプを自動的に推論します：

| Value Pattern                                                                          | Detected Type      | Example                                           |
| -------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------- |
| String starting with `urn:`                                                            | `Relationship`     | `"urn:ngsi-ld:Building:001"`                      |
| GeoJSON object (Point, Polygon, LineString, MultiPoint, MultiPolygon, MultiLineString) | `GeoProperty`      | `{"type": "Point", "coordinates": [139.7, 35.6]}` |
| Object containing a `languageMap` field                                                | `LanguageProperty` | `{"languageMap": {"en": "Hello", "ja": "こんにちは"}}` |
| All other values                                                                       | `Property`         | `25.5`, `"text"`, `true`, `[1, 2, 3]`             |

タイプを明示的に指定することもできます：

* `{"type": "Property", "value": 25.5}`
  
* `{"type": "Relationship", "object": "urn:ngsi-ld:Building:001"}`
  
* `{"type": "GeoProperty", "value": {"type": "Point", "coordinates": [139.7, 35.6]}}`

### サブ属性と予約済みメンバー (#2049)

属性は**ユーザー定義のサブ属性** (Property of Property / Relationship of Property、ETSI GS CIM 009 条項 4.5) と**予約済みメンバー** `observedAt`、`unitCode`、`datasetId`、`valueType` を持つことができます。**MCP / A2A の `entities` (およびバッチ) 書き込み**は、HTTP NGSI-LD API とまったく同じルールでこれらを永続化します：

```json
{
  "temperature": {
    "type": "Property",
    "value": 25.5,
    "observedAt": "2026-08-11T00:00:00.000Z",
    "unitCode": "CEL",
    "accuracy": { "type": "Property", "value": 0.9 },
    "calibratedBy": { "type": "Relationship", "object": "urn:ngsi-ld:Sensor:1" }
  }
}
```

注意事項：


* **例外 — MCP `temporal` 書き込み (#2722)：** `attrMetadata` 経由の `unitCode` / その他の予約済みメタデータは、MCP temporal (単一属性パスまたは `values[]` インスタンス) では**接続されていません**。各**インスタンス**上の `datasetId` / `observedAt` は機能します。`values[]` エンベロープの親キーは拒否されます (#2717)。上記の例が `temporal` ツールに適用されるとは想定しないでください。
  
* `unitCode` は `Property` にのみ受け付けられます。`valueType` は `Property`、`GeoProperty`、`ListProperty`、`LanguageProperty` (`"langString"` である必要があります)、`JsonProperty`、`VocabProperty` に受け付けられます。`Relationship` / `ListRelationship` では `400 BadRequestData` で拒否されます (ETSI TS 104 175 条項 5.2.5)。その他のタイプへの `unitCode` は除外されます (条項 4.5.2 / 4.5.3.3 / 4.5.18.3 / 4.5.20.3 / 4.5.22.3 / 4.5.24.3)。
  
* サブ属性名は属性名と同じルールに従います：短い名前 (`^[A-Za-z0-9_]+$`) または絶対 IRI。それ以外 (例：`unit.code`) は拒否されます。NGSI-LD コアボキャブラリー内の絶対 IRI は正規形で保存されるため、`https://uri.etsi.org/ngsi-ld/default-context/accuracy` は `accuracy` として保存・読み返されます (条項 5.5.7)。
  
* **「HTTP と同じルール」の例外となっていた名前が 1 つありました：`__proto__` です。** これは `^[A-Za-z0-9_]+$` にマッチします。#2059 以降、MCP と A2A はこれを own プロパティとして永続化し、#2100 以降は HTTP NGSI-LD 書き込みパスも `validateNgsiLdBody` を通じて同様に処理します (Zod のオブジェクト再構築では、そうしないとキーが暗黙的に削除されていました)。
  
* 1 レベルのネストが保持されます。サブ属性自身の `observedAt` およびそれより深いネストは保持されません。
  
* サブ属性は、MCP と A2A の読み取りが返す簡略化された (keyValues) 表現には表示されません。サブ属性を読み返すには、正規化表現を使用した HTTP NGSI-LD API をご利用ください。

### レスポンス構造

```json
{
  "schemaVersion": "1.0.0",
  "apiVersion": "1.0.0",
  "name": "GeonicDB",
  "description": "FIWARE Orion-compatible Context Broker API tools",
  "baseUrl": "https://api.example.com",
  "tools": [
    {
      "name": "entities",
      "description": "Manage IoT entities (sensors, devices, etc.)...",
      "input_schema": {
        "type": "object",
        "properties": { "action": { "type": "string", "enum": ["list", "get", ...] }, ... },
        "required": ["action"]
      }
    }
  ],
  "authentication": {
    "type": "header",
    "headers": {
      "Fiware-Service": "Tenant name",
      "Fiware-ServicePath": "Hierarchical path (default: /)",
      "Authorization": "Bearer token (required unless AUTH_ENABLED=false)"
    }
  }
}
```

## AI Plugin マニフェスト (`/.well-known/ai-plugin.json`

)

API ディスカバリー情報を提供します。

```json
{
  "schema_version": "v1",
  "name_for_human": "GeonicDB",
  "name_for_model": "geonicdb",
  "description_for_human": "FIWARE Orion-compatible Context Broker for IoT data",
  "description_for_model": "GeonicDB is a FIWARE Orion-compatible Context Broker...",
  "auth": {
    "type": "service_http",
    "instructions": "Provide a JWT Bearer token in the Authorization header, or an API key in the X-Api-Key header. OAuth 2.0 client credentials flow is also supported via POST /oauth/token.",
    "authorization_type": "bearer"
  },
  "api": { "type": "openapi", "url": "/openapi.json" },
  "tools": { "url": "/tools.json" },
  "mcp": { "url": "/mcp", "transport": "streamable-http" },
  "a2a": { "url": "/a2a", "agentCard": "/.well-known/agent-card.json" }
}
```

**`auth` に関する注意**: ai-plugin.json の `auth` ブロックは、機械可読な形式で表現できるスキームが 1 つのみに限られます — ここでは Bearer (`authorization_type: "bearer"`) です。X-Api-Key および OAuth 2.0 クライアントクレデンシャルの代替手段は、人間が読める `instructions` テキストにのみ記載されています。サポートされているすべてのスキームの完全な機械可読定義については、`/openapi.json` 内の `securitySchemes`（`BearerAuth`、`ApiKeyAuth`、`DPoPAuth`、`basicAuth`）を参照してください。これが認証定義の信頼できる情報源です。

## 使用例

### Python + Claude API

```python
import anthropic
import requests

# Fetch the tool schema
tools = requests.get("https://geonicdb.example.com/tools.json").json()["tools"]

# Use the tools with Claude
client = anthropic.Anthropic()
response = client.messages.create(
    model="claude-sonnet-4-20250514",
    tools=tools,
    messages=[{"role": "user", "content": "Get a list of temperature sensors"}]
)
```

### Python + OpenAI API

```python
import openai
import requests

# Fetch the tool schema and convert to OpenAI format
tools_data = requests.get("https://geonicdb.example.com/tools.json").json()
openai_tools = [
    {
        "type": "function",
        "function": {
            "name": tool["name"],
            "description": tool["description"],
            "parameters": tool["input_schema"],
        }
    }
    for tool in tools_data["tools"]
]

client = openai.OpenAI()
response = client.chat.completions.create(
    model="gpt-4",
    tools=openai_tools,
    messages=[{"role": "user", "content": "Search for sensors near Shibuya Station"}]
)
```

## MCP (Model Context Protocol) サポート

GeonicDB は [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) をサポートしています。MCP 互換の AI クライアント（Claude Desktop など）は、コンテキストブローカーに直接接続できます。

### 概要


* **エンドポイント**: `POST /mcp`
  
* **トランスポート**: Streamable HTTP（JSON レスポンスモード）
  
* **プロトコルバージョン**: 2025-03-26
  
* **動作モード**: ステートレス（Lambda 互換）
  
* **認証**: 認証が有効な場合（デフォルト）、アクセス制御とテナント分離は JWT Bearer トークンによって強制されます。

### JavaScript SDK から `/mcp` を呼び出す

`POST /mcp`（Streamable HTTP）には `Content-Type: application/json` および `Accept: application/json, text/event-stream` が必要です。SDK はどちらもデフォルトで `application/ld+json` に設定しますが、このエンドポイントはオーバーライドしない限り **406** を返して拒否します。

```javascript
const rpc = await db.request('POST', '/mcp', {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'config',
    arguments: { resource: 'rules', action: 'list' },
  },
}, {
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  },
});
```

Context Brokerは SSE ストリームではなく JSON（`enableJsonResponse`）で応答します。ツールの失敗は HTTP 200 のままです。`result.isError` を確認してください。`Authorization`、`DPoP`、`Fiware-Service`、`NGSILD-Tenant` は（大文字小文字を問わず）予約済みであり、`TypeError` をスローします。ヘッダー名または値に CR や LF が含まれている場合も `TypeError` をスローします。`headers` を渡す GET または HEAD は、ETag キャッシュおよびインフライトの重複排除の対象から除外されます。

`db.login()` はセッションを DPoP にアップグレードし、そのユーザーとして `/mcp` を呼び出します。`config` および `admin` ツールには `tenant_admin`（またはツールが許可する場合は `super_admin`）が必要です。API キープリンシパルは `Admin privileges required` で拒否されます。

### Claude Desktop の設定

#### ローカル開発環境（認証なし）

```json
{
  "mcpServers": {
    "geonicdb": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "http://localhost:3000/mcp",
        "--transport",
        "http-only",
        "--allow-http"
      ]
    }
  }
}
```

> **注意**: `--transport http-only` は、GeonicDB が Streamable HTTP（POST）のみをサポートしており SSE が利用できないため、必須です。`--allow-http` は `http://` URL に必要です（本番環境の `https://` では不要です）。

#### 本番環境（JWT 認証あり）

```json
{
  "mcpServers": {
    "geonicdb": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://your-api-endpoint.example.com/mcp",
        "--transport",
        "http-only",
        "--header",
        "Authorization: Bearer <your-jwt-token>"
      ]
    }
  }
}
```

JWT トークンは `/auth/login` エンドポイントから取得できます。JWT トークンには有効期限があり、定期的な更新が必要です。

#### 本番環境（API Key 認証あり）

API キーは有効期限がなく、Claude Desktop のような長期的なインテグレーションに推奨されます。

**ステップ 1: GeonicDB CLI をインストールする**

```bash
npm install -g @geolonia/geonicdb-cli
```

**ステップ 2: ログインして CLI を設定する**

```bash
# Set the server URL
geonic config set url https://geonicdb.example.com

# Log in (interactive prompt)
geonic auth login
```

**ステップ 3: API キーを作成する**

```bash
geonic me api-keys create \
  --name "claude-desktop" \
  --origins "*" \
  --save
```

> **重要**: API キー（`gdb_` で始まる文字列）は作成時に一度しか表示されません。安全な場所に保管してください。`--save` フラグを指定すると、CLI の設定ファイルにキーが保存され、自動的に使用されます。

API キーは XACML 認可モデルの下でデフォルトですべて拒否（Deny）になっています。次のいずれかの方法でアクセスを許可してください：


* 作成時に `--policy <policyId>` を使用して個人ポリシーをバインドする（`geonic me policies create`）。キーは **ポリシー作成者** が実行できる操作を超えることはできません（#3564）：`user` が MCP ツールを呼び出すには、そのユーザー（または `role=user`）に対して `POST /mcp` を許可するテナントポリシーが必要です。`role=api_key` のみを対象とするテナントポリシーは、個人バインドの制限を解除しません。
  
* キーをバインドせずに、テナント管理者に `role=api_key` を対象とするテナントポリシーを作成してもらう（このパスは個人バインドの所有者上限の影響を受けません）。

呼び出し元のプリンシパルを実際に許可するパスがない場合、MCP ツールの呼び出しは拒否されます。

**ステップ 4: Claude Desktop を設定する**

Claude Desktop の設定ファイルを編集します：


* **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
  
* **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "geonicdb": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://geonicdb.example.com/mcp",
        "--header",
        "X-Api-Key:${GEONIC_API_KEY}",
        "--header",
        "NGSILD-Tenant:${GEONIC_SERVICE}",
        "--transport",
        "http-only"
      ],
      "env": {
        "GEONIC_API_KEY": "gdb_your_api_key_here",
        "GEONIC_SERVICE": "your-tenant-name"
      }
    }
  }
}
```

> **注意**: `env` の値を実際の API キーとテナント名に置き換えてください。環境変数を使用することで、認証情報を `args` 配列に含めずに済みます。

**ステップ 5: Claude Desktop を再起動する**

設定を保存したら、Claude Desktop を完全に終了してから再起動してください。GeonicDB MCP サーバーが利用可能なツールに表示されるはずです。

#### Claude Code

Claude Code は Streamable HTTP をネイティブにサポートしているため、`mcp-remote` プロキシは不要です。

```bash
# Production (with API key)
claude mcp add --transport http geonicdb https://geonicdb.example.com/mcp \
  --header "X-Api-Key: gdb_your_api_key" \
  --header "NGSILD-Tenant: your-tenant-name"

# Local development (no auth)
claude mcp add --transport http geonicdb-local http://localhost:3000/mcp
```

#### その他の MCP クライアント（Cursor、VS Code など）

Streamable HTTP 対応の MCP クライアントであれば、直接接続できます。


* URL: `https://geonicdb.example.com/mcp`
  
* ヘッダー: `X-Api-Key: gdb_...`（または `Authorization: Bearer <jwt>`）および `NGSILD-Tenant: <tenant>`

#### API キーの管理

```bash
# List your API keys
geonic me api-keys list

# Delete an API key
geonic me api-keys delete <key-id>
```

### テナントの指定

各ツールには、操作対象のテナントを指定するための `tenant` パラメーターがあります。


* **認証が無効の場合**: 省略すると、`default` テナントが使用されます。
  
* **認証が有効の場合**: 省略すると、ログイン中のユーザーのテナントがデフォルトとして使用されます。`super_admin` はデータツールを使用できません（403 を返します）。代わりに `tenant_admin` または `user` ロールを使用してください。ただし、`tenant_admin`/`user` は自身のテナントにのみアクセスできます。これは未認証（匿名）の呼び出し元（#2186）にも適用されます。`tenant` は省略するか、呼び出し元自身のテナント（`Fiware-Service` ヘッダーによる）と一致する必要があり、異なるテナントを指定すると拒否されます（`Access denied`）。`tenant` を省略する（または呼び出し元自身のテナントを指定する）ことが許可されるのは、そのテナントが `Fiware-Service` から実際に解決できる場合に限ります。テナントコンテキストを持たない匿名の呼び出し元（すなわち、ヘッダーに存在しないテナントが指定されている場合）も `Access denied` で拒否され、`default` テナントにフォールバックすることは**ありません**。

### ServicePathの指定

**データツールは `servicePath` をサポートしていません（#1608）。** NGSI-LD には `Fiware-ServicePath` の概念がなく、MCP データツール（`entities`、`batch`、`temporal`、および `types`/`attributes` リソースを含む）は NGSI-LD API 上で動作するため、すべてのデータはルートパス `/` の下に保存されます（HTTP NGSI-LD API と一致）。これらのツールの `servicePath` パラメーターは非推奨です。ルート以外の値を指定するとエラーで拒否されます。

エンティティを階層的にグループ化または分離するには、エンティティの `scope` 属性を代わりに使用してください。検索では、`entities` ツールが `scopeQ` クエリパラメーターを受け付けます（`batch` および `temporal` ツールには `scopeQ` 引数がありません）。

```yaml
# Search entities under the /Madrid/Gardens scope and its children
entities tool:
  action: "list"
  tenant: "my-tenant"
  scopeQ: "/Madrid/Gardens/#"
```

**例外 — `config` ツールのルール操作**: ReactiveCore のルールは `servicePath` を第一級フィールドとして使用するため、`config` ツールはルールの `list`（オプションのフィルターとして）および `create` 操作でこれを受け付けます（他のルール操作では無視されます）。値はトリムされ、空文字列の場合は `/` がデフォルトになります。結果は `/^\/[\w/]*$/` に一致する単一の正確なパス（例: `/sensors`）である必要があります。階層的な `/#` やカンマ区切りの複数パスの値は、ルールが正確な `servicePath` の等価性でマッチングするため拒否されます（#1607/#1608）。

### NGSI-LD クエリパラメータ

`entities` ツールは NGSI-LD クエリパラメータの完全なセットをサポートしています。

| Parameter        | Description                                                                                                                                                                                                                                             | Example                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `idList`         | Comma-separated entity IDs for bulk retrieval                                                                                                                                                                                                           | `"urn:ngsi-ld:Room:001,urn:ngsi-ld:Room:002"`       |
| `idPattern`      | Regex pattern to match entity IDs                                                                                                                                                                                                                       | `"Room.*"`                                          |
| `typePattern`    | Regex pattern to match entity types, evaluated **verbatim** (no implicit `*`→`.*` conversion). Combined with `type` as an **AND** (both must match, #2105/#2122). **GeonicDB 独自拡張**                                                                     | `"Sensor.*"`                                        |
| `orderBy`        | Entity Ordering Language (ETSI GS CIM 009 V1.9.1 §4.23): comma-separated terms with optional `;` direction (`asc`, `desc`, `dist-asc`, `dist-desc`), supports dot/bracket paths and composite sort keys. Legacy `!attr` is still accepted (deprecated). | `"temperature;desc"`, `"type;asc,temperature;desc"` |
| `orderDirection` | Legacy notation only (`asc`/`desc`), used when `orderBy` does not include `;` directions                                                                                                                                                                | `"asc"`, `"desc"`                                   |
| `sysAttrs`       | Include system attributes (`createdAt`, `modifiedAt`) in results                                                                                                                                                                                        | `true`                                              |
| `pick`           | Comma-separated attribute names to include                                                                                                                                                                                                              | `"temperature,humidity"`                            |
| `omit`           | Comma-separated attribute names to exclude                                                                                                                                                                                                              | `"status"`                                          |
| `scopeQ`         | Scope query expression                                                                                                                                                                                                                                  | `"/Madrid/Gardens"`                                 |
| `lang`           | Language filter for LanguageProperty values                                                                                                                                                                                                             | `"ja"`                                              |
| `geoproperty`    | GeoProperty attribute name for geo-queries (default: `location`)                                                                                                                                                                                        | `"observationArea"`                                 |
| `spatialId`      | Spatial ID in ZFXY format                                                                                                                                                                                                                               | `"18/232814/103224"`                                |
| `spatialIdDepth` | Depth for spatial ID hierarchical search                                                                                                                                                                                                                | `2`                                                 |
| `local`          | Distributed operation control (#2072). **Non-HTTP entrypoints do not forward by default** — pass `"false"` to opt in to querying registered Context Sources. See below.                                                                                 | `"false"`                                           |

```yaml
# List entities sorted by creation time (newest first) with system attributes
entities tool:
  action: "list"
  type: "Sensor"
  orderBy: "createdAt;desc"
  sysAttrs: true
  limit: 10

# Retrieve specific entities by ID
entities tool:
  action: "list"
  idList: "urn:ngsi-ld:Room:001,urn:ngsi-ld:Room:002"

# Search with attribute projection
entities tool:
  action: "list"
  type: "Room"
  pick: "temperature,humidity"
  q: "temperature>20"
```

`batch` ツールの `query` アクションも `orderBy`、`orderDirection`、`sysAttrs`、`typePattern`、および `local` をサポートしています。`temporal` ツールの `query` および `batch_query` アクションも `typePattern` をサポートしています（`type` と AND 条件で組み合わせます）。`batch` ツールの `purge` は `typePattern` を受け付けません。これは暗黙的に無視されるのではなく明示的に拒否されます。これは HTTP の `DELETE /ngsi-ld/v1/entities` のスコープに合致した動作です。

**A2A スキルも同じ `typePattern` を受け付けます（#2156）。** `entities`（`list`、`search_by_location`、
`search_by_attribute`）、`batch`（`query`）、および `temporal`（`query` / `list`）は、同じセマンティクス（そのままの正規表現、`type` との AND 条件）でこれを適用します。`batch` の `purge` はこれを拒否します。同様に、HTTP の `POST /ngsi-ld/v1/entityOperations/purge` においてもリクエストボディにこれが含まれる場合は拒否されます。そこで暗黙的に無視してしまうと、呼び出し元が意図したよりも**広い**範囲のエンティティを削除することになってしまいます。

### 分散オペレーション / コンテキストソース (`local`

) — #2072

HTTP NGSI-LD API はデフォルトで登録済みのコンテキストソースにクエリを転送し、それを抑制するために `local=true` を受け付けます（ETSI GS CIM 009 条項 6.3.18 / 表 6.3.18-1）。
**MCP ツールおよび A2A スキルはそのデフォルトを逆転させます。つまり、明示的にオプトインしない限り、ローカルデータのみに対してクエリを実行します。**

| `local`             | Behaviour                                                              |
| ------------------- | ---------------------------------------------------------------------- |
| omitted             | Local data only (no Context Source is considered as matching)          |
| `"true"` / `true`   | Local data only (same as omitted)                                      |
| `"false"` / `false` | Forward to matching Context Source Registrations and merge the results |
| anything else       | Rejected — `local must be "true" or "false"`                           |

デフォルトが異なる理由：`local` は HTTP バインディング向けに定義されており、MCP / A2A はそのバインディングではないため、ローカル専用のデフォルトはコンプライアンス違反ではありません。どちらも **同期的なリクエスト / レスポンス** のサーフェスであり、転送を行うとプロバイダーへのラウンドトリップが発生し、AI クライアントがタイムアウトに達しやすくなります。転送を明示的にすることで、エージェントが意図しない分散オペレーションをトリガーするのを防ぎます。

転送が可能なオペレーション：

| Surface        | Forwards when `local="false"`                       | Always local-only                                                                                |
| -------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| MCP `entities` | `list`, `search_by_location`, `search_by_attribute` | `get` (by id), `create`, `update`, `delete`, `replace`, and the `types` / `attributes` resources |
| MCP `batch`    | `query`                                             | `create`, `upsert`, `update`, `merge`, `delete`, `purge`                                         |
| MCP `temporal` | —                                                   | all actions                                                                                      |
| A2A `entities` | `list`, `search_by_location`, `search_by_attribute` | same as MCP `entities`                                                                           |
| A2A `batch`    | `query`                                             | same as MCP `batch`                                                                              |

転送できないアクションに `local` を渡した場合、または `types` / `attributes` リソース（#2008 / #2036 の別のメカニズムを通じて登録宣言済みの名前をマージしており、MCP はそれをワイヤリングしていません）に渡した場合は、暗黙的に無視されるのではなく **拒否** されます。これにより、クライアントが実際には転送されていないのに転送されたと誤解することがありません。

認可は転送によって変わりません。呼び出し元のポリシー（#2003）から導出された行レベルの読み取り述語は、ローカルエンティティと同様にリモートエンティティにも適用されます。そのため、特定のエンティティタイプ / スコープ / オーナーに制限されたプリンシパルが、ローカルで読み取れないコンテキストソースのエンティティを参照することはありません。

**ID によるエンティティ取得（`entities` / `get`）は現時点ではローカル専用のままです。** リモートのみのエンティティにはローカルの認可コンテキストが存在しないため、`entityType` を条件とする `Deny` は HTTP の ID 指定パスでそれらを見逃す場合がありました。#2092 では、`FederationService.getEntity` 内でリモートエンティティにも同じ行レベルの読み取り述語（#2003）を適用することでこれを解消しました。MCP / A2A からの ID 指定転送はこの認可の穴に依存しなくなりましたが、未実装のままです。これを追加するには、HTTP コントローラーが使用する `resolveReadableEntityFilter` のワイヤリングと同じものが必要になります。時系列読み取りパスにはフェデレーションのワイヤリングが一切なく、`docs/API_NGSILD.md` の既存のノートと一致しています。

```yaml
# Query local storage AND every matching Context Source
entities tool:
  action: "list"
  type: "Sensor"
  local: "false"
```

### 検証

```bash
# Start the local server
npm start

# MCP initialize
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": {"name": "curl-test", "version": "1.0.0"}
    }
  }'
```

### 制限事項


* **ステートレスモード**：Lambda 環境の制約により、SSE ストリーミングは利用できません。すべてのリクエストは JSON レスポンスとして返されます。
  
* **セッション管理なし**：各リクエストは独立して処理されます。`GET /mcp`（SSE）および `DELETE /mcp`（セッション終了）は 405 を返します。
  
* **認証**：認証が有効な場合（デフォルト）、Bearer トークンが必要です。`AUTH_ENABLED=false` を明示的に設定すると、認証なしで動作します。
  
* **OAuth スコープ**：OAuth トークンを使用する場合、各 MCP ツールオペレーションに対応する OAuth スコープが必要です（例：エンティティの読み取りには `read:entities`、書き込みには `write:entities`）。スコープの制限は JWT RBAC トークンには適用されません。
  
* **分散オペレーションはオプトイン方式**：HTTP API とは異なり、MCP / A2A は `local="false"` が渡されない限りコンテキストソースへの転送を行いません。また転送は、上記（#2072）に列挙されたクエリアクションに対してのみ有効です。
  
* **レート制限**：MCP エンドポイントは、REST API と同じレート制限、ストレージクォータ、およびリクエストボディサイズ制限の対象となります。

## JSON Schema とカスタムデータモデル

カスタムデータモデルは、作成時に自動的に JSON Schema (Draft 2020-12) が生成されます。この JSON Schema は、AI ツールが以下の目的で活用できます。

**`additionalProperties` フィールド**：`propertyDetails` に定義されていない属性をエンティティが持てるかどうかを制御します。デフォルトは `true`（NGSI-LD のセマンティクスに従い、任意の追加属性を許可）です。厳密なバリデーションを適用するには `false` に設定してください — 定義済みの属性のみが受け入れられます。AI エージェントはエンティティを作成する際、このフィールドを確認して追加属性が許可されているかどうかを判断する必要があります。

**`uniqueConstraints` フィールド**：複合ユニーク属性の組み合わせ（例：`[{"name": "one-booking-per-slot", "fields": ["room", "date", "startTime"]}]`）を宣言し、データベースのユニークインデックスによってサーバー側で強制されます。エンティティの作成・更新によって制約された組み合わせが重複する場合、API は違反した制約名とともに `409 AlreadyExists` を返します。AI エージェントはエンティティを作成する前にデータモデルの `uniqueConstraints` を確認し、「violates unique constraint」を含む 409 をエンティティ ID の衝突ではなくデータの競合（異なる値を選択する）として扱う必要があります。

複合制約は厳密なタプルに一致するため、重複する**値**を拒否しますが、重複する**範囲**は拒否しません。上記の例では、同じ部屋・同じ時刻に開始する 2 件目の予約は拒否されますが、後から開始して重複する予約（10:00-11:00 と 10:30-11:30 など）は拒否されません。制約を範囲全体にわたって適用するには、予約を共通の固定長グリッド（例：毎時・毎時 30 分開始の 30 分スロット）に揃え、予約の `[start, end)` が重複するすべてのグリッドスロットに対して 1 エンティティずつ格納し（開始スロットだけでなく）、それらのスロットを共通の id 属性でグループ化します。ただしこの方法は、すべての予約が同じグリッドとスロットルールに基づいて生成されている場合にのみ衝突を保証します。グリッドに揃っていない区間や、一貫性のないスロットセット（例：開始スロットのみ）は、実際の重複を見逃したり、実際には重複していないスロットで衝突したりする可能性があります。任意の非グリッド区間の重複は、常に別途アプリケーションレベルのチェックが必要です。制約が実際には保証しない内容（例：開始時刻のみのタプルに `no-double-booking` と命名する）は、エージェントや開発者が独自の重複チェックを省略する原因となります。

### AI ツールを使用したユースケースの例

**アクティブなデータモデルが存在しないタイプ**：テナントが `requireDataModel` を有効にする前に、`config` アクションの `list_missing_types`（`GET /custom-data-models/missing-types`）を使用すると、アクティブなモデルが存在しないライブのエンティティタイプを一覧表示できます。これは GeonicDB の拡張機能であり、`/ngsi-ld/v1/types` や `/v2/types` を通じてタイプを一覧表示する方法とは異なる観点です。`reason` は `missing` または `inactive` です。`type` 文字列は格納された値（コンパクト化されていない）です。この呼び出しは読み取り専用です。

**エンティティ作成時のスキーマ参照**：AI エージェントは `config` ツールの `custom_data_models` リソースを使用してカスタムデータモデルを取得し、`jsonSchema` フィールドを参照することで、正しい型とバリデーションルールに準拠したエンティティを生成できます。

```yaml
# 1. Retrieve the JSON Schema for the custom data model
config tool:
  action: "get"
  resource: "custom_data_models"
  type: "TemperatureSensor"

# 2. Create an entity based on the JSON Schema
entities tool:
  action: "create"
  entity:
    id: "urn:ngsi-ld:TemperatureSensor:001"
    type: "TemperatureSensor"
    temperature: 23.5  # within minimum: -50, maximum: 100 range
    unit: "Celsius"    # enum: ["Celsius", "Fahrenheit", "Kelvin"]
```

**バリデーションエラーの自動修正**：エンティティ作成中にバリデーションエラーが返された場合、AI エージェントは JSON Schema を参照してエラーの原因を特定し、有効な値に修正できます。

### エンティティテンプレートの生成

`config` ツールの `generate_template` アクションを使用することで、カスタムデータモデルから NGSI-LD エンティティテンプレートを自動的に生成できます。

```yaml
# Generate a template
config tool:
  resource: "custom_data_models"
  action: "generate_template"
  type: "TemperatureSensor"
```

**レスポンス例：**

```json
{
  "id": "urn:ngsi-ld:TemperatureSensor:550e8400-e29b-41d4-a716-446655440000",
  "type": "TemperatureSensor",
  "@context": [
    "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context.jsonld",
    "https://example.com/contexts/temperature-sensor.jsonld"
  ],
  "temperature": {
    "type": "Property",
    "value": 20.0
  },
  "unit": {
    "type": "Property",
    "value": "Celsius"
  }
}
```

テンプレートは、以下の優先順位で値を決定します：

1. 定義されている場合は `defaultValue`
   
2. 定義されている場合は `example` の値
   
3. `valueType` に基づくデフォルト値（string → `""`、number → `0`、boolean → `false` など）

AI エージェントはこのテンプレートをベースとして使用し、ユーザーの指示に従って値を変更することでエンティティを作成できます。

### OpenAPI Specification との動的インテグレーション

`/openapi.json` エンドポイントは、認証済みユーザーのテナントに関連付けられたカスタムデータモデルの JSON Schema を `components/schemas` に動的に追加します。これにより、OpenAPI Specification を参照する AI ツールやコード生成ツールが、テナント固有のデータモデルを自動的に認識できるようになります。

```bash
# Retrieve the OpenAPI specification with authentication (includes custom schemas)
curl https://api.example.com/openapi.json \
  -H "Authorization: Bearer <accessToken>"
```

カスタムデータモデルの JSON Schema は、レスポンスの `components.schemas` に追加されます。

```json
{
  "components": {
    "schemas": {
      "Entity": { "..." },
      "TemperatureSensor": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "TemperatureSensor",
        "type": "object",
        "properties": {
          "temperature": { "type": "number", "minimum": -50, "maximum": 100 }
        }
      }
    }
  }
}
```

### 語彙マッピングのための @context プロパティ

`propertyDetails` の各プロパティには、HTTP(S) URL を値とする任意の `@context` フィールドを含めることができます。属性を定義する際は、[schema.org](https://schema.org/docs/full.html) で一致する語彙を確認し、それを `@context` の値として設定してください。

`Relationship` および `ListRelationship` では、`objectType`（ターゲット型のショートネームまたは IRI、あるいはそれらの配列）を宣言することもできます。NGSI-LD への書き込み時に `objectType` が存在する場合、それはこれらの型のいずれかでなければなりません。省略も許可されています。ターゲットエンティティはロードされません。他の `ngsiType` における `objectType` は拒否されます。

```yaml
# Create a model with schema.org vocabulary
config tool:
  resource: "custom_data_models"
  action: "create"
  type: "SurveyResponse"
  domain: "survey"
  description: "Survey response"
  propertyDetails:
    email:
      ngsiType: "Property"
      valueType: "string"
      example: "taro@example.com"
      "@context": "https://schema.org/email"   # schema.org vocabulary
    name:
      ngsiType: "Property"
      valueType: "string"
      example: "田中太郎"
      # No @context → auto-generated URL
```

生成された JSON-LD の `@context` は次のようになります。

```json
{
  "@context": {
    "SurveyResponse": "https://api.example.com/vocab/{tenantId}/SurveyResponse",
    "email": "https://schema.org/email",
    "name": "https://api.example.com/vocab/{tenantId}/name"
  }
}
```

自動生成された語彙 IRI は **このContext Broker自身のベース URL** (#1984) に存在し、`GET /vocab/{tenantId}/{term}` を通じて逆参照可能です。ホスト名ごとのデータベース (#1291) にルーティングされたリクエストでは、ベース URL は**そのデプロイメントの登録済みホスト名** (#3190) になります。これは、そのホストのみがコンテキストを保持するデータベースを提供しているためです。それ以外の場合は、`API_BASE_URL` 環境変数（SAM テンプレートパラメーター **`ApiBaseUrl`** (`infrastructure/template.yaml`) からデプロイ時に注入される）が使用され、未設定の場合はリクエストの `Host` ヘッダーにフォールバックします。IRI をホスト名をまたいで安定させるために `ApiBaseUrl` を設定してください。詳細は [API.md → Broker base URL resolution](../api-reference/endpoints.md#broker-base-url-resolution) を参照してください。

プロパティ URI はエンティティタイプに依存しません。同じテナント内の異なるエンティティタイプ間で、同じプロパティ名（例：`email`）は同じ URI を共有します。

### @context の解決 (#1733)

NGSI-LD レスポンスのレンダリングに使用される `@context` は、**リクエストが提供したもののみ**です。何も提供されない場合は、NGSI-LD コアの `@context` のみが使用され、コンパクト化できない用語は完全修飾 URI としてレンダリングされます（ETSI GS CIM 009 条項 5.5.5 / 5.5.7）。

### クエリにおける属性名 (#1998)

MCP と A2A は NGSI-LD の**コア語彙**を使用しており、どちらもリクエストの `@context` を持ちません。属性名の引数は、Context Brokerが保存している正規形式に正規化されるため、コア語彙内の絶対 IRI は保存済みキーに解決されます。

| Parameter                                         | Absolute IRI accepted?                         | Why                                                                                                                                                                                                         |
| ------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attrs`, `pick`, `omit`, `orderBy`, `geoproperty` | **Yes** — resolved to the canonical stored key | Outside the `q` grammar, so the clause 5.5.7 term ⇄ URI equivalence applies                                                                                                                                 |
| `q` (and A2A `search_by_attribute`'s `query`)     | **No** — rejected with an error                | ETSI GS CIM 009 clause 4.9 defines `AttrName = unicodeLetter *TermChar` where `TermChar` is a letter, digit, or `_`. An absolute IRI contains `:` and `/`, so it is not a well-formed attribute name in `q` |

つまり、`attrs=https://uri.etsi.org/ngsi-ld/default-context/temperature` は `temperature` 属性を返しますが、`q` 内の同じ IRI は、黙って空の結果を返すのではなく、すべてのエントリ（HTTP、MCP、A2A を問わず）で明示的なエラーになります。

MCP の `config` ツールを通じて作成または更新されたカスタムデータモデルは、HTTP 経由で作成されたものと**同じ自動生成 `@context`** を取得します (#1986)。`contextUrl` が省略された場合、JSON-LD コンテキストが `propertyDetails` から生成され、`/ngsi-ld/v1/jsonldContexts/` に登録され、その URL が `contextUrl` として保存されます。Context Broker自身のパブリック URL は、**HTTP コントローラーと同じ優先順位**で解決されます (#2075 / #3190)：登録済みデプロイメントホスト名（ホスト名ベースのルーティングがホスト名ごとのデータベースに到達した場合）→ `API_BASE_URL` → MCP リクエスト自身の `Host` ヘッダー → ローカルサーバーアドレス。MCP ツールハンドラー自体は HTTP イベントを受け取りませんが、サーバーはリクエストごとに再構築されます（`POST /mcp` 自体が HTTP 呼び出しであるため）。そのため、イベントなしで解決されるのではなく、そのリクエストのイベントが `config` ツールにスレッドされます。`API_BASE_URL` が未設定のデプロイメント（例：SSM パラメーターが欠落している環境）では、`http://localhost:3000` に常にフォールバックするのではなく、リクエスト自身の `Host` から `contextUrl` が構築されるようになりました。

カスタムデータモデルの `contextUrl` は自動的には注入されません。モデルの語彙を必要とする AI エージェントは、データモデルから `contextUrl` を読み取り、JSON-LD の `Link` ヘッダーを通じて読み取りリクエストに渡す必要があります。コンテキストなしで返される完全修飾 URI は、それ自体が明確なセマンティック識別子です。

## AI コーディングアシスタントと JavaScript SDK

GeonicDB JavaScript SDK（`@geolonia/geonicdb-sdk`）は、AI 支援開発を前提に設計されています。npm パッケージには完全な TypeScript 型宣言が含まれているため、AI コーディングアシスタント（Claude Code、Cursor、GitHub Copilot など）は追加設定なしで公開 API の全体を自動的に把握できます。

### AI ツールが SDK から学ぶこと

| Information                    | Source                                             |
| ------------------------------ | -------------------------------------------------- |
| Constructor options            | `GeonicDBOptions` type                             |
| Method signatures (17 methods) | TypeScript declarations                            |
| Credential types               | `CredentialsOptions`, `RefreshedCredentials` types |
| Query parameters               | `GetEntitiesParams` type                           |
| Subscription options           | `SubscribeOptions` type                            |
| Event payloads                 | `EntityEvent`, `ReconnectingEvent` types           |
| All 10 event types             | Documented in type declarations                    |

### 仕組み


1. 開発者が SDK をインストールする：`npm install @geolonia/geonicdb-sdk`
   
2. 開発者が SDK をインポートする：`import GeonicDB from '@geolonia/geonicdb-sdk'`
   
3. AI がパッケージから TypeScript 宣言を読み込む
   
4. AI がドキュメント化された API を使って正しいコードを生成する

ドキュメント URL の別途参照や特別な設定は不要です。TypeScript プロジェクトでは、すぐに完全な型チェックと IDE オートコンプリートが利用できます。詳細は SDK ドキュメントを参照してください。

## A2A（Agent-to-Agent プロトコル）サポート

GeonicDB は [A2A（Agent-to-Agent）プロトコル](https://google.github.io/A2A/) をサポートしており、他の AI エージェントが標準化されたエージェント間通信を通じてコンテキストブローカーと連携できます。

### エンドポイント

| Endpoint                       | Method | Description                                                     |
| ------------------------------ | ------ | --------------------------------------------------------------- |
| `/.well-known/agent-card.json` | GET    | Agent Card — describes capabilities, skills, and authentication |
| `/a2a`                         | POST   | JSON-RPC 2.0 endpoint for A2A operations                        |

### サポートメソッド（フェーズ 1）

A2A は 1.0 JSON-RPC インターフェースを使用します。v0.3 から移行するクライアントは、`supportedInterfaces` でエンドポイントを探索し、以下のメソッド名を使用した上で、例に示す 1.0 形式でメッセージのロールとパーツを送信してください。同期応答は `result.message` から読み取り、`ListTasks` のページネーションには `pageToken` と `nextPageToken` を使用します。

| v1.0 method   | Description                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `SendMessage` | Send a message and receive a synchronous response, for example `{ message: { role: "ROLE_AGENT", parts: [{ text }] } }` |
| `GetTask`     | Retrieve current state of a task                                                                                        |
| `ListTasks`   | List tasks in proto-JSON: `{tasks, nextPageToken, pageSize, totalSize}`                                                 |
| `CancelTask`  | Request task cancellation                                                                                               |

Task は作成した呼び出し主体（テナント + ユーザー/API キー）にのみ可視。他主体の `id` は `GetTask` / `CancelTask` / `SendMessage(message.taskId)` のいずれも `-32001 Task not found`。`tenant_admin` も他ユーザーの Task は見えない。`role` が `anonymous` の呼び出し、またはテナントや actor ID を解決できない呼び出しは Task を保存できず、`ListTasks` は空を返す。

### スキル

A2A は同じ **5 つの粗粒度** MCP ツールにマッピングされます（A2A スキルは #3921 の 17 の細粒度 MCP ツールには分割されません）。

| Skill ID   | Description                                                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entities` | NGSI-LD entity CRUD, geo-spatial/attribute search                                                                                                                                 |
| `batch`    | Bulk create, upsert, update, delete operations                                                                                                                                    |
| `temporal` | Time-series data management                                                                                                                                                       |
| `config`   | Reactive rules, JSON-LD contexts, Smart Data Models catalog                                                                                                                       |
| `admin`    | User and XACML policy management (`resource`: `users` / `policies`)。未知の `resource` は `users` にフォールバックせず loud に拒否される (#2242)。テナント管理はここには無い — HTTP Admin API (`/admin/tenants`) を使う |

**`config` の `resource` 語彙は MCP と意図的に異なります (#2228)。**

| 入口               | 受け付ける `resource`                                   | 到達できるもの                             |
| ---------------- | -------------------------------------------------- | ----------------------------------- |
| A2A `config` スキル | `rules` / `jsonld_contexts` / `data_models`        | Smart Data Models **カタログ** (読み取り専用) |
| MCP `config` ツール | `rules` / `jsonld_contexts` / `custom_data_models` | テナント定義の**カスタムデータモデル**               |

A2A から custom data models は操作できません（MCP `config` ツールまたは HTTP `/custom-data-models` を使う）。逆に Smart Data Models カタログは A2A からのみ引けます。**未知の `resource` は `rules` にフォールバックせず loud に拒否されます** — 修正前は `default:` で `handleRules` に落ちていたため、`resource: "custom_data_models"` を送ったクライアントは「データモデルを操作したつもりで rules を操作」していました。この語彙は Agent Card (`/.well-known/agent-card.json`) の `config` スキル説明にも ``Accepted `resource` values: ...`` として機械可読な形で宣言されています。

**`servicePath` は データスキルでは `/` に固定されます (#2219)。** `entities` / `batch` / `temporal` に非 root の `servicePath` を渡すと、MCP の同等ツール (#1608) と同じ文言で拒否されます — NGSI-LD には Fiware-ServicePath の概念が仕様上存在せず (ETSI GS CIM 009)、HTTP NGSI-LD API は常に `/` へ正規化するため、申告を尊重すると **HTTP からは到達できないエンティティ**を作れてしまうからです。`config` の ReactiveCore Rules は `servicePath` を第一級フィールドとして持つため、従来どおり非 root を受け付けます。

### 認証

A2A は REST API と同じ認証方式を使用します。

* **Bearer JWT**：`Authorization: Bearer <token>` ヘッダー
  
* **API Key**：`X-Api-Key: <key>` ヘッダー
  
* **OAuth 2.0**：`POST /oauth/token` を使ったクライアントクレデンシャルフロー
  
* **DPoP**：`Authorization: DPoP <token>` + `DPoP` プルーフヘッダー（有効時）

`Fiware-Service` ヘッダーによるテナント指定を推奨します（未指定時はデフォルトテナントにフォールバック）。

**Authorization (#1651)**: A2A の entities/batch/temporal スキルは、REST / MCP と **同一の entity-level / list-level 認可**を通ります（`checkEntityOwnership` / `requireListReadAuthz` / `requireAuthz` を合成イベントで無改変に呼ぶ実装を共有）。`entityType` / `entityOwner` / `scope` による制約は A2A 経由でも等しく強制され、一覧は読めない行を除外し、by-id 操作は DB の実属性で判定されます。到達には `/a2a` への path-level 許可が必要です — `tenant_admin` は既定ポリシーで許可され（`/mcp` と対称）、`user` / `oauth_client` / `api_key` はテナント管理者がバインドしたポリシーで `/a2a` を明示許可する必要があります（`super_admin` は data tool を使えません）。

**入力検証 (#1944)**: `message.metadata` は dispatch の前に Zod スキーマで検証されます。**構造化フィールド (`entities` / `attributes` / `entityIds`) だけがオブジェクト / 配列を取れ、それ以外のキーはすべてプリミティブ (string / number / boolean / null) のみ**です。`{"type": {"$ne": null}}` のような演算子オブジェクトはクエリ層に届く前に検証エラーとして拒否されます。

allowlist（既知キーの列挙）ではなく**値の形**で制約しているのは、`params.X` の消費点が 40 以上あり列挙漏れ 1 つで穴が空くためです。この設計により、将来ハンドラが新しい `params.X` を読み始めても注入経路は塞がったままになります。検証失敗は JSON-RPC のエラーとして返り、HTTP の 400 と同じ「拒否される」挙動になります。

**管理系スキルのロール要件 (#1651)**: `admin` スキル（users / policies）と `config` スキルの `rules` 操作は `tenant_admin` ロールを要求します（MCP と同じゲート）。`/a2a` を許可された `oauth_client` / `api_key` / `user` は、これらの管理操作ではアクセス拒否になります（entities / batch / temporal のデータ操作は上記の entity-level 認可で判定）。

**管理系スキルのテナントスコープ (#1938)**: ポリシー操作は HTTP の `/admin/policies` と**同一のテナントスコープ・権限昇格チェック**を通ります。対象は、MCP `admin` ツール `resource: policies` の `get` / `update` / `delete` / `activate` / `deactivate` と、A2A `admin` スキル `resource: policies` の `get` です（A2A のポリシー操作は `list` と `get` のみを提供し、それ以外の action は `Unsupported policies action` エラーになります）。`tenant_admin` は自テナントのポリシーのみ対象にでき、他テナントおよびグローバルポリシー（`tenantId: null`）は `super_admin` のみが扱えます。更新時のロール制限（`permit-overrides` は `super_admin` のみ／`priority` はロール別下限以上）は、更新操作を提供する **MCP の `update`** に適用されます。

### 例：メッセージの送信

```bash
curl -X POST https://your-geonicdb.example.com/a2a \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -H "Fiware-Service: mytenant" \
  -H "A2A-Version: 1.0" \
  -d '{
    "jsonrpc": "2.0",
    "method": "SendMessage",
    "id": 1,
    "params": {
      "message": {
        "messageId": "m-1",
        "role": "ROLE_USER",
        "parts": [{ "text": "List all entities of type Sensor" }],
        "metadata": {
          "skill": "entities",
          "action": "list",
          "type": "Sensor"
        }
      }
    }
  }'
```

### MCP との関係

A2A と MCP は相補的な関係にあります：

* **MCP** はツール呼び出しのためのものです — AI エージェントが GeonicDB をツールとして使用します
  
* **A2A** はエージェント間通信のためのものです — AI エージェントが GeonicDB をピアエージェントとして協調します

両者は同じ基盤サービスレイヤーを共有し、同じ 5 つのスキル／ツールカテゴリをサポートしています。

## 参考資料


* [Claude Tool Use](https://docs.anthropic.com/en/docs/build-with-claude/tool-use)
  
* [OpenAI Function Calling](https://platform.openai.com/docs/guides/function-calling)
  
* [Model Context Protocol](https://modelcontextprotocol.io/)
  
* [A2A Protocol](https://google.github.io/A2A/)
  
* [llms.txt](https://llmstxt.org/)
