import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const WORKER_URL = new URL("../worker/index.js", import.meta.url).href;
const ORIGINAL_FETCH = globalThis.fetch;
const OLD_ID = "a".repeat(32);
const VALID_ID = "b".repeat(32);
const TRACK_ID = "123";
const BASE = "https://wave.test";

let loadCount = 0;
// Each test gets a fresh module instance so the in-isolate caches start empty.
async function loadWorker() {
  loadCount += 1;
  return (await import(WORKER_URL + "?case=" + loadCount)).default;
}

function fakeKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const puts = [];
  return {
    store,
    puts,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value, options) { store.set(key, value); puts.push({ key, value, options }); }
  };
}

const AUDIO_BYTES = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

// Fake SoundCloud. `options.acceptedId` is the only client_id the API accepts.
function installSoundCloud(options = {}) {
  const acceptedId = options.acceptedId || VALID_ID;
  const calls = [];
  let trackMetadataCalls = 0;
  const cdnMode = options.cdnMode || "range";
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const headers = new Headers(init.headers || {});
    calls.push({ url: url.toString(), method: init.method || "GET", redirect: init.redirect, headers });

    if (url.hostname === "soundcloud.com") {
      if (options.homepageStatus && options.homepageStatus !== 200) {
        return new Response("down", { status: options.homepageStatus });
      }
      return new Response(`<script>window.cfg = {client_id: "${acceptedId}"};</script>`, {
        status: 200, headers: { "Content-Type": "text/html" }
      });
    }

    if (url.hostname === "api-v2.soundcloud.com" && url.pathname === "/tracks/" + TRACK_ID) {
      trackMetadataCalls += 1;
      if (trackMetadataCalls <= (options.metadata503Count || 0)) {
        return new Response("temporary metadata outage", { status: 503 });
      }
      if (options.apiThrows) throw new TypeError("socket hang up");
      if (url.searchParams.get("client_id") !== acceptedId) {
        return new Response("{}", { status: 401, headers: { "Content-Type": "application/json" } });
      }
      return Response.json({
        streamable: true, access: "playable", track_authorization: "auth",
        media: { transcodings: options.transcodings || [
          { format: { protocol: "progressive", mime_type: "audio/mpeg" },
            url: "https://api-v2.soundcloud.com/media/progressive" },
          ...(options.includeHls === false ? [] : [
            { format: { protocol: "hls", mime_type: "audio/mpeg" },
              url: "https://api-v2.soundcloud.com/media/hls" }
          ])
        ] }
      });
    }

    if (url.hostname === "api-v2.soundcloud.com" && url.pathname === "/media/progressive") {
      return Response.json({ url: "https://cf-media.sndcdn.com/audio.mp3?sig=1" });
    }

    if (url.hostname === "api-v2.soundcloud.com" && url.pathname === "/media/hls") {
      if (options.hlsResolveStatus) {
        return new Response("temporary HLS upstream failure", { status: options.hlsResolveStatus });
      }
      return Response.json({ url: "https://cf-media.sndcdn.com/playlist.m3u8?sig=1" });
    }

    if (url.hostname === "cf-media.sndcdn.com" && url.pathname === "/playlist.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-MAP:URI=\"https://cf-media.sndcdn.com/init.mp4\"\n#EXTINF:10,\nhttps://cf-media.sndcdn.com/seg1.ts?sig=2\n#EXT-X-ENDLIST\n", {
        status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
    }

    if (url.hostname === "cf-media.sndcdn.com") {
      if (cdnMode === "fail") return new Response("nope", { status: 500 });
      const range = headers.get("Range");
      if (cdnMode === "full" || !range) {
        return new Response(AUDIO_BYTES, { status: 200, headers: {
          "Content-Type": "audio/mpeg", "Content-Length": String(AUDIO_BYTES.length) } });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = AUDIO_BYTES.subarray(start, end + 1);
      return new Response(slice, { status: 206, headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${start}-${end}/${AUDIO_BYTES.length}`
      } });
    }

    return new Response("unexpected " + url, { status: 599 });
  };
  return calls;
}

function fakeAssets() {
  return { fetch: async () => new Response("asset", { status: 200 }) };
}

test("the app shell inline JavaScript parses, including the official-player fallback", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(match => !/\bsrc\s*=/.test(match[1]))
    .map(match => match[2])
    .filter(source => source.trim());
  assert.equal(inlineScripts.length, 1);
  for (const source of inlineScripts) {
    assert.doesNotThrow(() => new vm.Script(source, { filename: "web/index.html" }));
  }
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

async function expectHttpError(response, status) {
  assert.equal(response.status, status);
  assert.match(response.headers.get("Content-Type"), /^application\/json/);
  const body = await response.json();
  assert.equal(typeof body.error, "string");
  assert.equal(typeof body.message, "string");
  return body;
}

test("network failure to api-v2.soundcloud.com returns 502 JSON with the network reason", async () => {
  const worker = await loadWorker();
  installSoundCloud({ apiThrows: true });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  const body = await expectHttpError(response, 502);
  assert.equal(body.error, "soundcloud_unreachable");
  assert.match(body.message, /socket hang up/);
});

test("non-2xx from SoundCloud API preserves the upstream HTTP status on the generic proxy", async () => {
  const worker = await loadWorker();
  globalThis.fetch = async () => new Response("missing", { status: 404 });
  const env = { ASSETS: fakeAssets() };
  const response = await worker.fetch(new Request(`${BASE}/api/tracks/9`), env);
  const body = await expectHttpError(response, 404);
  assert.equal(body.error, "soundcloud_http_error");
  assert.match(body.message, /404/);
});

test("client_id scrape failure preserves the homepage HTTP status", async () => {
  const worker = await loadWorker();
  installSoundCloud({ homepageStatus: 500 });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV() };
  await expectHttpError(await worker.fetch(new Request(`${BASE}/api/client-id`), env), 500);
});

test("client_id discovery finds IDs in current SoundCloud script bundles", async () => {
  const worker = await loadWorker();
  const calls = [];
  globalThis.fetch = async input => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push(url.toString());
    if (url.hostname === "soundcloud.com") {
      return new Response(
        '<script src="//a-v2.sndcdn.com/assets/first.js"></script>' +
        '<script src="https://a-v2.sndcdn.com/assets/second.js?v=1"></script>',
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    }
    if (url.hostname === "a-v2.sndcdn.com" && url.pathname.endsWith("/first.js")) {
      return new Response('window.config = { client_id: "' + VALID_ID + '" };', { status: 200 });
    }
    if (url.hostname === "a-v2.sndcdn.com" && url.pathname.endsWith("/second.js")) {
      return new Response("window.bundle = true;", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const response = await worker.fetch(new Request(`${BASE}/api/client-id`), { ASSETS: fakeAssets() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { client_id: VALID_ID });
  assert.ok(calls.includes("https://a-v2.sndcdn.com/assets/first.js"));
  assert.ok(calls.includes("https://a-v2.sndcdn.com/assets/second.js?v=1"));
});

test("client_id is scraped once, stored in KV with a 3 hour TTL, then served from KV", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const kv = fakeKV();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: kv };

  const first = await worker.fetch(new Request(`${BASE}/api/client-id`), env);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { client_id: VALID_ID });
  assert.equal(kv.puts.length, 1);
  assert.equal(kv.puts[0].key, "client_id");
  assert.equal(kv.puts[0].value, VALID_ID);
  assert.equal(kv.puts[0].options.expirationTtl, 3 * 60 * 60);

  const scrapesBefore = calls.filter(c => c.url === "https://soundcloud.com/").length;
  const second = await worker.fetch(new Request(`${BASE}/api/client-id`), env);
  assert.deepEqual(await second.json(), { client_id: VALID_ID });
  assert.equal(calls.filter(c => c.url === "https://soundcloud.com/").length, scrapesBefore);
});

test("a cached client_id that SoundCloud still accepts is not re-scraped on stream requests", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.equal(calls.filter(c => c.url === "https://soundcloud.com/").length, 0);
});

test("SoundCloud 401 for the cached client_id triggers one re-scrape and the stream succeeds", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const kv = fakeKV({ client_id: OLD_ID });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: kv };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${OLD_ID}`), env);
  assert.equal(response.status, 200);
  assert.equal(calls.filter(c => c.url === "https://soundcloud.com/").length, 1);
  assert.equal(kv.store.get("client_id"), VALID_ID);
  assert.equal(kv.puts[0].options.expirationTtl, 3 * 60 * 60);
});

test("client_id is used from KV when the request does not carry one", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}`), env);
  assert.equal(response.status, 200);
});

test("without the KV binding the client_id is cached in memory", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const env = { ASSETS: fakeAssets() };
  await (await worker.fetch(new Request(`${BASE}/api/client-id`), env)).json();
  const second = await (await worker.fetch(new Request(`${BASE}/api/client-id`), env)).json();
  assert.deepEqual(second, { client_id: VALID_ID });
  assert.equal(calls.filter(c => c.url === "https://soundcloud.com/").length, 1);
});

test("audio proxy forwards Range, follows redirects in the Worker and returns 206 headers", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`, {
    headers: { Range: "bytes=10-19" }
  }), env);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Content-Range"), "bytes 10-19/100");
  assert.equal(response.headers.get("Content-Length"), "10");
  assert.equal(response.headers.get("Accept-Ranges"), "bytes");
  assert.equal(response.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(response.headers.get("Location"), null);
  const body = Buffer.from(await response.arrayBuffer());
  assert.deepEqual([...body], [...AUDIO_BYTES.subarray(10, 20)]);

  const cdn = calls.find(c => c.url.startsWith("https://cf-media.sndcdn.com/"));
  assert.equal(cdn.headers.get("Range"), "bytes=10-19");
  assert.equal(cdn.redirect, "follow");
});

test("audio proxy cuts the requested window when the CDN ignores Range", async () => {
  const worker = await loadWorker();
  installSoundCloud({ cdnMode: "full" });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`, {
    headers: { Range: "bytes=10-19" }
  }), env);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Content-Range"), "bytes 10-19/100");
  assert.equal((await response.arrayBuffer()).byteLength, 10);
});

test("audio proxy without Range returns 200 with Accept-Ranges", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Accept-Ranges"), "bytes");
  assert.equal((await response.arrayBuffer()).byteLength, 100);
});

test("a temporary 503 from SoundCloud track metadata is retried once", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const fakeFetch = globalThis.fetch;
  let metadataCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "api-v2.soundcloud.com" && url.pathname === "/tracks/" + TRACK_ID) {
      metadataCalls += 1;
      if (metadataCalls === 1) return new Response("temporary upstream failure", { status: 503 });
    }
    return fakeFetch(input, init);
  };
  const env = { ASSETS: fakeAssets() };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.equal(metadataCalls, 2);
});

test("a temporary 503 from the audio CDN refreshes the stream URL and retries", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const fakeFetch = globalThis.fetch;
  let cdnCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "cf-media.sndcdn.com") {
      cdnCalls += 1;
      if (cdnCalls === 1) return new Response("temporary CDN failure", { status: 503 });
    }
    return fakeFetch(input, init);
  };
  const env = { ASSETS: fakeAssets() };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.equal(cdnCalls, 2);
});

test("a direct progressive redirect is resolved to the final SoundCloud CDN URL", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const fakeFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push(url.toString());
    if (url.hostname === "api-v2.soundcloud.com" && url.pathname === "/media/progressive") {
      const response = new Response(AUDIO_BYTES, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg", "Content-Length": String(AUDIO_BYTES.length) }
      });
      Object.defineProperty(response, "url", { value: "https://cf-media.sndcdn.com/audio.mp3?sig=redirect" });
      return response;
    }
    return fakeFetch(input, init);
  };
  const env = { ASSETS: fakeAssets() };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.ok(calls.some(url => url.startsWith("https://cf-media.sndcdn.com/audio.mp3?sig=redirect")));
});

test("audio proxy preserves the CDN HTTP status when the CDN fails", async () => {
  const worker = await loadWorker();
  installSoundCloud({ cdnMode: "fail" });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream/${TRACK_ID}?client_id=${VALID_ID}`), env);
  await expectHttpError(response, 500);
});

test("two transient SoundCloud metadata 503 responses are retried before HLS succeeds", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud({ metadata503Count: 2 });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^#EXTM3U/);
  const metadataCalls = calls.filter(call =>
    call.url === `https://api-v2.soundcloud.com/tracks/${TRACK_ID}?client_id=${VALID_ID}`
  );
  assert.equal(metadataCalls.length, 3);
});

test("HLS playlist routes segment and map URIs through the Worker with relative paths", async () => {
  const worker = await loadWorker();
  installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /^#EXTM3U/);
  assert.doesNotMatch(text, /https:\/\/cf-media\.sndcdn\.com/);
  assert.match(text, /URI="\/api\/hls-resource\?url=/);
  assert.match(text, /^\/api\/hls-resource\?url=https%3A%2F%2Fcf-media\.sndcdn\.com%2Fseg1\.ts/m);
});

test("the Worker never throws: an asset failure becomes a JSON 500", async () => {
  const worker = await loadWorker();
  const env = { ASSETS: { fetch: async () => { throw new Error("boom"); } } };
  const response = await worker.fetch(new Request(`${BASE}/index.html`), env);
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, "internal_error");
});

test("HLS-unavailable tracks advertise progressive fallback instead of a dead-end 415", async () => {
  const worker = await loadWorker();
  installSoundCloud({ includeHls: false });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 415);
  const body = await response.json();
  assert.equal(body.fallback, "progressive");
  assert.deepEqual(body.formats, ["progressive/audio/mpeg"]);
});

test("encrypted-HLS-only tracks are diagnosed as protected and are not treated as clear HLS", async () => {
  const worker = await loadWorker();
  const transcodings = [
    { format: { protocol: "cenc-encrypted-hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
      url: "https://api-v2.soundcloud.com/media/cenc-encrypted-hls" },
    { format: { protocol: "ctr-encrypted-hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
      url: "https://api-v2.soundcloud.com/media/ctr-encrypted-hls" },
    { format: { protocol: "cbc-encrypted-hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
      url: "https://api-v2.soundcloud.com/media/cbc-encrypted-hls" },
    { format: { protocol: "ctr-encrypted-hls", mime_type: "audio/mpegurl" },
      url: "https://api-v2.soundcloud.com/media/ctr-encrypted-mpegurl" }
  ];
  installSoundCloud({ transcodings });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };

  const statusResponse = await worker.fetch(new Request(
    `${BASE}/api/stream-status/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  assert.equal(statusResponse.status, 415);
  const status = await statusResponse.json();
  assert.equal(status.stage, "transcoding");
  assert.equal(status.hls_available, false);
  assert.equal(status.encrypted_hls_available, true);
  assert.equal(status.code, "drm_protected_stream");
  assert.equal(status.error, "drm_protected_stream");
  assert.equal(status.drm_protected, true);
  assert.match(status.message, /DRM/);

  const hlsResponse = await worker.fetch(new Request(
    `${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  assert.equal(hlsResponse.status, 415);
  const hlsError = await hlsResponse.json();
  assert.equal(hlsError.encrypted_hls_available, true);
  assert.equal(hlsError.code, "drm_protected_stream");
  assert.match(hlsError.message, /encrypted-HLS/);
});

test("an HLS upstream 503 preserves the error without advertising a nonexistent progressive fallback", async () => {
  const worker = await loadWorker();
  installSoundCloud({
    hlsResolveStatus: 503,
    transcodings: [
      { format: { protocol: "hls", mime_type: "audio/mpeg" },
        url: "https://api-v2.soundcloud.com/media/hls" }
    ]
  });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, "soundcloud_http_error");
  assert.equal(body.upstream_status, 503);
  assert.equal(body.fallback, undefined);
  assert.match(body.message, /HTTP 503/);
});

test("clear HLS is selected when progressive is absent and encrypted variants are ignored", async () => {
  const worker = await loadWorker();
  installSoundCloud({
    transcodings: [
      { format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
        url: "https://api-v2.soundcloud.com/media/hls" },
      { format: { protocol: "hls", mime_type: "audio/mpegurl" },
        url: "https://api-v2.soundcloud.com/media/hls" },
      { format: { protocol: "cbc-encrypted-hls", mime_type: "audio/mp4" },
        url: "https://api-v2.soundcloud.com/media/encrypted" },
      { format: { protocol: "ctr-encrypted-hls", mime_type: "audio/mpegurl" },
        url: "https://api-v2.soundcloud.com/media/encrypted-mpegurl" }
    ]
  });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(
    `${BASE}/api/stream-status/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.stage, "transcoding");
  assert.equal(status.playback, "hls");
  assert.equal(status.hls_available, true);
  assert.equal(status.encrypted_hls_available, true);
  assert.equal(status.error, null);
  assert.equal(status.code, null);
});

test("a failed progressive CDN lookup selects a clear HLS fallback when available", async () => {
  const worker = await loadWorker();
  installSoundCloud({ cdnMode: "fail" });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(
    `${BASE}/api/stream-status/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.playback, "hls");
  assert.equal(status.hls_available, true);
  assert.equal(status.error, null);
  assert.match(status.progressive_error, /HTTP 500/);
});

test("encrypted HLS is reported as DRM when an advertised progressive stream also fails", async () => {
  const worker = await loadWorker();
  installSoundCloud({
    cdnMode: "fail",
    transcodings: [
      { format: { protocol: "progressive", mime_type: "audio/mpeg" },
        url: "https://api-v2.soundcloud.com/media/progressive" },
      { format: { protocol: "ctr-encrypted-hls", mime_type: "audio/mp4" },
        url: "https://api-v2.soundcloud.com/media/encrypted" }
    ]
  });
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(
    `${BASE}/api/stream-status/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  assert.equal(response.status, 415);
  const status = await response.json();
  assert.equal(status.code, "drm_protected_stream");
  assert.equal(status.error, "drm_protected_stream");
  assert.equal(status.drm_protected, true);
  assert.equal(status.hls_available, false);
  assert.equal(status.encrypted_hls_available, true);
  assert.match(status.message, /DRM/);
});

test("HLS segment resources are proxied by the Worker and preserve Range and SoundCloud headers", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const playlistResponse = await worker.fetch(new Request(
    `${BASE}/api/stream-hls/${TRACK_ID}?client_id=${VALID_ID}`
  ), env);
  const playlist = await playlistResponse.text();
  const segmentPath = playlist.match(/^(\/api\/hls-resource\?url=[^\s]+)$/m);
  assert.ok(segmentPath, "playlist segment URI is rewritten to the Worker");
  const segmentResponse = await worker.fetch(new Request(new URL(segmentPath[1], BASE), {
    headers: { Range: "bytes=0-9" }
  }), env);
  assert.equal(segmentResponse.status, 206);
  assert.equal(segmentResponse.headers.get("Content-Range"), "bytes 0-9/100");
  assert.equal((await segmentResponse.arrayBuffer()).byteLength, 10);
  const segmentRequest = calls.find(call => call.url.includes("/seg1.ts"));
  assert.ok(segmentRequest);
  assert.equal(segmentRequest.headers.get("Range"), "bytes=0-9");
  assert.match(segmentRequest.headers.get("User-Agent"), /Chrome/);
  assert.equal(segmentRequest.headers.get("Referer"), "https://soundcloud.com/");
  assert.equal(segmentRequest.headers.get("Origin"), "https://soundcloud.com");
});

test("stream diagnostics resolve progressive JSON to the CDN before probing audio", async () => {
  const worker = await loadWorker();
  const calls = installSoundCloud();
  const env = { ASSETS: fakeAssets(), CLIENT_ID_CACHE: fakeKV({ client_id: VALID_ID }) };
  const response = await worker.fetch(new Request(`${BASE}/api/stream-status/${TRACK_ID}?client_id=${VALID_ID}`), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.stage, "audio_stream");
  assert.equal(body.status, 206);
  assert.equal(body.content_type, "audio/mpeg");
  const resolver = calls.find(call => call.url.startsWith("https://api-v2.soundcloud.com/media/progressive"));
  assert.ok(resolver);
  assert.match(resolver.headers.get("Accept"), /application\/json/);
  assert.equal(resolver.headers.get("Range"), null);
  const cdnProbe = calls.find(call => call.url.startsWith("https://cf-media.sndcdn.com/audio.mp3"));
  assert.ok(cdnProbe);
  assert.equal(cdnProbe.headers.get("Range"), "bytes=0-0");
});
