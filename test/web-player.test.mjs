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

test("SoundCloud Widget is a hidden full-size off-screen iframe like the Android APK", () => {
  assert.match(html, /id="scWidgetWrap" hidden aria-hidden="true"/);
  const playerStart = html.indexOf('<div id="player" hidden>');
  const playerEnd = html.indexOf('<!-- Keep the prewarmed player', playerStart);
  const widgetPosition = html.indexOf('<div id="scWidgetWrap"', playerStart);
  assert.ok(playerStart >= 0 && playerEnd > playerStart && widgetPosition > playerEnd,
    "the prewarmed iframe must be outside the initially hidden player panel");
  assert.match(html, /left:\s*-9999px/);
  assert.match(html, /width:\s*300px/);
  assert.match(html, /height:\s*120px/);
  assert.match(html, /iframe\.allow = 'autoplay; encrypted-media; picture-in-picture'/);
  assert.match(html, /iframe\.style\.width = '300px'/);
  assert.match(html, /iframe\.style\.height = '120px'/);
  assert.match(html, /auto_play: prewarming \? 'false' : 'true'/);
  assert.doesNotMatch(html, /clip-path:\s*inset\(50%\)/);
});

test("startup loads likes and prewarms the first track before the Play tap", () => {
  const prepare = sourceBetween("async function prepareWaveCache()", "async function scRelated(");
  assert.match(prepare, /await getLikedTracksFast\(\)/);
  assert.match(prepare, /const warmTrack = QUEUE\[IDX >= 0 \? IDX : 0\]/);
  assert.match(prepare, /prewarmSoundCloudPlayer\(warmTrack\)/);
  assert.doesNotMatch(prepare, /preflightQueuePlayback|preflightTrackPlayback|stream-status/);

  const init = sourceBetween("async function init()", "init();");
  assert.match(init, /prepareWaveCache\(\)\.catch/);
});

test("normal playback always goes through the persistent SoundCloud Widget", () => {
  const play = sourceBetween("function playCurrent()", "function nextTrack()");
  assert.match(play, /showOfficialWidget\(track, token, 'app-player'\)/);
  assert.doesNotMatch(play, /streamURLForTrack|startHlsFallback|playAudioElement\('progressive'/);
  assert.match(play, /SC_WIDGET_RETRY_COUNT = 0/);
});

test("a prewarmed track starts synchronously from the Play gesture", () => {
  const widget = sourceBetween("function showOfficialWidget(", "function showStreamFailure(");
  const cachedStart = sourceBetween.call(null, "if (sameLoadedTrack) {", "} else {");
  assert.match(widget, /startSoundCloudWidgetWatchdog\(track, token\)/);
  assert.match(cachedStart, /SC_WIDGET_LOADING = false/);
  assert.match(cachedStart, /playSoundCloudWidget\('prewarmed-user-gesture'\)/);
  assert.ok(cachedStart.indexOf("playSoundCloudWidget('prewarmed-user-gesture')") <
    cachedStart.indexOf("loadTrackInSoundCloudWidget(track, token, true)"),
    "the first attempt must call play() synchronously; reloading is only a catch fallback");
});

test("Widget.load uses the Android APK callback-in-options calling convention", () => {
  const options = sourceBetween("function widgetOptionsForTrack(", "function startSoundCloudWidgetWatchdog(");
  assert.match(options, /auto_play: true/);
  assert.match(options, /options\.callback = callback/);

  const load = sourceBetween("function loadTrackInSoundCloudWidget(", "function bindSoundCloudWidget(");
  assert.match(load, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(/);
  assert.match(load, /playSoundCloudWidget\('already-loaded'\)/);
  assert.match(load, /isLatestLoad\(\)/);
});

test("Widget playback timeout reports API, iframe, READY, load callback and PLAY diagnostics", () => {
  const diagnostic = sourceBetween("function soundCloudWidgetDiagnostic()", "function setWidgetPlaybackState(");
  assert.match(diagnostic, /API=/);
  assert.match(diagnostic, /iframe=/);
  assert.match(diagnostic, /READY=/);
  assert.match(diagnostic, /callback=/);
  assert.match(diagnostic, /playCmd=/);
  assert.match(diagnostic, /PLAY=/);

  const watchdog = sourceBetween("function startSoundCloudWidgetWatchdog(", "function loadTrackInSoundCloudWidget(");
  assert.match(watchdog, /soundCloudWidgetDiagnostic\(\)/);
  assert.match(watchdog, /Трек не запустился\. ' \+ diagnostic/);
  assert.match(watchdog, /Widget playback watchdog expired/);

  const binder = sourceBetween("function bindSoundCloudWidget(", "function showOfficialWidget(");
  assert.match(binder, /SC_WIDGET_DIAG\.ready = true/);
  assert.match(binder, /SC_WIDGET_DIAG\.playEvent = true/);
  assert.match(binder, /SC_WIDGET_DIAG\.widgetError =/);
});

test("Widget playback has a retry watchdog and advances after the failed retry", () => {
  const watchdog = sourceBetween("function startSoundCloudWidgetWatchdog(", "function loadTrackInSoundCloudWidget(");
  assert.match(watchdog, /setTimeout/);
  assert.match(watchdog, /12000/);
  assert.match(watchdog, /SC_WIDGET_RETRY_COUNT < 1/);
  assert.match(watchdog, /loadTrackInSoundCloudWidget\(track, token, true\)/);
  assert.match(watchdog, /if \(IDX \+ 1 < QUEUE\.length\) nextTrack\(\)/);

  const binder = sourceBetween("function bindSoundCloudWidget(", "function showOfficialWidget(");
  assert.match(binder, /events\.PLAY/);
  assert.match(binder, /clearTimeout\(SC_WIDGET_WATCHDOG\)/);
  assert.match(binder, /events\.FINISH[\s\S]*?nextTrack\(\)/);
  assert.match(binder, /events\.ERROR[\s\S]*?SC_WIDGET_RETRY_COUNT/);
});

test("Play starts a cached track from the tap and queue navigation immediately reloads the Widget", () => {
  const prime = sourceBetween("function primeAudio()", "function playCurrent()");
  assert.match(prime, /if \(!QUEUE\.length\) return/);
  assert.match(prime, /playCurrent\(\)/);
  assert.doesNotMatch(prime, /primeSilentAudioElementForGesture/);

  const schedule = sourceBetween("function schedulePlay()", "function playAudioElement(");
  assert.match(schedule, /playCurrent\(\)/);
  assert.doesNotMatch(schedule, /setTimeout/);

  const events = sourceBetween("function bindEvents()", "async function init()");
  assert.match(events, /#orb'\)\.onclick = \(\) => \{ if \(!BUSY\) \{ primeAudio\(\); buildWave\(\); \} \}/);
});

test("Widget events drive play state, time, seek, volume and lyrics position", () => {
  const binder = sourceBetween("function bindSoundCloudWidget(", "function showOfficialWidget(");
  assert.match(binder, /setWidgetPlaybackState\(true\)/);
  assert.match(binder, /SC_WIDGET_POSITION = Math\.max/);
  assert.match(binder, /events\.PLAY_PROGRESS/);

  const controls = sourceBetween("function bindEvents()", "async function init()");
  assert.match(controls, /SC_WIDGET\.pause\(\)/);
  assert.match(controls, /playSoundCloudWidget\('widget-resume'\)/);
  assert.match(controls, /SC_WIDGET\.seekTo/);
  assert.match(controls, /SC_WIDGET\.setVolume/);
});

test("Media Session commands route playback to the Widget, not a direct audio stream", () => {
  const media = sourceBetween("window.__mediaCommand = (cmd)", "function applyPrefs()");
  assert.match(media, /loadTrackInSoundCloudWidget|playCurrent\(\)/);
  assert.match(media, /SC_WIDGET\.pause\(\)/);
  assert.doesNotMatch(media, /AUDIO_EL\.play\(\)/);
});

test("wave generation starts the first track before requesting recommendations", () => {
  const build = sourceBetween("async function buildWave()", "async function checkLoginAfterReload()");
  assert.ok(build.indexOf("playCurrent();") < build.indexOf("Promise.all(seeds.map"));
  assert.match(build, /waitForActualPlayback\(LOAD_TOKEN, 12000\)/);
  assert.match(build, /const playbackStarted = PLAYING \|\| await playbackCheck \|\| PLAYING/);
  assert.match(build, /Плейлист собран, но звук не запустился автоматически\. Нажми Play\./);
  assert.doesNotMatch(build, /preflightQueuePlayback/);
});

test("service worker cache version is bumped for the new widget playback architecture", () => {
  assert.match(serviceWorker, /scwave-shell-v33/);
});
