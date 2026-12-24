// Keeps the empty shell of the app on the phone, so that it opens at once and can say when the Mac is away, and shows notifications.
// Nothing personal is ever stored: only the page, its script, its style and its fonts.
const SHELL = "baton-shell";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  if (u.pathname === "/") e.respondWith(page());
  else if (/^\/(app\.(js|css)|fonts\/|icon-|manifest)/.test(u.pathname)) e.respondWith(asset(e.request));
});
async function page() {
  const c = await caches.open(SHELL);
  try {
    const r = await fetch("/", { signal: AbortSignal.timeout(4000) });
    if (r.ok) await c.put("/", r.clone());
    return r;
  } catch {
    return (await c.match("/")) || new Response("Your Mac is not reachable.", { status: 503 });
  }
}
/** Script and style carry their version in the address, so a stored copy is always the right one. */
async function asset(req) {
  const c = await caches.open(SHELL),
    had = await c.match(req);
  if (had) return had;
  const r = await fetch(req);
  if (r.ok) {
    const path = new URL(req.url).pathname;
    for (const k of await c.keys()) if (new URL(k.url).pathname === path) await c.delete(k);
    await c.put(req, r.clone());
  }
  return r;
}
self.addEventListener("push", (e) => {
  let m = {};
  try {
    m = e.data.json();
  } catch {}
  e.waitUntil(
    Promise.all([
      self.registration.showNotification(m.title || "Baton", {
        body: m.body || "",
        tag: m.uid || m.kind || "baton",
        renotify: true,
        icon: "/icon-180.png",
        data: { uid: m.uid },
      }),
      m.badge != null && self.navigator.setAppBadge ? self.navigator.setAppBadge(m.badge).catch(() => {}) : null,
    ]),
  );
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const uid = e.notification.data?.uid;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (l) => {
      const c = l[0];
      if (!c) return self.clients.openWindow(uid ? "/?s=" + encodeURIComponent(uid) : "/");
      c.postMessage({ open: uid });
      return c.focus();
    }),
  );
});
