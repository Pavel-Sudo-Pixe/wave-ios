const CACHE_NAME = "scwave-shell-v6";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./web-bridge.js"];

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

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cacheKey = request.mode === "navigate" ? "./index.html" : request;
    const cached = await cache.match(cacheKey);

    // Return the local shell immediately on repeat launches. Network refreshes
    // happen in the background and become available on the next navigation.
    if (cached) {
      event.waitUntil(refreshRequest(request, cache, cacheKey).catch(() => {}));
      return cached;
    }

    try {
      return await refreshRequest(request, cache, cacheKey);
    } catch (_) {
      return (await cache.match("./index.html")) || Response.error();
    }
  })());
});
