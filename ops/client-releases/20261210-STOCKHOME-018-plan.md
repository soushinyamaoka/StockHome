# mobileクライアント配信計画

client_release_id: 20261210-STOCKHOME-018

record_type: client_release

app: stockhome

status: delivered（2026-12-10、配信済み。利用者端末でのインストール・アイコン確認待ち）

created_by: Claude

related_notice_id: なし（mobileのみ。API・VPSの変更なし）

## 背景

アプリのアイコンが未設定で、Expoの既定アイコンのままだった。app ownerと案を比較し、2026-12-10に案C（棚に並んだ日用品と、
減った1個を点線で表す絵。在庫が減ったことを強調）に決定した。

## 対象

- **source commit**: 本planと同じcommit（アイコン追加＋版表示を018へ）
  - `apps/mobile/assets/icon.png`（1024px、透過なし）、`adaptive-icon.png`（Android前景、安全域内）、`splash-icon.png`、`favicon.png`
  - 元の図: `apps/mobile/assets/source/icon.svg`・`adaptive-icon.svg`（色はアプリの配色 `theme.ts` と同じ）
  - `app.config.js`: `icon`、`splash.image`、`android.adaptiveIcon`（背景 `#F6F0E3`）
  - `src/lib/clientRelease.ts`: `018`（2026-12-10）
- **native変更の有無**: あり（アイコンはAPKに埋め込まれる）。runtime version は `exposdk:58.0.0` のまま（SDK変更なし）
- **EAS環境**: `preview`（実施前に `env:list preview` で `EXPO_PUBLIC_API_BASE_URL`・`EXPO_PUBLIC_NOTICES_FEED_URL`・`GOOGLE_SERVICES_JSON` を確認する）

### Android（今回承認をお願いするもの）

1. APK build: `eas build --profile android-internal --platform android`
2. 新APKを端末へ上書きインストール（同じEAS管理の署名鍵のため、データ・ログインは残る）
3. OTA: `eas update --branch android-internal --environment preview --platform android`
   （インストール済みの017の配信分より新しい版を、念のため `android-internal` にも置く）

### iOS

- 対象外。iPhoneはExpo Go上で動くため、ホーム画面のアイコンはExpo Goのもので変わらない。
  版表示は017のまま（JSの変更は版表示のみのため配信しない）

## 直前の安定版（rollback先）

- APK: build `db7f1d7b-36b3-4d64-9e8b-7eefa99db71e`（014、SDK 58）。アイコン以外の機能差はない
- OTA: 017の `android-internal` 配信分

## 配信前の確認事項（2026-12-10、Claude）

- `npx expo config --type public`: `icon`・`splash.image`・`android.adaptiveIcon.foregroundImage` が出力される
- `tsc --noEmit`（mobile、テストファイル除く）: エラー0
- `clientRelease.test.ts`: 成功
- `npx expo export --platform android`: 成功
- `npx expo-doctor`: 依存の更新待ち11件で1項目不合格（今回の変更と無関係、従前から）
- 配信後の確認観点（Android実機）:
  1. ホーム画面・アプリ一覧のアイコンが案Cになっている（丸型などに切り抜かれても欠けない）
  2. ログイン状態が保たれ、各タブが表示される
  3. せってい画面の「アプリの版」が018
- 配信後チェックリスト（bundleに接続先ドメイン文字列が含まれること）は `ops/client-releases/README.md` に従う

## Approval

- app owner: 2026-12-10、このチャットでAPK再ビルド・上書きインストール・`android-internal`への配信（`preview`環境、iOS対象外）とrollback先を提示し、「良いです」の承認を受領

## 実施結果

- 実施前に `env:list preview` で `EXPO_PUBLIC_API_BASE_URL`・`EXPO_PUBLIC_NOTICES_FEED_URL`・`GOOGLE_SERVICES_JSON` の存在を確認（値は表示していない）
- APK build: `eas build --profile android-internal --platform android`
  - build ID `32916fd7-bab9-4585-9226-b1ab104fba37`、SDK 58.0.0、runtime `exposdk:58.0.0`、channel `android-internal`、version code 1、
    commit `c5737f6`（mobileソースは`54b8857`と同一）
  - インストールURL: `https://expo.dev/accounts/soushin.yamaoka/projects/stockhome/builds/32916fd7-bab9-4585-9226-b1ab104fba37`
- OTA: `eas update --branch android-internal --environment preview --platform android`
  - group `f92e8c76-cd3c-4b24-9ab7-c98a0af2aff3`（Android update `01a25d5e-026e-75c3-b91a-c9e429d0c216`）、runtime `exposdk:58.0.0`
  - EAS記録のcommit `c5737f6*`（`*`は未追跡の`ops/production-db-operations/`によるもの）
- bundle確認: ローカルbundle（Android hbc）に`stockhome.homehub-tools.dedyn.io`・`console.homehub-tools.dedyn.io`が各1件、`10.0.2.2:4002`が0件。配信直後に`GET /health` 200
- 利用者端末での確認: 未（インストール後に記録する）
- production API、DB、GAS、VPS設定の変更はなし
