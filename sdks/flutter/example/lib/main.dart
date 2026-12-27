import 'package:flutter/material.dart';
import 'package:openmmp/openmmp.dart';

// flutter run --dart-define=SDK_KEY=omk_... --dart-define=ENDPOINT=https://in.example.com
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await OpenMMP.init(
    sdkKey: const String.fromEnvironment('SDK_KEY'),
    endpoint: Uri.parse(const String.fromEnvironment('ENDPOINT', defaultValue: 'http://localhost:8080')),
    metaAppId: const bool.hasEnvironment('META_APP_ID') ? const String.fromEnvironment('META_APP_ID') : null,
    registerWithAppleAds: true,
  );
  await OpenMMP.start();
  runApp(const MaterialApp(home: Example()));
}

class Example extends StatefulWidget {
  const Example({super.key});

  @override
  State<Example> createState() => _ExampleState();
}

class _ExampleState extends State<Example> {
  String _message = 'Ready';

  Future<void> _do(Future<String> Function() action) async {
    final message = await action();
    if (mounted) setState(() => _message = message);
  }

  @override
  Widget build(BuildContext context) {
    final actions = <String, Future<String> Function()>{
      'Track event': () async {
        await OpenMMP.track('design_created', {'room': 'kitchen'});
        return 'Event recorded';
      },
      'Set user': () async {
        await OpenMMP.setUserId('user_1');
        return 'User linked';
      },
      'Set Apple conversion': () async {
        await OpenMMP.updateAppleConversion(20, AppleCoarseValue.medium);
        return 'iOS was told';
      },
      'Show attribution': () async => '${await OpenMMP.getAttribution() ?? 'Not decided yet'}',
      'Allow analytics': () async {
        await OpenMMP.setConsent(analytics: true);
        return 'Collecting';
      },
      'Delete my data': () async => await OpenMMP.deleteMyData() ? 'Deleted' : 'Will be deleted once online',
    };
    return Scaffold(
      appBar: AppBar(title: const Text('openMMP example')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          OpenMMP.pasteToContinue(
            builder: (context, button) => Column(children: [
              const Text('Continue where you left off on our website'),
              const SizedBox(height: 8),
              button,
            ]),
            onPage: (page) => setState(() => _message = 'Came from ${page.path}'),
          ),
          Text(_message),
          for (final MapEntry(key: label, value: action) in actions.entries)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: FilledButton(onPressed: () => _do(action), child: Text(label)),
            ),
        ],
      ),
    );
  }
}
