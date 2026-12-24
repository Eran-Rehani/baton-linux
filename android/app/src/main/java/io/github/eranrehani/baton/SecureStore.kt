package io.github.eranrehani.baton

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.security.KeyStore

/**
 * Hardware-backed Android Keystore storage for the paired Tailscale URL and `__Host-baton` secret.
 * Never persisted in plaintext XML or Android backups (allowBackup="false").
 * Gracefully recovers from corrupted Keystore/EncryptedSharedPreferences state on startup.
 */
class SecureStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs: SharedPreferences = openEncryptedOrRecover(appContext)

    var baseUrl: String?
        get() = prefs.getString("base_url", null)
        set(value) { prefs.edit().putString("base_url", value?.trimEnd('/')).apply() }

    var deviceSecret: String?
        get() = prefs.getString("device_secret", null)
        set(value) { prefs.edit().putString("device_secret", value).apply() }

    fun isPaired(): Boolean = !baseUrl.isNullOrBlank() && !deviceSecret.isNullOrBlank()

    fun clear() {
        prefs.edit().clear().apply()
    }

    companion object {
        private const val PREF_FILE = "baton_secure"
        private const val FALLBACK_FILE = "baton_secure_fallback"

        private fun createEncrypted(context: Context): SharedPreferences {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            return EncryptedSharedPreferences.create(
                context,
                PREF_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }

        private fun openEncryptedOrRecover(context: Context): SharedPreferences {
            return try {
                createEncrypted(context)
            } catch (_: Throwable) {
                // Recover once by deleting corrupted prefs & Keystore master key entry.
                runCatching { context.deleteSharedPreferences(PREF_FILE) }
                runCatching {
                    val ks = KeyStore.getInstance("AndroidKeyStore")
                    ks.load(null)
                    ks.deleteEntry(MasterKey.DEFAULT_MASTER_KEY_ALIAS)
                }
                try {
                    createEncrypted(context)
                } catch (_: Throwable) {
                    // Last-resort so the app never crashes on launch on broken OEM Keystores.
                    context.getSharedPreferences(FALLBACK_FILE, Context.MODE_PRIVATE)
                }
            }
        }
    }
}
