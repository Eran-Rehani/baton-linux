package io.github.eranrehani.baton

import android.content.Context
import android.content.SharedPreferences
import androidx.annotation.WorkerThread
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore

interface PairingStore {
    var baseUrl: String?
    var deviceSecret: String?
    fun isPaired(): Boolean
    fun clear()
}

/**
 * Hardware-backed Android Keystore storage for the paired Tailscale URL and `__Host-baton` secret.
 * Never persisted in plaintext XML or Android backups (allowBackup="false").
 * Opening the Keystore and loading preferences may block on disk or hardware.
 */
class SecureStore @WorkerThread constructor(context: Context) : PairingStore {
    private val appContext = context.applicationContext

    /** True if Keystore corruption recovery ran and cleared previous pairing data. */
    var recoveredFromError: Boolean = false
        private set

    private val prefs: SharedPreferences = openOrRecover(appContext)

    override var baseUrl: String?
        get() = prefs.getString("base_url", null)
        set(value) { prefs.edit().putString("base_url", value?.trimEnd('/')).apply() }

    override var deviceSecret: String?
        get() = prefs.getString("device_secret", null)
        set(value) { prefs.edit().putString("device_secret", value).apply() }

    override fun isPaired(): Boolean = !baseUrl.isNullOrBlank() && !deviceSecret.isNullOrBlank()

    override fun clear() {
        prefs.edit().clear().apply()
    }

    private fun openOrRecover(context: Context): SharedPreferences {
        return try {
            createEncrypted(context)
        } catch (_: GeneralSecurityException) {
            recover(context)
        } catch (_: IOException) {
            recover(context)
        } catch (_: IllegalStateException) {
            recover(context)
        }
    }

    private fun recover(context: Context): SharedPreferences {
        recoveredFromError = true
        runCatching { context.deleteSharedPreferences(PREF_FILE) }
        runCatching {
            val ks = KeyStore.getInstance("AndroidKeyStore")
            ks.load(null)
            if (ks.containsAlias(MASTER_KEY_ALIAS)) {
                ks.deleteEntry(MASTER_KEY_ALIAS)
            }
        }
        return createEncrypted(context)
    }

    companion object {
        private const val PREF_FILE = "baton_secure"
        private const val MASTER_KEY_ALIAS = "_androidx_security_master_key_"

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
