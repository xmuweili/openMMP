# openMMP for Flutter

Reports installs, sessions and events to your own openMMP server, and tells the app where an install came from. iOS 13 and Android 7 or later.

**Early version.** Apple Ads is connected. The Play referrer and website clicks are not yet, so on Android every install is "unknown" or "organic" for now.

## Set up

You need a [running server](../../docs/deploy.md) and the app's SDK key.

```yaml
dependencies:
  openmmp:
    git:
      url: https://github.com/xmuweili/openMMP.git
      path: sdks/flutter
```

```dart
await OpenMMP.init(
  sdkKey: 'omk_...', // the key of this platform's app
  endpoint: Uri.parse('https://in.example.com'),
);
// Ask for consent here if you need it.
await OpenMMP.start();
```

Call both on every launch. Nothing is collected, stored or sent before `start`.

| Call | Does |
|---|---|
| `setUserId(id)` | Links the install to your user. Use the same ID as in RevenueCat |
| `track(name, {...})` | Records an event |
| `getAttribution()` | Where the install came from, with the reasons. Null while undecided or offline |
| `setConsent(analytics: false)` | Stops, and discards what was not sent. Remembered |
| `deleteMyData()` | Deletes the install from the server and the phone, and stops |

## What to expect

- **It never throws or blocks your app.** Problems are printed in debug builds only.
- **Offline is fine.** The install and up to 1,000 other items wait on the phone and are sent in order. When that is full, the oldest events go first; the install never does.
- **A session** starts when the app is opened after 30 minutes away. It arrives as a `session_start` event.
- **Background launches don't count.** The install is recorded the first time the app is on screen.
- **Test installs are marked.** Debug builds, simulators, emulators and TestFlight count as `test`. Google Play's test tracks can't be detected, so pass `environment: OpenMMPEnvironment.test` there.
- **People who already had the app** look like new installs after you add the SDK. The server stores when the app was first put on the phone (`installs.installed_at`) so they can be told apart.
- **Use it from the main isolate only**, not from a background message handler.

## Apple Ads

Nothing to set up in the app, and no tracking prompt. On first launch the SDK gets a token from iOS, and the server asks Apple which campaign, ad group and keyword led to the install. That usually takes seconds and can take hours, so `getAttribution()` may say "unknown" first.

- **Add `apple_ads` to `running_channels`** in your rules while you run Apple Ads. Otherwise an install Apple hasn't answered for could be called organic.
- **Don't target ad groups by age or gender** if you want to measure them. Apple reports none of their installs.
- Names of campaigns and keywords are not fetched yet, only their IDs.

## What it collects

A random install ID, app version, system version, device model, when the app was installed and first opened, the tracking permission status on iOS, your user ID, the events you send, and on iOS a token that tells the server which Apple Ads campaign led to the install. It never asks for tracking permission and reads no advertising identifier. The server sees the caller's IP address but doesn't store it.

On iOS a Keychain entry notes that the app was installed before, so that a reinstall is recognised. It holds no identifier and `deleteMyData` removes it. Files are left out of backups, so two phones never share an install ID.

**Apple privacy label:** the bundled privacy manifest declares User ID, Product Interaction and Advertising Data (the Apple Ads campaign), linked to the user, for analytics, not for tracking. Add whatever your own events contain. Whether the random install ID also counts as a Device ID is [still being decided](https://github.com/xmuweili/openMMP/issues/13).

## Develop

```bash
flutter test
cd example && flutter run --dart-define=SDK_KEY=omk_... --dart-define=ENDPOINT=http://localhost:8080
```

From an Android emulator your computer is `10.0.2.2`, not `localhost`. If Xcode 27 fails with "does not contain architectures", build with `FLUTTER_XCODE_ARCHS=arm64`.
