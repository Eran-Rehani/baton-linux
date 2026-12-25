package io.github.eranrehani.baton

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import androidx.annotation.WorkerThread

/**
 * Hardware-backed Android Keystore storage for the paired Tailscale URL and `__Host-baton` secret.
 * Never persisted in plaintext XML or Android backups (allowBackup="false").
 * Opening the Keystore and loading preferences may block on disk or hardware.
 */
class SecureStore @WorkerThread constructor(context: Context) {
    private val appContext = context.applicationContext
    private val prefs: SharedPreferences = createEncrypted(appContext)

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
    }
}
