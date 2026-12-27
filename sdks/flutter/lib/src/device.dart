import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

class DeviceInfo {
  const DeviceInfo({
    required this.directory,
    this.appVersion,
    this.osVersion,
    this.model,
    this.trackingStatus,
    this.installedAt,
    this.isTest = false,
    this.wasInstalledBefore,
  });

  /// Private to the app and left out of backups, so that restoring a backup on
  /// a second phone does not give both the same install ID.
  final String directory;
  final String? appVersion;
  final String? osVersion;
  final String? model;
  final String? trackingStatus;
  final DateTime? installedAt;
  final bool isTest;

  /// Null where it cannot be known, which is everywhere but iOS.
  final bool? wasInstalledBefore;
}

abstract interface class Device {
  Future<DeviceInfo> describe();

  /// Leaves a mark that outlives the app, where the system has such a place.
  Future<void> markInstalled();
  Future<void> clearMark();

  /// What the system knows about how the app got here, as items for the server:
  /// Apple's token on iOS, the referrers of Google Play and Meta on Android.
  /// Throws when asking again later may help.
  Future<List<Map<String, Object?>>> evidence();

  /// Whether a web link was copied. iOS 16 and later say so without showing us
  /// the link or asking the user. False elsewhere.
  Future<bool> hasLink();

  /// For Apple's anonymous ad reports. Nothing happens on other systems.
  Future<void> updateAppleConversion(AppleConversion value);
}

typedef AppleConversion = ({int fine, String coarse, bool lock});

class ChannelDevice implements Device {
  const ChannelDevice({this.metaAppId});
  final String? metaAppId;
  static const _channel = MethodChannel('openmmp');

  @override
  Future<DeviceInfo> describe() async {
    final info = (await _channel.invokeMapMethod<String, Object?>('describe'))!;
    final installedAt = info['installedAt'] as int?;
    return DeviceInfo(
      directory: info['directory']! as String,
      appVersion: info['appVersion'] as String?,
      osVersion: info['osVersion'] as String?,
      model: info['model'] as String?,
      trackingStatus: info['trackingStatus'] as String?,
      installedAt: installedAt == null ? null : DateTime.fromMillisecondsSinceEpoch(installedAt, isUtc: true),
      isTest: info['isTest'] as bool? ?? false,
      wasInstalledBefore: info['wasInstalledBefore'] as bool?,
    );
  }

  @override
  Future<void> markInstalled() => _channel.invokeMethod('markInstalled');
  @override
  Future<void> clearMark() => _channel.invokeMethod('clearMark');
  @override
  Future<bool> hasLink() async =>
      defaultTargetPlatform == TargetPlatform.iOS && (await _channel.invokeMethod<bool>('hasLink') ?? false);

  @override
  Future<void> updateAppleConversion(AppleConversion value) async {
    if (defaultTargetPlatform != TargetPlatform.iOS) return;
    await _channel.invokeMethod<void>('updateAppleConversion', {'fine': value.fine, 'coarse': value.coarse, 'lock': value.lock});
  }

  @override
  Future<List<Map<String, Object?>>> evidence() async => [
        for (final item in await _channel.invokeListMethod<Map<Object?, Object?>>('evidence', {'metaAppId': metaAppId}) ?? const [])
          {
            for (final MapEntry(:key, :value) in item.entries)
              // Both platforms send times as seconds.
              '$key': key is String && key.endsWith('_at') && value is int
                  ? DateTime.fromMillisecondsSinceEpoch(value * 1000, isUtc: true).toIso8601String()
                  : value,
          },
      ];
}
