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

    fun show(context: Context, uid: String, askId: String?, title: String, body: String) {
        ensureChannel(context)
        val notifId = (uid + (askId ?: "")).hashCode()
        val openIntent = PendingIntent.getActivity(
            context,
            notifId,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_UID, uid)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body.ifBlank { "Open Baton to inspect" })
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openIntent)

        if (!askId.isNullOrBlank()) {
            val approve = PendingIntent.getBroadcast(
                context,
                notifId + 1,
                Intent(context, ApprovalReceiver::class.java).apply {
                    action = ACTION_APPROVE
                    putExtra(EXTRA_UID, uid)
                    putExtra(EXTRA_ASK_ID, askId)
                    putExtra(EXTRA_NOTIF_ID, notifId)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val deny = PendingIntent.getBroadcast(
                context,
                notifId + 2,
                Intent(context, ApprovalReceiver::class.java).apply {
                    action = ACTION_DENY
                    putExtra(EXTRA_UID, uid)
                    putExtra(EXTRA_ASK_ID, askId)
                    putExtra(EXTRA_NOTIF_ID, notifId)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(0, "Allow", approve)
            builder.addAction(0, "Deny", deny)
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
        val notifId = intent.getIntExtra(NotificationHelper.EXTRA_NOTIF_ID, 0)
        val choice = if (intent.action == NotificationHelper.ACTION_APPROVE) "allow" else "deny"

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val store = SecureStore(context.applicationContext)
                val ok = BatonClient(store).answerOneShot(uid, askId, choice)
                if (ok) {
                    NotificationManagerCompat.from(context).cancel(notifId)
                } else {
                    NotificationHelper.show(
                        context,
                        uid,
                        askId,
                        "Baton: could not deliver $choice",
                        "Tap to open and retry over Tailscale.",
                    )
                }
            } catch (_: Exception) {
                NotificationHelper.show(context, uid, askId, "Baton: action failed", "Open Baton to retry.")
            } finally {
                pending.finish()
            }
        }
    }
}
