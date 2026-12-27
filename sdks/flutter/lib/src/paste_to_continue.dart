import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'client.dart';
import 'log.dart';

/// The widget behind `OpenMMP.pasteToContinue`.
class PasteToContinue extends StatefulWidget {
  const PasteToContinue({super.key, required this.client, required this.builder, required this.onPage});
  final Client? client;
  final Widget Function(BuildContext context, Widget button) builder;
  final void Function(Uri page) onPage;

  @override
  State<PasteToContinue> createState() => _PasteToContinueState();
}

class _PasteToContinueState extends State<PasteToContinue> {
  late final AppLifecycleListener _lifecycle;
  bool _isOffered = false;

  @override
  void initState() {
    super.initState();
    // iOS does not answer while the app is still on its way to the screen.
    _lifecycle = AppLifecycleListener(onResume: _look);
    _look();
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  Future<void> _look() async {
    final isOffered = await guard('look for a link', () async => await widget.client?.canPaste()) ?? false;
    if (mounted) setState(() => _isOffered = isOffered);
  }

  Future<void> _pasted(String text) async {
    final page = await guard('paste', () async => await widget.client?.pasted(text));
    if (!mounted) return;
    setState(() => _isOffered = false);
    if (page != null) widget.onPage(page);
  }

  @override
  Widget build(BuildContext context) =>
      _isOffered ? widget.builder(context, _PasteButton(onPasted: _pasted)) : const SizedBox.shrink();
}

/// Apple's own paste button. The app sees the clipboard only when someone taps
/// it, and iOS then asks nothing more.
class _PasteButton extends StatefulWidget {
  const _PasteButton({required this.onPasted});
  final void Function(String text) onPasted;

  @override
  State<_PasteButton> createState() => _PasteButtonState();
}

class _PasteButtonState extends State<_PasteButton> {
  /// Until the button says how much room its label needs.
  Size _size = const Size(120, 44);

  Future<void> _called(MethodCall call) async {
    if (!mounted) return;
    switch (call.method) {
      case 'size':
        final [width, height] = (call.arguments as List).cast<double>();
        setState(() => _size = Size(width, height));
      case 'pasted':
        widget.onPasted(call.arguments as String? ?? '');
    }
  }

  @override
  Widget build(BuildContext context) => SizedBox.fromSize(
        size: _size,
        child: UiKitView(
          viewType: 'openmmp/paste',
          onPlatformViewCreated: (id) => MethodChannel('openmmp/paste/$id').setMethodCallHandler(_called),
        ),
      );
}
