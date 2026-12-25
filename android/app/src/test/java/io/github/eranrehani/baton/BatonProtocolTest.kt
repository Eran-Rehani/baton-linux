package io.github.eranrehani.baton

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakePairingStore(
    override var baseUrl: String? = null,
    override var deviceSecret: String? = null,
) : PairingStore {
    override fun isPaired(): Boolean = !baseUrl.isNullOrBlank() && !deviceSecret.isNullOrBlank()
    override fun clear() {
        baseUrl = null
        deviceSecret = null
    }
}

class BatonProtocolTest {

    @Test
    fun parsePairQr_acceptsDeepLinkAndHttpsPhoneUrl() {
        assertEquals(
            "https://box.tailnet.ts.net" to "12345678",
            BatonClient.parsePairQr("baton://pair?url=https%3A%2F%2Fbox.tailnet.ts.net&code=1234-5678"),
        )
        assertEquals(
            "https://box.tailnet.ts.net" to null,
            BatonClient.parsePairQr("https://box.tailnet.ts.net/phone.html"),
        )
        assertEquals(
            "https://box.tailnet.ts.net" to null,
            BatonClient.parsePairQr("https://box.tailnet.ts.net"),
        )
        assertNull(BatonClient.parsePairQr("http://box.tailnet.ts.net/phone.html"))
        assertNull(BatonClient.parsePairQr("https://example.com/other/page"))
    }

    @Test
    fun parsePairDeepLink_validUrlAndCode() {
        val parsed = BatonClient.parsePairDeepLink(
            "baton://pair?url=https%3A%2F%2Fbox.tailnet.ts.net&code=1234-5678",
        )
        assertEquals("https://box.tailnet.ts.net" to "12345678", parsed)
    }

    @Test
    fun parsePairDeepLink_rejectsHttpAndInvalidCode() {
        assertNull(
            BatonClient.parsePairDeepLink("baton://pair?url=http%3A%2F%2Fbox.ts.net&code=12345678"),
        )
        assertNull(
            BatonClient.parsePairDeepLink("baton://pair?url=https%3A%2F%2Fbox.ts.net&code=1234"),
        )
        assertNull(
            BatonClient.parsePairDeepLink("https://pair?url=https%3A%2F%2Fbox.ts.net&code=12345678"),
        )
        assertNull(
            BatonClient.parsePairDeepLink("baton://pair?url=https%3A%2F%2Fuser%3Apass%40box.ts.net&code=12345678"),
        )
        assertNull(
            BatonClient.parsePairDeepLink("baton://pair?url=https%3A%2F%2Fbox.ts.net%2Fpath&code=12345678"),
        )
    }

    @Test
    fun handleMessage_bootLoadsAccountsAndSortsSessions() {
        val client = BatonClient(FakePairingStore())
        try {
            client.handleMessage(
                """
                {
                  "id": "b1",
                  "r": {
                    "accounts": [
                      {"id": "claude-1", "provider": "claude", "label": "Claude Personal", "badge": "CC", "color": "#89b4fa"}
                    ],
                    "sessions": [
                      {"uid": "s1", "account": "claude-1", "title": "Older", "status": "idle", "updated": 100, "pinned": false},
                      {"uid": "s2", "account": "claude-1", "title": "Pinned", "status": "working", "updated": 50, "pinned": true},
                      {"uid": "s3", "account": "claude-1", "title": "Newer", "status": "waiting", "updated": 200, "pinned": false}
                    ]
                  }
                }
                """.trimIndent(),
            )
            assertEquals(1, client.accounts.value.size)
            assertEquals("CC", client.accounts.value.first().badge)
            assertEquals(listOf("s2", "s3", "s1"), client.sessions.value.map { it.uid })
        } finally {
            client.destroy()
        }
    }

    @Test
    fun handleMessage_sessionsDeltaMergeAndGone() {
        val client = BatonClient(FakePairingStore())
        try {
            client.handleMessage(
                """
                {
                  "id": "b1",
                  "r": {
                    "sessions": [
                      {"uid": "a", "title": "Alpha", "status": "idle", "updated": 10},
                      {"uid": "b", "title": "Beta", "status": "working", "updated": 20}
                    ]
                  }
                }
                """.trimIndent(),
            )
            // Single-session delta update via `t: "sessions"` + `list`
            client.handleMessage(
                """
                {
                  "t": "sessions",
                  "list": [
                    {
                      "uid": "a",
                      "title": "Alpha updated",
                      "status": "waiting",
                      "updated": 30,
                      "pending": [
                        {
                          "id": "ask-1",
                          "type": "permission",
                          "tool": "Bash",
                          "title": "Run tests",
                          "choices": [
                            {"id": "yes_once", "label": "Allow once", "kind": "allow"},
                            {"id": "no", "label": "Deny", "kind": "deny"}
                          ]
                        }
                      ]
                    }
                  ]
                }
                """.trimIndent(),
            )
            assertEquals(listOf("a", "b"), client.sessions.value.map { it.uid })
            val a = client.sessions.value.first()
            assertEquals("Alpha updated", a.title)
            assertEquals("waiting", a.status)
            assertEquals(2, a.pending.first().choices.size)
            assertEquals("yes_once", a.pending.first().choices.first().id)

            // Remove session via `t: "gone"`
            client.handleMessage("""{"t":"gone","uid":"b"}""")
            assertEquals(listOf("a"), client.sessions.value.map { it.uid })
        } finally {
            client.destroy()
        }
    }

    @Test
    fun handleMessage_itemsMergeOnlyForOpenSessionAndNullSafeNotify() {
        var notified: Triple<String, String?, String>? = null
        val client = BatonClient(FakePairingStore()) { uid, askId, title, _ ->
            notified = Triple(uid, askId, title)
        }
        try {
            client.openSession("s1")
            client.handleMessage(
                """{"t":"items","uid":"other","items":[{"k":"text","id":"x","ts":1,"text":"ignore"}]}""",
            )
            assertTrue(client.openItems.value.isEmpty())

            client.handleMessage(
                """{"t":"items","uid":"s1","items":[{"k":"user","id":"i1","ts":10,"text":"hi"}]}""",
            )
            client.handleMessage(
                """{"t":"items","uid":"s1","items":[{"k":"text","id":"i2","ts":20,"text":"hel","partial":true}]}""",
            )
            client.handleMessage(
                """{"t":"items","uid":"s1","items":[{"k":"text","id":"i2","ts":20,"text":"hello","partial":false}]}""",
            )
            assertEquals(2, client.openItems.value.size)
            assertEquals("hello", client.openItems.value[1].text)
            assertFalse(client.openItems.value[1].partial)

            client.handleMessage("""{"t":"notify","uid":"s1","ask":null,"title":"Done","body":"ok"}""")
            assertEquals(Triple("s1", null, "Done"), notified)

            client.handleMessage("""{"t":"gone","uid":"s1"}""")
            assertNull(client.openUid.value)
            assertTrue(client.openItems.value.isEmpty())
        } finally {
            client.destroy()
        }
    }

    @Test
    fun notificationRequestCode_isDistinctPerKindAndAsk() {
        val notif = NotificationHelper.requestCode("u1", "a1", "notif")
        val allow = NotificationHelper.requestCode("u1", "a1", "allow")
        val deny = NotificationHelper.requestCode("u1", "a1", "deny")
        val other = NotificationHelper.requestCode("u1", "a2", "notif")
        assertNotEquals(notif, allow)
        assertNotEquals(allow, deny)
        assertNotEquals(notif, deny)
        assertNotEquals(notif, other)
    }
}
