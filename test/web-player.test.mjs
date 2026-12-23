import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import test from "node:test";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const serviceWorker = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");

function sourceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `missing source range: ${startMarker}`);
  return html.slice(start, end);
}

test("web player inline JavaScript parses", () => {
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes]) => !/\bsrc\s*=/i.test(attributes));

  assert.ok(inlineScripts.length > 0, "web/index.html should contain an inline player script");
  for (const [, , source] of inlineScripts) {
    new Script(source, { filename: "web/index.html inline player script" });
  }
});

test("normal playback uses the direct HTMLAudioElement stream", () => {
  const body = sourceBetween("function playCurrent()", "function nextTrack()");
  assert.match(body, /streamURLForTrack\(track\)/);
  assert.match(body, /AUDIO_EL\.src = source/);
  assert.match(body, /playAudioElement\('progressive'/);
  assert.match(body, /AUDIO_EL\.dataset\.streamMode = 'progressive'/);
  assert.doesNotMatch(body, /showOfficialWidget\(track, token, 'app-player'\)/);
});

test("the SoundCloud iframe is invisible and reserved for protected or failed transports", () => {
  assert.match(html, /id="scWidgetWrap" hidden aria-hidden="true"/);
  assert.match(html, /clip-path:\s*inset\(50%\)/);
  assert.match(html, /#scWidgetWrap[\s\S]*?opacity:\s*0[\s\S]*?pointer-events:\s*none/);
  assert.match(html, /iframe\.style\.width = '1px'/);
  assert.match(html, /iframe\.style\.height = '1px'/);
  assert.match(html, /iframe\.style\.opacity = '0'/);
  assert.match(html, /iframe\.style\.pointerEvents = 'none'/);
  assert.match(html, /showOfficialWidget\(track, diagnosisToken, 'drm-protected'\)/);
  assert.match(sourceBetween("async function startHlsFallback(", "function streamURLForTrack("),
    /showOfficialWidget\(track, token,[\s\S]*?hls-unavailable/);
  assert.doesNotMatch(html, /<link[^>]+w\.soundcloud\.com\/player\/api\.js/);

  const init = sourceBetween("async function init()", "init();");
  assert.doesNotMatch(init, /ensureSoundCloudWidgetApi\(\)/);
  assert.doesNotMatch(init, /prewarmSoundCloudPlayer\(/);
});

test("track capabilities are preflighted and cached before the user taps Play", () => {
  assert.match(html, /const STREAM_PREFLIGHTS = new Map\(\)/);
  assert.match(html, /function classifyStreamPlayback\(info\)/);
  const preflight = sourceBetween("function preflightTrackPlayback(", "async function preflightQueuePlayback(");
  assert.match(preflight, /const statusURL = '\/api\/stream-status\/'/);
  assert.match(preflight, /fetch\(statusURL/);
  assert.match(preflight, /requiresOfficialFallback[\s\S]*?prewarmSoundCloudPlayer\(track\)/);
  assert.match(html, /function preflightQueuePlayback\(tracks\)/);
  assert.match(html, /preflightQueuePlayback\(QUEUE\)/);
  const prepare = sourceBetween("async function prepareWaveCache()", "async function scRelated(");
  assert.ok(prepare.indexOf("preflightQueuePlayback(QUEUE)") < prepare.indexOf("return results"));
  assert.match(prepare, /info\.kind === 'hls' && !hasProgressive/);
});

test("stream preflight is limited to a rolling three-track window", () => {
  const preflight = sourceBetween("async function preflightQueuePlayback(", "function isIOSNativeHlsHost(");
  assert.match(preflight, /slice\(prefixLength, prefixLength \+ 3\)/);
  const next = sourceBetween("function nextTrack()", "function prevTrack()");
  assert.match(next, /schedulePlay\(\);[\s\S]*?preflightQueuePlayback\(QUEUE\)/);
});

test("cached queue Play starts the real track synchronously from the tap", () => {
  const prime = sourceBetween("function primeAudio()", "function playCurrent()");
  assert.match(prime, /if \(QUEUE\.length\)[\s\S]*?playCurrent\(\)/);
  assert.match(prime, /preflight\.kind === 'hls'[\s\S]*?primeSilentAudioElementForGesture\(\)/);
  const build = sourceBetween("async function buildWave()", "async function checkLoginAfterReload()");
  assert.match(build, /let playbackRequested = !!\([\s\S]*?AUDIO_EL\.dataset\.streamMode/);
  assert.match(build, /waitForActualPlayback\(LOAD_TOKEN, 12000\)/);
  assert.match(build, /const playbackStarted = PLAYING \|\| await playbackCheck \|\| PLAYING/);
  assert.match(build, /Плейлист собран, но звук не запустился автоматически\. Нажми Play\./);
  assert.ok(build.indexOf("playCurrent();") < build.indexOf("Promise.all(seeds.map"));
});

test("wave status waits for real audio or widget playback instead of assuming a play request succeeded", () => {
  const wait = sourceBetween("function waitForActualPlayback(", "function primeAudio()");
  assert.match(wait, /else if \(PLAYING\) finish\(true\)/);
  assert.match(wait, /setInterval\(check, 100\)/);

  const build = sourceBetween("async function buildWave()", "async function checkLoginAfterReload()");
  assert.match(build, /const playbackStarted = PLAYING \|\| await playbackCheck \|\| PLAYING/);
  assert.match(build, /showPlayer\(\);[\s\S]*?Нажми Play/);
  assert.doesNotMatch(build, /playbackStarted = true/);
});

test("navigation always refreshes the latest shell before falling back to cache", () => {
  assert.match(serviceWorker, /const CACHE_NAME = "scwave-shell-v31"/);
  assert.match(serviceWorker, /if \(request\.mode === "navigate"\)[\s\S]*?refreshRequest\(freshRequest, cache, "\.\/index\.html"\)[\s\S]*?cache\.match\("\.\/index\.html"\)/);
  assert.match(serviceWorker, /cache: "reload"/);
});

test("stream URLs work while browser-side client_id is still loading", () => {
  const progressive = sourceBetween("function streamURLForTrack(", "function schedulePlay()");
  assert.match(progressive, /const path = '\/api\/stream\/'/);
  assert.match(progressive, /return CFG\.client_id \? path \+/);
  assert.doesNotMatch(progressive, /if \(!CFG\.client_id\)/);

  const hlsUrl = sourceBetween("function hlsURLForTrack(", "function classifyStreamPlayback(");
  assert.match(hlsUrl, /return CFG\.client_id \? path \+/);

  const preflight = sourceBetween("function preflightTrackPlayback(", "async function preflightQueuePlayback(");
  assert.doesNotMatch(preflight, /!CFG\.client_id/);
  assert.match(preflight, /const statusURL = '\/api\/stream-status\/'/);
});

test("HLS fallback chooses native iOS playback or Hls.js and guards stale tracks", () => {
  const hls = sourceBetween("async function startHlsFallback(", "function streamURLForTrack(");
  assert.match(hls, /isIOSNativeHlsHost\(\)/);
  assert.match(hls, /ensureHlsLibrary\(\)/);
  assert.match(hls, /hls\.attachMedia\(AUDIO_EL\)/);
  assert.match(hls, /hls\.loadSource\(source\)/);
  assert.match(hls, /token !== LOAD_TOKEN/);
  assert.match(hls, /if \(!hlsOnly\)[\s\S]*?playCurrent\(\)/);
  assert.match(hls, /if \(hlsOnly \|\| status >= 500\)[\s\S]*?showOfficialWidget/);
  assert.match(hls, /showOfficialWidget\(track, token, 'drm-protected'\)/);
});

test("resume reuses a valid source and does not mask failed stream diagnosis", () => {
  const play = sourceBetween("function playCurrent()", "function nextTrack()");
  assert.match(play, /alreadyHasCurrentSource[\s\S]*?!AUDIO_EL\.error/);
  assert.match(play, /if \(SC_WIDGET_ACTIVE && PLAYING && SC_WIDGET_TRACK_ID === trackId\) return/);
  assert.match(play, /AUDIO_EL\.dataset\.streamMode !== 'failed'/);
  const audioEvents = sourceBetween("function bindAudioEvents()", "function hlsURLForTrack(");
  assert.match(audioEvents, /AUDIO_EL\.dataset\.streamMode = 'failed'[\s\S]*?showStreamFailure\(track, code\)/);
});

test("HLS play requests unlock the same audio element inside the tap", () => {
  const play = sourceBetween("function playCurrent()", "function nextTrack()");
  assert.match(play, /upcomingPreflight\.kind === 'hls'[\s\S]*?primeSilentAudioElementForGesture\(\)/);
  assert.match(html, /function primeSilentAudioElementForGesture\(\)[\s\S]*?AUDIO_EL\.play\(\)/);
});

test("HLS-only tracks fall back to the official player after a failed HLS attempt", () => {
  const play = sourceBetween("function playCurrent()", "function nextTrack()");
  assert.match(play, /preflight\.kind === 'hls'/);
  assert.match(play, /HLS_FAILED_IDS\.has\(trackId\)[\s\S]*?showOfficialWidget/);
  const diagnose = sourceBetween("function showStreamFailure(track, code)", "async function startHlsFallback(");
  assert.match(diagnose, /hasClearHls && !hasProgressive && HLS_FAILED_IDS[\s\S]*?showOfficialWidget/);
});

test("the hidden official player API is reused only for fallback playback", () => {
  const show = sourceBetween("function showOfficialWidget(", "function showStreamFailure(");
  assert.match(show, /SC_WIDGET_FRAME && SC_WIDGET/);
  assert.match(show, /ensureSoundCloudWidgetApi\(\)\.then/);
  assert.match(show, /bindSoundCloudWidget\(widget, iframe\)/);
  assert.match(html, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(\), \(\) =>/);
  assert.match(html, /function widgetOptionsForTrack\(\)[\s\S]*?auto_play:\s*true/);
});

test("SoundCloud API callbacks reject stale widget loads and reuse the iframe", () => {
  const loader = sourceBetween("function loadTrackInSoundCloudWidget(", "function bindSoundCloudWidget(");
  assert.match(loader, /if \(!isLatestLoad\(\)\) return/);
  assert.match(loader, /SC_WIDGET_LOADED_TRACK_ID = trackId/);
  assert.match(loader, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(\), \(\) =>/);
  const binder = sourceBetween("function bindSoundCloudWidget(", "function showOfficialWidget(");
  assert.match(binder, /SC_WIDGET_FRAME === iframe/);
  assert.match(binder, /SC_WIDGET_TOKEN === LOAD_TOKEN/);
  assert.match(binder, /events\.READY/);
});

test("recommendation requests do not block the first track", () => {
  const build = sourceBetween("async function buildWave()", "async function checkLoginAfterReload()");
  assert.ok(build.indexOf("playCurrent();") < build.indexOf("Promise.all(seeds.map"));
  assert.match(build, /setTimeout\(\(\) => resolve\(\[\]\), 8000\)/);
});

test("likes are prefetched and the startup request is bounded", () => {
  assert.ok(html.includes("function getLikedTracksFast()"));
  assert.ok(html.includes("function prepareWaveCache()"));
  assert.ok(html.includes("prepareWaveCache().catch"));
  assert.match(html, /track_likes.*limit: 30/);
});

test("Play and pause use one direct-audio handler with an explicit widget fallback branch", () => {
  const start = html.indexOf("$('#bPlay').onclick = () => {");
  const end = html.indexOf("$('#bNext').onclick = nextTrack;", start);
  assert.ok(start >= 0 && end > start);
  const handler = html.slice(start, end);
  assert.equal((handler.match(/if \(SC_WIDGET_ACTIVE\)/g) || []).length, 1);
  assert.match(handler, /AUDIO_EL\.pause\(\)/);
  assert.match(handler, /playCurrent\(\)/);
});
