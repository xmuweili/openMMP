# openMMP for Flutter

Reports installs, sessions and events to your own openMMP server, and tells the app where an install came from. iOS 13 and Android 7 or later.

**Early version.** It recognises Apple Ads and some website visitors on iOS, and links, Google Ads and Meta ads on Android.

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
  metaAppId: '1234567890', // only if you run Meta ads on Android
);
// Ask for consent here if you need it.
await OpenMMP.start();
```

A coding agent can do all of this with the [openmmp skill](../../skills/openmmp/SKILL.md), and [doctor](../../docs/doctor.md) shows whether it worked.

Call both on every launch. Nothing is collected, stored or sent before `start`.

| Call | Does |
|---|---|
| `setUserId(id)` | Links the install to your user. Use the same ID as in RevenueCat and on your website |
| `track(name, {...})` | Records an event |
| `pasteToContinue(...)` | A widget that takes a [website visitor](#website-visitors-on-ios) back to their page, on iOS |
| `getAttribution()` | Where the install came from, with the reasons. Null while undecided or offline |
| `updateAppleConversion(20, AppleCoarseValue.medium)` | Says how far a customer got, for [Apple's anonymous ad reports](#other-ads-on-ios). Only if no other SDK does |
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

- **Add `apple_ads from <the day it starts>` to `running_channels`** in your [rules](../../docs/rules.md#when-a-campaign-starts-or-ends) when you run Apple Ads. Otherwise an install Apple hasn't answered for could be called organic.
- **Don't target ad groups by age or gender** if you want to measure them. Apple reports none of their installs.
- Names of campaigns and keywords are not fetched yet, only their IDs.

## Website visitors on iOS

The App Store passes nothing from your website to the app. Two things can, once [the website](../../docs/web.md#5-recognise-single-visitors-on-iphone) is set up for them:

**A pasted link** (iOS 16 or later). Put this on your first screen, after `start`:

```dart
OpenMMP.pasteToContinue(
  builder: (context, button) => Column(children: [
    const Text('Continue where you left off on our website'),
    button,
  ]),
  onPage: (page) => openPage(page.path), // your own code
)
```

- `button` is Apple's paste button. iOS asks nothing more, because the person taps it themselves. It chooses its own size. Draw nothing over it, or iOS ignores the tap.
- It appears only in the first day after an install and with a web link on the clipboard. The SDK learns that there is one, not what it is. Otherwise the widget is empty.
- **Do take people to the page** in `onPage`. That is what the button promises. Check the path like any link from outside.
- When something else was pasted, the button goes away, `onPage` is not called, and nothing is kept or sent.

**The same user ID** on the website and in `setUserId`. Nothing else to do. `getAttribution()` does not include these matches, because anyone could ask it about someone else's ID. The [report](../../docs/report.md) does.

## Other ads on iOS

For ads in other apps or on the web, such as Meta's, Apple gives only anonymous reports, called postbacks. To receive copies the app needs two keys in `Info.plist`, `NSAdvertisingAttributionReportEndpoint` and `AttributionCopyEndpoint`, and the server's domain has to pass them on. [postbacks.md](../../docs/postbacks.md) has the steps.

**Only one SDK in an app may set Apple's conversion values.** If openMMP should be the one, pass `registerWithAppleAds: true` to `init`, and call `updateAppleConversion` when a customer does something that matters. It is off by default, and openMMP then tells Apple nothing.

## Links, Google Ads and Meta ads on Android

On first launch the SDK asks Google Play which link the app was installed from. No permission is needed.

- **Your website and [short links](../../docs/web.md):** the exact page, version and button.
- **Google Ads:** that it was Google Ads, not yet which campaign.
- **Any other tagged link:** its `utm_source` and `utm_campaign`.
- **Meta ads:** pass `metaAppId`, your Facebook app ID, and the SDK also asks the Facebook, Instagram and Facebook Lite apps on the phone. They know about views and later installs, which Google Play does not. For campaign names the server needs your key: Meta's app dashboard, Settings, Basic, Android, "Install Referrer Decryption Key".

```bash
echo "$META_KEY" | docker compose exec -T server npm run set-secret -w @openmmp/server -- --app <app id> --name meta-key
```

Set the key before the first install arrives. Earlier installs count as Meta without a campaign.

## What it collects

A random install ID, app version, system version, device model, when the app was installed and first opened, the tracking permission status on iOS, your user ID, the events you send, and on iOS a token that tells the server which Apple Ads campaign led to the install, and the random ID in a link from your website if the person pastes it. On Android it sends the link the app was installed from and, with `metaAppId`, what Meta's apps say about it. Conversion values go to iOS, not to the server; Apple passes them on without saying whose they are. It never asks for tracking permission and reads no advertising identifier. The server sees the caller's IP address but doesn't store it.

On iOS a Keychain entry notes that the app was installed before, so that a reinstall is recognised. It holds no identifier and `deleteMyData` removes it. Files are left out of backups, so two phones never share an install ID.

**Apple privacy label:** the bundled privacy manifest declares User ID, Product Interaction and Advertising Data (the Apple Ads campaign), linked to the user, for analytics, not for tracking. Add whatever your own events contain. Whether the random install ID also counts as a Device ID is [still being decided](https://github.com/xmuweili/openMMP/issues/13).

## Develop

```bash
flutter test
cd example && flutter run --dart-define=SDK_KEY=omk_... --dart-define=ENDPOINT=http://localhost:8080
```

From an Android emulator your computer is `10.0.2.2`, not `localhost`. If Xcode 27 fails with "does not contain architectures", build with `FLUTTER_XCODE_ARCHS=arm64`.
