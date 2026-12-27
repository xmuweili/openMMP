package io.openmmp.openmmp

import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File

class OpenmmpPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var channel: MethodChannel
    private lateinit var context: Context

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        channel = MethodChannel(binding.binaryMessenger, "openmmp")
        channel.setMethodCallHandler(this)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        channel.setMethodCallHandler(null)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "describe" -> try {
                result.success(describe())
            } catch (error: Exception) {
                result.error("describe", error.message, null)
            }
            // Android has no place that outlives the app.
            "markInstalled", "clearMark" -> result.success(null)
            "appleAdsToken" -> result.success(null)
            else -> result.notImplemented()
        }
    }

    private fun describe(): Map<String, Any?> {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return mapOf(
            // Not backed up: a backup restored on another phone must not bring this install's ID along.
            "directory" to File(context.noBackupFilesDir, "openmmp").path,
            "appVersion" to info.versionName,
            "osVersion" to Build.VERSION.RELEASE,
            "model" to "${Build.MANUFACTURER} ${Build.MODEL}".take(128),
            "installedAt" to info.firstInstallTime,
            "isTest" to (isDebuggable() || isEmulator()),
        )
    }

    private fun isDebuggable() = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

    private fun isEmulator() = Build.HARDWARE == "ranchu" || Build.HARDWARE == "goldfish"
}
