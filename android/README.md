# Baton Android (Kotlin + Jetpack Compose)

Native Android remote-control client for **Baton** over **Tailscale Serve**.

## Stack
- **Kotlin + Jetpack Compose + Material 3 (Dynamic Color)**
- **OkHttp WebSocket + `kotlinx.serialization`** (matches `core/gateway.ts` / `core/remote.ts` exactly)
- **Android Keystore (`EncryptedSharedPreferences`)** for the `__Host-baton` device secret (`allowBackup="false"`, HTTPS only)
- **NotificationCompat inline `Allow` / `Deny` actions** (`NotificationHelper.kt` + `ApprovalReceiver`)
- **Ready for:** `androidx.biometric` approval gate, CameraX QR pairing, and Jetpack Glance home-screen widget

## Open & Build
1. Open `android/` in **Android Studio** (or set `ANDROID_HOME=~/Android/Sdk` and run Gradle).
2. On desktop Baton, enable **Settings › Phone** (Tailscale Serve HTTPS must be enabled).
3. Enter your `https://<machine>.<tailnet>.ts.net` URL and the 8-digit pairing code.
