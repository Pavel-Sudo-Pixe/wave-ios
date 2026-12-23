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

test("SoundCloud widget stays hidden but is used as the playback engine", () => {
  assert.match(html, /id="scWidgetWrap" hidden aria-hidden="true"/);
  assert.match(html, /clip-path:\s*inset\(50%\)/);
  assert.match(html, /auto_play:\s*'true'/);
  assert.match(html, /showOfficialWidget\(track, token, 'app-player'\)/);
  assert.match(html, /if \(SC_WIDGET_ACTIVE\)[\s\S]*?SC_WIDGET\.play\(\)/);
  assert.match(html, /SC_WIDGET_FRAME === iframe/);
  assert.match(html, /SC_WIDGET_TOKEN === LOAD_TOKEN/);
  assert.doesNotMatch(html, /scWidgetLabel|scWidgetOpen/);
});

test("track skips reuse the existing SoundCloud iframe and request autoplay", () => {
  assert.match(html, /SC_WIDGET\.load\(trackUrl, widgetOptionsForTrack\(\)\)/);
  assert.match(html, /SC_WIDGET_FRAME && SC_WIDGET/);
  assert.match(html, /function widgetOptionsForTrack\(\)[\s\S]*?auto_play:\s*true/);
  assert.match(html, /if \(!isCurrent\(\) \|\| SC_WIDGET_LOADING\) return/);
  assert.match(html, /SC_WIDGET_FRAME = iframe/);
  assert.match(html, /SC_WIDGET_FRAME = null/);
  assert.doesNotMatch(html, /previousFrame\.remove\(\)/);
});
