package io.github.eranrehani.baton

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.action.actionStartActivity
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.updateAll
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.GlanceTheme
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val PREFS_NAME = "baton_widget"
private const val KEY_STATUS = "status"
private const val KEY_TOTAL = "total"
private const val KEY_WORKING = "working"
private const val KEY_ATTENTION = "attention"

data class BatonWidgetSnapshot(
    val status: String = "Offline",
    val total: Int = 0,
    val working: Int = 0,
    val attention: Int = 0,
)

/**
 * Non-sensitive widget summary storage.
 * Stores only counts & status label in SharedPreferences("baton_widget", MODE_PRIVATE).
 * NEVER stores URLs, cookies, or secrets.
 */
object BatonWidgetState {
    fun read(context: Context): BatonWidgetSnapshot {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return BatonWidgetSnapshot(
            status = prefs.getString(KEY_STATUS, "Offline") ?: "Offline",
            total = prefs.getInt(KEY_TOTAL, 0),
            working = prefs.getInt(KEY_WORKING, 0),
            attention = prefs.getInt(KEY_ATTENTION, 0),
        )
    }

    suspend fun update(
        context: Context,
        status: String,
        total: Int,
        working: Int,
        attention: Int,
    ) {
        withContext(Dispatchers.IO) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit()
                .putString(KEY_STATUS, status)
                .putInt(KEY_TOTAL, total)
                .putInt(KEY_WORKING, working)
                .putInt(KEY_ATTENTION, attention)
                .apply()
        }
        BatonGlanceWidget().updateAll(context)
    }
}

class BatonGlanceWidget : GlanceAppWidget() {

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val snapshot = BatonWidgetState.read(context)
        provideContent {
            GlanceTheme {
                WidgetContent(snapshot)
            }
        }
    }

    @Composable
    private fun WidgetContent(snapshot: BatonWidgetSnapshot) {
        Column(
            modifier = GlanceModifier
                .fillMaxSize()
                .background(GlanceTheme.colors.surface)
                .padding(12.dp)
                .clickable(actionStartActivity<MainActivity>()),
            verticalAlignment = Alignment.Vertical.CenterVertically,
            horizontalAlignment = Alignment.Horizontal.Start,
        ) {
            Text(
                text = "Baton",
                style = TextStyle(
                    color = GlanceTheme.colors.onSurface,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold,
                ),
            )
            Spacer(modifier = GlanceModifier.height(2.dp))
            Text(
                text = snapshot.status,
                style = TextStyle(
                    color = when (snapshot.status) {
                        "Live" -> GlanceTheme.colors.primary
                        "Connecting…" -> GlanceTheme.colors.onSurfaceVariant
                        else -> GlanceTheme.colors.onSurfaceVariant
                    },
                    fontSize = 12.sp,
                ),
            )
            Spacer(modifier = GlanceModifier.height(8.dp))
            Row(
                modifier = GlanceModifier.fillMaxWidth(),
                verticalAlignment = Alignment.Vertical.CenterVertically,
            ) {
                CountBlock(label = "Active", value = snapshot.working, modifier = GlanceModifier.defaultWeight())
                CountBlock(label = "Attention", value = snapshot.attention, modifier = GlanceModifier.defaultWeight())
                CountBlock(label = "Total", value = snapshot.total, modifier = GlanceModifier.defaultWeight())
            }
        }
    }

    @Composable
    private fun CountBlock(label: String, value: Int, modifier: GlanceModifier = GlanceModifier) {
        Column(
            modifier = modifier,
            horizontalAlignment = Alignment.Horizontal.CenterHorizontally,
        ) {
            Text(
                text = label,
                style = TextStyle(
                    color = GlanceTheme.colors.onSurfaceVariant,
                    fontSize = 11.sp,
                ),
            )
            Text(
                text = if (value > 0) value.toString() else "-",
                style = TextStyle(
                    color = GlanceTheme.colors.onSurface,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Medium,
                ),
            )
        }
    }
}

class BatonGlanceWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = BatonGlanceWidget()
}
