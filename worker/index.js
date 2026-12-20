const SOUNDCLOUD_API = "https://api-v2.soundcloud.com";
const SOUNDCLOUD_HOME = "https://soundcloud.com/";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// The public client_id is cached in the KV namespace bound as CLIENT_ID_CACHE.
// Without that binding it falls back to a per-isolate cache with the same TTL.
const CLIENT_ID_KV_KEY = "client_id";
const CLIENT_ID_TTL_SECONDS = 3 * 60 * 60;
const CLIENT_ID_PATTERN = /(?:client_id|clientId)["']?\s*[:=]\s*["']?([A-Za-z0-9]{32})/i;
const CLIENT_ID_VALUE_PATTERN = /^[A-Za-z0-9]{32}$/;

function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });
}

// Upstream HTTP statuses are preserved. Network failures map to 502 and
// request timeouts map to 504 so callers can distinguish the failure class.
class SoundCloudError extends Error {
  constructor(code, message, upstreamStatus = null) {
    super(message);
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

// Expected client-facing outcomes that keep their own status, for example a
// track that SoundCloud marks as not streamable (403).
class ProxyError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function errorResponse(error, extra = {}) {
  if (error instanceof ProxyError) {
    return jsonResponse({
      error: error.extra.code || error.message,
      message: error.message,
      ...error.extra,
      ...extra
    }, error.status);
  }
  const code = error instanceof SoundCloudError ? error.code : "soundcloud_unavailable";
  const message = error instanceof Error && error.message
    ? error.message
    : "SoundCloud request failed";
  const upstreamStatus = error instanceof SoundCloudError && Number.isInteger(error.upstreamStatus)
    ? error.upstreamStatus
    : null;
  const status = upstreamStatus && upstreamStatus >= 400 && upstreamStatus <= 599
    ? upstreamStatus
    : (code === "soundcloud_timeout" ? 504 : 502);
  return jsonResponse({
    error: code,
    message,
    ...(upstreamStatus ? { upstream_status: upstreamStatus } : {}),
    ...extra
  }, status);
}

function isRejectedClientId(error) {
  return error instanceof SoundCloudError &&
    (error.upstreamStatus === 401 || error.upstreamStatus === 403);
}

// Every outbound SoundCloud request goes through scFetch/scFetchOk. Upstream
// HTTP statuses are retained; network and timeout errors receive gateway codes.
const UPSTREAM_HEADER_TIMEOUT_MS = 12000;
const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 500, 502, 503, 504]);

async function scFetch(url, init, what) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_HEADER_TIMEOUT_MS);
  try {
    const requestInit = { ...(init || {}) };
    // Preserve a caller-provided, shorter deadline (client ID discovery).
    if (!requestInit.signal) requestInit.signal = controller.signal;
    return await fetch(url, requestInit);
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new SoundCloudError("soundcloud_timeout", what + " timed out");
    }
    const reason = error && typeof error.message === "string" && error.message
      ? error.message
      : "network request failed";
    throw new SoundCloudError("soundcloud_unreachable", what + " failed: " + reason);
  } finally {
    clearTimeout(timer);
  }
}

async function scFetchOk(url, init, what) {
  // SoundCloud edge/API nodes occasionally return brief 5xx/network failures.
  // Retry twice with bounded backoff; honor Retry-After (seconds or HTTP date)
  // without letting an upstream outage stall the Mini App indefinitely.
  const maxAttempts = 3;
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let response;
    try {
      response = await scFetch(url, init, what);
    } catch (error) {
      lastError = error;
      const retryableNetworkError = error instanceof SoundCloudError &&
        (error.code === "soundcloud_unreachable" || error.code === "soundcloud_timeout");
      if (!retryableNetworkError || attempt === maxAttempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      continue;
    }

    if (response.ok) return response;
    lastError = new SoundCloudError("soundcloud_http_error",
      what + " returned HTTP " + response.status, response.status);
    if (!RETRYABLE_UPSTREAM_STATUSES.has(response.status) || attempt === maxAttempts - 1) {
      await discardBody(response);
      throw lastError;
    }

    let delay = response.status === 429 ? 500 : 250 * (attempt + 1);
    const retryAfterHeader = response.headers.get("Retry-After");
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader);
      const retryAt = Date.parse(retryAfterHeader);
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : (Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 0);
      if (retryAfterMs > 0) delay = Math.max(delay, retryAfterMs);
    }
    await discardBody(response);
    await new Promise(resolve => setTimeout(resolve, Math.min(2500, delay)));
  }
  throw lastError || new SoundCloudError("soundcloud_unavailable", what + " failed");
}

async function readJson(response, what) {
  try {
    return await response.json();
  } catch (_) {
    throw new SoundCloudError("soundcloud_invalid_response", what + " was not valid JSON");
  }
}

async function discardBody(response) {
  try { await response.body?.cancel(); } catch (_) {}
}

// Small in-isolate memo with TTL. Values may be promises, so concurrent callers
// (for example several Range requests from one <audio> element) share one
// upstream lookup. Failed lookups are removed so the next call retries.
const memo = new Map();
const MEMO_LIMIT = 500;

function remember(key, ttlMs, produce) {
  const hit = memo.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = Promise.resolve().then(produce);
  const entry = { value, expires: Date.now() + ttlMs };
  memo.delete(key);
  memo.set(key, entry);
  if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value);
  value.catch(() => {
    if (memo.get(key) === entry) memo.delete(key);
  });
  return value;
}

function forget(key) {
  memo.delete(key);
}

const STREAM_URL_TTL_MS = 2 * 60 * 1000;

// SoundCloud can change its frontend bundle layout. Keep discovery bounded,
// parse script src attributes independently of their quoting/protocol style,
// and inspect bundles concurrently instead of waiting through serial batches.
const CLIENT_ID_LOOKUP_TIMEOUT_MS = 4500;

async function fetchSoundCloudText(url, init, what) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_ID_LOOKUP_TIMEOUT_MS);
  try {
    const response = await scFetchOk(url, {
      ...init,
      signal: controller.signal
    }, what);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

// Resolves to the client_id, or null when this asset does not contain one.
async function findClientIdInAsset(assetURL) {
  const source = await fetchSoundCloudText(assetURL, {
    headers: {
      "User-Agent": USER_AGENT,
      "Referer": "https://soundcloud.com/",
      "Origin": "https://soundcloud.com"
    },
    cf: { cacheTtl: 300, cacheEverything: true }
  }, "SoundCloud asset request");
  const match = source.match(CLIENT_ID_PATTERN);
  return match ? match[1] : null;
}

async function discoverClientId() {
  const html = await fetchSoundCloudText(SOUNDCLOUD_HOME, {
    headers: {
      "User-Agent": USER_AGENT,
      "Accept": "text/html",
      "Referer": "https://soundcloud.com/",
      "Origin": "https://soundcloud.com"
    },
    cf: { cacheTtl: 300, cacheEverything: true }
  }, "SoundCloud homepage request");

  const direct = html.match(CLIENT_ID_PATTERN);
  if (direct) return direct[1];

  const scriptSources = [...html.matchAll(/<script[^>]*src=["']([^"']+)["'][^>]*>/gi)]
    .map(match => match[1])
    .filter(Boolean);

  const assets = scriptSources.flatMap(source => {
    try {
      const url = new URL(source, SOUNDCLOUD_HOME);
      const isSoundCloudAsset = url.protocol === "https:" &&
        (url.hostname === "a-v2.sndcdn.com" || url.hostname.endsWith(".sndcdn.com")) &&
        url.pathname.includes("/assets/") && url.pathname.toLowerCase().endsWith(".js");
      return isSoundCloudAsset ? [url.toString()] : [];
    } catch (_) {
      return [];
    }
  }).slice(-16).reverse();

  if (assets.length) {
    const attempts = assets.map(async url => {
      const clientId = await findClientIdInAsset(url);
      if (!clientId) throw new Error("client_id not present in asset");
      return clientId;
    });
    try {
      // Return as soon as any of the current bundles contains a usable ID.
      return await Promise.any(attempts);
    } catch (_) {
      // All candidates either failed or did not contain a client_id.
    }
  }

  throw new SoundCloudError("soundcloud_client_id_not_found",
    "SoundCloud client_id was not found in public web assets");
}

// Concurrent callers share one scrape.
let clientIdScrape = null;
function scrapeClientId() {
  if (!clientIdScrape) {
    clientIdScrape = discoverClientId().finally(() => {
      clientIdScrape = null;
    });
  }
  return clientIdScrape;
}

// Fallback store used only when the CLIENT_ID_CACHE KV binding is missing.
let memoryClientId = null;
let memoryClientIdExpires = 0;

async function readClientIdCache(env) {
  const kv = env && env.CLIENT_ID_CACHE;
  if (!kv) {
    return memoryClientIdExpires > Date.now() ? memoryClientId : null;
  }
  try {
    const value = await kv.get(CLIENT_ID_KV_KEY);
    return value && CLIENT_ID_VALUE_PATTERN.test(value) ? value : null;
  } catch (_) {
    return null;
  }
}

async function writeClientIdCache(env, clientId) {
  const kv = env && env.CLIENT_ID_CACHE;
  if (!kv) {
    memoryClientId = clientId;
    memoryClientIdExpires = Date.now() + CLIENT_ID_TTL_SECONDS * 1000;
    return;
  }
  try {
    await kv.put(CLIENT_ID_KV_KEY, clientId, { expirationTtl: CLIENT_ID_TTL_SECONDS });
  } catch (_) {
    // The next request simply scrapes again.
  }
}

// Scrapes only when the cache is empty.
async function getClientId(env) {
  const configured = env && env.SOUNDCLOUD_CLIENT_ID;
  if (configured && CLIENT_ID_VALUE_PATTERN.test(configured)) return configured;
  const cached = await readClientIdCache(env);
  if (cached) return cached;
  const fresh = await scrapeClientId();
  await writeClientIdCache(env, fresh);
  return fresh;
}

// Called only after SoundCloud answered 401 or 403 for rejectedId. If another
// request has already stored a different id, that one is used instead of
// scraping again.
async function refreshClientId(env, rejectedId) {
  const cached = await readClientIdCache(env);
  if (cached && cached !== rejectedId) return cached;
  const fresh = await scrapeClientId();
  await writeClientIdCache(env, fresh);
  return fresh;
}

// Runs a SoundCloud call with the worker's client_id. If SoundCloud rejects
// the id with 401 or 403, the id is refreshed and the call is retried once.
async function withClientId(env, requestedId, run, retry = true) {
  const clientId = requestedId || await getClientId(env);
  try {
    return await run(clientId);
  } catch (error) {
    if (!retry || !isRejectedClientId(error)) throw error;
    return run(await refreshClientId(env, clientId));
  }
}

async function handleClientId(request, env) {
  // Cache the public client_id at the current Cloudflare edge so cold Worker
  // isolates do not all scrape SoundCloud independently.
  const edgeCache = globalThis.caches && globalThis.caches.default;
  const cacheKey = new Request(new URL("/__scwave/client-id-cache", request.url).toString());

  if (edgeCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) return cached;
    } catch (_) {}
  }

  try {
    const configured = env && env.SOUNDCLOUD_CLIENT_ID;
    const clientId = configured && CLIENT_ID_VALUE_PATTERN.test(configured)
      ? configured
      : await getClientId(env);
    const response = jsonResponse({ client_id: clientId }, 200, {
      "Cache-Control": "public, max-age=900, s-maxage=10800"
    });
    if (edgeCache) {
      try { await edgeCache.put(cacheKey, response.clone()); } catch (_) {}
    }
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}

async function proxySoundCloud(request, env) {
  const incoming = new URL(request.url);
  const apiPath = incoming.pathname.replace(/^\/api(?=\/|$)/, "") || "/";

  if (!apiPath.startsWith("/") || apiPath.startsWith("//") || apiPath.split("/").includes("..")) {
    return jsonResponse({ error: "Invalid API path" }, 400);
  }

  const upstreamURL = new URL(apiPath, SOUNDCLOUD_API);
  upstreamURL.search = incoming.search;
  const requestedClientId = incoming.searchParams.get("client_id");
  const canRetry = request.method === "GET" || request.method === "HEAD";

  const headers = new Headers();
  for (const name of ["accept", "authorization", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Origin", "https://soundcloud.com");
  headers.set("Referer", "https://soundcloud.com/");
  headers.set("User-Agent", USER_AGENT);

  const run = async clientId => {
    const target = new URL(upstreamURL);
    if (clientId) target.searchParams.set("client_id", clientId);
    const init = {
      method: request.method,
      headers: new Headers(headers),
      redirect: "follow"
    };
    if (!canRetry) init.body = request.body;
    return scFetchOk(target.toString(), init, "SoundCloud API request");
  };

  try {
    const upstream = requestedClientId === null
      ? await run(null)
      : await withClientId(env, requestedClientId, run, canRetry);
    const responseHeaders = new Headers(upstream.headers);
    for (const name of [
      "content-encoding", "content-length", "set-cookie", "transfer-encoding",
      "connection", "keep-alive"
    ]) responseHeaders.delete(name);
    responseHeaders.set("Cache-Control", "no-store");
    responseHeaders.set("X-Content-Type-Options", "nosniff");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch (error) {
    return errorResponse(error);
  }
}

async function handleStreamStatus(request, env, trackId) {
  const requestedClientId = new URL(request.url).searchParams.get("client_id");
  try {
    return await withClientId(env, requestedClientId, clientId => diagnoseStream(trackId, clientId));
  } catch (error) {
    return errorResponse(error);
  }
}

async function diagnoseStream(trackId, clientId) {
  let stage = "metadata";
  let track = null;
  let transcodings = [];
  try {
    const metaURL = new URL("/tracks/" + trackId, SOUNDCLOUD_API);
    metaURL.searchParams.set("client_id", clientId);
    const meta = await scFetchOk(metaURL.toString(), {
      headers: { "Accept": "application/json", "Origin": "https://soundcloud.com",
        "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT }
    }, "SoundCloud track metadata request");
    track = await readJson(meta, "SoundCloud track metadata");
    transcodings = track.media && Array.isArray(track.media.transcodings)
      ? track.media.transcodings : [];
    const progressive = transcodings.find(item =>
      item && item.format && item.format.protocol === "progressive" && item.url
    );
    const formats = transcodings.map(item =>
      item && item.format ? item.format.protocol + "/" + item.format.mime_type : "unknown"
    );
    if (!progressive) {
      const hlsAvailable = transcodings.some(isClearHlsTranscoding);
      const encryptedHlsAvailable = transcodings.some(isEncryptedHlsTranscoding);
      const common = {
        stage: "transcoding",
        streamable: track.streamable,
        access: track.access,
        formats,
        hls_available: hlsAvailable,
        encrypted_hls_available: encryptedHlsAvailable
      };
      if (hlsAvailable) {
        return jsonResponse({
          ...common,
          playback: "hls",
          error: null,
          code: null,
          message: "Progressive-поток недоступен; доступен незашифрованный HLS."
        });
      }
      if (encryptedHlsAvailable) {
        const message = "Трек защищён DRM: SoundCloud предоставил только encrypted-HLS (CBC/CTR), без незашифрованного потока.";
        return jsonResponse({
          ...common,
          error: "drm_protected_stream",
          code: "drm_protected_stream",
          drm_protected: true,
          message
        }, 415);
      }
      const message = "SoundCloud не предоставил ни progressive-, ни незашифрованный HLS-поток.";
      return jsonResponse({
        ...common,
        error: "stream_unavailable",
        code: "stream_unavailable",
        message
      }, 415);
    }

    // Match production playback: resolve the transcoding JSON to its signed CDN
    // URL first, then probe that CDN URL with a one-byte Range request.
    stage = "progressive_resolution_and_audio";
    const { upstream } = await openProgressiveAudio(
      trackId, clientId, "GET", "bytes=0-0", null
    );
    const contentType = upstream.headers.get("Content-Type") || "unknown";
    let message = null;
    if (!upstream.ok) {
      message = "SoundCloud audio stream returned HTTP " + upstream.status;
    } else if (/text\/html|application\/json/i.test(contentType)) {
      message = "SoundCloud returned an error document instead of audio";
    }
    const hlsAvailable = transcodings.some(isClearHlsTranscoding);
    const encryptedHlsAvailable = transcodings.some(isEncryptedHlsTranscoding);
    if (message && !hlsAvailable && encryptedHlsAvailable) {
      await discardBody(upstream);
      const drmMessage = "Трек защищён DRM: progressive-поток SoundCloud не работает, а доступные альтернативы представлены только encrypted-HLS (CBC/CTR).";
      return jsonResponse({
        stage: "transcoding",
        streamable: track.streamable,
        access: track.access,
        formats,
        hls_available: false,
        encrypted_hls_available: true,
        drm_protected: true,
        error: "drm_protected_stream",
        code: "drm_protected_stream",
        message: drmMessage,
        progressive_error: message,
        progressive_upstream_status: upstream.status
      }, 415);
    }
    if (message && hlsAvailable) {
      await discardBody(upstream);
      return jsonResponse({
        stage: "transcoding",
        playback: "hls",
        streamable: track.streamable,
        access: track.access,
        formats,
        hls_available: true,
        encrypted_hls_available: encryptedHlsAvailable,
        error: null,
        code: null,
        message: "Progressive-поток SoundCloud недоступен; переключение на незашифрованный HLS.",
        progressive_error: message,
        progressive_upstream_status: upstream.ok ? null : upstream.status
      });
    }
    const result = {
      stage: "audio_stream",
      status: upstream.status,
      content_type: contentType,
      streamable: track.streamable,
      access: track.access,
      formats,
      hls_available: hlsAvailable,
      encrypted_hls_available: encryptedHlsAvailable,
      error: message,
      ...(upstream.ok ? {} : { upstream_status: upstream.status })
    };
    await discardBody(upstream);
    return jsonResponse(result);
  } catch (error) {
    const formats = transcodings.map(item =>
      item && item.format ? item.format.protocol + "/" + item.format.mime_type : "unknown"
    );
    const upstreamStatus = error instanceof SoundCloudError ? error.upstreamStatus : null;
    const errorCode = error instanceof ProxyError
      ? (error.extra.code || "track_not_streamable")
      : error instanceof SoundCloudError ? error.code : "soundcloud_unavailable";
    const message = error && error.message ? error.message : "SoundCloud stream check failed";
    const hlsAvailable = transcodings.some(isClearHlsTranscoding);
    const encryptedHlsAvailable = transcodings.some(isEncryptedHlsTranscoding);
    if (!hlsAvailable && encryptedHlsAvailable && stage !== "metadata") {
      const drmMessage = "Трек защищён DRM: progressive-поток недоступен, а SoundCloud оставил только encrypted-HLS (CBC/CTR).";
      return jsonResponse({
        stage: "transcoding",
        streamable: track ? track.streamable : null,
        access: track ? track.access : null,
        formats,
        hls_available: false,
        encrypted_hls_available: true,
        drm_protected: true,
        error: "drm_protected_stream",
        code: "drm_protected_stream",
        message: drmMessage,
        ...(upstreamStatus ? { progressive_upstream_status: upstreamStatus } : {})
      }, 415);
    }
    if (hlsAvailable && stage !== "metadata") {
      return jsonResponse({
        stage: "transcoding",
        playback: "hls",
        streamable: track ? track.streamable : null,
        access: track ? track.access : null,
        formats,
        hls_available: true,
        encrypted_hls_available: encryptedHlsAvailable,
        error: null,
        code: null,
        message: "Progressive-поток SoundCloud не удалось получить; переключение на незашифрованный HLS.",
        progressive_error: errorCode,
        progressive_message: message,
        ...(upstreamStatus ? { progressive_upstream_status: upstreamStatus } : {})
      });
    }
    const status = error instanceof ProxyError
      ? error.status
      : (upstreamStatus && upstreamStatus >= 400 && upstreamStatus <= 599
        ? upstreamStatus
        : (errorCode === "soundcloud_timeout" ? 504 : 502));
    return jsonResponse({
      stage,
      streamable: track ? track.streamable : null,
      access: track ? track.access : null,
      formats,
      error: errorCode,
      code: errorCode,
      message,
      ...(upstreamStatus ? { upstream_status: upstreamStatus } : {}),
      ...(error instanceof ProxyError ? { status: error.status } : {})
    }, status);
  }
}


function isAllowedSoundCloudHost(hostname) {
  return hostname === "api-v2.soundcloud.com" || hostname === "sndcdn.com" ||
    hostname.endsWith(".sndcdn.com") || hostname === "soundcloud.com" ||
    hostname.endsWith(".soundcloud.com");
}
function isClearHlsTranscoding(item) {
  const protocol = item && item.format && item.format.protocol;
  return typeof protocol === "string" &&
    protocol.toLowerCase() === "hls" &&
    !protocol.toLowerCase().includes("encrypted-hls") &&
    typeof item.url === "string";
}
function isEncryptedHlsTranscoding(item) {
  const protocol = item && item.format && item.format.protocol;
  return typeof protocol === "string" && protocol.toLowerCase().includes("encrypted-hls") &&
    typeof item.url === "string";
}

function addTrackAuth(url, clientId, track) {
  const target = new URL(url);
  target.searchParams.set("client_id", clientId);
  if (track && typeof track.track_authorization === "string" && track.track_authorization) target.searchParams.set("track_authorization", track.track_authorization);
  return target;
}
function audioResponseHeaders(upstream, mimeType) {
  const headers = new Headers();
  const contentType = upstream.headers.get("Content-Type") || mimeType || "audio/mpeg";
  headers.set("Content-Type", contentType.toLowerCase().startsWith("audio/") ? contentType : (mimeType || "audio/mpeg"));
  for (const name of ["Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Audio elements in Telegram WebView use byte ranges for initial loading and seeking.
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Disposition", "inline");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}
function parseByteRange(value, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value || "");
  if (!match || total <= 0 || (!match[1] && !match[2])) return null;
  let start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
  let end = match[2] && match[1] ? Number(match[2]) : total - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= total || start > end) return null;
  end = Math.min(end, total - 1);
  return { start, end, length: end - start + 1 };
}
function sliceStream(body, start, length) {
  const reader = body.getReader();
  let skipped = 0;
  let sent = 0;
  return new ReadableStream({
    async pull(controller) {
      while (sent < length) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const from = Math.max(0, start - skipped);
        const available = chunk.length - from;
        skipped += chunk.length;
        if (available <= 0) continue;
        const count = Math.min(available, length - sent);
        controller.enqueue(chunk.subarray(from, from + count));
        sent += count;
        if (sent >= length) {
          await reader.cancel();
          controller.close();
          return;
        }
      }
      controller.close();
    },
    cancel() {
      return reader.cancel();
    }
  });
}
// Relative on purpose: the browser resolves it against the playlist URL, which
// is always on the Worker's own origin.
function hlsResourceProxyUrl(value) {
  return "/api/hls-resource?" + new URLSearchParams({ url: value }).toString();
}
function rewriteHlsPlaylist(source, baseUrl) {
  const rewrite = value => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith("data:")) return value;
    let absolute;
    try { absolute = new URL(trimmed, baseUrl); } catch (_) { return value; }
    return isAllowedSoundCloudHost(absolute.hostname) ? hlsResourceProxyUrl(absolute.toString()) : value;
  };
  return source.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return line.replace(/(\bURI=)(["'])(.*?)\2/g, (_, key, quote, uri) =>
        key + quote + rewrite(uri) + quote
      );
    }
    return rewrite(line);
  }).join("\n");
}
async function handleHlsResource(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  const rawUrl = new URL(request.url).searchParams.get("url");
  if (!rawUrl) return jsonResponse({ error: "Missing HLS resource URL" }, 400);
  let target;
  try { target = new URL(rawUrl); } catch (_) { return jsonResponse({ error: "Invalid HLS resource URL" }, 400); }
  if (target.protocol !== "https:" || !isAllowedSoundCloudHost(target.hostname)) return jsonResponse({ error: "HLS resource host is not allowed" }, 403);
  const headers = new Headers({ "Accept": "*/*", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT });
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);
  try {
    const upstream = await scFetchOk(target.toString(), { method: request.method, headers, redirect: "follow" }, "SoundCloud HLS resource request");
    const contentType = upstream.headers.get("Content-Type") || "";
    const finalUrl = upstream.url || target.toString();
    let finalHost;
    try { finalHost = new URL(finalUrl).hostname; } catch (_) { finalHost = ""; }
    if (!isAllowedSoundCloudHost(finalHost)) {
      await discardBody(upstream);
      throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud HLS resource redirected to an unsupported host");
    }
    const isPlaylist = /mpegurl/i.test(contentType) || /\.m3u8(?:$|[?])/i.test(finalUrl);
    if (isPlaylist && request.method !== "HEAD") {
      const body = await upstream.text();
      if (!body.trimStart().startsWith("#EXTM3U")) throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned an invalid HLS playlist");
      return new Response(rewriteHlsPlaylist(body, finalUrl), {
        status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
      });
    }
    const responseHeaders = new Headers();
    for (const name of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    responseHeaders.set("Cache-Control", "no-store");
    responseHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    return errorResponse(error);
  }
}
async function handleHlsStream(request, env, trackId) {
  if (request.method !== "GET" && request.method !== "HEAD") return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  const requestedClientId = new URL(request.url).searchParams.get("client_id");
  try {
    return await withClientId(env, requestedClientId, async clientId => {
      const playlist = await buildHlsPlaylist(request, trackId, clientId);
      return new Response(request.method === "HEAD" ? null : playlist, {
        status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
      });
    });
  } catch (error) {
    // Do not advertise progressive fallback here: HLS-only tracks have no
    // progressive endpoint, and the client already knows the available formats.
    return errorResponse(error, { stage: error && error.stage ? error.stage : "hls" });
  }
}
// Returns the rewritten playlist text. Client-facing 403/415 outcomes are
// thrown as ProxyError; SoundCloud failures as SoundCloudError.
async function buildHlsPlaylist(request, trackId, clientId) {
  const metadataURL = new URL("/tracks/" + trackId, SOUNDCLOUD_API);
  metadataURL.searchParams.set("client_id", clientId);
  let metadataResponse;
  try {
    metadataResponse = await scFetchOk(metadataURL.toString(), {
      headers: { "Accept": "application/json", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
      cf: { cacheTtl: 0 }
    }, "SoundCloud track lookup");
  } catch (error) {
    error.stage = "metadata";
    throw error;
  }
  const track = await readJson(metadataResponse, "SoundCloud track metadata");
  if (!track || track.streamable === false || track.access === "blocked") throw new ProxyError(403, "This SoundCloud track is not streamable");
  const transcodings = track.media && Array.isArray(track.media.transcodings) ? track.media.transcodings : [];
  const candidates = transcodings.filter(isClearHlsTranscoding);
  const encryptedCandidates = transcodings.filter(isEncryptedHlsTranscoding);
  candidates.sort((a, b) => Number((b.format.mime_type || "").includes("mpeg")) - Number((a.format.mime_type || "").includes("mpeg")));
  const hls = candidates[0];
  if (!hls) {
    const formats = transcodings.map(item => item && item.format ? item.format.protocol + "/" + item.format.mime_type : "unknown");
    if (encryptedCandidates.length) {
      throw new ProxyError(415,
        "Трек защищён DRM: доступны только encrypted-HLS потоки CBC/CTR. Воспроизведение защищённого потока в SCWave не поддерживается.",
        { code: "drm_protected_stream", drm_protected: true, encrypted_hls_available: true, formats }
      );
    }
    throw new ProxyError(415, "SoundCloud не предоставил HLS-поток для этого трека", {
      fallback: transcodings.some(item => item && item.format && item.format.protocol === "progressive" && typeof item.url === "string")
        ? "progressive"
        : null,
      formats
    });
  }
  let lastError = null;
  // SoundCloud can publish several HLS variants for the same track. A
  // particular transcoding endpoint may be temporarily unavailable (503),
  // so try every advertised HLS variant before failing the track.
  for (const hls of candidates) {
    let failureStage = "transcoding";
    try {
      const transcodingURL = addTrackAuth(hls.url, clientId, track);
      if (transcodingURL.hostname !== "api-v2.soundcloud.com") {
        throw new SoundCloudError("soundcloud_invalid_response", "Unexpected SoundCloud transcoding host");
      }
      let playlistResponse = await scFetchOk(transcodingURL.toString(), {
        headers: { "Accept": "application/vnd.apple.mpegurl, application/json, */*", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
        redirect: "follow"
      }, "SoundCloud HLS transcoding request");
      const responseType = playlistResponse.headers.get("Content-Type") || "";
      if (responseType.toLowerCase().includes("json")) {
        const payload = await readJson(playlistResponse, "SoundCloud HLS transcoding");
        if (!payload || typeof payload.url !== "string") {
          throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud did not return an HLS playlist URL");
        }
        const finalURL = new URL(payload.url);
        if (!isAllowedSoundCloudHost(finalURL.hostname)) {
          throw new SoundCloudError("soundcloud_invalid_response", "Unexpected SoundCloud HLS host");
        }
        failureStage = "playlist";
        playlistResponse = await scFetchOk(finalURL.toString(), {
          headers: { "Accept": "application/vnd.apple.mpegurl, */*", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
          redirect: "follow"
        }, "SoundCloud HLS playlist request");
      }
      const playlist = await playlistResponse.text();
      if (!playlist.trimStart().startsWith("#EXTM3U")) {
        throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned a non-HLS response");
      }
      return rewriteHlsPlaylist(playlist, playlistResponse.url || transcodingURL.toString());
    } catch (error) {
      error.stage = failureStage;
      lastError = error;
    }
  }
  if (lastError) lastError.stage = lastError.stage || "transcoding";
  throw lastError || new SoundCloudError("soundcloud_invalid_response", "No usable SoundCloud HLS variant");
}

// Resolves a track to a progressive audio URL on SoundCloud's CDN. The result is
// memoised for a short time, so repeated plays and Range requests of the same
// track do not repeat the metadata and transcoding lookups.
function resolveProgressiveStream(trackId, clientId) {
  return remember(streamKey(trackId, clientId), STREAM_URL_TTL_MS, () => resolveProgressiveStreamUncached(trackId, clientId));
}

function streamKey(trackId, clientId) {
  return "stream:" + trackId + ":" + clientId;
}

async function resolveProgressiveStreamUncached(trackId, clientId) {
  // Official SoundCloud track metadata gives the authorised progressive
  // transcoding URL. No third-party downloader is used.
  const trackURL = new URL("/tracks/" + trackId, SOUNDCLOUD_API);
  trackURL.searchParams.set("client_id", clientId);
  const metadataResponse = await scFetchOk(trackURL.toString(), {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "Origin": "https://soundcloud.com",
      "Referer": "https://soundcloud.com/",
      "User-Agent": USER_AGENT
    },
    cf: { cacheTtl: 0 }
  }, "SoundCloud track lookup");
  const track = await readJson(metadataResponse, "SoundCloud track metadata");
  if (!track || track.streamable === false || track.access === "blocked") {
    throw new ProxyError(403, "This SoundCloud track is not streamable");
  }

  const transcodings = track.media && Array.isArray(track.media.transcodings)
    ? track.media.transcodings
    : [];
  const progressive = transcodings.find(item =>
    item && item.format && item.format.protocol === "progressive" &&
    item.format.mime_type === "audio/mpeg" && typeof item.url === "string"
  ) || transcodings.find(item =>
    item && item.format && item.format.protocol === "progressive" && typeof item.url === "string"
  );
  if (!progressive) {
    throw new ProxyError(415, "SoundCloud did not provide a progressive audio stream for this track", {
      formats: transcodings.map(item => item && item.format ? item.format.protocol + "/" + item.format.mime_type : "unknown")
    });
  }

  let transcodingURL;
  try {
    transcodingURL = new URL(progressive.url);
  } catch (_) {
    throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned an invalid stream URL");
  }
  if (transcodingURL.hostname !== "api-v2.soundcloud.com") {
    throw new SoundCloudError("soundcloud_invalid_response", "Unexpected SoundCloud stream host");
  }
  transcodingURL.searchParams.set("client_id", clientId);
  if (typeof track.track_authorization === "string" && track.track_authorization) {
    transcodingURL.searchParams.set("track_authorization", track.track_authorization);
  }

  // The transcoding endpoint answers with JSON that holds a short-lived CDN URL.
  const resolveResponse = await scFetchOk(transcodingURL.toString(), {
    method: "GET",
    headers: {
      "Accept": "application/json, */*;q=0.8",
      "Origin": "https://soundcloud.com",
      "Referer": "https://soundcloud.com/",
      "User-Agent": USER_AGENT
    },
    redirect: "follow"
  }, "SoundCloud stream resolution");

  const resolvedType = (resolveResponse.headers.get("Content-Type") || "").toLowerCase();
  let audioURL = transcodingURL.toString();
  if (resolvedType.includes("application/json")) {
    const payload = await readJson(resolveResponse, "SoundCloud stream resolution");
    if (!payload || typeof payload.url !== "string") {
      throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned no playable audio URL");
    }
    let cdnURL;
    try {
      cdnURL = new URL(payload.url);
    } catch (_) {
      throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned an invalid CDN URL");
    }
    if (!isAllowedSoundCloudHost(cdnURL.hostname)) {
      throw new SoundCloudError("soundcloud_invalid_response", "Unexpected SoundCloud CDN host");
    }
    audioURL = cdnURL.toString();
  } else {
    // Some SoundCloud responses redirect directly to the CDN instead of
    // returning { url }. Keep that final URL so the browser's Range request
    // does not repeat the transcoding lookup on every play.
    if (resolveResponse.url) {
      try {
        const finalURL = new URL(resolveResponse.url);
        if (!isAllowedSoundCloudHost(finalURL.hostname)) {
          throw new SoundCloudError("soundcloud_invalid_response", "Unexpected redirected audio host");
        }
        audioURL = finalURL.toString();
      } catch (error) {
        if (error instanceof SoundCloudError) throw error;
      }
    }
    await discardBody(resolveResponse);
  }

  return { url: audioURL, mimeType: progressive.format.mime_type || "audio/mpeg" };
}

const AUDIO_RETRY_STATUSES = new Set([401, 403, 404, 410, 429, 500, 502, 503, 504]);

// The audio request itself is not status-checked here: buildAudioResponse
// decides what to do with 200, 206, 416 and errors.
function requestAudio(url, method, range, ifRange) {
  const headers = new Headers({
    "Accept": "audio/*,*/*;q=0.9",
    "Origin": "https://soundcloud.com",
    "Referer": "https://soundcloud.com/",
    "User-Agent": USER_AGENT
  });
  if (range) headers.set("Range", range);
  if (ifRange) headers.set("If-Range", ifRange);
  return scFetch(url, { method, headers, redirect: "follow" }, "SoundCloud audio request");
}

async function openProgressiveAudio(trackId, clientId, method, range, ifRange) {
  let stream = await resolveProgressiveStream(trackId, clientId);
  let upstream = await requestAudio(stream.url, method, range, ifRange);
  if (AUDIO_RETRY_STATUSES.has(upstream.status)) {
    // A cached CDN URL may have expired. Resolve once more before failing.
    await discardBody(upstream);
    forget(streamKey(trackId, clientId));
    stream = await resolveProgressiveStream(trackId, clientId);
    upstream = await requestAudio(stream.url, method, range, ifRange);
  }
  return { upstream, mimeType: stream.mimeType };
}

async function buildAudioResponse(upstream, method, range, mimeType) {
  const contentRange = upstream.headers.get("Content-Range");

  if (upstream.status === 416) {
    // The requested range lies outside the file. This is a client-side
    // condition, so it is passed through rather than reported as 503.
    await discardBody(upstream);
    const headers = audioResponseHeaders(upstream, mimeType);
    headers.delete("Content-Length");
    if (contentRange) headers.set("Content-Range", contentRange);
    return new Response(null, { status: 416, headers });
  }

  if (!upstream.ok) {
    await discardBody(upstream);
    throw new SoundCloudError("soundcloud_http_error",
      "SoundCloud audio stream returned HTTP " + upstream.status, upstream.status);
  }

  const finalContentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
  if (finalContentType.includes("text/html") || finalContentType.includes("application/json")) {
    await discardBody(upstream);
    throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned an error document instead of audio");
  }

  if (upstream.status === 206 && (!contentRange || !/^bytes \d+-\d+\/(?:\d+|\*)$/.test(contentRange))) {
    await discardBody(upstream);
    throw new SoundCloudError("soundcloud_invalid_response", "SoundCloud returned an incomplete partial audio response");
  }

  const headers = audioResponseHeaders(upstream, mimeType);
  let body = method === "HEAD" ? null : upstream.body;
  let status = upstream.status;

  // SoundCloud's CDN normally honours Range itself. If it answered a ranged
  // request with the whole file, cut the requested window out here.
  const totalHeader = upstream.headers.get("Content-Length");
  if (range && upstream.status === 200 && totalHeader && body) {
    const total = Number(totalHeader);
    const byteRange = parseByteRange(range, total);
    if (!byteRange) {
      await discardBody(upstream);
      headers.set("Content-Range", `bytes */${total}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }
    status = 206;
    body = sliceStream(upstream.body, byteRange.start, byteRange.length);
    headers.set("Content-Range", `bytes ${byteRange.start}-${byteRange.end}/${total}`);
    headers.set("Content-Length", String(byteRange.length));
  }

  return new Response(body, { status, headers });
}

// Audio proxy: GET/HEAD /api/stream/:trackId. The browser's Range header is
// forwarded upstream; redirects are followed here, never sent to the browser.
async function handleTrackStream(request, env, trackId) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  if (!/^\d+$/.test(trackId)) {
    return jsonResponse({ error: "Invalid SoundCloud track id" }, 400);
  }

  const requestedClientId = new URL(request.url).searchParams.get("client_id");
  const range = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  try {
    return await withClientId(env, requestedClientId, async clientId => {
      const { upstream, mimeType } = await openProgressiveAudio(trackId, clientId, request.method, range, ifRange);
      return buildAudioResponse(upstream, request.method, range, mimeType);
    });
  } catch (error) {
    return errorResponse(error);
  }
}

async function route(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/client-id") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
    }
    return handleClientId(request, env);
  }

  if (url.pathname === "/api/hls-resource") return handleHlsResource(request);
  const hlsMatch = url.pathname.match(/^\/api\/stream-hls\/(\d+)$/);
  if (hlsMatch) return handleHlsStream(request, env, hlsMatch[1]);

  const statusMatch = url.pathname.match(/^\/api\/stream-status\/(\d+)$/);
  if (statusMatch) {
    if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
    return handleStreamStatus(request, env, statusMatch[1]);
  }

  const streamMatch = url.pathname.match(/^\/api\/stream\/(\d+)$/);
  if (streamMatch) {
    return handleTrackStream(request, env, streamMatch[1]);
  }

  if (url.pathname.startsWith("/api/")) {
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return proxySoundCloud(request, env);
  }

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (_) {
      // Last resort: a handler bug must not surface as an unhandled exception.
      return jsonResponse({ error: "internal_error", message: "Unexpected worker error" }, 500);
    }
  }
};
