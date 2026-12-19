const SOUNDCLOUD_API = "https://api-v2.soundcloud.com";
const SOUNDCLOUD_HOME = "https://soundcloud.com/";
const USER_AGENT = "Mozilla/5.0 (compatible; SCWave/1.0)";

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

// Errors that carry an HTTP status and a message for the browser. Anything
// else is reported as a generic 502 with detail, so handlers never throw.
class ProxyError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function errorDetail(error) {
  return error && error.message ? error.message : "Unknown error";
}

function errorResponse(error, fallbackMessage) {
  if (error instanceof ProxyError) {
    return jsonResponse({ error: error.message, ...error.extra }, error.status);
  }
  return jsonResponse({ error: fallbackMessage, detail: errorDetail(error) }, 502);
}

// Every request to SoundCloud goes through here so a network failure becomes a
// ProxyError (JSON 502) instead of an unhandled exception.
async function soundcloudFetch(url, init, what) {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw new ProxyError(502, what + " failed: SoundCloud is unreachable", { detail: errorDetail(error) });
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

const CLIENT_ID_TTL_MS = 60 * 60 * 1000;
const STREAM_URL_TTL_MS = 2 * 60 * 1000;
const CLIENT_ID_PATTERN = /client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/;

// Resolves to the client_id, or null when this asset does not contain one.
// Network and HTTP failures throw ProxyError so the caller can report them.
async function findClientIdInAsset(assetURL) {
  const response = await soundcloudFetch(assetURL, {
    headers: { "User-Agent": USER_AGENT },
    cf: { cacheTtl: 300, cacheEverything: true }
  }, "SoundCloud asset request");
  if (!response.ok) {
    await discardBody(response);
    throw new ProxyError(502, "SoundCloud asset returned " + response.status, { upstream_status: response.status });
  }
  const match = (await response.text()).match(CLIENT_ID_PATTERN);
  return match ? match[1] : null;
}

async function discoverClientId() {
  const home = await soundcloudFetch(SOUNDCLOUD_HOME, {
    headers: { "User-Agent": USER_AGENT, "Accept": "text/html" },
    cf: { cacheTtl: 300, cacheEverything: true }
  }, "SoundCloud homepage request");
  if (!home.ok) {
    await discardBody(home);
    throw new ProxyError(502, "SoundCloud homepage returned " + home.status, { upstream_status: home.status });
  }

  const html = await home.text();
  const direct = html.match(CLIENT_ID_PATTERN);
  if (direct) return direct[1];

  const assets = [...html.matchAll(/src=["'](https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js)["']/g)]
    .map(match => match[1])
    .slice(-16)
    .reverse();

  // Check the newest assets first, four at a time, and stop at the first hit.
  // A failing asset is skipped, but its error is kept for the final response.
  const assetErrors = [];
  for (let i = 0; i < assets.length; i += 4) {
    const results = await Promise.all(assets.slice(i, i + 4).map(url =>
      findClientIdInAsset(url).then(clientId => ({ clientId }), error => ({ error }))
    ));
    const hit = results.find(result => result.clientId);
    if (hit) return hit.clientId;
    for (const result of results) {
      if (result.error) assetErrors.push(result.error);
    }
  }

  const lastError = assetErrors.length ? assetErrors[assetErrors.length - 1] : null;
  throw new ProxyError(502, "SoundCloud client_id was not found in public web assets", {
    assets_checked: assets.length,
    assets_failed: assetErrors.length,
    last_asset_error: lastError ? lastError.message : null
  });
}

// The public client_id changes rarely, so it is discovered once per isolate
// and reused for an hour instead of re-scanning SoundCloud assets.
function getClientId() {
  return remember("client_id", CLIENT_ID_TTL_MS, discoverClientId);
}

async function handleClientId() {
  try {
    const clientId = await getClientId();
    return jsonResponse({ client_id: clientId }, 200, {
      "Cache-Control": "public, max-age=900"
    });
  } catch (error) {
    return errorResponse(error, "Could not discover SoundCloud client_id");
  }
}

async function proxySoundCloud(request) {
  const incoming = new URL(request.url);
  const apiPath = incoming.pathname.replace(/^\/api(?=\/|$)/, "") || "/";

  if (!apiPath.startsWith("/") || apiPath.startsWith("//") || apiPath.split("/").includes("..")) {
    return jsonResponse({ error: "Invalid API path" }, 400);
  }

  const upstreamURL = new URL(apiPath, SOUNDCLOUD_API);
  upstreamURL.search = incoming.search;

  const headers = new Headers();
  for (const name of ["accept", "authorization", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Origin", "https://soundcloud.com");
  headers.set("Referer", "https://soundcloud.com/");
  headers.set("User-Agent", USER_AGENT);

  const init = {
    method: request.method,
    headers,
    redirect: "follow"
  };
  if (!["GET", "HEAD"].includes(request.method)) init.body = request.body;

  try {
    const upstream = await fetch(upstreamURL.toString(), init);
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
    return jsonResponse({
      error: "SoundCloud API proxy request failed",
      detail: error && error.message ? error.message : "Unknown error"
    }, 502);
  }
}

async function handleStreamStatus(request, trackId) {
  const incoming = new URL(request.url);
  const clientId = incoming.searchParams.get("client_id");
  if (!clientId) return jsonResponse({ error: "Missing SoundCloud client_id" }, 400);
  try {
    const metaURL = new URL("/tracks/" + trackId, SOUNDCLOUD_API);
    metaURL.searchParams.set("client_id", clientId);
    const meta = await fetch(metaURL.toString(), {
      headers: { "Accept": "application/json", "Origin": "https://soundcloud.com",
        "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT }
    });
    if (!meta.ok) return jsonResponse({ stage: "track_metadata", status: meta.status,
      error: "SoundCloud не отдаёт метаданные трека" });
    const track = await meta.json();
    const all = track.media && Array.isArray(track.media.transcodings) ? track.media.transcodings : [];
    const progressive = all.find(x => x && x.format && x.format.protocol === "progressive" && x.url);
    if (!progressive) return jsonResponse({ stage: "transcoding", streamable: track.streamable,
      access: track.access, formats: all.map(x => x && x.format ? x.format.protocol + "/" + x.format.mime_type : "unknown"),
      error: "SoundCloud не предоставил progressive-аудиопоток" });
    const target = new URL(progressive.url);
    target.searchParams.set("client_id", clientId);
    if (track.track_authorization) target.searchParams.set("track_authorization", track.track_authorization);
    const probe = await fetch(target.toString(), { headers: {
      "Accept": "audio/*,*/*;q=0.9", "Range": "bytes=0-0", "Origin": "https://soundcloud.com",
      "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT
    }, redirect: "follow" });
    const result = { stage: "audio_stream", status: probe.status,
      content_type: probe.headers.get("Content-Type") || "unknown",
      streamable: track.streamable, access: track.access,
      error: probe.ok ? null : "SoundCloud отклонил запрос аудиопотока" };
    try { await probe.body?.cancel(); } catch (_) {}
    return jsonResponse(result);
  } catch (error) {
    return jsonResponse({ stage: "worker", error: error && error.message ? error.message : "Unknown error" }, 502);
  }
}


function isAllowedSoundCloudHost(hostname) {
  return hostname === "api-v2.soundcloud.com" || hostname === "sndcdn.com" ||
    hostname.endsWith(".sndcdn.com") || hostname === "soundcloud.com" ||
    hostname.endsWith(".soundcloud.com");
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
function hlsResourceProxyUrl(value, requestUrl) {
  const proxy = new URL("/api/hls-resource", new URL(requestUrl).origin);
  proxy.searchParams.set("url", value);
  return proxy.toString();
}
function rewriteHlsPlaylist(source, baseUrl, requestUrl) {
  const rewrite = value => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith("data:")) return value;
    let absolute;
    try { absolute = new URL(trimmed, baseUrl); } catch (_) { return value; }
    return isAllowedSoundCloudHost(absolute.hostname) ? hlsResourceProxyUrl(absolute.toString(), requestUrl) : value;
  };
  return source.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, uri) => 'URI="' + rewrite(uri) + '"');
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
    const upstream = await fetch(target.toString(), { method: request.method, headers, redirect: "follow" });
    if (!upstream.ok) return jsonResponse({ error: "SoundCloud HLS resource failed", upstream_status: upstream.status }, 502);
    const contentType = upstream.headers.get("Content-Type") || "";
    const finalUrl = upstream.url || target.toString();
    const isPlaylist = contentType.toLowerCase().includes("mpegurl") || /\.m3u8(?:$|[?])/i.test(finalUrl);
    if (isPlaylist && request.method !== "HEAD") {
      const body = await upstream.text();
      if (!body.trimStart().startsWith("#EXTM3U")) return jsonResponse({ error: "SoundCloud returned an invalid HLS playlist" }, 502);
      return new Response(rewriteHlsPlaylist(body, finalUrl, request.url), {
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
    return jsonResponse({ error: "HLS proxy failed", detail: error && error.message ? error.message : "Unknown error" }, 502);
  }
}
async function handleHlsStream(request, trackId) {
  if (request.method !== "GET" && request.method !== "HEAD") return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  const clientId = new URL(request.url).searchParams.get("client_id");
  if (!clientId) return jsonResponse({ error: "Missing SoundCloud client_id" }, 400);
  try {
    const metadataURL = new URL("/tracks/" + trackId, SOUNDCLOUD_API);
    metadataURL.searchParams.set("client_id", clientId);
    const metadataResponse = await fetch(metadataURL.toString(), {
      headers: { "Accept": "application/json", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
      cf: { cacheTtl: 0 }
    });
    if (!metadataResponse.ok) return jsonResponse({ error: "SoundCloud track lookup failed", upstream_status: metadataResponse.status }, metadataResponse.status === 404 ? 404 : 502);
    const track = await metadataResponse.json();
    if (!track || track.streamable === false || track.access === "blocked") return jsonResponse({ error: "This SoundCloud track is not streamable" }, 403);
    const transcodings = track.media && Array.isArray(track.media.transcodings) ? track.media.transcodings : [];
    const candidates = transcodings.filter(item => item && item.format && item.format.protocol === "hls" && typeof item.url === "string");
    candidates.sort((a, b) => Number((b.format.mime_type || "").includes("mpeg")) - Number((a.format.mime_type || "").includes("mpeg")));
    const hls = candidates[0];
    if (!hls) return jsonResponse({
      error: "SoundCloud не предоставил ни Progressive, ни HLS-поток",
      formats: transcodings.map(item => item && item.format ? item.format.protocol + "/" + item.format.mime_type : "unknown")
    }, 415);
    const transcodingURL = addTrackAuth(hls.url, clientId, track);
    if (transcodingURL.hostname !== "api-v2.soundcloud.com") return jsonResponse({ error: "Unexpected SoundCloud transcoding host" }, 502);
    let playlistResponse = await fetch(transcodingURL.toString(), {
      headers: { "Accept": "application/vnd.apple.mpegurl, application/json, */*", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
      redirect: "follow"
    });
    const responseType = playlistResponse.headers.get("Content-Type") || "";
    if (playlistResponse.ok && responseType.toLowerCase().includes("json")) {
      let payload = null;
      try { payload = await playlistResponse.json(); } catch (_) {}
      if (!payload || typeof payload.url !== "string") return jsonResponse({ error: "SoundCloud не вернул URL HLS-плейлиста" }, 502);
      const finalURL = new URL(payload.url);
      if (!isAllowedSoundCloudHost(finalURL.hostname)) return jsonResponse({ error: "Unexpected SoundCloud HLS host" }, 502);
      playlistResponse = await fetch(finalURL.toString(), {
        headers: { "Accept": "application/vnd.apple.mpegurl, */*", "Origin": "https://soundcloud.com", "Referer": "https://soundcloud.com/", "User-Agent": USER_AGENT },
        redirect: "follow"
      });
    }
    if (!playlistResponse.ok) return jsonResponse({ error: "SoundCloud HLS playlist request failed", upstream_status: playlistResponse.status }, 502);
    const playlist = await playlistResponse.text();
    if (!playlist.trimStart().startsWith("#EXTM3U")) return jsonResponse({
      error: "SoundCloud returned a non-HLS response", content_type: playlistResponse.headers.get("Content-Type") || "unknown"
    }, 502);
    const rewritten = rewriteHlsPlaylist(playlist, playlistResponse.url || transcodingURL.toString(), request.url);
    return new Response(request.method === "HEAD" ? null : rewritten, {
      status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
    });
  } catch (error) {
    return jsonResponse({ error: "Could not resolve SoundCloud HLS stream", detail: error && error.message ? error.message : "Unknown error" }, 502);
  }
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
  const metadataResponse = await soundcloudFetch(trackURL.toString(), {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "Origin": "https://soundcloud.com",
      "Referer": "https://soundcloud.com/",
      "User-Agent": USER_AGENT
    },
    cf: { cacheTtl: 0 }
  }, "SoundCloud track lookup");
  if (!metadataResponse.ok) {
    await discardBody(metadataResponse);
    throw new ProxyError(metadataResponse.status === 404 ? 404 : 502, "SoundCloud track lookup failed", {
      upstream_status: metadataResponse.status
    });
  }

  let track = null;
  try {
    track = await metadataResponse.json();
  } catch (error) {
    throw new ProxyError(502, "SoundCloud returned invalid track metadata", { detail: errorDetail(error) });
  }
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
  } catch (error) {
    throw new ProxyError(502, "SoundCloud returned an invalid stream URL", { detail: errorDetail(error) });
  }
  if (transcodingURL.hostname !== "api-v2.soundcloud.com") {
    throw new ProxyError(502, "Unexpected SoundCloud stream host");
  }
  transcodingURL.searchParams.set("client_id", clientId);
  if (typeof track.track_authorization === "string" && track.track_authorization) {
    transcodingURL.searchParams.set("track_authorization", track.track_authorization);
  }

  // The transcoding endpoint answers with JSON that holds a short-lived CDN URL.
  const resolveResponse = await soundcloudFetch(transcodingURL.toString(), {
    method: "GET",
    headers: {
      "Accept": "application/json, */*;q=0.8",
      "Origin": "https://soundcloud.com",
      "Referer": "https://soundcloud.com/",
      "User-Agent": USER_AGENT
    },
    redirect: "follow"
  }, "SoundCloud stream resolution");
  if (!resolveResponse.ok) {
    await discardBody(resolveResponse);
    throw new ProxyError(502, "SoundCloud stream resolution failed", { upstream_status: resolveResponse.status });
  }

  const resolvedType = (resolveResponse.headers.get("Content-Type") || "").toLowerCase();
  let audioURL = transcodingURL.toString();
  if (resolvedType.includes("application/json")) {
    let payload = null;
    try { payload = await resolveResponse.json(); } catch (_) { payload = null; }
    if (!payload || typeof payload.url !== "string") {
      throw new ProxyError(502, "SoundCloud returned no playable audio URL");
    }
    let cdnURL;
    try {
      cdnURL = new URL(payload.url);
    } catch (error) {
      throw new ProxyError(502, "SoundCloud returned an invalid CDN URL", { detail: errorDetail(error) });
    }
    if (!isAllowedSoundCloudHost(cdnURL.hostname)) {
      throw new ProxyError(502, "Unexpected SoundCloud CDN host");
    }
    audioURL = cdnURL.toString();
  } else {
    // Not JSON: the transcoding URL itself serves the audio.
    await discardBody(resolveResponse);
  }

  return { url: audioURL, mimeType: progressive.format.mime_type || "audio/mpeg" };
}

const AUDIO_RETRY_STATUSES = new Set([401, 403, 404, 410]);

function requestAudio(url, method, range, ifRange) {
  const headers = new Headers({
    "Accept": "audio/*,*/*;q=0.9",
    "Origin": "https://soundcloud.com",
    "Referer": "https://soundcloud.com/",
    "User-Agent": USER_AGENT
  });
  if (range) headers.set("Range", range);
  if (ifRange) headers.set("If-Range", ifRange);
  return soundcloudFetch(url, { method, headers, redirect: "follow" }, "SoundCloud audio request");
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
    await discardBody(upstream);
    const headers = audioResponseHeaders(upstream, mimeType);
    headers.delete("Content-Length");
    if (contentRange) headers.set("Content-Range", contentRange);
    return new Response(null, { status: 416, headers });
  }

  if (!upstream.ok) {
    await discardBody(upstream);
    throw new ProxyError(502, "SoundCloud audio stream request failed", {
      upstream_status: upstream.status,
      upstream_content_type: upstream.headers.get("Content-Type") || "unknown"
    });
  }

  const finalContentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
  if (finalContentType.includes("text/html") || finalContentType.includes("application/json")) {
    await discardBody(upstream);
    throw new ProxyError(502, "SoundCloud returned an error document instead of audio", {
      upstream_status: upstream.status,
      upstream_content_type: finalContentType
    });
  }

  if (upstream.status === 206 && (!contentRange || !/^bytes \d+-\d+\/(?:\d+|\*)$/.test(contentRange))) {
    await discardBody(upstream);
    throw new ProxyError(502, "SoundCloud returned an incomplete partial audio response", {
      upstream_status: upstream.status,
      upstream_content_range: contentRange || null
    });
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

async function handleTrackStream(request, trackId) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  if (!/^\d+$/.test(trackId)) {
    return jsonResponse({ error: "Invalid SoundCloud track id" }, 400);
  }

  const incoming = new URL(request.url);
  const clientId = incoming.searchParams.get("client_id");
  if (!clientId) {
    return jsonResponse({ error: "Missing SoundCloud client_id" }, 400);
  }

  try {
    const range = request.headers.get("Range");
    const ifRange = request.headers.get("If-Range");
    const { upstream, mimeType } = await openProgressiveAudio(trackId, clientId, request.method, range, ifRange);
    return await buildAudioResponse(upstream, request.method, range, mimeType);
  } catch (error) {
    return errorResponse(error, "Could not resolve SoundCloud audio stream");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/client-id") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
      }
      return handleClientId();
    }

    if (url.pathname === "/api/hls-resource") return handleHlsResource(request);
    const hlsMatch = url.pathname.match(/^\/api\/stream-hls\/(\d+)$/);
    if (hlsMatch) return handleHlsStream(request, hlsMatch[1]);

    const statusMatch = url.pathname.match(/^\/api\/stream-status\/(\d+)$/);
    if (statusMatch) {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
      return handleStreamStatus(request, statusMatch[1]);
    }

    const streamMatch = url.pathname.match(/^\/api\/stream\/(\d+)$/);
    if (streamMatch) {
      return handleTrackStream(request, streamMatch[1]);
    }

    if (url.pathname.startsWith("/api/")) {
      if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      return proxySoundCloud(request);
    }

    return env.ASSETS.fetch(request);
  }
};
