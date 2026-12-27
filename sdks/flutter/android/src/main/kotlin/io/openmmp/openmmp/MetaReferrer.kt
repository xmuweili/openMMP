package io.openmmp.openmmp

import android.content.Context
import android.net.Uri

/**
 * Asks the Facebook, Instagram and Facebook Lite apps on this phone whether an
 * ad of theirs led to this app. The answer is encrypted; only the server, which
 * has the key, can read the campaign.
 */
internal class MetaReferrer(private val context: Context) {
    private val providers = mapOf(
        "com.facebook.katana" to "com.facebook.katana.provider.InstallReferrerProvider",
        "com.instagram.android" to "com.instagram.contentprovider.InstallReferrerProvider",
        "com.facebook.lite" to "com.facebook.lite.provider.InstallReferrerProvider",
    )

    /** Null when one of the apps is there but cannot answer, so that nobody takes silence for a no. */
    fun read(appId: String): Map<String, Any?>? {
        var isCertain = true
        val answers = providers.filterKeys(::isInstalled).values.mapNotNull { provider ->
            runCatching { ask(provider, appId) }.onFailure { isCertain = false }.getOrNull()
        }
        // More than one may claim it. The latest ad is the one that counts.
        val latest = answers.maxByOrNull { it["engaged_at"] as? Long ?: 0 }
        return latest ?: if (isCertain) mapOf("type" to "meta_referrer", "referrer" to null) else null
    }

    private fun isInstalled(name: String) = runCatching { context.packageManager.getPackageInfo(name, 0) }.isSuccess

    private fun ask(provider: String, appId: String): Map<String, Any?>? {
        // Older versions of these apps have no provider.
        checkNotNull(context.packageManager.resolveContentProvider(provider, 0))
        val columns = arrayOf("install_referrer", "is_ct", "actual_timestamp")
        val address = Uri.Builder().scheme("content").authority(provider).appendPath(appId).build()
        return checkNotNull(context.contentResolver.query(address, columns, null, null, null)).use { row ->
            if (!row.moveToFirst()) return null
            val referrer = row.getString(row.getColumnIndexOrThrow("install_referrer"))
            if (referrer.isNullOrEmpty()) return null
            mapOf(
                "type" to "meta_referrer",
                "referrer" to referrer.take(8192),
                "is_click" to (row.getInt(row.getColumnIndexOrThrow("is_ct")) == 1),
                "engaged_at" to row.getLong(row.getColumnIndexOrThrow("actual_timestamp")).takeIf { it > 0 },
            )
        }
    }
}
