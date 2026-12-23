const CACHE_NAME = "scwave-shell-v33";
const SHELL = ["./index.html", "./manifest.webmanifest", "./icon.svg", "./web-bridge.js"];

async function refreshRequest(request, cache, cacheKey = request) {
  const response = await fetch(request);
  if (response && response.ok) {
    await cache.put(cacheKey, response.clone());
  }
  return response;
}

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(key => key.startsWith("scwave-shell-") && key !== CACHE_NAME).map(key => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/api/")) return;

  // Navigation is network-first so Telegram never keeps showing an old player
  // shell after a deployment. The cache is only an offline/timeout fallback.
  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const freshRequest = new Request(request, {
          cache: "reload",
          signal: controller.signal
        });
        return await refreshRequest(freshRequest, cache, "./index.html");
      } catch (_) {
        return (await cache.match("./index.html")) || Response.error();
      } finally {
        clearTimeout(timeout);
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) {
      event.waitUntil(refreshRequest(request, cache).catch(() => {}));
      return cached;
    }

    try {
      return await refreshRequest(request, cache);
    } catch (_) {
      return (await cache.match("./index.html")) || Response.error();
    }
  })());
});
