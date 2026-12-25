package io.github.eranrehani.baton

import android.Manifest
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class BatonViewModel(application: Application) : AndroidViewModel(application) {
    private val _ready = MutableStateFlow(false)
    val ready: StateFlow<Boolean> = _ready.asStateFlow()

    private val _failed = MutableStateFlow(false)
    val failed: StateFlow<Boolean> = _failed.asStateFlow()

    private val _storageRecovered = MutableStateFlow(false)
    val storageRecovered: StateFlow<Boolean> = _storageRecovered.asStateFlow()

    private val _client = MutableStateFlow<BatonClient?>(null)
    val client: StateFlow<BatonClient?> = _client.asStateFlow()

    private val _prefillUrl = MutableStateFlow<String?>(null)
    val prefillUrl: StateFlow<String?> = _prefillUrl.asStateFlow()

    private val _prefillCode = MutableStateFlow<String?>(null)
    val prefillCode: StateFlow<String?> = _prefillCode.asStateFlow()

    private val _pendingOpenUid = MutableStateFlow<String?>(null)
    val pendingOpenUid: StateFlow<String?> = _pendingOpenUid.asStateFlow()

    init {
        viewModelScope.launch {
            try {
                val c = withContext(Dispatchers.IO) {
                    val store = SecureStore(getApplication<Application>().applicationContext)
                    _storageRecovered.value = runCatching { store.recoveredFromError }.getOrDefault(false)
                    BatonClient(store) { uid, askId, title, body ->
                        NotificationHelper.show(getApplication(), uid, askId, title, body)
                    }.also {
                        if (store.isPaired()) it.connect()
                    }
                }
                _client.value = c
                _ready.value = true
            } catch (_: Exception) {
                _failed.value = true
            }
        }
    }

    fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val pair = BatonClient.parsePairDeepLink(intent.dataString ?: "")
        if (pair != null) {
            _prefillUrl.value = pair.first
            _prefillCode.value = pair.second
        }
        val uid = intent.getStringExtra(NotificationHelper.EXTRA_UID)?.trim()?.ifBlank { null }
        if (uid != null) {
            _pendingOpenUid.value = uid
        }
    }

    fun consumePendingOpenUid() {
        _pendingOpenUid.value = null
    }

    override fun onCleared() {
        _client.value?.destroy()
    }
}

class MainActivity : FragmentActivity() {
    private val vm: BatonViewModel by viewModels()

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* optional permission; UI works either way */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        runCatching { NotificationHelper.ensureChannel(this) }
        runCatching { requestNotificationPermissionIfNeeded() }
        vm.handleIntent(intent)

        setContent {
            val ready by vm.ready.collectAsState()
            val failed by vm.failed.collectAsState()
            val client by vm.client.collectAsState()

            MaterialTheme(
                colorScheme = if (Build.VERSION.SDK_INT >= 31) {
                    runCatching { dynamicDarkColorScheme(LocalContext.current) }.getOrElse { darkColorScheme() }
                } else {
                    darkColorScheme()
                },
            ) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    when {
                        failed -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(20.dp)
                                    .verticalScroll(rememberScrollState()),
                            ) {
                                Text(
                                    "Baton startup error",
                                    style = MaterialTheme.typography.headlineSmall,
                                    color = MaterialTheme.colorScheme.error,
                                )
                                Spacer(Modifier.height(12.dp))
                                Text(
                                    "Could not open secure storage or connect. Restart Baton to retry.",
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }

                        !ready || client == null -> {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator()
                            }
                        }

                        else -> {
                            BatonApp(
                                vm = vm,
                                client = client!!,
                                onApproveWithGate = { uid, askId, choiceId -> confirmAndApprove(uid, askId, choiceId) },
                            )
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        vm.handleIntent(intent)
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

    private fun confirmAndApprove(uid: String, askId: String, choiceId: String) {
        val mgr = BiometricManager.from(this)
        val canAuth = mgr.canAuthenticate(
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL,
        ) == BiometricManager.BIOMETRIC_SUCCESS
        if (!canAuth) {
            vm.client.value?.answer(uid, askId, choiceId)
            return
        }
        val executor = ContextCompat.getMainExecutor(this)
        val prompt = BiometricPrompt(
            this,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    vm.client.value?.answer(uid, askId, choiceId)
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
}

@Composable
private fun BatonApp(
    vm: BatonViewModel,
    client: BatonClient,
    onApproveWithGate: (uid: String, askId: String, choiceId: String) -> Unit,
) {
    val context = LocalContext.current
    val conn by client.state.collectAsState()
    val sessions by client.sessions.collectAsState()
    val accounts by client.accounts.collectAsState()
    val openUid by client.openUid.collectAsState()
    val openItems by client.openItems.collectAsState()
    val pendingOpenUid by vm.pendingOpenUid.collectAsState()
    val prefillUrl by vm.prefillUrl.collectAsState()
    val prefillCode by vm.prefillCode.collectAsState()
    val storageRecovered by vm.storageRecovered.collectAsState()

    val statusLabel = when (conn) {
        is ConnectionState.Connected -> "Live"
        is ConnectionState.Connecting -> "Connecting…"
        is ConnectionState.Unpaired -> "Unpaired"
        is ConnectionState.Error -> "Offline"
    }
    LaunchedEffect(statusLabel, sessions) {
        BatonWidgetState.update(
            context = context,
            status = statusLabel,
            total = sessions.size,
            working = sessions.count { it.status == "working" },
            attention = sessions.count { it.pending.isNotEmpty() || it.unread },
        )
    }

    LaunchedEffect(pendingOpenUid, readyKey(conn)) {
        val uid = pendingOpenUid ?: return@LaunchedEffect
        if (conn is ConnectionState.Unpaired) return@LaunchedEffect
        client.openSession(uid)
        client.markRead(uid)
        vm.consumePendingOpenUid()
    }

    when (conn) {
        is ConnectionState.Unpaired -> PairScreen(
            client = client,
            prefillUrl = prefillUrl,
            prefillCode = prefillCode,
            storageRecovered = storageRecovered,
        )

        else -> {
            val openSession = openUid?.let { uid -> sessions.firstOrNull { it.uid == uid } }
            if (openUid != null) {
                SessionDetailScreen(
                    client = client,
                    session = openSession,
                    uid = openUid!!,
                    items = openItems,
                    accounts = accounts,
                    onApproveWithGate = onApproveWithGate,
                )
            } else {
                SessionsScreen(
                    client = client,
                    conn = conn,
                    sessions = sessions,
                    accounts = accounts,
                    onApproveWithGate = onApproveWithGate,
                )
            }
        }
    }
}

private fun readyKey(conn: ConnectionState): String = when (conn) {
    is ConnectionState.Unpaired -> "unpaired"
    is ConnectionState.Connecting -> "connecting"
    is ConnectionState.Connected -> "connected"
    is ConnectionState.Error -> "error:${conn.message}"
}

@Composable
private fun PairScreen(
    client: BatonClient,
    prefillUrl: String?,
    prefillCode: String?,
    storageRecovered: Boolean,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var url by rememberSaveable { mutableStateOf("https://") }
    var code by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var showScanner by rememberSaveable { mutableStateOf(false) }
    var cameraDenied by remember { mutableStateOf(false) }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            cameraDenied = false
            showScanner = true
        } else {
            cameraDenied = true
        }
    }

    LaunchedEffect(prefillUrl) {
        if (!prefillUrl.isNullOrBlank()) url = prefillUrl
    }
    LaunchedEffect(prefillCode) {
        if (!prefillCode.isNullOrBlank()) code = prefillCode
    }

    if (showScanner) {
        QrScannerDialog(
            onScanned = { u, c ->
                url = u
                if (!c.isNullOrBlank()) {
                    code = c
                }
                showScanner = false
                cameraDenied = false
            },
            onDismiss = { showScanner = false },
        )
    }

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

        if (storageRecovered) {
            Spacer(Modifier.height(16.dp))
            Surface(
                color = MaterialTheme.colorScheme.tertiaryContainer,
                shape = MaterialTheme.shapes.small,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    "Secure storage was recovered after an error. Re-pair this device if needed.",
                    modifier = Modifier.padding(12.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onTertiaryContainer,
                )
            }
        }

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
        if (cameraDenied) {
            Spacer(Modifier.height(10.dp))
            Text(
                "Camera permission denied. Allow camera access to scan a QR code, or enter the URL and code manually.",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Spacer(Modifier.height(20.dp))
        OutlinedButton(
            onClick = {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.CAMERA,
                ) == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    cameraDenied = false
                    showScanner = true
                } else {
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("Scan QR Code")
        }
        Spacer(Modifier.height(12.dp))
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
    accounts: List<AccountInfo>,
    onApproveWithGate: (uid: String, askId: String, choiceId: String) -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf("all") }
    var showUnpair by remember { mutableStateOf(false) }
    val acctMap = remember(accounts) { accounts.associateBy { it.id } }

    val filtered = remember(sessions, acctMap, query, filter) {
        val q = query.trim().lowercase()
        sessions.filter { s ->
            val acctLabel = acctMap[s.account]?.let { it.label.ifBlank { it.provider }.ifBlank { it.badge } } ?: ""
            val matchesQuery = q.isEmpty() || listOf(s.title, s.project, s.preview, acctLabel).any {
                it.lowercase().contains(q)
            }
            val matchesFilter = when (filter) {
                "attention" -> s.pending.isNotEmpty() || s.unread
                "working" -> s.status == "working"
                "pinned" -> s.pinned
                else -> true
            }
            matchesQuery && matchesFilter
        }
    }

    if (showUnpair) {
        AlertDialog(
            onDismissRequest = { showUnpair = false },
            title = { Text("Unpair device?") },
            text = { Text("This will disconnect and remove the stored pairing from this phone.") },
            confirmButton = {
                TextButton(onClick = {
                    showUnpair = false
                    client.unpair()
                }) { Text("Unpair") }
            },
            dismissButton = {
                TextButton(onClick = { showUnpair = false }) { Text("Cancel") }
            },
        )
    }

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
                    IconButton(onClick = { client.refreshBoot() }) {
                        Icon(Icons.Default.Refresh, contentDescription = "Refresh")
                    }
                    if (conn is ConnectionState.Error) {
                        TextButton(onClick = { client.connect() }) { Text("Reconnect") }
                    }
                    TextButton(onClick = { showUnpair = true }) { Text("Unpair") }
                },
            )
        },
    ) { pad ->
        Column(
            modifier = Modifier
                .padding(pad)
                .fillMaxSize(),
        ) {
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

            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                placeholder = { Text("Search sessions") },
                singleLine = true,
                leadingIcon = { Icon(Icons.Default.Search, contentDescription = null) },
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(selected = filter == "all", onClick = { filter = "all" }, label = { Text("All") })
                FilterChip(
                    selected = filter == "attention",
                    onClick = { filter = "attention" },
                    label = { Text("Attention") },
                )
                FilterChip(
                    selected = filter == "working",
                    onClick = { filter = "working" },
                    label = { Text("Working") },
                )
                FilterChip(
                    selected = filter == "pinned",
                    onClick = { filter = "pinned" },
                    label = { Text("Pinned") },
                )
            }

            LazyColumn(
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                items(filtered, key = { it.uid }) { s ->
                    SessionCard(
                        session = s,
                        account = acctMap[s.account],
                        onOpen = {
                            client.openSession(s.uid)
                            client.markRead(s.uid)
                        },
                        onApproveWithGate = onApproveWithGate,
                        onAnswer = { uid, askId, choiceId -> client.answer(uid, askId, choiceId) },
                    )
                }
            }
        }
    }
}

@Composable
private fun SessionCard(
    session: SessionItem,
    account: AccountInfo?,
    onOpen: () -> Unit,
    onApproveWithGate: (uid: String, askId: String, choiceId: String) -> Unit,
    onAnswer: (uid: String, askId: String, choiceId: String) -> Unit,
) {
    Card(onClick = onOpen, modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(14.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (session.unread) {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.primary),
                    )
                }
                Text(
                    session.title,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (session.pinned) {
                    Text(
                        "PIN",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                AssistChip(onClick = {}, label = { Text(session.status) })
            }

            val accountLabel = account?.let { a ->
                a.badge.ifBlank { a.label.ifBlank { a.provider } }
            }?.trim().orEmpty()
            if (accountLabel.isNotBlank() || session.project.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (accountLabel.isNotBlank()) {
                        AccountBadge(account = account, label = accountLabel)
                    }
                    if (session.project.isNotBlank()) {
                        Text(
                            session.project,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            if (session.preview.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    session.preview,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            session.pending.forEach { ask ->
                Spacer(Modifier.height(10.dp))
                PendingAskCard(
                    uid = session.uid,
                    ask = ask,
                    onApproveWithGate = onApproveWithGate,
                    onAnswer = onAnswer,
                )
            }
        }
    }
}

@Composable
private fun AccountBadge(account: AccountInfo?, label: String) {
    val bg = parseHexColor(account?.color) ?: MaterialTheme.colorScheme.surfaceVariant
    val fg = if (parseHexColor(account?.color) != null) MaterialTheme.colorScheme.inverseOnSurface else MaterialTheme.colorScheme.onSurfaceVariant
    Surface(
        color = bg,
        shape = MaterialTheme.shapes.small,
    ) {
        Text(
            text = label,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            style = MaterialTheme.typography.labelSmall,
            color = fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun parseHexColor(raw: String?): androidx.compose.ui.graphics.Color? {
    val s = raw?.trim()?.removePrefix("#") ?: return null
    if (s.length != 6 && s.length != 8) return null
    val value = s.toLongOrNull(16) ?: return null
    val argb = when (s.length) {
        6 -> 0xFF000000L or value
        8 -> value
        else -> return null
    }
    return androidx.compose.ui.graphics.Color(argb.toInt())
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PendingAskCard(
    uid: String,
    ask: PendingAsk,
    onApproveWithGate: (uid: String, askId: String, choiceId: String) -> Unit,
    onAnswer: (uid: String, askId: String, choiceId: String) -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        shape = MaterialTheme.shapes.small,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(10.dp)) {
            Text(ask.title, fontWeight = FontWeight.SemiBold)
            if (ask.detail.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(ask.detail, style = MaterialTheme.typography.bodySmall)
            }
            if (ask.reason.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    ask.reason,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSecondaryContainer,
                )
            }
            Spacer(Modifier.height(8.dp))
            val choices = ask.choices.ifEmpty {
                listOf(
                    PendingChoice(id = "allow", label = "Allow", kind = "allow"),
                    PendingChoice(id = "deny", label = "Deny", kind = "deny"),
                )
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                choices.forEach { choice ->
                    val isApprove = choice.kind == "allow" || choice.kind == "always"
                    if (isApprove) {
                        Button(onClick = { onApproveWithGate(uid, ask.id, choice.id) }) {
                            Text(choice.label)
                        }
                    } else {
                        OutlinedButton(onClick = { onAnswer(uid, ask.id, choice.id) }) {
                            Text(choice.label)
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionDetailScreen(
    client: BatonClient,
    session: SessionItem?,
    uid: String,
    items: List<TranscriptItem>,
    accounts: List<AccountInfo>,
    onApproveWithGate: (uid: String, askId: String, choiceId: String) -> Unit,
) {
    BackHandler { client.closeSession(uid) }
    val listState = rememberLazyListState()
    var draft by rememberSaveable(uid) { mutableStateOf("") }
    var mode by rememberSaveable(uid) { mutableStateOf("steer") }
    val acctMap = remember(accounts) { accounts.associateBy { it.id } }
    val accountLabel = session?.let { s ->
        acctMap[s.account]?.let { a -> a.badge.ifBlank { a.label.ifBlank { a.provider } } }
    }?.trim().orEmpty()

    LaunchedEffect(items.size) {
        if (items.isNotEmpty()) {
            listState.animateScrollToItem(items.lastIndex)
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(
                            session?.title ?: "Session",
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val subtitle = listOfNotNull(
                            session?.status?.takeIf { it.isNotBlank() },
                            accountLabel.takeIf { it.isNotBlank() },
                        ).joinToString(" · ")
                        if (subtitle.isNotBlank()) {
                            Text(
                                subtitle,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = { client.closeSession(uid) }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
                actions = {
                    if (session != null) {
                        AssistChip(onClick = {}, label = { Text(session.status) })
                        if (session.status == "working") {
                            Spacer(Modifier.width(4.dp))
                            TextButton(onClick = { client.interrupt(uid) }) {
                                Text("Stop")
                            }
                        }
                    }
                },
            )
        },
        bottomBar = {
            Surface(tonalElevation = 2.dp) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .imePadding()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    session?.pending?.forEach { ask ->
                        PendingAskCard(
                            uid = uid,
                            ask = ask,
                            onApproveWithGate = onApproveWithGate,
                            onAnswer = { u, askId, choiceId -> client.answer(u, askId, choiceId) },
                        )
                        Spacer(Modifier.height(8.dp))
                    }

                    if (session?.status == "working") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            FilterChip(
                                selected = mode == "queue",
                                onClick = { mode = if (mode == "queue") "steer" else "queue" },
                                label = { Text(if (mode == "queue") "Queue" else "Steer") },
                            )
                            Text(
                                if (mode == "queue") "Send after current turn" else "Steer the running turn",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Spacer(Modifier.height(8.dp))
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        OutlinedTextField(
                            value = draft,
                            onValueChange = { draft = it },
                            placeholder = { Text("Send message…") },
                            modifier = Modifier.weight(1f),
                            maxLines = 4,
                        )
                        FilledTonalButton(
                            enabled = draft.isNotBlank(),
                            onClick = {
                                val text = draft
                                draft = ""
                                client.sendMessage(uid, text, mode)
                            },
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "Send")
                            Spacer(Modifier.width(6.dp))
                            Text("Send")
                        }
                    }
                }
            }
        },
    ) { pad ->
        if (items.isEmpty()) {
            Box(
                modifier = Modifier
                    .padding(pad)
                    .fillMaxSize(),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "No transcript yet.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .padding(pad)
                    .fillMaxSize(),
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(items, key = { it.id }) { item ->
                    TranscriptRow(item)
                }
            }
        }
    }
}

@Composable
private fun TranscriptRow(item: TranscriptItem) {
    when (item.k) {
        "user" -> {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                Surface(
                    color = MaterialTheme.colorScheme.primaryContainer,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(0.9f),
                ) {
                    Text(
                        text = item.text,
                        modifier = Modifier.padding(10.dp),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                    )
                }
            }
        }

        "text" -> {
            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    if (item.title.isNotBlank()) {
                        Text(item.title, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.height(4.dp))
                    }
                    Text(
                        text = item.text.ifBlank { if (item.partial) "…" else "" },
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }

        "think" -> {
            Surface(
                color = MaterialTheme.colorScheme.surface,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = item.text,
                    modifier = Modifier.padding(10.dp),
                    style = MaterialTheme.typography.bodySmall,
                    fontStyle = FontStyle.Italic,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        "tool" -> {
            Surface(
                color = MaterialTheme.colorScheme.secondaryContainer,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    val header = listOfNotNull(
                        item.name.takeIf { it.isNotBlank() },
                        item.title.takeIf { it.isNotBlank() },
                    ).joinToString(" · ").ifBlank { "Tool" }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            header,
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                        if (item.status.isNotBlank()) {
                            Spacer(Modifier.width(8.dp))
                            Text(
                                item.status,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSecondaryContainer,
                            )
                        }
                    }
                    val body = item.detail.ifBlank { item.text }
                    if (body.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(body, style = MaterialTheme.typography.bodySmall)
                    }
                    if (item.error.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            item.error,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
            }
        }

        "note" -> {
            Surface(
                color = MaterialTheme.colorScheme.tertiaryContainer,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    if (item.title.isNotBlank()) {
                        Text(
                            item.title,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.height(4.dp))
                    }
                    val body = item.text.ifBlank { item.detail }
                    if (body.isNotBlank()) {
                        Text(body, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        "turn" -> {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                val label = item.title.ifBlank { item.status.ifBlank { "Turn" } }
                Text(
                    label,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (item.error.isNotBlank()) {
                    Text(
                        item.error,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        }

        else -> {
            if (item.text.isNotBlank() || item.title.isNotBlank()) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(10.dp)) {
                        if (item.title.isNotBlank()) {
                            Text(item.title, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                        }
                        if (item.text.isNotBlank()) {
                            Text(item.text, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        }
    }
}
