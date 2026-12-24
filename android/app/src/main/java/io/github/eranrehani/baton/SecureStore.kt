package io.github.eranrehani.baton

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Hardware-backed Android Keystore storage for the paired Tailscale URL and `__Host-baton` secret.
 * Never persisted in plaintext XML or Android backups (allowBackup="false").
 */
class SecureStore(context: Context) {
    private val masterKey = MasterKey.Builder(context)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()

    private val prefs = EncryptedSharedPreferences.create(
        context,
        "baton_secure",
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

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
}
