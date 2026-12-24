package io.github.eranrehani.baton

import android.os.Build
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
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
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@Serializable
data class PendingAsk(
    val id: String,
    val title: String = "Approval requested",
    val detail: String = "",
)

@Serializable
data class SessionItem(
    val uid: String,
    val account: String = "",
    val title: String = "Session",
    val status: String = "idle",
    val preview: String = "",
    val pending: List<PendingAsk> = emptyList(),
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
    private val store: SecureStore,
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

    /** Pairs this Android device using the 8-digit code from Baton › Settings › Phone. */
    suspend fun pair(rawUrl: String, code: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val base = rawUrl.trim().trimEnd('/')
            require(base.startsWith("https://")) { "Tailscale Serve HTTPS URL required (https://...)" }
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
                    error("Pairing refused (${resp.code})")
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
                sendRpc("boot", buildJsonObject {})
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
        scope.launch {
            delay(delayMs)
            if (!closingFlag.get() && store.isPaired() && !openFlag.get()) {
                connect(autoReconnect = true)
            }
        }
    }

    private fun failAllPending() {
        for ((id, d) in pendingReplies) {
            pendingReplies.remove(id)?.complete(false)
        }
    }

    private fun handleMessage(raw: String) {
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        val replyId = obj["id"]?.jsonPrimitive?.content
        if (replyId != null) {
            val ok = obj["e"] == null
            pendingReplies.remove(replyId)?.complete(ok)
        }
        val type = obj["t"]?.jsonPrimitive?.content
        if (type == "notify") {
            val uid = obj["uid"]?.jsonPrimitive?.content ?: return
            val askId = obj["ask"]?.jsonPrimitive?.content
            val title = obj["title"]?.jsonPrimitive?.content ?: "Baton"
            val body = obj["body"]?.jsonPrimitive?.content ?: ""
            onNotify(uid, askId, title, body)
            return
        }
        val list = obj["r"]?.jsonObject?.get("sessions")?.jsonArray
            ?: obj["sessions"]?.jsonArray
            ?: return
        val parsed = list.mapNotNull { el ->
            runCatching {
                val s = el.jsonObject
                val pending = s["pending"]?.jsonArray?.mapNotNull { p ->
                    val po = p.jsonObject
                    val pid = po["id"]?.jsonPrimitive?.content ?: return@mapNotNull null
                    PendingAsk(
                        id = pid,
                        title = po["title"]?.jsonPrimitive?.content ?: "Approval requested",
                        detail = po["detail"]?.jsonPrimitive?.content ?: "",
                    )
                } ?: emptyList()
                SessionItem(
                    uid = s["uid"]?.jsonPrimitive?.content ?: return@runCatching null,
                    account = s["account"]?.jsonPrimitive?.content ?: "",
                    title = s["title"]?.jsonPrimitive?.content ?: "Session",
                    status = s["status"]?.jsonPrimitive?.content ?: "idle",
                    preview = s["preview"]?.jsonPrimitive?.content ?: "",
                    pending = pending,
                )
            }.getOrNull()
        }
        _sessions.value = parsed
    }

    fun sendRpc(method: String, params: JsonObject): String {
        val id = UUID.randomUUID().toString().take(12)
        val payload = buildJsonObject {
            put("id", id)
            put("m", method)
            put("p", params)
        }
        socket?.send(payload.toString())
        return id
    }

    fun answer(uid: String, askId: String, choice: String) {
        sendRpc(
            "answer",
            buildJsonObject {
                put("uid", uid)
                put("id", askId)
                put("answer", buildJsonObject { put("choice", choice) })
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
                close()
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
            close()
            ok
        }

    fun sendMessage(uid: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        sendRpc(
            "send",
            buildJsonObject {
                put("uid", uid)
                put("text", trimmed)
            },
        )
    }

    fun close() {
        closingFlag.set(true)
        openFlag.set(false)
        failAllPending()
        socket?.close(1000, "closed")
        socket = null
    }

    fun unpair() {
        close()
        store.clear()
        _sessions.value = emptyList()
        _state.value = ConnectionState.Unpaired
    }
}
