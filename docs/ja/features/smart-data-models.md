---
title: "Smart Data Models"
description: "FIWARE Smart Data Models support"
outline: deep
---
# Smart Data Models サポート

GeonicDB は [Smart Data Models](https://smartdatamodels.org/) イニシアティブのデータモデルをサポートしています。Smart Data Models は、FIWARE エコシステムおよびスマートシティ領域で広く使用されている標準化データモデルのカタログです。

> **カスタムデータモデル** (`/custom-data-models`) は GeonicDB の独立した機能であり、テナント内のエンティティに対する**タイプごとのバリデーションルール** (`propertyDetails`) を提供します。これは Smart Data Models カタログではありません。`sourceUrl` を使用して公開済みの GeonicDB 形式 JSON を登録し (#3683)、`POST /custom-data-models/{type}/refresh` で再取得できます (#3684)。エンティティのバリデーションには常に保存済みスナップショットが使用されます。レスポンスフィールド `jsonSchema` はメタデータであり、バリデーションには**使用されません**。[API.md — Custom Data Models](../api-reference/endpoints.md#custom-data-models-api) を参照してください。

## 概要

Smart Data Models サポートには、以下の 2 つの機能が含まれています。


1. **A2A `config` スキル**：カタログを閲覧し、利用可能なデータモデルを検索します
   (`/a2a` に `resource: "data_models"` を送信)。これは MCP ツールでは**なく**、`custom_data_models` リソースで独自モデルを管理する MCP / Tool Use の `config` ツールからは**アクセスできません** (#2209)。
   
2. **モデルカタログ**：エンティティタイプ → JSON-LD @context URL のマッピング（クライアントが参照するため）

> **#1733 での変更**：GeonicDB はエンティティの `type` に基づいてレスポンスに Smart Data Models の @context を挿入しなくなりました。以下の [レスポンス @context](#response-context) を参照してください。

## サポートされているドメイン

GeonicDB は以下のドメインにおける主要な Smart Data Models をサポートしています。

| Domain              | Example models included                                      |
| ------------------- | ------------------------------------------------------------ |
| **Parking**         | OffStreetParking, OnStreetParking, ParkingSpot               |
| **Weather**         | WeatherObserved, WeatherForecast                             |
| **Transportation**  | Vehicle, TrafficFlowObserved, BikeHireDockingStation         |
| **Environment**     | AirQualityObserved, NoiseLevelObserved, WaterQualityObserved |
| **Building**        | Building, BuildingOperation                                  |
| **Device**          | Device, DeviceModel                                          |
| **WasteManagement** | WasteContainer, WasteContainerIsle                           |
| **Energy**          | EnergyMonitor, ThreePhaseAcMeasurement                       |

各モデルには以下の情報が含まれています。

* エンティティタイプ名
  
* ドメイン
  
* JSON-LD @context URL
  
* 説明
  
* スキーマ URL
  
* サンプルプロパティ

## A2A `config` スキル、`

resource: "data_models"`

Smart Data Models カタログは、**A2A** `config` スキル (`POST /a2a`) を通じて閲覧できます。以下のいずれかのアクションとともに `resource: "data_models"` を送信してください。

> **MCP ツールではありません (#2209)。** MCP サーバーが登録するツールは `entities`、`batch`、`temporal`、`config`、`admin` (`src/api/mcp/tools/index.ts`) の正確に 5 つであり、その `config` ツールが受け付けるのは `rules` / `jsonld_contexts` / `custom_data_models` のみです。トップレベルの `data_models` MCP ツールは存在せず、MCP の `config` ツールに `resource: "data_models"` を送信すると `z.enum` によって拒否されます。

> **A2A `config` スキルが受け付けるのは `rules` / `jsonld_contexts` / `data_models` のみです (#2228)。**MCP の `custom_data_models` を含む他の値はすべて、サポートされているセットを明示したエラーで拒否されます。**これは明示的に指定された `resource` にのみ適用されます。** `resource` が省略された場合、スキルはフリーテキストメッセージに対するキーワード検出にフォールバックし、同じ 3 つの値のいずれかを選択します（何も一致しない場合は `rules`）。そのため、フリーテキストによるリクエストが拒否パスに到達することはありません。このフォールバックは意図的な動作であり変更されていません。#2228 以前は、未知の `resource` が暗黙のうちに `rules` にフォールスルーしていたため、A2A 経由でカスタムデータモデルを要求するクライアントは**リアクティブルールを操作していました**。受け付けるセットは、`config` スキルの ``Accepted `resource` values: ...`` として Agent Card (`/.well-known/agent-card.json`) にも機械可読な形式で宣言されています。

### アクション

#### `list_domains` - ドメインの一覧を取得

利用可能なすべてのドメインの一覧を取得します。

**パラメータ**: なし

**レスポンス例**:

```json
{
  "domains": [
    "Building",
    "Device",
    "Energy",
    "Environment",
    "Parking",
    "Transportation",
    "WasteManagement",
    "Weather"
  ],
  "total": 8
}
```

#### `list_models` - モデルの一覧を取得

利用可能なデータモデルの一覧を取得します。ドメインや検索キーワードでフィルタリングできます。

**パラメータ**:

* `domain` (省略可能): ドメインでフィルタリング (例: "Parking")
  
* `search` (省略可能): タイプまたは説明で検索 (例: "weather")
  
* `limit` (省略可能): 結果の最大件数 (デフォルト: 100)
  
* `offset` (省略可能): ページネーションのオフセット (デフォルト: 0)

**レスポンス例**:

```json
{
  "models": [
    {
      "type": "OffStreetParking",
      "domain": "Parking",
      "contextUrl": "https://raw.githubusercontent.com/smart-data-models/dataModel.Parking/master/context.jsonld",
      "description": "Off street parking site with explicit entries and exits",
      "schemaUrl": "https://github.com/smart-data-models/dataModel.Parking/blob/master/OffStreetParking/schema.json",
      "exampleProperties": ["name", "location", "totalSpotNumber", "availableSpotNumber", "occupancyDetectionType"]
    }
  ],
  "total": 1
}
```

#### `get_model` - 特定のモデルの詳細を取得

指定したエンティティタイプのデータモデルの詳細を取得します。

**パラメータ**:

* `type` (必須): エンティティタイプ名 (例: "OffStreetParking")

**レスポンス例**:

```json
{
  "type": "OffStreetParking",
  "domain": "Parking",
  "contextUrl": "https://raw.githubusercontent.com/smart-data-models/dataModel.Parking/master/context.jsonld",
  "description": "Off street parking site with explicit entries and exits",
  "schemaUrl": "https://github.com/smart-data-models/dataModel.Parking/blob/master/OffStreetParking/schema.json",
  "exampleProperties": ["name", "location", "totalSpotNumber", "availableSpotNumber", "occupancyDetectionType"],
  "propertyDetails": {
    "name": {
      "ngsiType": "Property",
      "valueType": "string",
      "example": "Central Parking Lot",
      "required": true
    },
    "location": {
      "ngsiType": "GeoProperty",
      "valueType": "GeoJSON Point or Polygon",
      "example": { "type": "Point", "coordinates": [139.6917, 35.6895] },
      "required": true
    },
    "totalSpotNumber": {
      "ngsiType": "Property",
      "valueType": "number",
      "example": 200
    },
    "availableSpotNumber": {
      "ngsiType": "Property",
      "valueType": "number",
      "example": 45
    },
    "occupancyDetectionType": {
      "ngsiType": "Property",
      "valueType": "Array<string>",
      "example": ["balancing", "singleSpaceDetection"]
    }
  }
}
```

**注意**：`propertyDetails` フィールドは主要モデル（WeatherObserved、AirQualityObserved、OffStreetParking、OnStreetParking、TrafficFlowObserved、Vehicle、Device、Building、WasteContainer、EnergyMonitor）で利用可能です。各プロパティには以下の情報が含まれます：

* `ngsiType`：NGSI-LD プロパティタイプ（Property、GeoProperty、Relationship、LanguageProperty、JsonProperty、VocabProperty、ListProperty、ListRelationship）。カスタムデータモデルでは、`JsonProperty` / `VocabProperty`（NGSI-LD 1.8）は属性の `json` / `vocab` 値に対して検証されます。`VocabProperty` の値は展開済みの完全な IRI として保存されるため、`validation.enum` のエントリは完全な IRI で記述する必要があります（`dpv:HumanNotInvolved` のような短縮名は一致しません）。`ListProperty` は、`valueType` に一致する要素を持つ配列（`valueList`）として検証されます。`ListRelationship` は、`valueType` に関わらず NGSI-LD URI（`urn:ngsi-ld:...` または `http(s)://`）の要素からなる配列（`objectList`）として検証されます。`valueType` は `string` または `uri` である必要があります（`URI` のようなエイリアスは受け入れられますが、`number` やその他の非文字列型は 400 で拒否されます）。配列型の属性（`valueType: array` の `Property`、`ListProperty`、`ListRelationship`）では、`validation` に宣言できるのは `items` / `minItems` / `maxItems` / `uniqueItems` のみです。トップレベルのスカラールールは 400 で拒否され、メッセージは `validation.items.<rule>` を指します。NGSI-LD への書き込み時、属性タイプは `ngsiType` と一致する必要があります（不一致の場合は 400 となり、属性名、期待するタイプ、受信したタイプが通知されます）。値が Point、Polygon、または LineString である Property は、チェック前に GeoProperty として保存され、宣言されたタイプが失われるため、その値は ngsiType Property に対して不一致にはなりません。ngsiType GeoProperty に対して非 GeoJSON な Property を指定した場合は依然として 400 となります。NGSIv2 はその比較をスキップします。`ngsiType` のないプロパティはスキップされます。`dryRun` は NGSI-LD の不一致をカウントします（`protocol` が未指定の場合は NGSI-LD としてカウントされます）
  
* `valueType`：値のタイプ（number、string、GeoJSON 構造、Object など）
  
* `example`：実世界の例として使用するサンプル値
  
* `required`：フィールドが必須かどうか（オプション）
  
* `@context`：JSON-LD 語彙 URI（オプション、HTTP(S) URL のみ）。カスタムデータモデルでは、Linked Data の相互運用性を向上させるために、既知の語彙（例：`https://schema.org/email`）を指定してください。`@context` のないプロパティには、このContext Broker自身のベース URL に基づいて自動生成された URL が付与されます（`{brokerBaseUrl}/vocab/{tenantId}/{propertyName}`、#1984）。これらは `GET /vocab/{tenantId}/{term}` で `rdf:Property` として参照可能です（#3191）。`rdfs:domain` は厳密に 1 つのモデルがその属性を宣言している場合にのみ追加されます。`rdfs:range` は、`ngsiType` / `valueType` がデータ型に解決される場合、または `Relationship` / `ListRelationship` が厳密に 1 つの `objectType`（マッチキー内の絶対 IRI — `://` または `urn:`。それ以外の場合はそのタイプの語彙 IRI）を宣言している場合にのみ追加されます。2 つ以上の宣言がある場合は省略されます。`ListProperty`、`VocabProperty`、および未解決の値タイプの場合は省略されます。複数のモデルが宣言している場合は両方とも省略されます。[API.md → Term kind](../api-reference/endpoints.md#term-kind-type) を参照してください。

## レスポンスの @context

**GeonicDB はエンティティタイプから @context を推測しません。** レスポンスのレンダリングに使用される @context は、リクエストが提供したものに限られます。リクエストが @context を提供しない場合は、NGSI-LD コア @context のみが使用されます。

これは ETSI GS CIM 009 に準拠しています（<https://cim.etsi.org/NGSI-LD/official/clause-5.html> を参照）：


* 条項 5.5.5 — 「API クライアントから提供された入力に @context が含まれていない場合、実装は最低限コア @context をその入力に割り当てなければならない。」
  
* 条項 5.5.7 — 「用語のコンパクション／展開に使用される @context は、各 API 呼び出しで提供されたもの（または省略時はデフォルトの @context）であり、**以前に提供された他の @context ではない**」、また「コンパクション時に現在の @context で一致する用語が見つからない場合、実装は完全修飾名をレンダリングしなければならない。」

### 仕組み

エンティティ取得時の @context 解決：


1. **明示的な @context**（読み取り時の JSON-LD `Link` ヘッダー）- そのまま使用
   
2. **それ以外の場合、NGSI-LD コア @context のみ**

作成時に提供された @context はエンティティとともに引き続き保存されます（#1620 / #1633）が、保存された属性の完全修飾名を復元するためにのみ使用されます。レスポンスの語彙を決定するためには使用されません。したがって、ドメインコンテキスト下で書き込まれたエンティティをそのコンテキストを**提供せずに**読み取った場合、コア @context でコンパクションできない用語は完全修飾 URI として返されます：

```bash
# created with a context that maps name → https://example-vocab/ns#name
GET /ngsi-ld/v1/entities/urn:ngsi-ld:Building:v1
→ { "type": "https://example-vocab/ns#Building",
    "https://example-vocab/ns#name": { "type": "Property", "value": "HQ" } }

# supply the same context and the short terms come back
GET /ngsi-ld/v1/entities/urn:ngsi-ld:Building:v1
Link: <https://example.org/building.jsonld>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"
→ { "type": "Building", "name": { "type": "Property", "value": "HQ" } }
```

**移行に関する注意**：Context Brokerが Smart Data Models の @context を推測することに依存していたクライアントは、モデルの @context URL を自分で渡す必要があります（`Link` ヘッダー経由、または `application/ld+json` 書き込み時はボディ経由）。上記のカタログテーブルおよび A2A の `config` スキルで、渡すべき URL を確認できます。

### 例：スマートデータモデルエンティティの作成と取得

**エンティティの作成**：

```bash
POST /ngsi-ld/v1/entities
Content-Type: application/ld+json

{
  "id": "urn:ngsi-ld:OffStreetParking:downtown",
  "type": "OffStreetParking",
  "name": {
    "type": "Property",
    "value": "Downtown Parking"
  },
  "totalSpotNumber": {
    "type": "Property",
    "value": 200
  },
  "location": {
    "type": "GeoProperty",
    "value": {
      "type": "Point",
      "coordinates": [139.7671, 35.6812]
    }
  }
}
```

**エンティティの取得**（スマートデータモデルの @context を指定することで、レスポンスがそのボキャブラリを使用するようにする）：

```bash
GET /ngsi-ld/v1/entities/urn:ngsi-ld:OffStreetParking:downtown
Link: <https://raw.githubusercontent.com/smart-data-models/dataModel.Parking/master/context.jsonld>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"
```

**レスポンス**（@context はリクエストで指定したものが使用される）：

```json
{
  "@context": "https://raw.githubusercontent.com/smart-data-models/dataModel.Parking/master/context.jsonld",
  "id": "urn:ngsi-ld:OffStreetParking:downtown",
  "type": "OffStreetParking",
  "name": {
    "type": "Property",
    "value": "Downtown Parking"
  },
  "totalSpotNumber": {
    "type": "Property",
    "value": 200
  },
  "location": {
    "type": "GeoProperty",
    "value": {
      "type": "Point",
      "coordinates": [139.7671, 35.6812]
    }
  }
}
```

### 重要な注意事項


* **作成時に指定した @context は永続化される**（#1620 / #1633）：URL、URL の配列、またはインラインコンテキストオブジェクト — `application/ld+json` の場合はリクエストボディ経由で、`application/json` の場合は Link ヘッダー経由で指定する。これは保存された属性の完全修飾名を復元するために使用され、レスポンスの @context を選択するためには使用**されない**（#1733）
  
* **レスポンスのボキャブラリは読み取りリクエストが決定する**：読み取り時に指定した @context でレスポンスがコンパクト化される。指定がない場合はコア @context のみが使用される
  
* **レスポンスの @context でコンパクト化できない用語は完全修飾 URI としてレンダリングされる**（ETSI 第 5.5.7 条）

### 異なるドメインの例

**気象ドメイン**：

```json
{
  "@context": [
    "https://raw.githubusercontent.com/smart-data-models/dataModel.Weather/master/context.jsonld",
    "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context.jsonld"
  ],
  "id": "urn:ngsi-ld:WeatherObserved:station01",
  "type": "WeatherObserved",
  "temperature": {
    "type": "Property",
    "value": 25.5
  }
}
```

**交通ドメイン**：

```json
{
  "@context": [
    "https://raw.githubusercontent.com/smart-data-models/dataModel.Transportation/master/context.jsonld",
    "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context.jsonld"
  ],
  "id": "urn:ngsi-ld:Vehicle:car123",
  "type": "Vehicle",
  "speed": {
    "type": "Property",
    "value": 60
  }
}
```

## メリット

### FIWARE エコシステムとの相互運用性

Smart Data Models の @context を使用することで、以下が可能になります：


* **標準化されたプロパティ名**：他の FIWARE システムとの互換性
  
* **セマンティック相互運用性**：JSON-LD を使用した意味のあるデータ交換
  
* **エコシステム統合**：FIWARE マーケットプレイスおよびその他の FIWARE コンポーネントとの統合

### AI アシスタント体験の向上

A2A の `config` スキル（カタログ参照）と MCP の `entities` ツール（エンティティ書き込み）を通じて、
AI アシスタント（Claude など）は以下を実現できます：


* **データモデルの検索**：ドメインやキーワードで利用可能なデータモデルスキーマを検索する
  
* **プロパティ情報の取得**：`propertyDetails` から各プロパティの詳細情報を取得する
  
  * NGSI-LD プロパティタイプ（Property、GeoProperty、Relationship）を識別する
    
  * 値のタイプ（数値、文字列、GeoJSON 構造など）を把握する
    
  * サンプル値を実世界の例として活用する
    
  * 必須フィールドを識別する
    
* **正確なエンティティの作成**：取得した情報に基づいて、正しく構造化された NGSI-LD エンティティを生成する
  
* **ドメイン固有のベストプラクティス**：Smart Data Models 標準に従って実装する

**推奨ワークフロー**：

1. `list_models` でモデルを検索する
   
2. `get_model` で選択したモデルの `propertyDetails` を取得する
   
3. `propertyDetails` の情報に基づいて、正しい NGSI-LD 構造でエンティティを作成する

## 参考資料


* [Smart Data Models 公式サイト](https://smartdatamodels.org/)
  
* [Smart Data Models GitHub](https://github.com/smart-data-models)
  
* [FIWARE Data Models](https://fiware-datamodels.readthedocs.io/)
  
* [NGSI-LD 仕様](https://www.etsi.org/deliver/etsi_gs/CIM/001_099/009/)

## 関連ドキュメント


* [AI\_INTEGRATION.md](../ai-integration/overview.md) - AI ツール統合
  
* [API\_NGSILD.md](../api-reference/ngsild.md) - NGSI-LD API リファレンス
