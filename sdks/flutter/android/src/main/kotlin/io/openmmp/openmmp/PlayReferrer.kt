package io.openmmp.openmmp

import android.content.Context
import com.android.installreferrer.api.InstallReferrerClient
import com.android.installreferrer.api.InstallReferrerClient.InstallReferrerResponse
import com.android.installreferrer.api.InstallReferrerStateListener
import java.util.concurrent.atomic.AtomicBoolean

/** Asks Google Play which link this app was installed from. */
internal class PlayReferrer(private val context: Context) {
    /** Null where Play has no such service. A failure means asking again may help. */
    fun read(done: (Result<Map<String, Any?>?>) -> Unit) {
        val client = InstallReferrerClient.newBuilder(context).build()
        val answered = AtomicBoolean()
        fun answer(result: Result<Map<String, Any?>?>) {
            if (!answered.compareAndSet(false, true)) return
            runCatching { client.endConnection() }
            done(result)
        }
        try {
            client.startConnection(object : InstallReferrerStateListener {
                override fun onInstallReferrerSetupFinished(code: Int) = answer(
                    when (code) {
                        InstallReferrerResponse.OK -> runCatching { item(client) }
                        InstallReferrerResponse.SERVICE_UNAVAILABLE, InstallReferrerResponse.SERVICE_DISCONNECTED ->
                            Result.failure(IllegalStateException("Google Play is not available"))
                        else -> Result.success(null)
                    }
                )

                override fun onInstallReferrerServiceDisconnected() =
                    answer(Result.failure(IllegalStateException("Google Play disconnected")))
            })
        } catch (_: SecurityException) {
            answer(Result.success(null)) // some phones forbid it
        }
    }

    private fun item(client: InstallReferrerClient): Map<String, Any?> {
        val details = client.installReferrer
        // Google's clock where there is one, the phone's otherwise. Zero means no click.
        val clickedAt = details.referrerClickTimestampServerSeconds.takeIf { it > 0 }
            ?: details.referrerClickTimestampSeconds.takeIf { it > 0 }
        return mapOf(
            "type" to "play_referrer",
            "referrer" to details.installReferrer.orEmpty().take(8192),
            "clicked_at" to clickedAt,
        )
    }
}
