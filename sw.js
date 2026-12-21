// Offline support: the app shell is cached on install; fonts are cached the first time they load.
const CACHE = "salary-meter-v24";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      // Only this app's own old caches: the other apps on kelvinlifu.github.io (currency-converter, file-converter) share the origin's caches
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k.startsWith("salary-meter-")).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin === location.origin) {
    // Network first, skipping the browser's HTTP cache, so updates show up right away; the cache when offline,
    // or when the network hasn't answered in 3 seconds (weak signal) - the fresh copy is still cached for the next open.
    // Only a 2xx is cached (fonts: also opaque), so a 404 or 500 never replaces the working offline copy,
    // and isn't shown either while a cached copy exists (a captive portal's 511, a Pages hiccup)
    const net = fetch(e.request, { cache: "no-store" })
      .then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return res; });
    const cached = () => caches.match(e.request).then((r) => r || caches.match("index.html"));
    e.waitUntil(net.catch(() => {}));
    e.respondWith(
      Promise.race([net, new Promise((r) => setTimeout(r, 3000))])
        .then((res) => (res && res.ok ? res : cached().then((r) => r || res || net)))
        .catch(cached)
    );
  } else if (url.hostname.endsWith("googleapis.com") || url.hostname.endsWith("gstatic.com")) {
    e.respondWith(
      caches.match(e.request).then((r) => r || fetch(e.request).then((res) => {
        if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return res;
      }))
    );
  }
});
