# mobileクライアント配信計画

client_release_id: 20270101-STOCKHOME-020

record_type: client_release

app: stockhome

status: delivered（2027-01-01、配信済み。Android端末での確認待ち）

created_by: Claude

related_notice_id: 20261225-STOCKHOME-031（同じcommitで作成。2027-01-01 07:05 JST に本番反映済み。本配信はAPIの変更に依存しない）

## 対象

- **source commit**: 本planと同じcommit（`apps/mobile/src/lib/clientRelease.ts` を 020 に更新）。前回以降のmobileの変更:
  1. 品目の編集画面を、毎回サーバーの最新の値で開く。読み込み中と読み込み失敗の表示を追加（`f338c1d`）
  2. 設定画面の「アプリの版」を 020 に更新
- **native変更の有無**: なし。018のAPK（`c5737f6`）以降、`package.json`・`app.config.js`・`eas.json`・`package-lock.json` に差分なし
- **配信先 branch**: `android-internal`（Android、内部配布APK向け）
- **runtime version**: `exposdk:58.0.0`（変更なし）
- **対象platform**: Androidのみ
- **EAS環境**: `preview`

## 直前の安定版（rollback先）

- `android-internal`: `061666ac-b28a-4c30-aa06-5f849653ffc2`（019）
- 戻す場合は `eas update:republish --group <上記group ID>`

## 配信後の確認観点

1. 「アプリの新しい版を受け取りました［再起動］」を押すと、設定画面の「アプリの版」が020になる
2. ログイン状態が保たれ、各タブが表示される
3. 品目の編集画面が開き、現在の値が入っている。保存できる

## Approval

- app owner: 承認（2027-01-01、Android向け（`android-internal`）への配信に「良いです」）

## 実施結果

実施前に `env:list` で `preview` の `EXPO_PUBLIC_API_BASE_URL`・`EXPO_PUBLIC_NOTICES_FEED_URL` の存在を確認（値は表示していない）。mobileの型チェック（テスト以外）エラー0、単体テスト65件成功、Androidのexport成功。

- `eas update --branch android-internal --environment preview --platform android`
  - group `67588609-384c-43f3-b914-4338818a17b0`（Android update `01a2ce2c-0916-78a3-b2ed-bbdeca542711`）、runtime `exposdk:58.0.0`
- EAS記録のcommit `9381946*`（`*`は未追跡の`ops/production-db-operations/`によるもの）
- bundle確認: `stockhome.homehub-tools.dedyn.io`・`console.homehub-tools.dedyn.io` が各1件、`10.0.2.2:4002` が0件。配信直後に `GET /health` 200
- 利用者端末での確認: 未
- production API、DB、GAS、VPS設定の変更はなし
