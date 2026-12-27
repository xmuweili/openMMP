import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:openmmp/src/client.dart';
import 'package:openmmp/src/device.dart';
import 'package:openmmp/src/store.dart';
import 'package:openmmp/src/transport.dart';

class FakeDevice implements Device {
  FakeDevice(this.directory);
  final String directory;
  bool? mark = false;
  bool broken = false;
  bool link = true;
  DateTime installedAt = DateTime.utc(2026);
  Future<List<Map<String, Object?>>> Function() found = () async => [];

  @override
  Future<DeviceInfo> describe() async {
    if (broken) throw StateError('no device');
    return DeviceInfo(directory: directory, appVersion: '1.2', wasInstalledBefore: mark, installedAt: installedAt);
  }

  @override
  Future<void> markInstalled() async => mark = true;
  @override
  Future<void> clearMark() async => mark = false;
  @override
  Future<List<Map<String, Object?>>> evidence() => found();
  @override
  Future<bool> hasLink() async {
    await holdsLink?.future;
    return link;
  }

  Completer<void>? holdsLink;

  final conversions = <String>[];
  bool refusesConversions = false;
  Completer<void>? holdsConversions;
  @override
  Future<void> updateAppleConversion(AppleConversion value) async {
    if (refusesConversions) throw StateError('not now');
    await holdsConversions?.future;
    conversions.add('${value.fine} ${value.coarse}${value.lock ? ' locked' : ''}');
  }
}

/// Behaves like the server: answers per item and remembers what it stored.
class FakeServer {
  final batches = <List<Map<String, Object?>>>[];
  final deleted = <String>[];
  Reply? Function(String method, String? body) intercept = (_, __) => null;
  Completer<void>? hold;

  List<Map<String, Object?>> get items => [for (final batch in batches) ...batch];
  List<Object?> get names => [for (final item in items) item['name'] ?? item['type']];

  Future<Reply> send(String method, Uri url, {required String sdkKey, String? body}) async {
    await hold?.future;
    final other = intercept(method, body);
    if (other != null) return other;
    if (method == 'DELETE') {
      deleted.add(url.pathSegments.last);
      return (status: 204, body: '');
    }
    if (method == 'GET') return (status: 200, body: '{"outcome":"unknown","winner":null}');
    final batch = ((jsonDecode(body!) as Map)['items'] as List).cast<Map<String, Object?>>();
    batches.add(batch);
    return (status: 200, body: jsonEncode({'results': [for (final _ in batch) {'status': 'stored'}]}));
  }
}

void main() {
  late Directory directory;
  late FakeDevice device;
  late FakeServer server;
  final clients = <Client>[];
  var now = DateTime.utc(2026, 12, 16, 12);

  setUp(() async {
    directory = await Directory.systemTemp.createTemp('openmmp');
    device = FakeDevice('${directory.path}/openmmp');
    server = FakeServer();
    now = DateTime.utc(2026, 12, 16, 12);
  });
  tearDown(() async {
    for (final client in clients) {
      await client.close();
    }
    clients.clear();
    await directory.delete(recursive: true);
  });

  /// A fresh process: nothing but the disk carries over.
  Future<Client> launch({bool start = true, bool visible = true, bool register = false}) async {
    final client = Client(
      sdkKey: 'omk_test',
      endpoint: Uri.parse('https://in.example.com/'),
      device: device,
      transport: server.send,
      now: () => now,
      retryBase: const Duration(milliseconds: 20),
      registerWithAppleAds: register,
    );
    clients.add(client);
    await client.load();
    if (start) await client.start(visible: visible);
    return client;
  }

  Future<void> until(bool Function() done) async {
    for (var i = 0; i < 500 && !done(); i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(done(), isTrue, reason: 'it never happened; the server has ${server.names}');
  }

  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 150));
  Map<String, Object?> token(String value) => {'type': 'apple_ads', 'token': value};
  Reply offline(String _, String? __) => throw const SocketException('offline');

  test('the first launch sends one install, later launches none', () async {
    await launch();
    await until(() => server.names.length == 2);
    expect(server.names, ['install', 'session_start']);
    final install = server.items.first;
    expect(install['app_version'], '1.2');
    expect(install['is_reinstall'], false);
    expect(install['installed_at'], '2026-01-01T00:00:00.000Z');
    expect(install['environment'], 'test');
    expect(server.items[1]['install_id'], install['install_id']);

    await clients.last.close();
    now = now.add(const Duration(hours: 2));
    await launch();
    await until(() => server.names.length == 3);
    expect(server.names.last, 'session_start');
    expect(server.items.last['install_id'], install['install_id']);
  });

  test('Apple hears about the first launch once, and only if the app wants that', () async {
    await launch(register: true);
    await settle();
    expect(device.conversions, ['0 low']);
    await clients.last.close();
    await launch(register: true);
    await settle();
    expect(device.conversions, ['0 low']);
  });

  test('without being asked, Apple is told nothing, on a later version either', () async {
    await launch();
    await clients.last.close();
    await launch(register: true);
    await settle();
    expect(device.conversions, isEmpty);
  });

  test('a value the app sets before the start waits for it, and stands in for the first 0', () async {
    final client = await launch(start: false, register: true);
    await client.updateAppleConversion(5, 'medium');
    expect(device.conversions, isEmpty);
    await client.start(visible: true);
    await settle();
    await client.updateAppleConversion(63, 'high', lock: true);
    expect(device.conversions, ['5 medium', '63 high locked']);
    expect(() => client.updateAppleConversion(64, 'high'), throwsArgumentError);
  });

  test('registering is tried again after a failure, and never holds up the install', () async {
    device.refusesConversions = true;
    await launch(register: true);
    await until(() => server.names.length == 2);
    device.refusesConversions = false;
    clients.last.resumed();
    await settle();
    expect(device.conversions, ['0 low']);
  });

  test('iOS taking its time does not hold up the start or the install', () async {
    device.holdsConversions = Completer();
    final watch = Stopwatch()..start();
    final client = await launch(register: true);
    await until(() => server.names.length == 2);
    expect(watch.elapsed, lessThan(const Duration(seconds: 2)));
    // What follows waits its turn, or the 0 could come last.
    unawaited(client.updateAppleConversion(20, 'medium'));
    await settle();
    expect(device.conversions, isEmpty);
    device.holdsConversions!.complete();
    await settle();
    expect(device.conversions, ['0 low', '20 medium']);
  });

  test('forgetting the install does not set the value back to 0', () async {
    final client = await launch(register: true);
    await client.updateAppleConversion(20, 'medium');
    await client.deleteMyData();
    await client.setConsent(analytics: true);
    await settle();
    expect(device.conversions, ['0 low', '20 medium']);
  });

  test('without consent Apple is told nothing', () async {
    final client = await launch(start: false, register: true);
    await client.updateAppleConversion(5, 'low');
    await client.setConsent(analytics: false);
    await client.start(visible: true);
    await client.updateAppleConversion(6, 'low');
    await settle();
    expect(device.conversions, isEmpty);
  });

  test('an install made offline arrives after the connection returns, in order', () async {
    server.intercept = offline;
    final client = await launch();
    await client.setUserId('u1');
    await client.track('design', {'room': 'kitchen'});
    await settle();
    expect(server.items, isEmpty);
    server.intercept = (_, __) => null;
    await until(() => server.names.length == 4);
    expect(server.names, ['install', 'session_start', 'user', 'design']);
    expect(server.items.last['properties'], {'room': 'kitchen'});
  });

  test('what was not sent survives the app being killed', () async {
    server.intercept = offline;
    final client = await launch();
    await client.track('before');
    server.intercept = (_, __) => null;
    server.hold = Completer(); // the first process never hears back
    await launch();
    server.hold!.complete();
    await until(() => server.names.contains('before'));
    final ids = {for (final item in server.items.where((item) => item['type'] == 'install')) item['install_id']};
    expect(ids, hasLength(1));
  });

  test('a line cut short by a crash is dropped and does not damage the next', () async {
    server.intercept = offline;
    final client = await launch();
    await client.track('whole');
    final queue = File('${device.directory}/queue.jsonl');
    await queue.writeAsString('{"type":"event","na', mode: FileMode.append);
    final store = Store(device.directory);
    await store.load();
    await store.add('{"type":"event","name":"next"}');
    await store.load();
    expect([for (final item in store.items) (jsonDecode(item) as Map)['name']], ['session_start', 'whole', 'next']);
  });

  test('a page from a hotel network is not taken for an answer', () async {
    server.intercept = (_, __) => (status: 200, body: '<html>Please sign in</html>');
    await launch();
    await settle();
    expect(server.items, isEmpty);
    server.intercept = (_, __) => null;
    await until(() => server.names.length == 2);
  });

  test('an item the server cannot take does not block the others', () async {
    server.intercept = (_, body) => body != null && body.contains('poison') ? (status: 413, body: 'too large') : null;
    final client = await launch();
    await client.track('a');
    await client.track('poison');
    await client.track('b');
    client.resumed();
    await until(() => server.names.contains('b'));
    expect(server.names, ['install', 'session_start', 'a', 'b']);
  });

  test('sessions start after 30 minutes away', () async {
    final client = await launch();
    client.hidden();
    await settle();
    now = now.add(const Duration(minutes: 29));
    client.resumed();
    await settle();
    expect(server.names.where((name) => name == 'session_start'), hasLength(1));
    client.hidden();
    await settle();
    now = now.add(const Duration(minutes: 30));
    client.resumed();
    await until(() => server.names.where((name) => name == 'session_start').length == 2);
  });

  test('a launch in the background is not an open', () async {
    final client = await launch(visible: false);
    await client.track('push_received');
    await settle();
    expect(server.items, isEmpty);
    client.resumed();
    await until(() => server.names.length == 3);
    expect(server.names, ['install', 'session_start', 'push_received']);
  });

  test('nothing is kept or sent before start, and early calls are not lost', () async {
    final client = await launch(start: false);
    await client.track('early');
    await client.setUserId('u1');
    client.resumed();
    await settle();
    expect(server.items, isEmpty);
    expect(Directory(device.directory).listSync(), isEmpty);
    await client.start(visible: true);
    await until(() => server.names.length == 4);
    expect(server.names, ['install', 'session_start', 'early', 'user']);
  });

  test('refusing consent discards what is waiting and lasts', () async {
    server.intercept = offline;
    final client = await launch();
    await client.track('secret');
    await client.setConsent(analytics: false);
    await client.track('more');
    server.intercept = (_, __) => null;
    final next = await launch();
    await next.track('again');
    await settle();
    expect(server.items, isEmpty);
    await next.setConsent(analytics: true);
    await until(() => server.names.length == 2);
    expect(server.names, ['install', 'session_start']);
  });

  test('deleting waits for a batch on its way, then forgets everything', () async {
    final client = await launch();
    await until(() => server.names.length == 2);
    final id = server.items.first['install_id'];
    server.hold = Completer();
    await client.track('on its way');
    client.resumed();
    await settle();
    final deleting = client.deleteMyData();
    server.hold!.complete();
    server.hold = null;
    expect(await deleting, isTrue);
    expect(server.names.last, 'on its way');
    expect(server.deleted, [id]);
    expect(device.mark, false);

    await launch();
    await settle();
    expect(server.names, hasLength(3), reason: 'it stays off after the next launch');
  });

  test('deleting while offline is finished later, even after a restart', () async {
    final client = await launch();
    await until(() => server.names.length == 2);
    server.intercept = offline;
    expect(await client.deleteMyData(), isFalse);
    server.intercept = (_, __) => null;
    await launch();
    await until(() => server.deleted.isNotEmpty);
    expect(server.deleted.toSet(), {server.items.first['install_id']});
  });

  test('a phone offline for long keeps the install, the user and the newest events', () async {
    server.intercept = offline;
    final client = await launch();
    await client.setUserId('u1');
    for (var i = 0; i < Store.maxItems + 50; i++) {
      await client.track('e$i');
    }
    server.intercept = (_, __) => null;
    client.resumed();
    await until(() => server.names.contains('e${Store.maxItems + 49}'));
    expect(server.names.take(2), ['install', 'user']);
    expect(server.names, isNot(contains('e0')));
    expect(server.items.length, lessThanOrEqualTo(Store.maxItems + 1));
    expect(server.batches.every((batch) => batch.length <= 100), isTrue);
  });

  test('the Apple Ads token follows the install, once, and is fetched when it can be sent', () async {
    var asked = 0;
    device.found = () async => [token('token${++asked}')];
    server.intercept = offline;
    await launch();
    await settle();
    server.intercept = (_, __) => null;
    await until(() => server.names.length == 3);
    expect(server.names, ['install', 'apple_ads', 'session_start']);
    expect(server.items[1]['token'], 'token$asked', reason: 'a token from before the connection returned may have expired');
    expect(server.items[1]['install_id'], server.items[0]['install_id']);
    await clients.last.close();
    final before = asked;
    now = now.add(const Duration(hours: 1));
    await launch();
    await until(() => server.names.length == 4);
    expect(asked, before);
  });

  test('a phone that cannot give an Apple Ads token still sends the install, and is asked again', () async {
    device.found = () async => throw StateError('network');
    final client = await launch();
    await until(() => server.names.length == 2);
    expect(server.names, ['install', 'session_start']);
    device.found = () async => [token('later')];
    client.resumed();
    await until(() => server.names.contains('apple_ads'));
  });

  test('evidence the server refuses as a whole does not block the rest', () async {
    device.found = () async => [{'type': 'play_referrer', 'referrer': 'bad'}, {'type': 'meta_referrer', 'referrer': null}];
    server.intercept = (_, body) => body?.contains('bad') ?? false ? (status: 400, body: '') : null;
    await launch();
    await until(() => server.names.length == 3);
    expect(server.names, ['install', 'meta_referrer', 'session_start']);
  });

  test('no Apple Ads token leaves the phone after consent is refused', () async {
    device.found = () async => throw StateError('network');
    final client = await launch();
    await until(() => server.names.length == 2);
    device.found = () async => [token('token')];
    await client.setConsent(analytics: false);
    client.resumed();
    await settle();
    expect(server.names, isNot(contains('apple_ads')));
  });

  test('a user ID that consent took back is sent when the app gives it again', () async {
    final client = await launch();
    await until(() => server.names.length == 2);
    server.intercept = offline;
    await client.setUserId('u1');
    await client.setConsent(analytics: false);
    server.intercept = (_, __) => null;
    await client.setConsent(analytics: true);
    await client.setUserId('u1');
    client.resumed();
    await until(() => server.names.contains('user'));
  });

  test('a conversion value that iOS did not take is not replaced by 0', () async {
    device.refusesConversions = true;
    final client = await launch(start: false, register: true);
    await client.updateAppleConversion(20, 'medium');
    await client.start(visible: true);
    await settle();
    device.refusesConversions = false;
    client.resumed();
    await until(() => device.conversions.isNotEmpty);
    expect(device.conversions, ['20 medium']);
  });

  test('a slow answer about the clipboard holds up nothing else', () async {
    final client = await launch();
    device.holdsLink = Completer();
    final asked = client.canPaste();
    await client.setConsent(analytics: false).timeout(const Duration(seconds: 1));
    device.holdsLink!.complete();
    await asked;
  });

  test('the same user is linked once', () async {
    final client = await launch();
    await client.setUserId('u1');
    await client.setUserId('u1');
    await client.setUserId('u2');
    client.resumed();
    await until(() => server.names.where((name) => name == 'user').length == 2);
  });

  const click = '0b5e9c1e-6a53-4c0e-9d0f-2f1f6a1c7b11';

  test('a link pasted from the website names the click, once, and gives the page', () async {
    device.installedAt = now;
    server.intercept = offline;
    final client = await launch();
    expect(await client.canPaste(), isTrue);
    expect(await client.pasted(' https://example.com/designs/42?openmmp_click=$click\n'), Uri.parse('https://example.com/designs/42'));
    expect(await client.canPaste(), isFalse);
    server.intercept = (_, __) => null;
    await until(() => server.names.contains('paste'));
    final item = server.items.last;
    expect(item, {'type': 'paste', 'click_id': click, 'install_id': server.items.first['install_id']});
  });

  test('nothing else that was pasted is kept or sent', () async {
    final client = await launch();
    const others = ['my secret', '', 'https://example.com/reset?token=secret', 'https://example.com/a?b=secret&openmmp_click=$click',
      'secret https://example.com/?openmmp_click=$click', 'https://example.com/?openmmp_click=secret', 'https://%zz/?openmmp_click=%'];
    for (final text in others) {
      expect(await client.pasted(text), isNull, reason: text);
    }
    client.resumed();
    await settle();
    expect(server.names, isNot(contains('paste')));
    expect([for (final file in Directory(device.directory).listSync()) File(file.path).readAsStringSync()].join(), isNot(contains('secret')));
  });

  test('the paste button is offered only on the first day, with a link on the clipboard, after start and consent', () async {
    device.installedAt = now;
    final client = await launch(start: false);
    expect(await client.canPaste(), isFalse);
    await client.start(visible: true);
    expect(await client.canPaste(), isTrue);
    device.link = false;
    expect(await client.canPaste(), isFalse);
    device.link = true;
    now = now.add(const Duration(hours: 23));
    expect(await client.canPaste(), isTrue);
    now = now.add(const Duration(hours: 2));
    expect(await client.canPaste(), isFalse);
    await client.setConsent(analytics: false);
    expect(await client.pasted('https://example.com/?openmmp_click=$click'), isNull);
  });

  test('someone who had the app before it had the SDK is not offered the paste button', () async {
    expect(await (await launch()).canPaste(), isFalse);
  });

  test('a reinstall is recognised where the system allows it', () async {
    await launch();
    await until(() => server.names.length == 2);
    await clients.last.close();
    await Directory(device.directory).delete(recursive: true);
    await launch();
    await until(() => server.names.length == 4);
    expect(server.items[2]['is_reinstall'], true);
    expect(server.items[2]['install_id'], isNot(server.items[0]['install_id']));
  });

  test('when the phone cannot be read, calls fail at once instead of hanging', () async {
    device.broken = true;
    final client = Client(
        sdkKey: 'k', endpoint: Uri.parse('https://x.example'), device: device, transport: server.send);
    await expectLater(client.load(), throwsStateError);
    await expectLater(client.start(visible: true).timeout(const Duration(seconds: 1)), throwsStateError);
  });

  test('bad input is refused where it is made', () async {
    final client = await launch();
    expect(() => client.track('', {}), throwsArgumentError);
    expect(() => client.track('x', {'a': Object()}), throwsA(isA<JsonUnsupportedObjectError>()));
    expect(() => client.track('x', {'a': 'y' * 20000}), throwsArgumentError);
    expect((await client.getAttribution())!.outcome.name, 'unknown');
  });
}
