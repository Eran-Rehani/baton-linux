package io.github.eranrehani.baton

import android.os.Build
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@Serializable
data class PendingChoice(
    val id: String,
    val label: String,
    val kind: String = "allow",
    val hint: String = "",
)

@Serializable
data class PendingAsk(
    val id: String,
    val type: String = "permission",
    val tool: String = "",
    val title: String = "Approval requested",
    val detail: String = "",
    val reason: String = "",
    val choices: List<PendingChoice> = emptyList(),
)

@Serializable
data class AccountInfo(
    val id: String,
    val provider: String = "",
    val label: String = "",
    val badge: String = "",
    val color: String = "",
)

@Serializable
data class SessionItem(
    val uid: String,
    val account: String = "",
    val title: String = "Session",
    val status: String = "idle",
    val statusText: String = "",
    val project: String = "",
    val preview: String = "",
    val model: String = "",
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val unread: Boolean = false,
    val updated: Long = 0L,
    val readOnly: Boolean = false,
    val pending: List<PendingAsk> = emptyList(),
)

@Serializable
data class TranscriptItem(
    val k: String,
    val id: String,
    val ts: Long = 0L,
    val text: String = "",
    val name: String = "",
    val kind: String = "",
    val title: String = "",
    val detail: String = "",
    val status: String = "",
    val error: String = "",
    val partial: Boolean = false,
)

sealed interface ConnectionState {
    data object Unpaired : ConnectionState
    data object Connecting : ConnectionState
    data object Connected : ConnectionState
    data class Error(val message: String) : ConnectionState
}

/**
 * OkHttp + WebSocket client speaking Baton's exact Tailscale-only gateway protocol (`core/gateway.ts`).
 * Includes exponential reconnect backoff and correlated RPC acks.
 */
class BatonClient(
    private val store: PairingStore,
    private val onNotify: (uid: String, askId: String?, title: String, body: String) -> Unit = { _, _, _, _ -> },
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val http = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    private var reconnectJob: Job? = null
    private val openFlag = AtomicBoolean(false)
    private val closingFlag = AtomicBoolean(false)
    private val reconnectAttempt = AtomicInteger(0)
    private val pendingReplies = ConcurrentHashMap<String, CompletableDeferred<Boolean>>()

    private val _state = MutableStateFlow<ConnectionState>(
        if (store.isPaired()) ConnectionState.Connecting else ConnectionState.Unpaired,
    )
    val state: StateFlow<ConnectionState> = _state.asStateFlow()

    private val _sessions = MutableStateFlow<List<SessionItem>>(emptyList())
    val sessions: StateFlow<List<SessionItem>> = _sessions.asStateFlow()

    private val _accounts = MutableStateFlow<List<AccountInfo>>(emptyList())
    val accounts: StateFlow<List<AccountInfo>> = _accounts.asStateFlow()

    private val _openUid = MutableStateFlow<String?>(null)
    val openUid: StateFlow<String?> = _openUid.asStateFlow()

    private val _openItems = MutableStateFlow<List<TranscriptItem>>(emptyList())
    val openItems: StateFlow<List<TranscriptItem>> = _openItems.asStateFlow()

    /** Pairs this Android device using the 8-digit code from Baton › Settings › Phone. */
    suspend fun pair(rawUrl: String, code: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val base = normalizeBaseUrl(rawUrl)
            val cleanCode = code.trim().replace("-", "").replace(" ", "")
            require(cleanCode.length == 8 && cleanCode.all { it.isDigit() }) { "Enter the 8-digit pairing code" }

            val body = buildJsonObject {
                put("code", cleanCode)
                put("name", "${Build.MANUFACTURER} ${Build.MODEL}".take(40))
            }.toString().toRequestBody("application/json".toMediaType())

            val req = Request.Builder()
                .url("$base/pair")
                .header("Origin", base)
                .post(body)
                .build()

            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    val detail = resp.body?.string()?.let { parseErrorMessage(it) }
                    val suffix = if (detail.isNullOrBlank()) "" else ": $detail"
                    error("Pairing refused (${resp.code})$suffix")
                }
                val cookie = resp.headers("Set-Cookie")
                    .firstOrNull { it.startsWith("__Host-baton=") }
                    ?.substringAfter("__Host-baton=")
                    ?.substringBefore(";")
                    ?: error("Server did not return a device secret")

                store.baseUrl = base
                store.deviceSecret = cookie
            }
            connect()
        }
    }

    fun connect(autoReconnect: Boolean = true) {
        val base = store.baseUrl ?: return
        val secret = store.deviceSecret ?: return
        closingFlag.set(false)
        openFlag.set(false)
        reconnectJob?.cancel()
        reconnectJob = null
        socket?.cancel()
        _state.value = ConnectionState.Connecting

        val wsUrl = base.replaceFirst("https://", "wss://") + "/ws"
        val req = Request.Builder()
            .url(wsUrl)
            .header("Origin", base)
            .header("Cookie", "__Host-baton=$secret")
            .build()

        socket = http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                openFlag.set(true)
                reconnectAttempt.set(0)
                _state.value = ConnectionState.Connected
                refreshBoot()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleMessage(text)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                openFlag.set(false)
                failAllPending()
                val authError = response?.code == 401 || response?.code == 403
                val msg = if (authError) {
                    "Unauthorized — check Tailscale login or re-pair"
                } else {
                    t.message ?: "Connection lost"
                }
                _state.value = ConnectionState.Error(msg)
                if (autoReconnect && !authError && !closingFlag.get() && store.isPaired()) {
                    scheduleReconnect()
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                openFlag.set(false)
                failAllPending()
                if (_state.value is ConnectionState.Connected) {
                    _state.value = ConnectionState.Error("Disconnected ($code)")
                }
                if (autoReconnect && !closingFlag.get() && store.isPaired()) {
                    scheduleReconnect()
                }
            }
        })
    }

    private fun scheduleReconnect() {
        val attempt = reconnectAttempt.getAndIncrement().coerceAtMost(4)
        val delayMs = (2000L shl attempt).coerceAtMost(30_000L)
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(delayMs)
            if (!closingFlag.get() && store.isPaired() && !openFlag.get()) {
                connect(autoReconnect = true)
            }
        }
    }

    private fun failAllPending() {
        for ((id, _) in pendingReplies) {
            pendingReplies.remove(id)?.complete(false)
        }
    }

    internal fun handleMessage(raw: String) {
        val obj = runCatching { json.parseToJsonElement(raw).objOrNull() }.getOrNull() ?: return

        val replyId = obj["id"].strOrNull()
        if (replyId != null) {
            val ok = obj["e"] == null || obj["e"] is JsonNull
            pendingReplies.remove(replyId)?.complete(ok)
        }

        val r = obj["r"].objOrNull()
        if (r != null) {
            if (r["accounts"] != null || r["sessions"] != null) {
                val acc = r["accounts"].arrOrNull()?.mapNotNull { parseAccount(it) } ?: _accounts.value
                val sess = r["sessions"].arrOrNull()?.mapNotNull { parseSession(it) } ?: _sessions.value
                _accounts.value = acc
                _sessions.value = sess.sortedWith(sessionOrder())
                return
            }
            if (r["items"] != null) {
                val uid = r["uid"].strOrNull() ?: _openUid.value
                val items = r["items"].arrOrNull()?.mapNotNull { parseItem(it) } ?: emptyList()
                if (uid != null && uid == _openUid.value) {
                    _openItems.value = items.sortedBy { it.ts }.takeLast(500)
                }
                return
            }
        }

        when (obj["t"].strOrNull()) {
            "accounts" -> {
                val list = obj["list"].arrOrNull() ?: obj["accounts"].arrOrNull() ?: return
                _accounts.value = list.mapNotNull { parseAccount(it) }
            }

            "sessions" -> {
                val list = obj["list"].arrOrNull() ?: obj["sessions"].arrOrNull() ?: return
                val incoming = list.mapNotNull { parseSession(it) }
                if (incoming.isEmpty()) return
                val byUid = _sessions.value.associateBy { it.uid }.toMutableMap()
                for (s in incoming) byUid[s.uid] = s
                _sessions.value = byUid.values.sortedWith(sessionOrder())
            }

            "gone" -> {
                val uid = obj["uid"].strOrNull() ?: return
                _sessions.value = _sessions.value.filterNot { it.uid == uid }
                if (_openUid.value == uid) {
                    _openUid.value = null
                    _openItems.value = emptyList()
                }
            }

            "items" -> {
                val uid = obj["uid"].strOrNull() ?: return
                if (uid != _openUid.value) return
                val incoming = obj["items"].arrOrNull()?.mapNotNull { parseItem(it) } ?: return
                val byId = _openItems.value.associateBy { it.id }.toMutableMap()
                for (item in incoming) byId[item.id] = item
                _openItems.value = byId.values.sortedBy { it.ts }.takeLast(500)
            }

            "notify" -> {
                val uid = obj["uid"].strOrNull() ?: return
                val askId = obj["ask"].strOrNull()
                val title = obj["title"].strOrNull() ?: "Baton"
                val body = obj["body"].strOrNull() ?: ""
                onNotify(uid, askId, title, body)
            }
        }
    }

    fun refreshBoot() {
        sendRpc("boot", buildJsonObject {})
    }

    fun openSession(uid: String) {
        _openUid.value = uid
        _openItems.value = emptyList()
        sendRpc("open", buildJsonObject { put("uid", uid) })
    }

    fun closeSession(uid: String) {
        if (_openUid.value == uid) {
            _openUid.value = null
            _openItems.value = emptyList()
        }
        sendRpc("close", buildJsonObject { put("uid", uid) })
    }

    fun interrupt(uid: String) {
        sendRpc("interrupt", buildJsonObject { put("uid", uid) })
    }

    fun markRead(uid: String) {
        sendRpc("read", buildJsonObject { put("uid", uid) })
    }

    fun sendRpc(method: String, params: JsonObject): String {
        val id = UUID.randomUUID().toString().take(12)
        val payload = buildJsonObject {
            put("id", id)
            put("m", method)
            put("p", params)
        }
        val sent = socket?.send(payload.toString()) == true
        if (!sent) {
            // No socket or send failed; keep caller-safe (no crash). Correlated waits will time out.
            pendingReplies.remove(id)?.complete(false)
        }
        return id
    }

    fun answer(uid: String, askId: String, choice: String, text: String? = null) {
        sendRpc(
            "answer",
            buildJsonObject {
                put("uid", uid)
                put("id", askId)
                put(
                    "answer",
                    buildJsonObject {
                        put("choice", choice)
                        if (!text.isNullOrEmpty()) put("text", text)
                    },
                )
            },
        )
    }

    /** One-shot correlated answer used by Notification BroadcastReceiver (waits for WS open + server ack). */
    suspend fun answerOneShot(uid: String, askId: String, choice: String, timeoutMs: Long = 8000L): Boolean =
        withContext(Dispatchers.IO) {
            if (!store.isPaired()) return@withContext false
            connect(autoReconnect = false)
            val opened = withTimeoutOrNull(timeoutMs) {
                while (!openFlag.get()) {
                    if (_state.value is ConnectionState.Error) return@withTimeoutOrNull false
                    delay(50)
                }
                true
            } ?: false
            if (!opened) {
                destroy()
                return@withContext false
            }
            val deferred = CompletableDeferred<Boolean>()
            val id = UUID.randomUUID().toString().take(12)
            pendingReplies[id] = deferred
            val payload = buildJsonObject {
                put("id", id)
                put("m", "answer")
                put(
                    "p",
                    buildJsonObject {
                        put("uid", uid)
                        put("id", askId)
                        put("answer", buildJsonObject { put("choice", choice) })
                    },
                )
            }
            val sent = socket?.send(payload.toString()) == true
            val ok = if (sent) withTimeoutOrNull(timeoutMs) { deferred.await() } ?: false else false
            pendingReplies.remove(id)
            destroy()
            ok
        }

    fun sendMessage(uid: String, text: String, mode: String = "steer") {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        sendRpc(
            "send",
            buildJsonObject {
                put("uid", uid)
                put("text", trimmed)
                put("mode", mode)
            },
        )
    }

    fun close() {
        closingFlag.set(true)
        openFlag.set(false)
        reconnectJob?.cancel()
        reconnectJob = null
        failAllPending()
        socket?.close(1000, "closed")
        socket = null
    }

    fun destroy() {
        close()
        scope.cancel()
        http.dispatcher.executorService.shutdown()
        http.connectionPool.evictAll()
        http.cache?.close()
    }

    fun unpair() {
        close()
        store.clear()
        _sessions.value = emptyList()
        _accounts.value = emptyList()
        _openUid.value = null
        _openItems.value = emptyList()
        _state.value = ConnectionState.Unpaired
    }

    private fun parseAccount(el: JsonElement): AccountInfo? {
        val o = el.objOrNull() ?: return null
        val id = o["id"].strOrNull() ?: return null
        return AccountInfo(
            id = id,
            provider = o["provider"].strOrNull() ?: "",
            label = o["label"].strOrNull() ?: "",
            badge = o["badge"].strOrNull() ?: "",
            color = o["color"].strOrNull() ?: "",
        )
    }

    private fun parseSession(el: JsonElement): SessionItem? {
        val s = el.objOrNull() ?: return null
        val uid = s["uid"].strOrNull() ?: return null
        val pending = s["pending"].arrOrNull()?.mapNotNull { parsePendingAsk(it) } ?: emptyList()
        return SessionItem(
            uid = uid,
            account = s["account"].strOrNull() ?: "",
            title = s["title"].strOrNull() ?: "Session",
            status = s["status"].strOrNull() ?: "idle",
            statusText = s["statusText"].strOrNull() ?: "",
            project = s["project"].strOrNull() ?: "",
            preview = s["preview"].strOrNull() ?: "",
            model = s["model"].strOrNull() ?: "",
            pinned = s["pinned"].boolOrFalse(),
            archived = s["archived"].boolOrFalse(),
            unread = s["unread"].boolOrFalse(),
            updated = s["updated"].longOrZero(),
            readOnly = s["readOnly"].boolOrFalse(),
            pending = pending,
        )
    }

    private fun parsePendingAsk(el: JsonElement): PendingAsk? {
        val p = el.objOrNull() ?: return null
        val id = p["id"].strOrNull() ?: return null
        val choices = p["choices"].arrOrNull()?.mapNotNull { parseChoice(it) } ?: emptyList()
        return PendingAsk(
            id = id,
            type = p["type"].strOrNull() ?: "permission",
            tool = p["tool"].strOrNull() ?: "",
            title = p["title"].strOrNull() ?: "Approval requested",
            detail = p["detail"].strOrNull() ?: "",
            reason = p["reason"].strOrNull() ?: "",
            choices = choices,
        )
    }

    private fun parseChoice(el: JsonElement): PendingChoice? {
        val c = el.objOrNull() ?: return null
        val id = c["id"].strOrNull() ?: return null
        return PendingChoice(
            id = id,
            label = c["label"].strOrNull() ?: id,
            kind = c["kind"].strOrNull() ?: "allow",
            hint = c["hint"].strOrNull() ?: "",
        )
    }

    private fun parseItem(el: JsonElement): TranscriptItem? {
        val o = el.objOrNull() ?: return null
        val k = o["k"].strOrNull() ?: return null
        val id = o["id"].strOrNull() ?: return null
        return TranscriptItem(
            k = k,
            id = id,
            ts = o["ts"].longOrZero(),
            text = o["text"].strOrNull() ?: "",
            name = o["name"].strOrNull() ?: "",
            kind = o["kind"].strOrNull() ?: "",
            title = o["title"].strOrNull() ?: "",
            detail = o["detail"].strOrNull() ?: "",
            status = o["status"].strOrNull() ?: "",
            error = o["error"].strOrNull() ?: "",
            partial = o["partial"].boolOrFalse(),
        )
    }

    private fun parseErrorMessage(raw: String): String? {
        val obj = runCatching { json.parseToJsonElement(raw).objOrNull() }.getOrNull() ?: return raw.trim().take(200).ifBlank { null }
        return obj["error"].strOrNull() ?: obj["e"].strOrNull() ?: raw.trim().take(200).ifBlank { null }
    }

    private fun sessionOrder(): Comparator<SessionItem> =
        compareByDescending<SessionItem> { if (it.pinned) 1 else 0 }
            .thenByDescending { it.updated }

    companion object {
        fun parsePairDeepLink(raw: String): Pair<String, String>? {
            val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
            if (uri.scheme?.lowercase() != "baton") return null
            if (uri.host?.lowercase() != "pair") return null
            val params = parseQuery(uri.rawQuery)
            val url = params["url"]?.trim() ?: return null
            val code = params["code"]?.trim()?.replace("-", "")?.replace(" ", "") ?: return null
            val normalized = runCatching { normalizeBaseUrl(url) }.getOrNull() ?: return null
            if (code.length != 8 || !code.all { it.isDigit() }) return null
            return normalized to code
        }

        /** Accepts either `baton://pair?url=...&code=...` or Baton's HTTPS phone URL (e.g. `/phone.html`). */
        fun parsePairQr(raw: String): Pair<String, String?>? {
            parsePairDeepLink(raw)?.let { return it.first to it.second }
            val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
            if (uri.scheme?.equals("https", ignoreCase = true) != true) return null
            if (uri.host.isNullOrBlank() || !uri.userInfo.isNullOrBlank() || !uri.fragment.isNullOrBlank()) return null
            val path = (uri.path ?: "").trimEnd('/')
            if (path.isNotEmpty() && path != "/phone.html") return null
            val port = if (uri.port == -1) "" else ":${uri.port}"
            return "https://${uri.host}$port" to null
        }

        private fun parseQuery(raw: String?): Map<String, String> {
            if (raw.isNullOrBlank()) return emptyMap()
            return raw.split("&").mapNotNull { part ->
                if (part.isBlank()) return@mapNotNull null
                val idx = part.indexOf('=')
                val key = if (idx >= 0) part.substring(0, idx) else part
                val value = if (idx >= 0) part.substring(idx + 1) else ""
                decodeQueryComponent(key) to decodeQueryComponent(value)
            }.toMap()
        }

        private fun decodeQueryComponent(s: String): String {
            // Minimal percent-decoder for query components (+ as space).
            val bytes = ArrayList<Byte>(s.length)
            var i = 0
            while (i < s.length) {
                val c = s[i]
                when {
                    c == '+' -> {
                        bytes.add(' '.code.toByte())
                        i++
                    }
                    c == '%' && i + 2 < s.length -> {
                        val hex = s.substring(i + 1, i + 3)
                        val b = hex.toIntOrNull(16)
                        if (b != null) {
                            bytes.add(b.toByte())
                            i += 3
                        } else {
                            bytes.add(c.code.toByte())
                            i++
                        }
                    }
                    else -> {
                        // Encode non-ascii chars as UTF-8 bytes.
                        val cp = s.codePointAt(i)
                        val ch = String(Character.toChars(cp))
                        ch.toByteArray(Charsets.UTF_8).forEach { bytes.add(it) }
                        i += Character.charCount(cp)
                    }
                }
            }
            return bytes.toByteArray().toString(Charsets.UTF_8)
        }

        private fun normalizeBaseUrl(rawUrl: String): String {
            val base = rawUrl.trim().trimEnd('/')
            val uri = runCatching { URI(base) }.getOrNull()
                ?: error("Tailscale Serve HTTPS URL required (https://...)")
            require(uri.scheme?.equals("https", ignoreCase = true) == true) { "Tailscale Serve HTTPS URL required (https://...)" }
            require(!uri.host.isNullOrBlank()) { "Tailscale Serve HTTPS URL required (https://...)" }
            require(uri.userInfo.isNullOrBlank()) { "URL must not include user info" }
            require(uri.fragment.isNullOrBlank()) { "URL must not include a fragment" }
            // Normalize to scheme://host[:port] with no path/query/fragment for pairing base.
            val port = if (uri.port == -1) "" else ":${uri.port}"
            val path = (uri.path ?: "").trimEnd('/')
            require(path.isEmpty() || path == "") { "URL must not include a path" }
            require(uri.query.isNullOrBlank()) { "URL must not include a query" }
            return "https://${uri.host}$port"
        }
    }
}

private fun JsonElement?.objOrNull(): JsonObject? = this as? JsonObject

private fun JsonElement?.arrOrNull(): JsonArray? = this as? JsonArray

private fun JsonElement?.strOrNull(): String? {
    val p = this as? JsonPrimitive ?: return null
    if (p is JsonNull) return null
    return p.contentOrNull
}

private fun JsonElement?.boolOrFalse(): Boolean {
    val p = this as? JsonPrimitive ?: return false
    if (p is JsonNull) return false
    return p.contentOrNull?.toBooleanStrictOrNull()
        ?: p.content.equals("true", ignoreCase = true)
}

private fun JsonElement?.longOrZero(): Long {
    val p = this as? JsonPrimitive ?: return 0L
    if (p is JsonNull) return 0L
    return p.contentOrNull?.toLongOrNull()
        ?: p.contentOrNull?.toDoubleOrNull()?.toLong()
        ?: 0L
}
