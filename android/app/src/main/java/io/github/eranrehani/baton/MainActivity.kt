package io.github.eranrehani.baton

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private lateinit var store: SecureStore
    private lateinit var client: BatonClient

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        NotificationHelper.ensureChannel(this)
        store = SecureStore(this)
        client = BatonClient(store) { uid, askId, title, body ->
            NotificationHelper.show(this, uid, askId, title, body)
        }
        if (store.isPaired()) client.connect()

        setContent {
            MaterialTheme(
                colorScheme = if (android.os.Build.VERSION.SDK_INT >= 31) {
                    dynamicDarkColorScheme(LocalContext.current)
                } else {
                    darkColorScheme()
                },
            ) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    BatonApp(client)
                }
            }
        }
    }
}

@Composable
private fun BatonApp(client: BatonClient) {
    val conn by client.state.collectAsState()
    val sessions by client.sessions.collectAsState()

    when (conn) {
        is ConnectionState.Unpaired -> PairScreen(client)
        else -> SessionsScreen(client, conn, sessions)
    }
}

@Composable
private fun PairScreen(client: BatonClient) {
    val scope = rememberCoroutineScope()
    var url by remember { mutableStateOf("https://") }
    var code by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("Baton", style = MaterialTheme.typography.headlineLarge, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(8.dp))
        Text(
            "Pair over Tailscale Serve (Settings › Phone on desktop).",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(24.dp))
        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            label = { Text("Tailscale HTTPS URL") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = code,
            onValueChange = { code = it },
            label = { Text("8-digit pairing code") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        if (error != null) {
            Spacer(Modifier.height(10.dp))
            Text(error!!, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(20.dp))
        Button(
            enabled = !busy,
            onClick = {
                busy = true
                error = null
                scope.launch {
                    val res = client.pair(url, code)
                    busy = false
                    res.onFailure { error = it.message }
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (busy) "Pairing…" else "Pair Device")
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionsScreen(
    client: BatonClient,
    conn: ConnectionState,
    sessions: List<SessionItem>,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    val badge = when (conn) {
                        is ConnectionState.Connected -> "Live"
                        is ConnectionState.Connecting -> "Connecting…"
                        is ConnectionState.Error -> "Offline"
                        else -> ""
                    }
                    Text("Baton · $badge")
                },
                actions = {
                    TextButton(onClick = { client.connect() }) { Text("Reconnect") }
                    TextButton(onClick = { client.unpair() }) { Text("Unpair") }
                },
            )
        },
    ) { pad ->
        Column(modifier = Modifier.padding(pad).fillMaxSize()) {
            if (conn is ConnectionState.Error) {
                Surface(color = MaterialTheme.colorScheme.errorContainer, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        conn.message,
                        modifier = Modifier.padding(12.dp),
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            LazyColumn(
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                items(sessions, key = { it.uid }) { s ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    s.title,
                                    style = MaterialTheme.typography.titleMedium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                AssistChip(onClick = {}, label = { Text(s.status) })
                            }
                            if (s.preview.isNotBlank()) {
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    s.preview,
                                    style = MaterialTheme.typography.bodySmall,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            s.pending.forEach { ask ->
                                Spacer(Modifier.height(10.dp))
                                Surface(
                                    color = MaterialTheme.colorScheme.secondaryContainer,
                                    shape = MaterialTheme.shapes.small,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Column(modifier = Modifier.padding(10.dp)) {
                                        Text(ask.title, fontWeight = FontWeight.SemiBold)
                                        if (ask.detail.isNotBlank()) {
                                            Text(ask.detail, style = MaterialTheme.typography.bodySmall)
                                        }
                                        Spacer(Modifier.height(8.dp))
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Button(onClick = { client.answer(s.uid, ask.id, "allow") }) {
                                                Text("Allow")
                                            }
                                            OutlinedButton(onClick = { client.answer(s.uid, ask.id, "deny") }) {
                                                Text("Deny")
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
