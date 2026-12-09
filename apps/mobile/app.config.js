// StockHome Expo 設定（旧 app.json から移行）。
// EAS Update ＋ 開発ビルド運用（meal-planner-app 準拠）。
//
// 機密はここに書かない:
//   - owner       … process.env.EXPO_OWNER（apps/mobile/.env）
//   - VPS API URL … EXPO_PUBLIC_API_BASE_URL（apps/mobile/.env、src/api/client.ts が参照）
//
// projectId / updates.url は秘密ではないが eas init 後に確定する。
// TODO(eas init): `eas login` → `eas init` で発行された projectId を下記 EAS_PROJECT_ID に直書きする。
//   （未設定の間は updates / extra.eas を出力しないので eas init が正常に動く）

const IS_DEV = process.env.APP_VARIANT === "development";

// eas init 発行の projectId（公開識別子・秘密ではない）。env で上書きも可。
const EAS_PROJECT_ID =
  process.env.EAS_PROJECT_ID || "0efdea1f-3cf8-4d2d-83f3-ae10130972bd";

export default {
  expo: {
    name: IS_DEV ? "StockHome (dev)" : "StockHome",
    slug: "stockhome",
    version: "0.1.0",
    orientation: "portrait",
    userInterfaceStyle: "light",
    // SDK55 で Legacy Architecture 対応が廃止され New Architecture が必須化されたため、
    // このフラグは意味を持たなくなった（常にNew Architectureで動く）。設定として削除。
    scheme: "stockhome",
    // アイコン（案C: 棚の日用品と、減った1個を点線で表す）。元の図は assets/source/*.svg
    // Android はAPKに埋め込まれるため、変更はAPKの再ビルドで反映される（EAS Update では変わらない）
    icon: "./assets/icon.png",
    splash: {
      image: "./assets/splash-icon.png",
      resizeMode: "contain",
      backgroundColor: "#F6F0E3",
    },
    ios: {
      supportsTablet: true,
      bundleIdentifier: IS_DEV
        ? "com.example.stockhome.dev"
        : "com.example.stockhome",
      // 開発ビルドのみVPS APIへのHTTP(平文)接続を許可する（本番ビルドはHTTPS化済みAPIのみのため不要）
      ...(IS_DEV ? { infoPlist: { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true } } } : {}),
    },
    android: {
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#F6F0E3",
      },
      package: IS_DEV ? "com.example.stockhome.dev" : "com.example.stockhome",
      // FCM 設定（プッシュ通知の配信に必要）。Android APIキーを含むため gitignore 済みで、
      // EAS ビルド時はファイル環境変数 GOOGLE_SERVICES_JSON から注入される。
      // ローカルに実ファイルがある場合はそれを使う（EAS 未設定でも prebuild が通るように）
      googleServicesFile:
        process.env.GOOGLE_SERVICES_JSON ?? "./google-services.json",
    },
    runtimeVersion: {
      policy: "sdkVersion",
    },
    plugins: [
      "expo-secure-store",
      // SDK56 から expo-font / expo-status-bar が config plugin を持つようになったため明示登録
      "expo-font",
      "expo-status-bar",
      "@react-native-community/datetimepicker",
      [
        "expo-build-properties",
        {
          // 開発ビルドのみ平文HTTPを許可する（本番ビルドは既定のHTTPS限定のまま）
          android: IS_DEV ? { usesCleartextTraffic: true } : {},
        },
      ],
    ],
    extra: {
      gmailSettingsUrl:
        "https://script.google.com/macros/s/AKfycbzKFI_fiTSmHXX_WWuzVdiNCxBjFIREtaZcRqYx-NxEp8zFsjWV9PbTiV58Y1WL3-GwhQ/exec?page=gmailSettings",
      // eas init 後に EAS_PROJECT_ID を設定すると下記が出力される
      ...(EAS_PROJECT_ID ? { eas: { projectId: EAS_PROJECT_ID } } : {}),
    },
    // eas init 後に EAS_PROJECT_ID を設定すると更新URLが出力される
    ...(EAS_PROJECT_ID
      ? { updates: { url: `https://u.expo.dev/${EAS_PROJECT_ID}` } }
      : {}),
    owner: process.env.EXPO_OWNER,
  },
};
