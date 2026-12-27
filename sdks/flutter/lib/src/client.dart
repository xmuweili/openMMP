import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';

import 'attribution.dart';
import 'device.dart';
import 'log.dart';
import 'store.dart';
import 'transport.dart';

/// State on disk (all optional):
///   install_id       set when the install is recorded
///   install          the install itself, until the server has it
///   look             true until the server has what the system knows about the install's source
///   apple            waiting until iOS hears of the first launch, if the app wants that, then told
///   user_id          last one linked
///   paste_until      how long to offer the paste button; gone once it was used
///   last_active      end of the last known activity, for sessions
///   analytics        consent, once someone has chosen
///   delete           install IDs the server still has to forget
class Client {
  Client({
    required this.sdkKey,
    required Uri endpoint,
    required this.device,
    required this.transport,
    this.environment,
    this.registerWithAppleAds = false,
    DateTime Function()? now,
    this.retryBase = const Duration(seconds: 5),
  })  : _base = endpoint.toString().replaceFirst(RegExp(r'/+$'), ''),
        _now = now ?? DateTime.now {
    if (!endpoint.isScheme('https') && !kDebugMode) throw ArgumentError('endpoint must use https');
  }

  static const sessionGap = Duration(minutes: 30);
  static const pasteOffer = Duration(days: 1);

  /// The link our web script copies: a page, and the click on it.
  static final _copied = RegExp(r'^(https?://[^\s?#]+)\?openmmp_click=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$');
  static const _maxBatch = 100;
  static const _maxBatchBytes = 900000; // the server takes 1 MB
  static const _maxEarly = 100;

  final String sdkKey;
  final Device device;
  final Transport transport;
  final String? environment;
  final bool registerWithAppleAds;
  final Duration retryBase;
  final String _base;
  final DateTime Function() _now;
  final _random = Random.secure();

  late final Store _store;
  late final DeviceInfo _info;
  final _loaded = Completer<void>();
  Future<void> _last = Future.value();

  bool _started = false;
  bool _visible = false;

  /// Calls made before the install was recorded. They wait in memory, because
  /// before [start] nothing may be kept.
  final _early = <Map<String, Object?>>[];
  AppleConversion? _conversion;

  /// What iOS is being told, one after another. Apart from [_locked], so that a
  /// slow answer holds up neither the app's start nor the install.
  Future<void> _telling = Future.value();

  Timer? _timer;
  Future<void>? _sending;
  int _failures = 0;

  bool get _allowed => _started && _store.state['analytics'] != false;
  String? get _installId => _store.state['install_id'] as String?;

  Future<void> load() async {
    // Every later call reports the failure itself; nobody has to be listening here.
    _loaded.future.ignore();
    try {
      _info = await device.describe();
      _store = Store(_info.directory);
      await _store.load();
      _loaded.complete();
    } catch (error, stack) {
      // Without this the app would wait for ever on its next call.
      _loaded.completeError(error, stack);
      rethrow;
    }
  }

  /// One change at a time, in the order the calls were made.
  Future<T> _locked<T>(Future<T> Function() change) {
    final result = _last.then((_) async {
      await _loaded.future;
      return change();
    });
    _last = result.then((_) {}, onError: (_) {});
    return result;
  }

  // Lifecycle -----------------------------------------------------------------

  Future<void> start({required bool visible}) => _locked(() async {
        if (_started) return;
        _started = true;
        _visible = _visible || visible;
        await _activity();
        _schedule(Duration.zero);
      });

  void resumed() => unawaited(guard('resume', () => _locked(() async {
        _visible = true;
        _failures = 0;
        await _activity();
        if (_started) _schedule(Duration.zero);
      })));

  void hidden() => unawaited(guard('hide', () => _locked(() async {
        _visible = false;
        if (!_allowed || _installId == null) return;
        _store.state['last_active'] = _stamp(_now());
        await _store.saveState();
        _schedule(Duration.zero);
      })));

  /// Records the install once, and a session after [sessionGap] away. Only when
  /// the app is on screen: the system can also start it in the background.
  Future<void> _activity() async {
    if (!_allowed || !_visible) return;
    final now = _now();
    final state = _store.state;

    if (_installId == null) {
      final id = _uuid();
      state['install_id'] = id;
      state['look'] = true;
      // Not to people who had the app already: any link they copied would bring up the button.
      if (_info.installedAt?.isAfter(now.subtract(const Duration(days: 7))) ?? false) state['paste_until'] = _stamp(now.add(pasteOffer));
      if (registerWithAppleAds) state['apple'] ??= 'waiting';
      state['install'] = {
        'type': 'install',
        'install_id': id,
        'first_open_at': _stamp(now),
        'installed_at': _info.installedAt == null ? null : _stamp(_info.installedAt!),
        'is_reinstall': _info.wasInstalledBefore,
        'app_version': _info.appVersion,
        'os_version': _info.osVersion,
        'device_model': _info.model,
        'tracking_status': _info.trackingStatus,
        'environment': environment ?? (kDebugMode || _info.isTest ? 'test' : 'production'),
      };
      // One write for both, so a crash cannot leave an ID without its install.
      await _store.saveState();
    }
    if (_info.wasInstalledBefore == false) await guard('mark', device.markInstalled);

    final last = DateTime.tryParse(state['last_active'] as String? ?? '');
    final isNewSession = last == null || now.difference(last).abs() >= sessionGap;
    state['last_active'] = _stamp(now);
    await _store.saveState();
    if (isNewSession) await _store.add(_encode(_event('session_start', const {}, now)));

    final early = [..._early];
    _early.clear();
    for (final item in early) {
      await _add(item);
    }
    unawaited(_convert());
  }

  // Calls from the app --------------------------------------------------------

  Future<void> track(String name, [Map<String, Object?> properties = const {}]) {
    if (name.isEmpty || name.length > 128) throw ArgumentError('an event name needs 1 to 128 characters');
    // Encoded now, so that later changes to the map do not matter.
    final copy = jsonEncode(properties);
    if (copy.length > 16384) throw ArgumentError('the properties of $name are larger than 16 KB');
    final item = _event(name, jsonDecode(copy) as Map<String, Object?>, _now());
    return _locked(() => _add(item));
  }

  Future<void> setUserId(String userId) {
    if (userId.isEmpty || userId.length > 256) throw ArgumentError('a user ID needs 1 to 256 characters');
    final item = {'type': 'user', 'user_id': userId, 'linked_at': _stamp(_now())};
    return _locked(() => _add(item));
  }

  /// Whether a new install may hold a link from the website on its clipboard.
  Future<bool> canPaste() async {
    final isOpen = await _locked(() async {
      final until = DateTime.tryParse(_store.state['paste_until'] as String? ?? '');
      return _allowed && until != null && _now().isBefore(until);
    });
    // Outside the lock, so that a slow answer from iOS holds up nothing else.
    return isOpen && await device.hasLink().timeout(const Duration(seconds: 3), onTimeout: () => false);
  }

  /// The page to continue on, or null when [text] is something else. Then
  /// nothing about it is kept or sent.
  Future<Uri?> pasted(String text) => _locked(() async {
        if (!_allowed) return null;
        _store.state.remove('paste_until');
        await _store.saveState();
        final link = _copied.firstMatch(text.trim());
        if (link == null) return null;
        await _add({'type': 'paste', 'click_id': link[2]});
        return Uri.tryParse(link[1]!);
      });

  Future<void> updateAppleConversion(int fine, String coarse, {bool lock = false}) async {
    if (fine < 0 || fine > 63) throw ArgumentError('a fine conversion value is 0 to 63');
    await _locked(() async {
      if (_store.state['analytics'] != false) _conversion = (fine: fine, coarse: coarse, lock: lock);
    });
    await _convert();
  }

  /// Any value registers the first launch, so 0 is only sent when the app has none yet.
  Future<void> _convert() => _telling = _telling.then((_) => guard('Apple conversion', () async {
        if (!_allowed || _installId == null) return;
        final value = _conversion ?? (_store.state['apple'] == 'waiting' ? (fine: 0, coarse: 'low', lock: false) : null);
        if (value == null) return;
        _conversion = null;
        try {
          await device.updateAppleConversion(value).timeout(const Duration(seconds: 5));
        } catch (_) {
          if (_allowed) _conversion ??= value; // for the next time, or 0 would take its place
          rethrow;
        }
        await _locked(() async {
          if (_store.state['apple'] == 'told') return;
          _store.state['apple'] = 'told';
          await _store.saveState();
        });
      }));

  Future<void> setConsent({required bool analytics}) => _locked(() async {
        _store.state['analytics'] = analytics;
        if (!analytics) {
          _early.clear();
          _conversion = null;
          // An install the server never saw is forgotten, not just held back.
          if (_store.state['install'] != null) _forgetInstall();
          await _store.clearItems();
          _store.state.remove('user_id'); // it may have been among them
        }
        await _store.saveState();
        if (!analytics) return;
        await _activity();
        if (_started) _schedule(Duration.zero);
      });

  Future<bool> deleteMyData() async {
    await _locked(() async {
      final id = _installId;
      final waiting = [..._deletions, if (id != null) id];
      _forgetInstall();
      _early.clear();
      _conversion = null;
      _store.state
        ..['analytics'] = false
        ..['delete'] = waiting;
      await _store.saveState();
      await _store.clearItems();
      await guard('clear mark', device.clearMark);
    });
    // A batch already on its way has to land first, or it would bring the install back.
    await _sending;
    await _flush();
    return _deletions.isEmpty;
  }

  Future<Attribution?> getAttribution() async {
    await _loaded.future;
    final id = _installId;
    if (id == null) return null;
    final reply = await transport('GET', Uri.parse('$_base/v1/installs/$id/attribution'), sdkKey: sdkKey);
    if (reply.status != 200) return null;
    return Attribution.fromReceipt(jsonDecode(reply.body) as Map<String, Object?>);
  }

  List<String> get _deletions => [...?_store.state['delete'] as List?];

  // What iOS was told stays, because a second first launch would set the value back to 0.
  void _forgetInstall() => _store.state.removeWhere((key, _) => !const {'analytics', 'delete', 'apple'}.contains(key));

  Map<String, Object?> _event(String name, Map<String, Object?> properties, DateTime at) =>
      {'type': 'event', 'event_id': _uuid(), 'name': name, 'occurred_at': _stamp(at), 'properties': properties};

  String _encode(Map<String, Object?> item) => jsonEncode({...item, 'install_id': _installId});

  Future<void> _add(Map<String, Object?> item) async {
    if (_store.state['analytics'] == false) return;
    if (!_started || _installId == null) {
      if (_early.length < _maxEarly) _early.add(item);
      return;
    }
    if (item['type'] == 'user') {
      if (_store.state['user_id'] == item['user_id']) return;
      await _store.add(_encode(item));
      _store.state['user_id'] = item['user_id'];
      await _store.saveState();
    } else {
      await _store.add(_encode(item));
    }
    // A short wait lets events that come together travel together.
    _schedule(const Duration(seconds: 2), unlessWaiting: true);
  }

  // Sending -------------------------------------------------------------------

  /// Stops sending and waits for what is being written.
  @visibleForTesting
  Future<void> close() async {
    await _last;
    await _telling;
    _timer?.cancel();
    await _sending;
    _timer?.cancel();
    await _last;
  }

  void _schedule(Duration wait, {bool unlessWaiting = false}) {
    if (unlessWaiting && (_timer?.isActive ?? false)) return;
    _timer?.cancel();
    _timer = Timer(wait, () => unawaited(_flush()));
  }

  Future<void> _flush() => _sending ??= guard('send', _send).whenComplete(() => _sending = null);

  Future<void> _send() async {
    _timer?.cancel();
    await _loaded.future;
    var limit = _maxBatch;
    var evidence = await _evidence();
    while (true) {
      final Reply reply;
      final deletions = _deletions;
      final install = _store.state['install'];
      final batch = <String>[];
      final found = [
        if (_store.state['look'] == true)
          for (final item in evidence) _encode(item),
      ];
      try {
        if (deletions.isNotEmpty) {
          reply = await transport('DELETE', Uri.parse('$_base/v1/installs/${deletions.first}'), sdkKey: sdkKey);
        } else {
          if (!_allowed) return;
          var bytes = 0;
          for (final item in [if (install != null) jsonEncode(install), ...found, ..._store.items]) {
            bytes += utf8.encode(item).length + 1;
            if (batch.length == limit || (batch.isNotEmpty && bytes > _maxBatchBytes)) break;
            batch.add(item);
          }
          if (batch.isEmpty) return;
          reply = await transport('POST', Uri.parse('$_base/v1/batch'),
              sdkKey: sdkKey, body: '{"sent_at":"${_stamp(_now())}","items":[${batch.join(',')}]}');
        }
      } catch (error) {
        return _retryLater('no answer: $error');
      }

      if (deletions.isNotEmpty) {
        if (reply.status != 204) return _retryLater('deleting was answered with ${reply.status}');
        await _locked(() async {
          _store.state['delete'] = _deletions..remove(deletions.first);
          await _store.saveState();
        });
        continue;
      }
      // Too large or unreadable as a whole. Find the item at fault and let go of it.
      final refused = reply.status == 400 || reply.status == 413;
      if (refused && batch.length > 1) {
        limit = batch.length ~/ 2;
        continue;
      }
      if (!refused && !_isReceipt(reply, batch)) return _retryLater('answered with ${reply.status}: ${reply.body}');
      if (refused) log('the server refused ${batch.single}: ${reply.body}');
      _failures = 0;
      limit = _maxBatch;
      await _locked(() async {
        // Compared, because the app may have been told to forget it meanwhile.
        if (install != null && identical(_store.state['install'], install)) {
          _store.state.remove('install');
          await _store.saveState();
        }
        // One at a time, so that an item the server refuses is not sent for ever.
        evidence = [
          for (final (index, item) in evidence.indexed)
            if (index >= found.length || !batch.contains(found[index])) item,
        ];
        if (found.isNotEmpty && evidence.isEmpty) {
          _store.state.remove('look');
          await _store.saveState();
        }
        await _store.remove(batch.toSet());
      });
    }
  }

  /// Asked for at the moment of sending, because Apple's token expires after a
  /// day and the phone may be offline for longer.
  Future<List<Map<String, Object?>>> _evidence() async {
    if (!_allowed || _store.state['look'] != true) return const [];
    try {
      final evidence = await device.evidence().timeout(const Duration(seconds: 10));
      if (evidence.isEmpty) {
        await _locked(() async {
          _store.state.remove('look');
          await _store.saveState();
        });
      }
      return evidence;
    } catch (error) {
      log('the system cannot say yet where this install came from: $error'); // the next send asks again
      return const [];
    }
  }

  /// Hotel and airport networks answer 200 to everything with a page of their
  /// own, so only an answer about each item counts.
  bool _isReceipt(Reply reply, List<String> batch) {
    if (reply.status != 200) return false;
    try {
      final results = (jsonDecode(reply.body) as Map)['results'] as List;
      for (final (index, result) in results.indexed) {
        if ((result as Map)['status'] == 'rejected') log('rejected: ${batch[index]}: ${result['error']}');
      }
      return results.length == batch.length;
    } catch (_) {
      return false;
    }
  }

  /// 5s, 10s, 20s... up to 5 minutes, shortened at random so that phones do not
  /// all come back at once. Opening the app starts over.
  void _retryLater(String why) {
    final wait = retryBase * min(pow(2, _failures++), 60) * (0.5 + _random.nextDouble() / 2);
    log('$why; trying again in ${wait.inSeconds}s');
    _schedule(wait);
  }

  static String _stamp(DateTime time) => time.toUtc().toIso8601String();

  String _uuid() {
    final bytes = List.generate(16, (_) => _random.nextInt(256));
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    final hex = bytes.map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();
    return [
      for (final (from, to) in const [(0, 8), (8, 12), (12, 16), (16, 20), (20, 32)]) hex.substring(from, to),
    ].join('-');
  }
}
