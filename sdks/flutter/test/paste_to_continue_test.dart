import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openmmp/src/client.dart';
import 'package:openmmp/src/paste_to_continue.dart';
import 'package:openmmp/src/device.dart';

class FakeClient extends Client {
  FakeClient() : super(sdkKey: 'k', endpoint: Uri.parse('https://x.example'), device: const ChannelDevice(), transport: (_, __, {required sdkKey, body}) => throw const SocketException('offline'));
  bool offered = false;

  @override
  Future<bool> canPaste() async => offered;
  @override
  Future<Uri?> pasted(String text) async => text.startsWith('https') ? Uri.parse(text) : null;
}

void main() {
  testWidgets('empty until there is something to paste, and again after the tap', (tester) async {
    final client = FakeClient();
    final pages = <Uri>[];
    var views = 0;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform_views, (call) async {
      if (call.method == 'create') views = (call.arguments as Map)['id'] as int;
      return null;
    });
    await tester.pumpWidget(Directionality(
      textDirection: TextDirection.ltr,
      child: Center(
        child: PasteToContinue(
          client: client,
          builder: (_, button) => Column(children: [const Text('Continue'), button]),
          onPage: pages.add,
        ),
      ),
    ));
    await tester.pumpAndSettle();
    expect(find.text('Continue'), findsNothing);

    client.offered = true;
    for (final state in [AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await tester.pumpAndSettle();
    expect(find.text('Continue'), findsOneWidget);

    Future<void> says(String method, Object arguments) => tester.binding.defaultBinaryMessenger.handlePlatformMessage(
        'openmmp/paste/$views', const StandardMethodCodec().encodeMethodCall(MethodCall(method, arguments)), (_) {});
    await says('size', [250.0, 70.0]);
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(UiKitView)), const Size(250, 70));

    await says('pasted', 'https://example.com/a');
    await tester.pumpAndSettle();
    expect(find.text('Continue'), findsNothing);
    expect(pages, [Uri.parse('https://example.com/a')]);
  }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));
}
