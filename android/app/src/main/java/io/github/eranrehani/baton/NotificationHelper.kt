package io.github.eranrehani.baton

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

object NotificationHelper {
    const val CHANNEL_ID = "baton_alerts"
    const val ACTION_APPROVE = "io.github.eranrehani.baton.APPROVE"
    const val ACTION_DENY = "io.github.eranrehani.baton.DENY"
    const val EXTRA_UID = "uid"
    const val EXTRA_ASK_ID = "ask_id"
    const val EXTRA_NOTIF_ID = "notif_id"
    const val EXTRA_TITLE = "title"
    const val EXTRA_ALLOW_ID = "allow_id"
    const val EXTRA_DENY_ID = "deny_id"
    const val EXTRA_ALLOW_LABEL = "allow_label"
    const val EXTRA_DENY_LABEL = "deny_label"

    fun ensureChannel(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java)
        val ch = NotificationChannel(
            CHANNEL_ID,
            "Baton Agent Alerts",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Agent completion and command approval requests"
        }
        mgr.createNotificationChannel(ch)
    }

    internal fun requestCode(uid: String, askId: String?, kind: String): Int =
        Triple(uid, askId.orEmpty(), kind).hashCode()

    fun show(
        context: Context,
        uid: String,
        askId: String?,
        title: String,
        body: String,
        allowId: String = "allow",
        denyId: String = "deny",
        allowLabel: String = "Allow",
        denyLabel: String = "Deny",
    ) {
        ensureChannel(context)
        val notifId = requestCode(uid, askId, "notif")
        val openIntent = PendingIntent.getActivity(
            context,
            notifId,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_UID, uid)
                putExtra(EXTRA_TITLE, title)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_baton)
            .setContentTitle(title)
            .setContentText(body.ifBlank { "Open Baton to inspect" })
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openIntent)

        if (!askId.isNullOrBlank()) {
            val approve = PendingIntent.getBroadcast(
                context,
                requestCode(uid, askId, "allow"),
                Intent(context, ApprovalReceiver::class.java).apply {
                    action = ACTION_APPROVE
                    putExtra(EXTRA_UID, uid)
                    putExtra(EXTRA_ASK_ID, askId)
                    putExtra(EXTRA_NOTIF_ID, notifId)
                    putExtra(EXTRA_ALLOW_ID, allowId)
                    putExtra(EXTRA_DENY_ID, denyId)
                    putExtra(EXTRA_ALLOW_LABEL, allowLabel)
                    putExtra(EXTRA_DENY_LABEL, denyLabel)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val deny = PendingIntent.getBroadcast(
                context,
                requestCode(uid, askId, "deny"),
                Intent(context, ApprovalReceiver::class.java).apply {
                    action = ACTION_DENY
                    putExtra(EXTRA_UID, uid)
                    putExtra(EXTRA_ASK_ID, askId)
                    putExtra(EXTRA_NOTIF_ID, notifId)
                    putExtra(EXTRA_ALLOW_ID, allowId)
                    putExtra(EXTRA_DENY_ID, denyId)
                    putExtra(EXTRA_ALLOW_LABEL, allowLabel)
                    putExtra(EXTRA_DENY_LABEL, denyLabel)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(0, allowLabel, approve)
            builder.addAction(0, denyLabel, deny)
        }

        runCatching {
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
        }
    }
}

class ApprovalReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val uid = intent.getStringExtra(NotificationHelper.EXTRA_UID) ?: return
        val askId = intent.getStringExtra(NotificationHelper.EXTRA_ASK_ID) ?: return
        val notifId = intent.getIntExtra(
            NotificationHelper.EXTRA_NOTIF_ID,
            NotificationHelper.requestCode(uid, askId, "notif"),
        )
        val allowId = intent.getStringExtra(NotificationHelper.EXTRA_ALLOW_ID) ?: "allow"
        val denyId = intent.getStringExtra(NotificationHelper.EXTRA_DENY_ID) ?: "deny"
        val choice = if (intent.action == NotificationHelper.ACTION_APPROVE) allowId else denyId

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            var client: BatonClient? = null
            try {
                val store = SecureStore(context.applicationContext)
                client = BatonClient(store)
                val ok = client.answerOneShot(uid, askId, choice)
                NotificationManagerCompat.from(context).cancel(notifId)
                if (!ok) {
                    NotificationHelper.show(
                        context,
                        uid,
                        null,
                        "Baton: could not deliver $choice",
                        "Tap to open and retry over Tailscale.",
                    )
                }
            } catch (_: Exception) {
                NotificationManagerCompat.from(context).cancel(notifId)
                NotificationHelper.show(
                    context,
                    uid,
                    null,
                    "Baton: action failed",
                    "Open Baton to retry.",
                )
            } finally {
                client?.destroy()
                pending.finish()
            }
        }
    }
}
