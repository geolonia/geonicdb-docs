---
title: "NGSIv2 API"
description: "NGSIv2 API reference"
outline: deep
---
# NGSIv2 API

> このドキュメントは [API.md](./endpoints.md) から分割されました。メインの API 仕様については、[API.md](./endpoints.md) を参照してください。

***

## フィールド構文（id / type / 属性名）

GeonicDB は、エンティティの `type` に **POSIX Portable Filename Character Set**、エンティティの `id` に URN フレンドリーなセット、そして MongoDB / `q` パーサーの制約（#1209）により属性名にはより厳格なセットを適用します。これは、NGSIv2 仕様のフィールド構文制限（制御文字・空白・`& ? / #` を除く任意の ASCII を許可）の、ドキュメント化された拡張です。

| Field          | Allowed characters                     | Regex                              | Max length |
| -------------- | -------------------------------------- | ---------------------------------- | ---------- |
| `id`           | `A-Z a-z 0-9 . _ - :` (no leading `-`) | `^[A-Za-z0-9._:][A-Za-z0-9._:-]*$` | 256        |
| `type`         | `A-Z a-z 0-9 . _ -` (no leading `-`)   | `^[A-Za-z0-9._][A-Za-z0-9._-]*$`   | 256        |
| attribute name | `A-Z a-z 0-9 _` (旧来通り厳格)               | `^[A-Za-z0-9_]+$`                  | 256        |


* `id` / `type` の先頭文字に `-` は使用できません（POSIX の慣例に基づき、CLI フラグとの衝突を防ぎます）。旧 `id` の正規表現 `^[\w:.-]+$` は先頭の `-` を許可していましたが、一貫性のために #1209 で**わずかに厳格化**されています。
  
* `id` は NGSI-LD の URN 形式（`urn:ngsi-ld:Type:identifier`）のために `:` を受け付けますが、`type` は受け付けません。URI / 完全修飾型名（例：`https://uri.fiware.org/ns/data-models#Sensor`）は、`type` の値としては**まだサポートされていません** — #1211 を参照してください。
  
* 属性名は `[A-Za-z0-9_]`（`.` `-` は不可）に制限されたままです。これは、属性名が MongoDB のフィールドキー（`attributes.${name}`）として直接埋め込まれることと、既存の `q` クエリパーサーが属性名を `([\w.]+)` でキャプチャするため `-` を含む名前にマッチしないことが理由です。両方のレイヤーが更新されるまで、属性名に `.` `-` を許可すると、気づきにくい問題を引き起こす可能性があります。
  
* 違反があった場合は、問題のある値と許可された文字セットを含むエラーメッセージとともに `400 BadRequest` が返されます。例：`Entity type contains invalid characters (allowed: A-Z a-z 0-9 . _ - (must not start with -)); got "Sensor@Type"`。
  
* 詳細と根拠については、[INTEROPERABILITY.md — Entity Field Character Set](../core-concepts/ngsiv2-vs-ngsild.md#entity-field-character-set-id--type--attribute-name--geonicdb-独自拡張) を参照してください。

## エンティティ操作

### エンティティの一覧取得

```http
GET /v2/entities
```

**クエリパラメータ**

| Parameter        | Type    | Description                                                                                                                                                                                                                                                                                       | Default     |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `id`             | string  | Filter by entity ID (multiple values can be specified as a comma-separated list). **Mutually exclusive with `idPattern`** — specifying both returns `400 Bad Request` (NGSIv2 spec: "Both cannot be used at the same time"). An empty string counts as an explicit value for this purpose (#2114) | -           |
| `limit`          | integer | Number of results to retrieve (max: 1000)                                                                                                                                                                                                                                                         | 20          |
| `offset`         | integer | Offset (for pagination, max: 10000)                                                                                                                                                                                                                                                               | 0           |
| `pageToken`      | string  | Keyset continuation token (default sort only). Send back the previous response's `Fiware-Next-Token`. Mutually exclusive with `offset`; invalid with `orderBy`. See [API.md §Keyset Pagination](./endpoints.md#keyset-pagination-pagetoken-1435) (#1435)                                          | -           |
| `orderBy`        | string  | Sort criteria (`entityId`, `entityType`, `modifiedAt`, or attribute name). FIWARE Orion-compatible `!` prefix for descending order (e.g. `!temperature`)                                                                                                                                          | -           |
| `orderDirection` | string  | Sort direction (`asc`, `desc`). **GeonicDB extension** (the official specification only supports the `!` prefix approach)                                                                                                                                                                         | `asc`       |
| `type`           | string  | Filter by entity type. **Mutually exclusive with `typePattern`** — specifying both returns `400 Bad Request` (NGSIv2 spec: "Both cannot be used at the same time"). An empty string counts as an explicit value for this purpose (#2114)                                                          | -           |
| `typePattern`    | string  | Regular expression pattern for entity type, evaluated **verbatim** (no implicit `*`→`.*` conversion — write a regex like `Room.*` or `.*`, not a glob) (#2114). **Mutually exclusive with `type`**                                                                                                | -           |
| `idPattern`      | string  | Regular expression pattern for entity ID, evaluated **verbatim** (no implicit `*`→`.*` conversion) (#2114). **Mutually exclusive with `id`**                                                                                                                                                      | -           |
| `q`              | string  | Filter by attribute value (see [Query Language](./endpoints.md#query-language))                                                                                                                                                                                                                   | -           |
| `mq`             | string  | Filter by metadata (see [Query Language](./endpoints.md#query-language))                                                                                                                                                                                                                          | -           |
| `attrs`          | string  | Attribute names to retrieve (comma-separated)                                                                                                                                                                                                                                                     | -           |
| `metadata`       | string  | Metadata output control (`on`, `off`). **GeonicDB extension** (the official specification uses a comma-separated name list with `*` wildcards, etc.)                                                                                                                                              | `on`        |
| `georel`         | string  | Geo-query operator (see [Geo-queries](./endpoints.md#geo-queries))                                                                                                                                                                                                                                | -           |
| `geometry`       | string  | Geometry type                                                                                                                                                                                                                                                                                     | -           |
| `coords`         | string  | Coordinates (latitude,longitude format, semicolon-separated)                                                                                                                                                                                                                                      | -           |
| `spatialId`      | string  | Filter by spatial ID (ZFXY format) (see [Spatial ID Search](./endpoints.md#spatial-id-search))                                                                                                                                                                                                    | -           |
| `spatialIdDepth` | integer | Depth of spatial ID hierarchy expansion (0-4)                                                                                                                                                                                                                                                     | 0           |
| `crs`            | string  | Coordinate reference system (see [Coordinate Reference System (CRS)](./endpoints.md#coordinate-reference-system-crs))                                                                                                                                                                             | `EPSG:4326` |
| `options`        | string  | `keyValues`, `values`, `count`, `geojson`, `sysAttrs`, `unique`                                                                                                                                                                                                                                   | -           |

> **範囲クエリ (#1586)**: NGSIv2 Simple Query Language の範囲形式は `attr==min..max`（例：`temperature==20..30`）です。裸の `:`（例：`temperature:20..30`）は **有効な** NGSIv2 SQL 演算子ではなく、範囲としては解析されません — [クエリ言語](./endpoints.md#query-language) を参照してください。

**組み込み属性**

`attrs` パラメータは、ユーザー定義属性に加えて、以下の組み込み属性をサポートしています：

| Builtin Attribute | Type     | Description                                                                             |
| ----------------- | -------- | --------------------------------------------------------------------------------------- |
| `dateCreated`     | DateTime | Entity creation timestamp (also available via `options=sysAttrs`)                       |
| `dateModified`    | DateTime | Last modification timestamp (also available via `options=sysAttrs`)                     |
| `dateExpires`     | DateTime | Transient entity expiration timestamp                                                   |
| `servicePath`     | Text     | Service path where the entity is stored (`Fiware-ServicePath` header value at creation) |

例：`GET /v2/entities?attrs=temperature,servicePath`

**レスポンス例**

```json
[
  {
    "id": "Room1",
    "type": "Room",
    "temperature": {
      "type": "Float",
      "value": 23.5,
      "metadata": {}
    },
    "pressure": {
      "type": "Integer",
      "value": 720,
      "metadata": {}
    }
  }
]
```

**keyValues フォーマット** (`options=keyValues`)

```json
[
  {
    "id": "Room1",
    "type": "Room",
    "temperature": 23.5,
    "pressure": 720
  }
]
```

**count オプション** (`options=count`)

`Fiware-Total-Count` ヘッダーがレスポンスに追加されます。

**geojson オプション** (`options=geojson` または `Accept: application/geo+json` ヘッダー)

レスポンスを GeoJSON FeatureCollection として返します。

```bash
# Specified via options parameter
curl "http://localhost:3000/v2/entities?type=Store&options=geojson" \
  -H "Fiware-Service: myservice"

# Specified via Accept header
curl "http://localhost:3000/v2/entities?type=Store" \
  -H "Fiware-Service: myservice" \
  -H "Accept: application/geo+json"
```

レスポンス例：

```json
{
  "type": "FeatureCollection",
  "features": [
    {
      "type": "Feature",
      "id": "Store1",
      "geometry": { "type": "Point", "coordinates": [139.6917, 35.6895] },
      "properties": { "id": "Store1", "type": "Store", "name": "Tokyo Store" }
    }
  ]
}
```

レスポンスヘッダーには `Content-Type: application/geo+json` が設定されます。

### エンティティの作成

```http
POST /v2/entities
```

**クエリパラメータ**

| Parameter | Type   | Description                                                                                                   |
| --------- | ------ | ------------------------------------------------------------------------------------------------------------- |
| `options` | string | `upsert`: Update the entity if it already exists. `keyValues`: Interpret the request body in keyValues format |

**リクエストボディ**

```json
{
  "id": "Room1",
  "type": "Room",
  "temperature": {
    "type": "Float",
    "value": 23.5
  },
  "pressure": {
    "type": "Integer",
    "value": 720
  }
}
```

**keyValues 形式の入力** (`options=keyValues`)

```json
{
  "id": "Room1",
  "type": "Room",
  "temperature": 23.5,
  "pressure": 720
}
```

**Upsert の動作** (`options=upsert`)

エンティティが存在しない場合は作成されます（`201 Created`）。すでに存在する場合は、その属性が更新されます（`204 No Content`）。

**レスポンス**

* ステータス：`201 Created`（新規作成）、`204 No Content`（upsert による更新）
  
* ステータス：同じ ID を持つエンティティがすでに存在する場合（型に関わらず）は `409 AlreadyExists`
  
* ヘッダー：`Location: /v2/entities/Room1?type=Room`

> **パスパラメータのパーセントエンコーディング（#2695、ポリシー #1628 と同じ規約）。**
> `event.path` は API Gateway およびローカルの Express ラッパーからパーセントエンコードされた状態で届きます。
> エンティティの `entityId` / `attrName`（およびregistrationの `registrationId`）は、ルックアップ前に**正確に 1 回**デコードされます。
> 不正なエスケープ（`/v2/entities/%`、`a%b`）は、生のセグメントを ID として扱う代わりに（`/v2/entities/%` に対して以前の NGSIv2 本番動作では `404 NotFound` を返していた）、`400 BadRequest`（`entityId contains invalid URL encoding`）を返します。
> `%` をリテラルとして含む ID は `%25` を使用してアドレス指定する必要があります（例：`50%-off` → `/v2/entities/50%25-off`）。作成時の `Location` ヘッダーはパス ID と `type` クエリ値の両方をすでにパーセントエンコードしているため、そのまま使用できます。
>
> **マッチングセマンティクスの変更：** パーセントエスケープのように見えるパスセグメント
> （例：格納された `id` がリテラル文字列 `%2F` であるエンティティ）は、1 回のデコード後にルックアップされます（`%2F` → `/`）。以前は生のエスケープをパスセグメントとして送信し、格納された id との完全文字列マッチに依存していたクライアントは、サイレントな不一致が発生する可能性があります（#1800 クラス）。HTTP スタックがパスセグメントを自動エンコードするクライアントは修正されています（以前は不完全な `%` に対して `404` が返されていました）。

> **GeonicDB 拡張 — エンティティ ID の一意性**：エンティティ ID は、テナントおよびServicePathのスコープ内で一意です。同じ ID を持ちながら異なる型のエンティティを作成することは許可されておらず、`409 AlreadyExists` が返されます。これは、同じ ID で異なる型のエンティティを許可する NGSIv2 仕様とは異なります。詳細は [Entity ID Uniqueness](./endpoints.md#entity-id-uniqueness-geonicdb-extension) を参照してください。

> **注意（マイナーな破壊的変更、#1644）**：`geo:json` 属性値における `Polygon` のリングは、**すべての要素が等しい**最初と最後の位置で閉じる必要があります。3 要素の `[longitude, latitude, altitude]` 位置を使用する場合は高度も含まれます。NGSIv2 では以前、経度・緯度のみを比較しており、最初と最後の位置の高度が異なるリングをサイレントに受け入れていましたが、そのようなリングは現在 `400 Bad Request`（"must be closed"）で拒否されるようになり、NGSI-LD との規則が統一されました。2 要素（2D）座標を送信するクライアントは影響を受けません。[Polygon Ring Closure](./endpoints.md#polygon-ring-closure-1644) を参照してください。

### 単一エンティティの取得

```http
GET /v2/entities/{entityId}
```

**クエリパラメータ**

| Parameter | Type   | Description                                                                                                                                                                          |
| --------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`    | string | Entity type (optional filter; type disambiguation is no longer needed as entity IDs are unique — see [Entity ID Uniqueness](./endpoints.md#entity-id-uniqueness-geonicdb-extension)) |
| `attrs`   | string | Attribute names to retrieve (comma-separated)                                                                                                                                        |
| `options` | string | `keyValues`, `values`                                                                                                                                                                |

### エンティティの更新 (PATCH)

```http
PATCH /v2/entities/{entityId}/attrs
```

指定した属性のみを更新します。存在しない属性は追加されます。

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**リクエストボディ**

```json
{
  "temperature": {
    "type": "Float",
    "value": 25.0
  }
}
```

**レスポンス**: `204 No Content`

### エンティティの更新 (PUT)

```http
PUT /v2/entities/{entityId}/attrs
```

すべての属性を置き換えます（指定されていない属性は削除されます）。

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**レスポンス**: `204 No Content`

### 属性の追加 (POST)

```http
POST /v2/entities/{entityId}/attrs
```

新しい属性を追加します（既存の属性は上書きされます）。

`options=append` を指定した場合、既存の属性は上書きされず、新しい属性のみが追加されます（厳格な追記モード）。すでに存在する属性名が含まれている場合、`422 Unprocessable Entity` エラーが返されます。

**クエリパラメータ**

| Parameter | Type   | Description                                                             |
| --------- | ------ | ----------------------------------------------------------------------- |
| `type`    | string | Entity type                                                             |
| `options` | string | `append`: Prohibit overwriting existing attributes (strict append mode) |

**レスポンス**: `204 No Content`

### エンティティの削除

```http
DELETE /v2/entities/{entityId}
```

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**レスポンス**: `204 No Content`

***

## 属性操作

### エンティティ属性の取得

エンティティのすべての属性を取得します（`id` および `type` フィールドは含まれません）。

```http
GET /v2/entities/{entityId}/attrs
```

**クエリパラメータ**

| Parameter  | Type   | Description                                   | Default |
| ---------- | ------ | --------------------------------------------- | ------- |
| `type`     | string | Entity type                                   | -       |
| `attrs`    | string | Attribute names to retrieve (comma-separated) | -       |
| `metadata` | string | Metadata output control (`on`, `off`)         | `on`    |
| `options`  | string | `keyValues`, `values`, `sysAttrs`             | -       |

**レスポンス例**

```json
{
  "temperature": {
    "type": "Float",
    "value": 23.5,
    "metadata": {}
  },
  "pressure": {
    "type": "Integer",
    "value": 720,
    "metadata": {}
  }
}
```

**keyValues 形式** （`options=keyValues`）

```json
{
  "temperature": 23.5,
  "pressure": 720
}
```

> **注意**：`/v2/entities/{entityId}?attrs=...` とは異なり、このエンドポイントは `id` および `type` フィールドを含みません。属性のみが必要な場合に使用してください。

### 単一属性の取得

```http
GET /v2/entities/{entityId}/attrs/{attrName}
```

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**レスポンス例**

```json
{
  "type": "Float",
  "value": 23.5,
  "metadata": {}
}
```

### 単一属性の更新

```http
PUT /v2/entities/{entityId}/attrs/{attrName}
```

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**リクエストボディ**

```json
{
  "type": "Float",
  "value": 25.0
}
```

**レスポンス**：`204 No Content`

### 単一属性の削除

```http
DELETE /v2/entities/{entityId}/attrs/{attrName}
```

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**レスポンス**: `204 No Content`

> **注意 (GeonicDB 拡張)**: エンティティのタイプにカスタムデータモデルが定義されており、属性が `required: true` としてマークされている場合、代わりに `400 Bad Request` が返されます — モデルがその属性を必須としている間は削除できません。`required: false` の属性、および `isActive: false` のモデルに属する属性は引き続き削除できます。

### 属性値の直接取得

```http
GET /v2/entities/{entityId}/attrs/{attrName}/value
```

属性の値のみを取得します（型およびメタデータは含まれません）。

**クエリパラメータ**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**レスポンス**

値の型に応じて、異なる Content-Type で返されます。

| Value type | Content-Type       | Example                         |
| ---------- | ------------------ | ------------------------------- |
| String     | `text/plain`       | `hello world`                   |
| Number     | `text/plain`       | `23.5`                          |
| Boolean    | `text/plain`       | `true`                          |
| null       | `text/plain`       | `null`                          |
| Object     | `application/json` | `{"lat": 35.68, "lon": 139.76}` |
| Array      | `application/json` | `[1, 2, 3]`                     |

**使用例**

```bash
# Get a numeric attribute value
curl "http://localhost:3000/v2/entities/Room1/attrs/temperature/value" \
  -H "Fiware-Service: smartcity"
# Response: 23.5 (Content-Type: text/plain)

# Get an object attribute value
curl "http://localhost:3000/v2/entities/Car1/attrs/location/value" \
  -H "Fiware-Service: smartcity"
# Response: {"type":"Point","coordinates":[139.76,35.68]} (Content-Type: application/json)
```

### 属性値を直接更新する

```http
PUT /v2/entities/{entityId}/attrs/{attrName}/value
```

属性の値のみを更新します。既存のタイプとメタデータは保持されます。

**クエリパラメーター**

| Parameter | Type   | Description |
| --------- | ------ | ----------- |
| `type`    | string | Entity type |

**リクエスト**

値の解釈は Content-Type によって異なります。

| Content-Type       | Interpretation                                              |
| ------------------ | ----------------------------------------------------------- |
| `application/json` | Parsed as JSON                                              |
| `text/plain`       | Primitive value (`null`, `true`, `false`, number) or string |

**使用例**

```bash
# Update a number with text/plain
curl -X PUT "http://localhost:3000/v2/entities/Room1/attrs/temperature/value" \
  -H "Fiware-Service: smartcity" \
  -H "Content-Type: text/plain" \
  -d "25.5"

# Update an object with application/json
curl -X PUT "http://localhost:3000/v2/entities/Car1/attrs/location/value" \
  -H "Fiware-Service: smartcity" \
  -H "Content-Type: application/json" \
  -d '{"type":"Point","coordinates":[140.0,36.0]}'
```

**レスポンス**: `204 No Content`

**注意**: この操作では、既存の属性のタイプやメタデータは変更されません — これらは保持されます。

***

## バッチ操作

> **注意**: バッチリクエストあたりのエンティティ数は、**クォータプランごと**に制限されています（`QUOTAS.PLANS[*].limits.maxBatchSize`: FREE 100 / STANDARD 1,000 / PREMIUM 1,000 / ENTERPRISE 1,000、または `customQuotas.limits.maxBatchSize`）。この値は、プランに依存しない上限 `SECURITY.MAX_BATCH_SIZE`（1,000；`MaxBatchSize` SAM パラメーターはこれを引き下げることのみ可能）にも制約されます。プラン上限を超えるリクエストは `400 Bad Request`（`cannot exceed the plan limit`）を返します。**バッチ削除（`actionType: delete`）はすべてのプランでリクエストあたり 100 エンティティの追加上限が設けられています**（`SECURITY.MAX_BATCH_DELETE_SIZE`、#3828）— これを超えると `400`（`cannot exceed the per-operation limit`）が返されます。[QUOTAS.md](../saas/quotas.md) および DEVELOPMENT.md を参照してください。

### バッチ更新

```http
POST /v2/op/update
```

**リクエストボディ**

```json
{
  "actionType": "append",
  "entities": [
    {
      "id": "Room1",
      "type": "Room",
      "temperature": { "type": "Float", "value": 21.0 }
    },
    {
      "id": "Room2",
      "type": "Room",
      "temperature": { "type": "Float", "value": 22.5 }
    }
  ]
}
```

**actionType の種類**

| Action         | Description                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------- |
| `append`       | Add/update attributes of existing entities                                                    |
| `appendStrict` | Add new attributes to existing entities (returns an error if existing attributes are present) |
| `update`       | Update only existing attributes (error if entity does not exist)                              |
| `replace`      | Replace all attributes                                                                        |
| `delete`       | Delete entities or attributes                                                                 |

**レスポンス**

* すべて成功： `204 No Content`
  
* 一部成功／エラーあり： `200 OK` とエラー詳細

```json
{
  "success": [
    { "entityId": "Room1" }
  ],
  "errors": [
    {
      "entityId": "Room2",
      "error": {
        "code": "NotFound",
        "message": "Entity not found: Room2"
      }
    }
  ]
}
```

### バッチクエリ

```http
POST /v2/op/query
```

**リクエストボディ**

```json
{
  "entities": [
    { "idPattern": ".*", "type": "Room" }
  ],
  "attrs": ["temperature"],
  "expression": {
    "q": "temperature>20",
    "georel": "within",
    "geometry": "polygon",
    "coords": "138,34;141,34;141,37;138,37;138,34"
  }
}
```

> **相互排他性 (#2114)**： 各 `entities[]` セレクター内で、`id` と `idPattern` は相互排他であり、`type` と `typePattern` も相互排他です。同一セレクター内でいずれかのペアの両方を指定すると `400 Bad Request` が返されます（NGSIv2 仕様：「両方を同時に使用することはできません」）。`idPattern` および `typePattern` は逐語的な正規表現として評価されます（暗黙的な `*` → `.*` への変換はありません）。

> **`expression` はすべてのセレクター（直接 `id` 指定 (#2135) を含む）に適用されます**： `expression`（`q` / `mq` / `georel`+`geometry`+`coords`）は、**すべての** `entities[]` セレクターの結果をフィルタリングします。`{"id": ...}` セレクターで指定されたエンティティが expression を満たさない場合、結果は返されません。この動作は呼び出し元の認可モードに関係なく同じです（以前は、制限なしのプリンシパルに対しては expression が暗黙的に無視されてエンティティが返されていました）。

**レスポンス**： エンティティの配列

### 通知を受信する

```http
POST /v2/op/notify
```

外部の Context Broker から通知を受信し、append でエンティティを処理します（存在しない場合は作成、すでに存在する場合は更新）。

**リクエストボディ**

```json
{
  "subscriptionId": "sub123",
  "data": [
    {
      "id": "Room1",
      "type": "Room",
      "temperature": { "type": "Float", "value": 25.0 }
    }
  ]
}
```


* `subscriptionId`: 必須 - 通知をトリガーしたサブスクリプション ID
  
* `data`: 必須 - NGSIv2 正規化形式のエンティティの配列

**レスポンス**: `200 OK`

***

## サブスクリプション

### サブスクリプションの作成

```http
POST /v2/subscriptions
```

**HTTP 通知の例**

```json
{
  "description": "Room temperature monitoring",
  "subject": {
    "entities": [
      { "idPattern": ".*", "type": "Room" }
    ],
    "condition": {
      "attrs": ["temperature"],
      "expression": {
        "q": "temperature>25"
      }
    }
  },
  "notification": {
    "http": {
      "url": "https://webhook.example.com/notify"
    },
    "attrs": ["temperature", "pressure"],
    "attrsFormat": "normalized"
  },
  "expires": "2030-12-31T23:59:59.000Z",
  "throttling": 5
}
```

> **注意 (#1586)**：`condition.expression.q` は、クエリパラメータ `q` と同じ Simple Query Language を使用します（[クエリ言語](./endpoints.md#query-language) を参照）。範囲形式は `attr==min..max`（例：`pressure==700..800`）です。裸の `:` （例：`pressure:700..800`）は有効な演算子ではありません。

**httpCustom 通知の例（カスタムテンプレート）**

```json
{
  "description": "Custom notification with payload template",
  "subject": {
    "entities": [{ "type": "Room" }],
    "condition": { "attrs": ["temperature"] }
  },
  "notification": {
    "httpCustom": {
      "url": "https://api.example.com/events",
      "method": "PUT",
      "headers": {
        "X-Api-Key": "secret-key"
      },
      "qs": { "entityId": "${id}", "temp": "${temperature}" },
      "payload": "Entity ${id} has temperature ${temperature}"
    }
  }
}
```

**httpCustom フィールド**

| Field     | Type                  | Required | Description                                                                                                      |
| --------- | --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `url`     | string                | ✓        | Notification destination URL                                                                                     |
| `method`  | string                | -        | HTTP method (GET, POST, PUT, PATCH, DELETE). Default: POST                                                       |
| `headers` | object                | -        | Custom HTTP headers                                                                                              |
| `qs`      | object                | -        | Query string parameters (supports `${...}` macro substitution)                                                   |
| `payload` | string                | -        | Request body template, always stringified (supports `${...}` macro substitution). Mutually exclusive with `json` |
| `json`    | object \| array | -        | Type-preserving JSON template (FIWARE Orion parity). Mutually exclusive with `payload`                           |

**マクロ置換**

`payload`、`qs`、`json` の値に `${...}` 構文を使用して、エンティティデータを埋め込むことができます。

| Macro         | Replacement value                                             |
| ------------- | ------------------------------------------------------------- |
| `${id}`       | Entity ID                                                     |
| `${type}`     | Entity type                                                   |
| `${attrName}` | Attribute value (extracts `.value` from normalized attribute) |

存在しない属性は文字列 `null` に置換されます。マクロは、`attrs`/`exceptAttrs` フィルタが適用される前の完全なエンティティに対して評価されます。

**型を保持する JSON テンプレート（`json`）**

`payload` は置換されたすべての値を文字列化します。属性の型を保持する必要がある場合（数値は数値のまま、真偽値は真偽値のまま）は、代わりに `json` を使用してください。**単独マクロ値**（`"${temperature}"`）は属性の元の JSON 型を維持し、**部分マクロ値**（`"prefix-${id}"`）は文字列化されます。**キーは置換されません** — キー内のマクロは `400` で拒否されます。テンプレートは作成時に境界が設定されます（シリアライズサイズ ≤ `MAX_PAYLOAD_LENGTH`、ネスト深度 ≤ `MAX_JSON_DEPTH`；違反の場合は `400`）。通知はデフォルトで `Content-Type: application/json` で送信されます（`receiverInfo` で上書き可能）。詳細は [SUBSCRIPTIONS.md](../features/ngsi-subscriptions.md#httpcustomjson-type-preserving-template) を参照してください。

**MQTT 通知の例**

```json
{
  "description": "Room temperature MQTT notification",
  "subject": {
    "entities": [
      { "type": "Room" }
    ],
    "condition": {
      "attrs": ["temperature"]
    }
  },
  "notification": {
    "mqtt": {
      "url": "mqtt://broker.example.com:1883",
      "topic": "sensors/room/temperature",
      "qos": 1,
      "retain": false,
      "user": "username",
      "passwd": "password"
    },
    "attrs": ["temperature"]
  }
}
```

**MQTT 通知設定**

| Field    | Type    | Required | Description                               |
| -------- | ------- | -------- | ----------------------------------------- |
| `url`    | string  | ✓        | MQTT broker URL (`mqtt://` or `mqtts://`) |
| `topic`  | string  | ✓        | Notification destination topic            |
| `qos`    | integer | -        | QoS level (0, 1, 2). Default: 0           |
| `retain` | boolean | -        | Message retain flag. Default: false       |
| `user`   | string  | -        | Authentication username                   |
| `passwd` | string  | -        | Authentication password                   |

**Web Push 通知の例 (#3014)**

`url` はブラウザの `PushSubscription.toJSON().endpoint` と同じ値です。
フィールドの完全なマッピングについては [SUBSCRIPTIONS.md](../features/ngsi-subscriptions.md#web-push-3014) を参照してください。

```json
{
  "description": "Room temperature Web Push notification",
  "subject": {
    "entities": [{ "type": "Room" }],
    "condition": { "attrs": ["temperature"] }
  },
  "notification": {
    "webpush": {
      "url": "https://fcm.googleapis.com/fcm/send/....",
      "keys": {
        "p256dh": "<87-char base64url P-256 key>",
        "auth": "<22-char base64url auth secret>"
      },
      "ttl": 86400,
      "urgency": "normal",
      "topic": "room-temp"
    },
    "attrs": ["temperature"]
  }
}
```

**Web Push 通知設定**

| Field         | Type    | Required | Description                                              |
| ------------- | ------- | -------- | -------------------------------------------------------- |
| `url`         | string  | ✓        | Push Service endpoint URL (`https://`)                   |
| `keys.p256dh` | string  | ✓        | RFC8291 client public key (base64url, exactly 87 chars)  |
| `keys.auth`   | string  | ✓        | RFC8291 auth secret (base64url, exactly 22 chars)        |
| `ttl`         | integer | -        | RFC8030 TTL seconds (default applied at send if omitted) |
| `urgency`     | string  | -        | `very-low` / `low` / `normal` / `high`                   |
| `topic`       | string  | -        | RFC8030 topic (max 32 base64url chars)                   |

**リクエストボディ**

```json
{
  "description": "Room temperature monitoring",
  "subject": {
    "entities": [
      { "idPattern": ".*", "type": "Room" }
    ],
    "condition": {
      "attrs": ["temperature"],
      "expression": {
        "q": "temperature>25"
      }
    }
  },
  "notification": {
    "http": {
      "url": "https://webhook.example.com/notify"
    },
    "attrs": ["temperature", "pressure"],
    "attrsFormat": "normalized"
  },
  "expires": "2030-12-31T23:59:59.000Z",
  "throttling": 5
}
```

**attrsFormat タイプ** (#1780: 通知ボディに適用され、NGSIv2 HTTP 通知の `Ngsiv2-AttrsFormat` ヘッダーにも反映されます。`httpCustom` ボディは `custom` を返します。NGSI-LD サブスクリプションはこのヘッダーを一切受け取りません)

| Format       | Description                      | `data[]` element                                                           |
| ------------ | -------------------------------- | -------------------------------------------------------------------------- |
| `normalized` | Standard NGSIv2 format (default) | `{"id": ..., "type": ..., "temperature": {"type": "Number", "value": 25}}` |
| `keyValues`  | Simplified key-value format      | `{"id": ..., "type": ..., "temperature": 25}`                              |
| `values`     | Values only                      | `[25]` — ordered by `attrs` (attribute name order when `attrs` is absent)  |

内部の `protocol` フィールドが存在する前 (#1570) に作成されたサブスクリプションは、レガシーの正規化されたボディを保持します。これらの API プロトコルは判別できず、推測するとレシーバーがすでに解析しているボディを書き換えることになります。

**通知属性フィルタリング**

| Field              | Type      | Description                                                                                                                    |
| ------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `attrs`            | string\[] | List of attribute names to include in notifications                                                                            |
| `exceptAttrs`      | string\[] | List of attribute names to exclude from notifications                                                                          |
| `onlyChangedAttrs` | boolean   | If `true`, only attributes that actually changed are included in notifications. It can be combined with `attrs`/`exceptAttrs`. |

**レスポンス**

* ステータス: `201 Created`
  
* ヘッダー: `Location: /v2/subscriptions/{subscriptionId}`

### サブスクリプション一覧の取得

```http
GET /v2/subscriptions
```

**クエリパラメーター**

| Parameter | Type    | Description                             | Default |
| --------- | ------- | --------------------------------------- | ------- |
| `limit`   | integer | Number of results to retrieve           | 20      |
| `offset`  | integer | Offset                                  | 0       |
| `status`  | string  | Filter by status (`active`, `inactive`) | -       |

> **行レベルの読み取り認可 (#2140):** 行レベルの読み取り述語（カスタム XACML ポリシー）によって制限されたサブジェクトに対して、`GET /v2/subscriptions` および `GET /v2/subscriptions/{subscriptionId}` は `subject.entities` から読み取り不可能なタイプセレクターを削除し、読み取り不可能なタイプのみを監視するサブスクリプションを非表示にし（リストからの除外、または ID 指定読み取り時の `404`）、削除後に `Fiware-Total-Count` を計算します。サブスクリプションはプロトコル共有で保存されるため、これは NGSI-LD の動作と一致します（[AUTH.md](../reference/auth.md) #2140 を参照）。制限のないサブジェクトに対しては変更はありません。

### サブスクリプションの取得

```http
GET /v2/subscriptions/{subscriptionId}
```

### サブスクリプションの更新

```http
PATCH /v2/subscriptions/{subscriptionId}
```

**リクエストボディ**

```json
{
  "status": "inactive"
}
```

**レスポンス**: `204 No Content`

> **自動一時停止 (#3080):** `NOTIFICATION_AUTO_PAUSE_AFTER_MS`（デフォルト 1 時間）の間、配信の失敗が継続した場合、Context Brokerは `status` を `inactive` に設定し、`autoDisabledAt`（GeonicDB 拡張、ISO 8601）を記録します。`GET` は両フィールドを公開します。`PATCH { "status": "active" }` で再開できます（`autoDisabledAt` および失敗ストリークがクリアされます）。

### サブスクリプションの削除

```http
DELETE /v2/subscriptions/{subscriptionId}
```

**レスポンス**: `204 No Content`

### 所有権の確認（GeonicDB 拡張）

認証が有効な場合（デフォルト）、サブスクリプションの更新（PATCH）および削除（DELETE）操作は `createdBy` フィールドに基づいて所有権の確認を行います。作成者以外のユーザーがこれらの操作を試みた場合、`404 Not Found` が返されます（サブスクリプションが存在しない場合と同様であり、外部からは違いを観察できません）。また、`createdBy` が**存在しない**サブスクリプション（そのフィールドが存在する前に作成されたもの）も、管理者以外には `404 Not Found` を返します (#2161)。`super_admin` および `tenant_admin` ロールはこの確認をバイパスできます。詳細については [AUTH.md](../reference/auth.md) を参照してください。

***

## レジストレーション

レジストレーションは外部コンテキストプロバイダーを登録し、エンティティ情報のソースを管理します。

### 登録の作成

```http
POST /v2/registrations
```

**リクエストボディ**

```json
{
  "description": "Weather data provider",
  "dataProvided": {
    "entities": [
      { "type": "WeatherObserved" }
    ],
    "attrs": ["temperature", "humidity", "pressure"]
  },
  "provider": {
    "http": {
      "url": "http://context-provider:8080/v2"
    }
  },
  "expires": "2040-12-31T23:59:59.000Z",
  "status": "active"
}
```

**リクエストフィールド**

| Field                   | Type   | Required | Description                                                                                                                                                                          |
| ----------------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `description`           | string | -        | Description of the registration                                                                                                                                                      |
| `dataProvided.entities` | array  | ✓        | Target entities (id, idPattern, type)                                                                                                                                                |
| `dataProvided.attrs`    | array  | -        | Attribute names to provide                                                                                                                                                           |
| `provider.http.url`     | string | ✓        | Provider URL                                                                                                                                                                         |
| `expires`               | string | -        | Expiration date (ISO 8601 format)                                                                                                                                                    |
| `status`                | string | -        | Status (`active` / `inactive`). Default: `active`                                                                                                                                    |
| `mode`                  | string | -        | Forwarding mode (`inclusive` / `exclusive` / `redirect` / `auxiliary`). NGSI-LD compatible extension. Exclusive overlap rules: see [Registration Modes](#registration-modes) (#3274) |

**レスポンス**

* ステータス: `201 Created`
  
* ヘッダー: `Location: /v2/registrations/{registrationId}`

### 登録の一覧取得

```http
GET /v2/registrations
```

**クエリパラメーター**

| Parameter | Type    | Description                   | Default |
| --------- | ------- | ----------------------------- | ------- |
| `limit`   | integer | Number of results to retrieve | 20      |
| `offset`  | integer | Offset                        | 0       |

> **行レベルの読み取り認可 (#2084):** 行レベルの読み取り述語 (カスタム XACML ポリシー) によって制限されたサブジェクトの場合、`GET /v2/registrations` および `GET /v2/registrations/{registrationId}` は、`dataProvided.entities` から読み取り不可能なタイプセレクターを削除し、読み取り不可能なタイプのみを宣言する登録を非表示にし (リストから除外 / ID 指定の読み取りでは `404`)、削除後に `Fiware-Total-Count` を算出します。登録はプロトコルをまたいで表示されるため、これは NGSI-LD の `csourceRegistrations` の動作と一致します ([API\_NGSILD.md](./ngsild.md) / [AUTH.md](../reference/auth.md) を参照)。制限のないサブジェクトに対しては変更はありません。

**レスポンス例**

```json
[
  {
    "id": "5f8a7b3c-1234-5678-abcd-ef0123456789",
    "description": "Weather data provider",
    "dataProvided": {
      "entities": [{ "type": "WeatherObserved" }],
      "attrs": ["temperature", "humidity", "pressure"]
    },
    "provider": {
      "http": { "url": "http://context-provider:8080/v2" }
    },
    "status": "active"
  }
]
```

### 登録の取得

```http
GET /v2/registrations/{registrationId}
```

### 登録の更新

```http
PATCH /v2/registrations/{registrationId}
```

**リクエストボディ**

```json
{
  "description": "Updated description"
}
```

**レスポンス**: `204 No Content`

### 登録の削除

```http
DELETE /v2/registrations/{registrationId}
```

**レスポンス**: `204 No Content`

### 所有権の確認（GeonicDB 拡張）

認証が有効な場合（デフォルト）、登録の更新（PATCH）および削除（DELETE）操作は `createdBy` フィールドに基づいて所有権の確認を行います。作成者以外のユーザーがこれらの操作を試みた場合、`404 Not Found` が返されます（登録自体が存在しない場合と同様であるため、外部からその違いを判別することはできません）。また、`createdBy` **が存在しない**登録（そのフィールドが導入される前に作成されたもの）も、管理者以外には `404 Not Found` を返します（#2161）。`super_admin` および `tenant_admin` ロールはこの確認をバイパスできます。詳細は [AUTH.md](../reference/auth.md) を参照してください。

***

## フェデレーション（クエリ転送／更新転送）

GeonicDB は登録情報をもとに、外部コンテキストプロバイダーへクエリを転送し、結果を統合して返します。また、更新も転送します。

### フェデレーションの仕組み

エンティティを照会する際、一致する登録が存在する場合は、そのプロバイダーに対しても並行してクエリが送信され、結果がマージされて返されます。

```text
Client → Context Broker
              │
              ├── Local DB search
              │
              └── Query forwarded to registered provider
                        │
                        └── Results merged → returned to client
```

### 登録モード

| Mode        | Behavior                                                |
| ----------- | ------------------------------------------------------- |
| `inclusive` | Returns both local and remote results (default)         |
| `exclusive` | Returns only remote results (local data is ignored)     |
| `redirect`  | Returns a 303 redirect URL                              |
| `auxiliary` | Local data takes priority; remote fills in missing data |

> **exclusive 登録の重複（#3274 / ETSI GS CIM 009 clause 4.3.6.3）：**
> エンティティ **id** を宣言し、かつその属性セットが同じ id に対する既存のアクティブな exclusive/redirect と交差する `exclusive` 登録を作成（または `mode` / `dataProvided` を PATCH）すると、`409 Conflict` が返されます（type は重複キーの対象外です）。`attrs` が空の場合はすべての属性を意味します。**GeonicDB は** exclusive に関する clause 4.3.6.3 の「エンティティ id 必須」／「属性必須」ルールを**強制しません**（**GeonicDB 独自拡張**、互換性のための緩和）。type のみ／idPattern のみの exclusive も引き続き受け入れられ、重複チェックは id を含むセレクターのみを対象とします。新しい `redirect` 登録は重複チェックの対象外です。同時作成はベストエフォートであり、検出されなかった重複は従来どおりファンアウトされます。

### フェデレーションの例


1. 外部プロバイダーを登録する：

```bash
curl -X POST "http://localhost:3000/v2/registrations" \
  -H "Content-Type: application/json" \
  -H "Fiware-Service: smartcity" \
  -d '{
    "description": "Weather data provider",
    "dataProvided": {
      "entities": [{ "type": "WeatherObserved" }],
      "attrs": ["temperature", "humidity"]
    },
    "provider": {
      "http": { "url": "http://weather-service:8080/v2" }
    }
  }'
```

2\. クエリ実行時に自動的にフェデレーションが行われます：

```bash
curl "http://localhost:3000/v2/entities?type=WeatherObserved" \
  -H "Fiware-Service: smartcity"
```

この場合、データはローカル DB と `http://weather-service:8080/v2` の両方から取得され、マージされて返されます。

### 更新のフォワーディング

エンティティを更新または削除する際、一致するレジストレーションが存在する場合、更新は並行してそのプロバイダーにもフォワードされます。

**サポートされている更新オペレーション**

| Operation                 | Description                             |
| ------------------------- | --------------------------------------- |
| Update entity attributes  | `PATCH /v2/entities/{id}/attrs`         |
| Add entity attributes     | `POST /v2/entities/{id}/attrs`          |
| Replace entity attributes | `PUT /v2/entities/{id}/attrs`           |
| Delete entity             | `DELETE /v2/entities/{id}`              |
| Delete attribute          | `DELETE /v2/entities/{id}/attrs/{attr}` |

**モード別の更新動作**

| Mode        | Behavior                                          |
| ----------- | ------------------------------------------------- |
| `inclusive` | Updates both local and remote                     |
| `exclusive` | Updates only remote (local is not updated)        |
| `redirect`  | Returns a 303 redirect URL (local is not updated) |
| `auxiliary` | Updates only local (remote is read-only)          |

### エラー処理

| Scenario                             | Behavior                                      |
| ------------------------------------ | --------------------------------------------- |
| Provider connection failure          | Logs a warning and returns only local results |
| Provider timeout                     | Logs a warning and returns only local results |
| All providers fail in exclusive mode | Returns a 502 error (optional)                |

***

## エンティティタイプ

### タイプの一覧取得

```http
GET /v2/types
```

**クエリパラメータ**

| Parameter        | Description               |
| ---------------- | ------------------------- |
| `options=count`  | Include entity count      |
| `options=values` | Include attribute details |

**レスポンス例**

```json
[
  {
    "type": "Room",
    "count": 5,
    "attrs": {
      "temperature": { "types": ["Float"] },
      "pressure": { "types": ["Integer"] }
    }
  }
]
```

### 特定のタイプの取得

```http
GET /v2/types/{typeName}
```

**レスポンス例**

```json
{
  "type": "Room",
  "count": 5,
  "attrs": {
    "temperature": { "types": ["Float"] },
    "pressure": { "types": ["Integer"] }
  }
}
```

***

## HTTP キャッシュ制御

GET エンドポイントは、エンドポイントクラスに応じたキャッシュ関連ヘッダーを返します。

### データエンドポイント（エンティティ、サブスクリプション、レジストレーション）— RFC 7232 + RFC 7234 の完全サポート

| Header          | Value                                                                                 | Purpose                                                                                                                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ETag`          | `W/"..."`                                                                             | Weak validator. Generation seeds include `path + Accept + Fiware-Service + Fiware-ServicePath` so distinct endpoints / Accept / tenants / service paths always produce distinct ETags. Lists: streaming digest of `id + modifiedAt` mixed with total count and scope. Single: hash of `modifiedAt` mixed with scope. |
| `Last-Modified` | RFC 1123 HTTP-date                                                                    | Timestamp of the latest `modifiedAt` in the result set.                                                                                                                                                                                                                                                              |
| `Cache-Control` | `private, no-cache`                                                                   | `private` blocks shared / intermediate cache storage; `no-cache` forces revalidation from the private cache.                                                                                                                                                                                                         |
| `Vary`          | `NGSILD-Tenant, Fiware-Service, Fiware-ServicePath, Authorization, X-Api-Key, Accept` | Tenant + auth + content-negotiation isolation for shared caches.                                                                                                                                                                                                                                                     |

条件付きリクエストがサポートされています。

| Request Header                   | Behavior                                                 |
| -------------------------------- | -------------------------------------------------------- |
| `If-None-Match: <ETag>`          | Returns `304 Not Modified` (empty body) if matched.      |
| `If-Modified-Since: <HTTP-date>` | Returns `304` if the resource is unchanged.              |
| `Cache-Control: no-store`        | Server overrides response `Cache-Control` to `no-store`. |

### メタエンドポイント（タイプ）— Cache-Control + Vary のみ（ETag なし / 304 なし）

| Header          | Value                                                                                 | Purpose                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `Cache-Control` | `private, max-age=60, stale-while-revalidate=120`                                     | Shared/intermediate cache storage is forbidden; private cache can reuse briefly with background revalidation. |
| `Vary`          | `NGSILD-Tenant, Fiware-Service, Fiware-ServicePath, Authorization, X-Api-Key, Accept` | Same tenant/auth isolation as data endpoints.                                                                 |

メタエンドポイントは `ETag` / `Last-Modified` を返さず、`If-None-Match` / `If-Modified-Since` による条件付きリクエストもサポートしていません。クライアントは代わりに `max-age` / `stale-while-revalidate` ディレクティブを使用してください。

完全なセマンティクスについては、[API.md §HTTP Cache Control](./endpoints.md#http-cache-control-etag--conditional-requests) を参照してください。

***

## HTTP エラーレスポンス

| Status Code | Error Code            | Description                                                                                                                |
| ----------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 400         | BadRequest            | Invalid request parameters or body                                                                                         |
| 400         | InvalidModification   | Invalid attribute modification (e.g., changing id or type)                                                                 |
| 401         | Unauthorized          | Authentication required or token is invalid                                                                                |
| 403         | Forbidden             | Insufficient permissions                                                                                                   |
| 404         | NotFound              | Entity, subscription, etc. not found                                                                                       |
| 405         | MethodNotAllowed      | HTTP method not allowed                                                                                                    |
| 409         | AlreadyExists         | Entity already exists (during POST creation)                                                                               |
| 409         | TooManyResults        | Multiple entities matched (when type is not specified)                                                                     |
| 409         | Conflict              | Concurrent modification: a subscription `PATCH` lost the optimistic-concurrency race repeatedly (#1593). Retry the request |
| 411         | ContentLengthRequired | Content-Length header is required                                                                                          |
| 413         | RequestEntityTooLarge | Request body is too large                                                                                                  |
| 415         | UnsupportedMediaType  | Unsupported Content-Type                                                                                                   |
| 422         | Unprocessable         | Entity format is invalid                                                                                                   |
| 429         | TooManyRequests       | Rate limit exceeded                                                                                                        |
| 500         | InternalError         | Internal server error                                                                                                      |

**エラーレスポンスの形式**

```json
{
  "error": "BadRequest",
  "description": "Invalid query parameter: limit must be a positive integer"
}
```

***

## エンドポイントリファレンス

FIWARE NGSIv2 互換の Context Broker API。

### 共通仕様


* **Content-Type**: `application/json`
  
* **認証**: `AUTH_ENABLED=false` でない限り必須
  
* **テナント分離**: `Fiware-Service` ヘッダーによるテナント分離
  
* **ページネーション**: `limit`/`offset` パラメーター。合計件数を取得するには `options=count` を使用してください

### エンティティ操作

| Endpoint                                         | Method | Description                             | Success | Error              | Pagination    |
| ------------------------------------------------ | ------ | --------------------------------------- | ------- | ------------------ | ------------- |
| `/v2/entities`                                   | GET    | List entities                           | 200     | 400, 401           | ✅ (max: 1000) |
| `/v2/entities`                                   | POST   | Create entity                           | 201     | 400, 401, 409, 415 | -             |
| `/v2/entities/{entityId}`                        | GET    | Get entity                              | 200     | 400, 401, 404      | -             |
| `/v2/entities/{entityId}`                        | DELETE | Delete entity                           | 204     | 401, 404           | -             |
| `/v2/entities/{entityId}/attrs`                  | GET    | Get attributes only (no id/type fields) | 200     | 400, 401, 404      | -             |
| `/v2/entities/{entityId}/attrs`                  | PATCH  | Update attributes                       | 204     | 400, 401, 404, 415 | -             |
| `/v2/entities/{entityId}/attrs`                  | POST   | Add attributes                          | 204     | 400, 401, 404, 415 | -             |
| `/v2/entities/{entityId}/attrs`                  | PUT    | Replace attributes                      | 204     | 400, 401, 404, 415 | -             |
| `/v2/entities/{entityId}/attrs/{attrName}`       | GET    | Get attribute                           | 200     | 401, 404           | -             |
| `/v2/entities/{entityId}/attrs/{attrName}`       | PUT    | Update attribute                        | 204     | 400, 401, 404, 415 | -             |
| `/v2/entities/{entityId}/attrs/{attrName}`       | DELETE | Delete attribute                        | 204     | 400, 401, 404      | -             |
| `/v2/entities/{entityId}/attrs/{attrName}/value` | GET    | Get attribute value                     | 200     | 401, 404           | -             |
| `/v2/entities/{entityId}/attrs/{attrName}/value` | PUT    | Update attribute value                  | 204     | 400, 401, 404, 415 | -             |

### タイプ操作

| Endpoint               | Method | Description      | Success | Error    | Pagination    |
| ---------------------- | ------ | ---------------- | ------- | -------- | ------------- |
| `/v2/types`            | GET    | List types       | 200     | 400, 401 | ✅ (max: 1000) |
| `/v2/types/{typeName}` | GET    | Get type details | 200     | 401, 404 | -             |

### サブスクリプション操作

| Endpoint                             | Method | Description         | Success | Error                   | Pagination    |
| ------------------------------------ | ------ | ------------------- | ------- | ----------------------- | ------------- |
| `/v2/subscriptions`                  | GET    | List subscriptions  | 200     | 400, 401                | ✅ (max: 1000) |
| `/v2/subscriptions`                  | POST   | Create subscription | 201     | 400, 401, 415           | -             |
| `/v2/subscriptions/{subscriptionId}` | GET    | Get subscription    | 200     | 401, 404                | -             |
| `/v2/subscriptions/{subscriptionId}` | PATCH  | Update subscription | 204     | 400, 401, 404, 409, 415 | -             |
| `/v2/subscriptions/{subscriptionId}` | DELETE | Delete subscription | 204     | 401, 404                | -             |

### 登録操作（フェデレーション）

| Endpoint                             | Method | Description         | Success | Error              | Pagination    |
| ------------------------------------ | ------ | ------------------- | ------- | ------------------ | ------------- |
| `/v2/registrations`                  | GET    | List registrations  | 200     | 400, 401           | ✅ (max: 1000) |
| `/v2/registrations`                  | POST   | Create registration | 201     | 400, 401, 415      | -             |
| `/v2/registrations/{registrationId}` | GET    | Get registration    | 200     | 401, 404           | -             |
| `/v2/registrations/{registrationId}` | PATCH  | Update registration | 204     | 400, 401, 404, 415 | -             |
| `/v2/registrations/{registrationId}` | DELETE | Delete registration | 204     | 401, 404           | -             |

### バッチ操作

> **注意**: バッチ操作はクォータプランごとに制限されています（リクエストあたり 100 / 1,000 / 1,000 / 1,000 エンティティ、上限 `SECURITY.MAX_BATCH_SIZE` = 1,000）。また、`actionType: delete` はすべてのプランでリクエストあたり 100 件にさらに制限されています（#3828）。いずれかの制限を超えた場合、`400 Bad Request` が返されます。

| Endpoint        | Method | Description                                                  | Success | Error         | Pagination    |
| --------------- | ------ | ------------------------------------------------------------ | ------- | ------------- | ------------- |
| `/v2/op/update` | POST   | Batch update (max: plan limit; `actionType: delete` max 100) | 204     | 400, 401, 415 | -             |
| `/v2/op/query`  | POST   | Batch query                                                  | 200     | 400, 401, 415 | ✅ (max: 1000) |
| `/v2/op/notify` | POST   | Receive notification                                         | 200     | 400, 401, 415 | -             |
