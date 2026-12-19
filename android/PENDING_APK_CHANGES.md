# Pending APK changes

These are changes the web app is ready for but the Android app doesn't have yet. To apply one, ask Claude: "enable <name> in the APK". Each entry gives the exact edit to make.

## Vibrate on a scan

- **Status:** waiting. The web side calls `navigator.vibrate(12)` after every successful scan (`static/js/shop-floor-scan.js`, phase 2 Task 2). Browsers on HTTPS already buzz; the APK stays silent.
- **Why it's silent:** the WebView ignores `navigator.vibrate` unless the app declares the permission.
- **The edit:**
  1. In `android/app/src/main/AndroidManifest.xml`, add this line next to the other `<uses-permission>` lines:

     ```xml
     <uses-permission android:name="android.permission.VIBRATE" />
     ```

  2. Bump `versionCode` and `versionName` in `android/app/build.gradle.kts`.
  3. Build the APK and install it on the floor phones.
- **What changes for users:** nothing to accept. `VIBRATE` is a normal permission, so Android grants it at install with no prompt.
- **Check:** in the APK, scan any bin tag. The phone gives one short buzz.
