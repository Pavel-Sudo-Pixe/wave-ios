import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import test from "node:test";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");

test("web player inline JavaScript parses", () => {
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes]) => !/\bsrc\s*=/i.test(attributes));

  assert.ok(inlineScripts.length > 0, "web/index.html should contain an inline player script");
  for (const [, , source] of inlineScripts) {
    new Script(source, { filename: "web/index.html inline script" });
  }
});

test("official SoundCloud player stays visible and touch-accessible", () => {
  assert.match(html, /id="scWidgetWrap" aria-label="Официальный плеер SoundCloud"/);
  assert.doesNotMatch(html, /clip-path:\s*inset\(50%\)/);
  assert.match(html, /#scWidgetWrap[\s\S]*?height:\s*166px/);
  assert.match(html, /#scWidget[\s\S]*?opacity:\s*1[\s\S]*?pointer-events:\s*auto/);
  assert.match(html, /iframe\.style\.opacity = '1'/);
  assert.match(html, /iframe\.style\.pointerEvents = 'auto'/);
  assert.match(html, /auto_play:\s*prewarming \? 'false' : 'true'/);
  assert.match(html, /showOfficialWidget\(track, token, 'app-player'\)/);
  assert.match(html, /if \(SC_WIDGET_ACTIVE\)[\s\S]*?SC_WIDGET\.play\(\)/);
  assert.match(html, /SC_WIDGET_FRAME === iframe/);
  assert.match(html, /SC_WIDGET_TOKEN === LOAD_TOKEN/);
  assert.doesNotMatch(html, /scWidgetLabel|scWidgetOpen/);
});

test("track skips reuse the existing SoundCloud iframe and request autoplay", () => {
  assert.match(html, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(\), \(\) =>/);
  assert.match(html, /SC_WIDGET_FRAME && SC_WIDGET/);
  assert.match(html, /function widgetOptionsForTrack\(\)[\s\S]*?auto_play:\s*true/);
  assert.match(html, /if \(!isCurrent\(\) \|\| SC_WIDGET_LOADING\) return/);
  assert.match(html, /SC_WIDGET_FRAME = iframe/);
  assert.doesNotMatch(html, /previousFrame\.remove\(\)/);
});

test("wave playback starts before fetching recommendations", () => {
  const buildStart = html.indexOf("async function buildWave()");
  const buildEnd = html.indexOf("async function checkLoginAfterReload()", buildStart);
  const build = html.slice(buildStart, buildEnd);
  assert.ok(buildStart >= 0 && buildEnd > buildStart);
  assert.ok(
    build.indexOf("playCurrent();") < build.indexOf("Promise.all(seeds.map"),
    "the first playable track must start before related-track lookups"
  );
  assert.match(build, /setTimeout\(\(\) => resolve\(\[\]\), 8000\)/);
});

test("last queue and official player are warmed before the first Play tap", () => {
  assert.match(html, /store\.get\('waveQueue', \[\]\)/);
  assert.match(html, /store\.set\('waveQueue', QUEUE\)/);
  assert.match(html, /prewarmSoundCloudPlayer\(QUEUE\[0\]\)/);
  assert.match(html, /function prepareWaveCache\(\)[\s\S]*?getLikedTracksFast\(\)/);
  assert.match(html, /if \(CFG\.token \|\| CFG\.user\)[\s\S]*?prepareWaveCache\(\)/);
  assert.match(html, /auto_play: prewarming \? 'false' : 'true'/);
  assert.match(html, /SC_WIDGET_LOADED_TRACK_ID === trackId/);
});

test("likes are prefetched and the startup request is bounded", () => {
  assert.ok(html.includes("function getLikedTracksFast()"));
  assert.ok(html.includes("function prepareWaveCache()"));
  assert.ok(html.includes("prepareWaveCache().catch"));
  assert.match(html, /track_likes.*limit: 30/);
});

test("SoundCloud API is attached to the iframe URL before the iframe finishes loading", () => {
  const start = html.indexOf("function showOfficialWidget(");
  const end = html.indexOf("function showStreamFailure(", start);
  const body = html.slice(start, end);
  assert.ok(body.indexOf("ensureSoundCloudWidgetApi().then") < body.indexOf("iframe.src ="));
  assert.ok(body.indexOf("iframe.src =") < body.indexOf("const widget = SC.Widget(iframe)"));
  assert.match(body, /bindSoundCloudWidget\(widget, iframe\)/);
});

test("the first Play gesture requests auto_play on the prewarmed widget", () => {
  const primeStart = html.indexOf("function primeAudio()");
  const primeEnd = html.indexOf("function playCurrent()", primeStart);
  const prime = html.slice(primeStart, primeEnd);
  assert.match(prime, /loadTrackInSoundCloudWidget\(selectedTrack, LOAD_TOKEN, true\)/);
  assert.doesNotMatch(prime, /clearOfficialWidget\(\)/);
  const buildStart = html.indexOf("async function buildWave()");
  const buildEnd = html.indexOf("async function checkLoginAfterReload()", buildStart);
  const build = html.slice(buildStart, buildEnd);
  assert.match(build, /let playbackStarted = !!\([\s\S]*?SC_WIDGET_LOADING \|\| PLAYING/);
});

test("widget starts playback only after load callback for a new track", () => {
  const start = html.indexOf("function loadTrackInSoundCloudWidget(");
  const end = html.indexOf("function bindSoundCloudWidget(", start);
  const body = html.slice(start, end);
  const loadStart = body.indexOf("SC_WIDGET.load(");
  assert.ok(loadStart >= 0);
  assert.match(body.slice(loadStart), /, \(\) => \{[\s\S]*?SC_WIDGET\.play\(\)/);
  assert.match(body, /if \(!isLatestLoad\(\)\) return/);
  assert.match(body, /SC_WIDGET_LOADED_TRACK_ID = trackId/);
});

test("same prewarmed track is loaded with autoplay without recreating the iframe", () => {
  const start = html.indexOf("function showOfficialWidget(");
  const end = html.indexOf("function showStreamFailure(", start);
  const body = html.slice(start, end);
  assert.match(body, /const sameLoadedTrack = SC_WIDGET_READY/);
  assert.match(body, /if \(sameLoadedTrack\)[\s\S]*?loadTrackInSoundCloudWidget\(track, token, true\)/);
  assert.ok(body.indexOf("iframe.src =") < body.indexOf("const widget = SC.Widget(iframe)"));
  assert.match(body, /bindSoundCloudWidget\(widget, iframe\)/);
});

test("prewarm click forces SoundCloud auto_play inside the existing iframe", () => {
  const start = html.indexOf("function showOfficialWidget(");
  const end = html.indexOf("function showStreamFailure(", start);
  const body = html.slice(start, end);
  assert.match(body, /if \(sameLoadedTrack\)[\s\S]*?loadTrackInSoundCloudWidget\(track, token, true\)/);
  assert.match(html, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(\), \(\) =>/);
  assert.match(html, /SC_WIDGET_INITIAL_AUTOPLAY = !prewarming/);
});

test("wave button sends autoplay load on a ready prewarmed widget", () => {
  const start = html.indexOf("function primeAudio()");
  const end = html.indexOf("function playCurrent()", start);
  const body = html.slice(start, end);
  assert.match(body, /loadTrackInSoundCloudWidget\(selectedTrack, LOAD_TOKEN, true\)/);
  assert.match(html, /let playbackStarted = !!\([\s\S]*?SC_WIDGET_LOADING \|\| PLAYING/);
});
