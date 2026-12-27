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

  /// Apple's proof of which ad led here, readable by Apple only. Null where
  /// there is none; throws when asking again later may help.
  Future<String?> appleAdsToken();
}

class ChannelDevice implements Device {
  const ChannelDevice();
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
  Future<String?> appleAdsToken() => _channel.invokeMethod<String>('appleAdsToken');
}
