# mobileクライアント配信計画

client_release_id: 20261225-STOCKHOME-019

record_type: client_release

app: stockhome

status: approved（配信前）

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

（配信後に記録）
