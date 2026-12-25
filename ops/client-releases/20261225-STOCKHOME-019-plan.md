# mobileクライアント配信計画

client_release_id: 20261225-STOCKHOME-019

record_type: client_release

app: stockhome

status: delivered（2026-12-25、配信済み。Android端末での確認待ち）

created_by: Claude

related_notice_id: 20261225-STOCKHOME-030（新規登録APIの廃止ほか。2026-12-25 10:33 JST に本番反映済み、アプリ側read-only確認済み）

## 対象

- **source commit**: 本planと同じcommit（`apps/mobile/src/lib/clientRelease.ts` を 019 に更新）。前回以降のmobileの変更:
  1. ログイン画面の「新しい家庭ノートをつくる」と、アカウント作成画面を削除（`5c66dda`）
  2. 取込候補の確定に失敗したとき、一覧を自動で読み直す（`852f5ef`）
  3. 設定画面の「アプリの版」を 019 に更新
- **native変更の有無**: なし。018のAPK以降、`package.json`・`app.config.js`・`eas.json`・`package-lock.json` に差分なし。
  iOSは017からの配信になるが、018で加えたのはアイコン設定と版表示のみで、Expo Goでの動作に影響しない
- **配信先 branch**: `default`（iOS、Expo Go向け）、`android-internal`（Android、内部配布APK向け）
- **runtime version**: `exposdk:58.0.0`（変更なし）
- **対象platform**: iOS・Android両方
- **EAS環境**: `preview`

## 直前の安定版（rollback先）

- `default`: `5a2341f4-a54b-4033-8a8a-ba4f8c0835fc`（iOS、017）
- `android-internal`: `f92e8c76-cd3c-4b24-9ab7-c98a0af2aff3`（Android、018）
- 戻す場合は `eas update:republish --group <上記group ID>`

## 配信後の確認観点

1. Android: 「アプリの新しい版を受け取りました［再起動］」を押すと、設定画面の「アプリの版」が019になる
2. iPhone: 2回開き直して、「アプリの版」が019になる
3. ログイン状態が保たれ、各タブが表示される

## Approval

- app owner: 承認（2026-12-25、iPhone・Androidの両方への配信に「良いです」）

## 実施結果

実施前に `env:list` で `preview` の `EXPO_PUBLIC_API_BASE_URL`・`EXPO_PUBLIC_NOTICES_FEED_URL` の存在を確認（値は表示していない）。mobileの型チェック（テスト以外）エラー0、単体テスト62件成功。

- `eas update --branch default --environment preview --platform ios`
  - group `be48614e-8812-4534-bd61-c66917082003`（iOS update `01a2aada-7131-7e1f-a687-841b88c24329`）、runtime `exposdk:58.0.0`
- `eas update --branch android-internal --environment preview --platform android`
  - group `061666ac-b28a-4c30-aa06-5f849653ffc2`（Android update `01a2aadb-193b-77f0-ad66-863cac0dc173`）、runtime `exposdk:58.0.0`
- EAS記録のcommit `5d250ed*`（`*`は未追跡の`ops/production-db-operations/`によるもの）
- bundle確認: iOS・Androidのローカルbundleとも、`stockhome.homehub-tools.dedyn.io`・`console.homehub-tools.dedyn.io` が各1件、`10.0.2.2:4002` と `/api/auth/register` が0件。配信直後に `GET /health` 200
- **iOSの扱い**: 配信の途中で app owner から「iosはもう不要です」との連絡。その時点でiOS分は配信済みだったため、そのまま残した（取り消しはしていない）。以後の client release は Android のみを対象とする
- 利用者端末での確認: 未
- production API、DB、GAS、VPS設定の変更はなし
