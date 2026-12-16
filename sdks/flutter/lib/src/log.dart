import 'package:flutter/foundation.dart';

void log(String message) {
  if (kDebugMode) debugPrint('openMMP: $message');
}

/// Runs [body] so that no error ever reaches the app.
Future<T?> guard<T>(String what, Future<T?> Function() body) async {
  try {
    return await body();
  } catch (error, stack) {
    log('$what failed: $error\n$stack');
    return null;
  }
}
