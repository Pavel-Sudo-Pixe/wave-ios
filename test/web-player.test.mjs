import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import test from "node:test";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");

test("web player inline JavaScript parses", () => {
  const inlineScripts = [...html.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi)]
    .filter(([, attributes]) => !/\\bsrc\\s*=/i.test(attributes));

  assert.ok(inlineScripts.length > 0, "web/index.html should contain an inline player script");
  for (const [, , source] of inlineScripts) {
    new Script(source, { filename: "web/index.html inline script" });
  }
});

test("web player does not embed the SoundCloud widget", () => {
  assert.doesNotMatch(html, /SC_WIDGET|scWidget|w\\.soundcloud\\.com\\/player/i);
});
