import 'dart:convert';
import 'dart:io';

/// What has to survive the app being closed: a small state file, and a queue
/// with one JSON item per line. Not safe for use from two isolates.
class Store {
  Store(String directory)
      : _state = File('$directory/state.json'),
        _queue = File('$directory/queue.jsonl');

  /// Oldest events go first when the phone stays offline this long.
  static const maxItems = 1000;
  static const _dropAtOnce = 100;

  final File _state;
  final File _queue;

  Map<String, Object?> state = {};
  List<String> items = [];

  Future<void> load() async {
    await _state.parent.create(recursive: true);
    try {
      state = jsonDecode(await _state.readAsString()) as Map<String, Object?>;
    } on Exception {
      state = {}; // first launch
    }
    try {
      final text = utf8.decode(await _queue.readAsBytes(), allowMalformed: true);
      items = [
        for (final line in const LineSplitter().convert(text))
          if (_isWhole(line)) line,
      ];
      // A line cut short by a crash would swallow the next one added.
      if (text.isNotEmpty && !text.endsWith('\n')) await _writeQueue();
    } on FileSystemException {
      items = [];
    }
  }

  static bool _isWhole(String line) {
    try {
      return jsonDecode(line) is Map;
    } on FormatException {
      return false;
    }
  }

  Future<void> saveState() => _replace(_state, jsonEncode(state));

  Future<void> add(String item) async {
    items.add(item);
    if (items.length <= maxItems) {
      await _queue.writeAsString('$item\n', mode: FileMode.append, flush: true);
      return;
    }
    var drop = _dropAtOnce;
    items = [
      for (final item in items)
        if (drop == 0 || (jsonDecode(item) as Map)['type'] != 'event' || drop-- == 0) item,
    ];
    await _writeQueue();
  }

  Future<void> remove(Set<String> sent) async {
    items = [
      for (final item in items)
        if (!sent.contains(item)) item,
    ];
    await _writeQueue();
  }

  Future<void> clearItems() => remove(items.toSet());

  Future<void> _writeQueue() => _replace(_queue, items.map((item) => '$item\n').join());

  /// The old file stays whole until the new one is.
  static Future<void> _replace(File file, String contents) async {
    final next = File('${file.path}.next');
    await next.writeAsString(contents, flush: true);
    await next.rename(file.path);
  }
}
