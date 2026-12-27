---
name: openmmp
description: Adds openMMP install attribution to an app and proves that it works. Sets up the Flutter SDK, the website script and RevenueCat purchases, then runs openMMP's doctor until it is green. Use when someone asks to add, check or fix openMMP, or when installs, events or purchases do not show up in it.
compatibility: Needs a shell, an openMMP server, and for Flutter a simulator, emulator or phone.
---

# openMMP

You are done when doctor is green **and** says `ok`, not `not used`, for every part you were asked to add. Code that compiles is not done.

Asked for a website only? Then you are done when `key`, `website`, `channels` and `jobs` are `ok`. `install` and `events` stay waiting; do not add the SDK unless asked.

## Rules

1. **Keys stay out of sight.** Never print, log or commit anything that starts with `omk_`, `omr_` or `omw_`, and do not open files that hold one. Commands that make a key print it once: send their output to a file outside the project, or let the user run them.
2. **Ask before anything about consent or privacy:** when collecting starts, `setConsent`, `data-consent`, `data-paste`, `data-user`, `openmmp.user`, `pasteToContinue`, tracking prompts, privacy manifests, store privacy answers, the privacy policy. Say what openMMP collects, offer the choices, and wait.
3. **Ask before changing the server.** Doctor's next steps can contain commands that write (`create-app`, `set-secret`, anything with `psql`). Show the command and wait. `set-secret` replaces the key in use, so whatever sends the old one stops working.
4. **Report what doctor says.** Never call something working because the code looks right.

## 1. Find out

Look in the project first, then ask for the rest in one message:

- The server's address, and the app's ID there. iOS and Android are two apps with two keys. No server yet: [deploy.md](https://github.com/xmuweili/openMMP/blob/main/docs/deploy.md).
- Which parts: the app, a website, RevenueCat.
- **With Xcode 27** (`xcodebuild -version`), an app whose `IPHONEOS_DEPLOYMENT_TARGET` is below 15.0 no longer builds. Ask whether the minimum may become iOS 15, which drops older phones. See "If the build fails" below.
- **When may collecting start:** at launch, or after the app's own consent question? On first launch openMMP records a random install ID, app and system version, device model, install time, the tracking permission status (it never asks for it), and which ad or link led to the install. It stores no IP address and no advertising ID.

Run doctor once before you change anything:

| You have | Run |
|---|---|
| openMMP's MCP server | the tool `run_doctor`. It covers the one app its key is for |
| A shell in openMMP's folder on the server | `docker compose exec -T server npm run -s doctor -w @openmmp/server -- --app <app ID>`. Without `--app` it checks every app and shows their IDs |
| Neither | Ask the user to run that and paste the answer. It holds no keys |

If the app is not registered, ask, then run this on the server. `--store-id` is Apple's numeric ID or the Android package name:

```bash
(umask 077; docker compose exec -T server npm run -s create-app -w @openmmp/server -- \
  --name "My app" --platform ios --store-id 123456789 > ~/openmmp-ios-key.txt)
grep 'App ID' ~/openmmp-ios-key.txt
```

### Reading doctor

| State | Means | You |
|---|---|---|
| `ok` | Seen working, with numbers and times | Check that the time is after your change |
| `waiting` | Not seen yet | Do its next step |
| `problem` | Something shows a fault | Fix it first |
| `not used` | Nobody has begun with it | Leave it, unless you were asked to add it |

An `ok` line can carry a next step too. It is a suggestion: tell the user, and do not act on it yourself.

Work from the top. If a next step needs time, a person, a store or a real phone, stop and say so instead of trying again.

## 2. The Flutter app

```bash
flutter pub add openmmp --git-url=https://github.com/xmuweili/openMMP.git --git-path=sdks/flutter
```

If the project has a place for keys that is not in git, use it. Otherwise make `openmmp.json`, ignored by git **first**. Let the user paste the key, or fill it in unseen:

```bash
echo openmmp.json >> .gitignore
umask 077
printf '{ "OPENMMP_ENDPOINT": "%s", "OPENMMP_IOS_KEY": "%s", "OPENMMP_ANDROID_KEY": "" }\n' \
  https://in.example.com "$(sed -n 's/^SDK key: *//p' ~/openmmp-ios-key.txt)" > openmmp.json
```

Use the server's real address. In debug builds it may be `http://`, for example `http://127.0.0.1:8080` from an iOS simulator. Flutter copies these values into `ios/Flutter/Generated.xcconfig`, `ios/Flutter/flutter_export_environment.sh` and `.dart_tool`. Check that git ignores them, and do not open them.

Adding the package can also create `ios/Podfile` and change files under `ios/`. That is normal and belongs in git.

Add `lib/openmmp.dart`:

```dart
import 'package:flutter/foundation.dart';
import 'package:openmmp/openmmp.dart';

const _endpoint = String.fromEnvironment('OPENMMP_ENDPOINT');
const _iosKey = String.fromEnvironment('OPENMMP_IOS_KEY');
const _androidKey = String.fromEnvironment('OPENMMP_ANDROID_KEY');

Future<void> startOpenMMP() async {
  final key = defaultTargetPlatform == TargetPlatform.iOS ? _iosKey : _androidKey;
  if (_endpoint.isEmpty || key.isEmpty) {
    debugPrint('openMMP is off: build with --dart-define-from-file=openmmp.json');
    return;
  }
  await OpenMMP.init(sdkKey: key, endpoint: Uri.parse(_endpoint));
  await OpenMMP.start();
}
```

Call it on every launch, where the user said collecting may start. At launch, that is in `main`:

```dart
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await startOpenMMP();
  runApp(const MyApp());
}
```

Record what the app wants to count with `OpenMMP.track('design_created', {'room': 'kitchen'});`. No personal data in it.

### Prove it

```bash
flutter run -d <simulator or emulator> --dart-define-from-file=openmmp.json
```

Keep it running in the background, wait about ten seconds, and run doctor. When all goes well openMMP prints nothing, so only doctor shows it. End the background task when you are done. Debug builds count as test installs, so reports stay clean. `key`, `install`, `events` and `jobs` should be `ok`, with a test install from the last minutes.

An install is sent once. To see a new one, delete the app first: `xcrun simctl uninstall <simulator ID> <bundle ID>` or `adb uninstall <package>`.

If nothing arrives, look for `openMMP` in the output of `flutter run`:

| Line | Cause |
|---|---|
| `openMMP is off` | The build had no `--dart-define-from-file`, or a key is empty |
| `answered with 401` | Wrong key |
| `no answer` | The address is wrong or cannot be reached. From an Android emulator this computer is `10.0.2.2`, not `localhost` |
| `endpoint must use https` | Only debug builds may use http |
| `was ignored: call OpenMMP.init first` | A call came before `startOpenMMP` |
| Nothing, and doctor sees no install | `start` was not reached, or `setConsent(analytics: false)` was called on this phone earlier; delete the app |

No line and no install can also mean that the key belongs to another app on the server.

If the build fails with Xcode 27 (to prove the setup while the user decides about iOS 15, put `FLUTTER_XCODE_IPHONEOS_DEPLOYMENT_TARGET=15.0` before `flutter`: it changes that build only):

- "does not contain architectures": put `FLUTTER_XCODE_ARCHS=arm64` before `flutter`.
- "deployment target ... is set to 13.0": Xcode 27 wants iOS 15 or later. **Ask first**, because it drops older phones. Then set `IPHONEOS_DEPLOYMENT_TARGET = 15.0` in `ios/Runner.xcodeproj/project.pbxproj`, `platform :ios, '15.0'` in `ios/Podfile`, and after `flutter_additional_ios_build_settings(target)` add:

  ```ruby
  target.build_configurations.each { |config| config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0' }
  ```

### Before a release

Release builds need `--dart-define-from-file=openmmp.json` too, or openMMP is silently off. Add it wherever one is built (scripts, CI, Fastlane), with the file's contents in the CI's secrets. Tell the user: doctor cannot see this until real installs arrive.

## 3. RevenueCat

1. If doctor says no key is set, the user runs this, because it prints a secret:

   ```bash
   docker compose exec -T server npm run -s set-secret -w @openmmp/server -- --app <app ID> --name revenuecat
   ```

2. The user adds a webhook in RevenueCat, Integrations, Webhooks: URL `https://<server>/v1/webhooks/revenuecat/<app ID>`, the printed value as Authorization header, all events, production **and** sandbox. "Send test event" should show 200. Webhooks need RevenueCat's Pro plan.
3. In the app, wherever the user becomes known, before they can buy:

   ```dart
   await Purchases.logIn(userId);
   await OpenMMP.setUserId(userId);
   ```

   The same ID in both, one per person, and not an email address. In an app without sign-in: `await OpenMMP.setUserId(await Purchases.appUserID);` after `Purchases.configure`. Never one shared ID for all guests: the first install would get everyone's purchases.
4. Make a sandbox purchase in a debug build. `user` and `revenuecat` should be `ok`, with a sandbox purchase linked.

## 4. The website

Add this to every page, with the address and keys from the site's own settings:

```html
<script async src="https://in.example.com/openmmp.js"
  data-ios-key="..." data-android-key="..." data-apple-provider="1234567"></script>
```

- Leave out the key of a store the app is not in. Visitors can see these keys, as they can in the app; that is by design. If the site has no place for settings, ask before writing one into the source.
- `data-apple-provider` is the `pt=` number of any campaign link in App Store Connect. Without it Apple counts nothing.
- If the site has a consent banner, ask whether to call `openmmp.consent(true)` when a visitor accepts.
- With a content security policy, allow the server in `script-src` and `connect-src`.
- On a single-page site, call `openmmp.page()` on each route change after the first.

**On iPhone** Apple gives only totals. If the user wants single visitors recognised, there are two ways, and both need consent on the page and their yes:

- **A link to paste:** `data-paste` on the script. It overwrites what a visitor had copied when they tap the store link. In the app, `OpenMMP.pasteToContinue` on the first screen, with an `onPage` that opens the matching screen. iOS 16 or later.
- **The same account:** `data-user` on the script, or `openmmp.user(id)` after it has loaded, on every page while someone is signed in, and `openmmp.user()` after they sign out. Exactly the ID the app gives to `setUserId`. Not an email address, and not one that can be guessed, such as 1, 2, 3.

Details: [web.md](https://github.com/xmuweili/openMMP/blob/main/docs/web.md), part 5. To prove either, delete the app from an iPhone, tap the store link in Safari over https, then install a debug build and tap Paste or sign in with a user ID that never had the app: `website` says how many were recognised.

Prove it: open a page in an **ordinary** browser and tap the store link. Headless browsers and curl count as bots and are not recorded. `website` should be `ok`.

## 5. Apple's anonymous ad reports

Only when asked, for iOS ads in other apps or on the web (Meta, TikTok and others). Follow [postbacks.md](https://github.com/xmuweili/openMMP/blob/main/docs/postbacks.md). Two things are the user's to decide, so ask first:

- **Which SDK sets Apple's conversion values.** Only one may. Look for AppsFlyer, Adjust, Singular, Branch, Firebase Analytics and ad networks' SDKs, name what you found, and pass `registerWithAppleAds: true` only if the user chooses openMMP.
- **Which domain receives the reports.** An app can name one. If `Info.plist` already holds `NSAdvertisingAttributionReportEndpoint` or `AttributionCopyEndpoint`, changing it takes the reports away from another tool.

Then add the ad network to `running_channels`, with the day the ads began. Otherwise its installs count as organic.

`apple_postbacks` is `ok` after a test postback, which needs a real iPhone and the App Store version. A simulator cannot send one.

## 6. Tell the user

- What is `ok`, with doctor's numbers, and the last line of doctor as it stands.
- What is `waiting` or a `problem`, and who has to do what.
- What is left for them: the release build setting, store privacy answers and privacy policy, and running doctor after the release. `install` should show real installs before they pay for ads.
