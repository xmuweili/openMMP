/// Open-source mobile attribution. See the README for setup.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import 'src/attribution.dart';
import 'src/client.dart';
import 'src/device.dart';
import 'src/log.dart';
import 'src/paste_to_continue.dart';
import 'src/transport.dart';

export 'src/attribution.dart' show Attribution, AttributionOutcome;

/// Where an install is counted. Test installs are kept out of reports.
enum OpenMMPEnvironment { production, test }

/// How much a customer is worth so far, in the three steps Apple reports when it
/// holds back the exact value. What each step means is up to you.
enum AppleCoarseValue { low, medium, high }

/// Every method is safe to call at any time: errors are logged in debug builds
/// and never reach the app. Use it from the main isolate only.
abstract final class OpenMMP {
  static Client? _client;

  /// Prepares the SDK. Nothing is collected or sent until [start].
  ///
  /// [environment] is worked out when left out: debug builds, simulators,
  /// emulators and TestFlight are `test`. Set it yourself for Google Play's
  /// test tracks, which an app cannot detect.
  ///
  /// [metaAppId] is your Facebook app ID. With it, the SDK can read what Meta's
  /// apps know about an install on Android.
  ///
  /// [registerWithAppleAds] tells iOS about the first launch, which Apple's
  /// anonymous ad reports need. Leave it off if another SDK in the app does
  /// that: only one may set Apple's conversion values. See [updateAppleConversion].
  static Future<void> init({
    required String sdkKey,
    required Uri endpoint,
    OpenMMPEnvironment? environment,
    String? metaAppId,
    bool registerWithAppleAds = false,
  }) =>
      guard('init', () async {
        if (_client != null) return log('init was already called');
        WidgetsFlutterBinding.ensureInitialized();
        final client = Client(
          sdkKey: sdkKey,
          endpoint: endpoint,
          environment: environment?.name,
          device: ChannelDevice(metaAppId: metaAppId),
          transport: HttpTransport().send,
          registerWithAppleAds: registerWithAppleAds,
        );
        _client = client;
        AppLifecycleListener(
          onResume: client.resumed,
          onHide: client.hidden,
        );
        await client.load();
      });

  /// Starts collecting. Call it on every launch, after asking for consent if
  /// you need to. The install is recorded the first time the app is on screen.
  static Future<void> start() => _with('start', (client) {
        // Null means Flutter has not heard from the system yet. If the app is
        // on screen, onResume follows.
        final visible = WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;
        return client.start(visible: visible);
      });

  /// Links this install to your user. Use the same ID as in RevenueCat.
  static Future<void> setUserId(String userId) => _with('setUserId', (client) => client.setUserId(userId));

  /// Records an event. [properties] can hold anything JSON can, up to 16 KB.
  static Future<void> track(String name, [Map<String, Object?> properties = const {}]) =>
      _with('track', (client) => client.track(name, properties));

  /// Takes someone who came from your website back to the page they were on, and
  /// tells which page brought them. For iOS 16 and later, where the App Store
  /// passes nothing on. The website has to copy the link first (docs/web.md).
  ///
  /// [builder] gets Apple's paste button to place beside words of your own, such
  /// as "Continue where you left off". It is called only when there is something
  /// to offer: in the first day after the install, with a web link on the
  /// clipboard. Otherwise the widget is empty. Put it on screen after [start].
  ///
  /// [onPage] gets the page. Treat it like any link from outside: anyone can
  /// copy one. It is not called when something else was pasted.
  static Widget pasteToContinue({
    Key? key,
    required Widget Function(BuildContext context, Widget button) builder,
    required void Function(Uri page) onPage,
  }) =>
      PasteToContinue(key: key, client: _client, builder: builder, onPage: onPage);

  /// Tells iOS what this customer has done, for Apple's anonymous ad reports
  /// (SKAdNetwork and AdAttributionKit). [fine] is 0 to 63. Reports hold either
  /// [fine] or [coarse], whichever Apple's privacy rules allow. [lock] ends the
  /// current one of Apple's three periods now, so that its report comes sooner.
  /// Does nothing on Android.
  ///
  /// Only one SDK in an app may set these values, because the last one wins. If
  /// AppsFlyer, Adjust, Firebase or an ad network's SDK sets them, do not call this.
  static Future<void> updateAppleConversion(int fine, AppleCoarseValue coarse, {bool lock = false}) =>
      _with('updateAppleConversion', (client) => client.updateAppleConversion(fine, coarse.name, lock: lock));

  /// Remembered across launches. `false` stops collecting and discards what was
  /// not sent yet. Without a call, [start] counts as agreement.
  static Future<void> setConsent({required bool analytics}) =>
      _with('setConsent', (client) => client.setConsent(analytics: analytics));

  /// Where this install came from. Null while undecided or offline; ask again later.
  static Future<Attribution?> getAttribution() =>
      _with('getAttribution', (client) => client.getAttribution());

  /// Deletes this install from the server and the phone and stops collecting
  /// until `setConsent(analytics: true)`. Completes with false if the server
  /// could not be reached; the SDK then tries again by itself.
  static Future<bool> deleteMyData() async => await _with('deleteMyData', (client) => client.deleteMyData()) ?? false;

  static Future<T?> _with<T>(String what, Future<T?> Function(Client) run) => guard(what, () async {
        final client = _client;
        if (client == null) {
          log('$what was ignored: call OpenMMP.init first');
          return null;
        }
        return run(client);
      });
}
