# GeonicDB Docs — CLAUDE.md

## プロジェクト概要

GeonicDB の公式ドキュメントサイト。[VitePress](https://vitepress.dev/) を使用して構築されており、日本語（`docs/ja/`）と英語（`docs/en/`）の二言語対応。

ドキュメントのソースは `geolonia/geonicdb` リポジトリの `docs/` ディレクトリから自動同期・翻訳される。

## ビルド手順

```bash
pnpm install
pnpm docs:build
```

開発サーバー（ホットリロード付き）:

```bash
pnpm docs:dev
```

## テスト

```bash
# ユニットテスト
pnpm test:unit

# E2E テスト（Playwright）
pnpm test:e2e
```

## 翻訳ルール

### 用語集準拠

翻訳・編集時は必ず `glossary.yaml` に準拠すること。

- **commit 前に glossary check を実行すること**:
  ```bash
  npx @geolonia/yuuhitsu glossary check --input <file> --glossary glossary.yaml --lang ja
  ```
- 新しい用語を追加した場合は `glossary.yaml` も更新すること
- コードブロック・URL 内の用語は対象外
- `type: brand` の用語は翻訳せず原語のまま保持すること

### 翻訳ディレクトリ構成

- `docs/en/` — 英語ドキュメント（一次ソース。`geolonia/geonicdb` の `docs/` から同期）
- `docs/ja/` — 日本語ドキュメント（yuuhitsu による自動翻訳）

## CI（GitHub Actions）

### test.yml

PR / mainへのpushで実行:
- `unit-tests` — `pnpm test:unit`
- `e2e-tests` — Playwright E2E テスト
- `glossary-check` — `docs/ja/` 全ファイルに対して glossary 用語チェック（**warn-only**。cmd_206 完了後に strict に切り替える）

### sync-and-translate.yml

`workflow_dispatch` または `repository_dispatch` で実行:
1. `geolonia/geonicdb` の `docs/` を同期
2. 変更された英語原文を日本語に翻訳（yuuhitsu）
   - 翻訳の前に、同期した英語原文の SHA-256 を `.translation-sources.json` と照合し、原文が前回から変わっていないファイルは前回の翻訳（同期 PR のブランチ、なければベースブランチ）を再利用する。翻訳 API に送るのは原文が変わったファイルだけ
   - 翻訳は `scripts/translate-changed.ts` が小さいファイルから順に実行する。開始から 35 分を過ぎると新しいファイルを始めず（スキップ）、1 ファイルが 30 分を超えると止めて失敗とする
   - 翻訳できたファイルだけ `.translation-sources.json` に記録する。失敗・スキップしたファイルは記録せず、英語原文もベースブランチの状態に戻すので、次の実行で再び翻訳の対象になる。`docs/en/changelog/` のファイルは `.changelog-hashes.json` の該当エントリもベースブランチの値に戻す（戻さないと、未完了の同期 PR をマージしたあと sync-docs が「変更なし」と判断して再翻訳されない）
3. ドキュメント品質修正
4. PR 作成（失敗・スキップしたファイルは PR 本文に載る）
5. 失敗・スキップがあれば、PR を作ったあとで実行を失敗にする（もう一度実行すると残りを翻訳する）

翻訳後に glossary compliance check が走る（warn-only）。

## 重要ファイル

| ファイル | 役割 |
|---------|------|
| `glossary.yaml` | 用語集（翻訳・表記ゆれチェックの基準） |
| `yuuhitsu.config.yaml` | yuuhitsu CLI 設定（provider, model, glossary パス） |
| `.github/workflows/test.yml` | CI テスト + glossary check |
| `.github/workflows/sync-and-translate.yml` | 自動同期・翻訳パイプライン |
| `scripts/fix-doc-quality.ts` | ドキュメント品質修正スクリプト |
| `scripts/translate-changed.ts` | 同期ワークフローの翻訳手順（時間予算・失敗時の巻き戻し・マニフェスト更新） |
