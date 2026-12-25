package io.github.eranrehani.baton

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : FragmentActivity() {
    private lateinit var client: BatonClient

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional permission; UI works either way */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        runCatching { NotificationHelper.ensureChannel(this) }
        runCatching { requestNotificationPermissionIfNeeded() }

        setContent {
            var ready by remember { mutableStateOf(false) }
            var failed by remember { mutableStateOf(false) }
            LaunchedEffect(Unit) {
                var starting: BatonClient? = null
                try {
                    client = withContext(Dispatchers.IO) {
                        val store = SecureStore(applicationContext)
                        BatonClient(store) { uid, askId, title, body ->
                            NotificationHelper.show(applicationContext, uid, askId, title, body)
                        }.also {
                            starting = it
                            if (store.isPaired()) it.connect()
                        }
                    }
                    ready = true
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    failed = true
                } finally {
                    if (!ready) starting?.close()
                }
            }

            MaterialTheme(
                colorScheme = if (Build.VERSION.SDK_INT >= 31) {
                    runCatching { dynamicDarkColorScheme(LocalContext.current) }.getOrElse { darkColorScheme() }
                } else {
                    darkColorScheme()
                },
            ) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    if (failed) {
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(20.dp)
                                .verticalScroll(rememberScrollState()),
                        ) {
                            Text("Baton startup error", style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.error)
                            Spacer(Modifier.height(12.dp))
                            Text("Could not open secure storage or connect. Restart Baton to retry.", style = MaterialTheme.typography.bodySmall)
                        }
                    } else if (!ready) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator()
                        }
                    } else {
                        BatonApp(
                            client = client,
                            onApproveWithGate = { uid, askId -> confirmAndApprove(uid, askId) },
                        )
                    }
                }
            }
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun confirmAndApprove(uid: String, askId: String) {
        val mgr = BiometricManager.from(this)
        val canAuth = mgr.canAuthenticate(
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL,
        ) == BiometricManager.BIOMETRIC_SUCCESS
        if (!canAuth) {
            client.answer(uid, askId, "allow")
            return
        }
        val executor = ContextCompat.getMainExecutor(this)
        val prompt = BiometricPrompt(
            this,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    client.answer(uid, askId, "allow")
                }
            },
        )
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("Approve agent action")
            .setSubtitle("Confirm before allowing this command")
            .setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            )
            .build()
        prompt.authenticate(info)
    }

    override fun onDestroy() {
        super.onDestroy()
        if (::client.isInitialized) client.close()
    }
}

@Composable
private fun BatonApp(
    client: BatonClient,
    onApproveWithGate: (uid: String, askId: String) -> Unit,
) {
    val conn by client.state.collectAsState()
    val sessions by client.sessions.collectAsState()

    when (conn) {
        is ConnectionState.Unpaired -> PairScreen(client)
        else -> SessionsScreen(client, conn, sessions, onApproveWithGate)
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
            .safeDrawingPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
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
    onApproveWithGate: (uid: String, askId: String) -> Unit,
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
                    var replyText by remember(s.uid) { mutableStateOf("") }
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
                                            Button(onClick = { onApproveWithGate(s.uid, ask.id) }) {
                                                Text("Allow")
                                            }
                                            OutlinedButton(onClick = { client.answer(s.uid, ask.id, "deny") }) {
                                                Text("Deny")
                                            }
                                        }
                                    }
                                }
                            }
                            Spacer(Modifier.height(10.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                OutlinedTextField(
                                    value = replyText,
                                    onValueChange = { replyText = it },
                                    placeholder = { Text("Send message…") },
                                    singleLine = true,
                                    modifier = Modifier.weight(1f),
                                )
                                FilledTonalButton(
                                    enabled = replyText.isNotBlank(),
                                    onClick = {
                                        client.sendMessage(s.uid, replyText)
                                        replyText = ""
                                    },
                                ) {
                                    Text("Send")
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
