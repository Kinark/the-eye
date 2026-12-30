// bun test/web-e2e.mjs — a website through the real session: eye_drive {url} opens test/fixtures/page.html (served over
// http like a dev server) in the eye's own browser, the real hand presses things found IN THE PAGE (el:"…" tap), types
// into a field, and the reply must carry what the page did and said: the CSS transition as declared and as it ran, the
// script that blocked the main thread by name, the console error and the exception, the typed value.
// TAKES THE REAL INPUT LOCK for a few seconds (countdown, orange overlay; Esc ×6 releases).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const server = createServer((req, res) => {
  if (req.url !== "/") { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": "text/html" }); res.end(readFileSync(join(ROOT, "test", "fixtures", "page.html")));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const client = new Client({ name: "web-e2e", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src", "index.ts")] }));
const call = async (name, args) => {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  const t = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  console.log(`\n=== ${name} ${JSON.stringify(args)}${r.isError ? "  [ERROR]" : ""} (${Date.now() - t0}ms)\n${t}`);
  return { t, err: !!r.isError };
};
let failed = 0;
const want = (what, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

try {
  const a = await call("eye_drive", { url, viewport: { w: 900, h: 600 }, label: "web-e2e",
    wing: 'el:"Move the box" tap settle el:"Block" tap anyway settle el:"Break" tap anyway rest 200',
    steps: [{ op: "type", text: "Ada", on: "Your name" }, { op: "assert", js: "document.getElementById('name').value === 'Ada'" },
      { op: "wait_until", js: "document.getElementById('box').classList.contains('moved')", timeout_ms: 500 }],
    end: true });
  want("the session opened on the page and ran", !a.err && /SESSION ENDED/.test(a.t));
  want("the real hand pressed the button found in the page", /button #move "Move the box"/.test(a.t));
  want("the box moving is the answer, a button only taking the focus is not", /● tap StaticText "Move the box" [^\n]*→ answered/.test(a.t) && /"Block"[^\n]*\(anyway\)/.test(a.t));
  want("the typed value is there (assert js held)", !/not satisfied/.test(a.t) && /typed 3 characters into #name/.test(a.t));
  // The session ends in a menu: what is inside the page is one find and one open away, as an agent would read it.
  want("the session ends in a menu", /MENU \(/.test(a.t) && /^run: /m.test(a.t));
  const id = (await call("eye_report", { find: "from inside the page" })).t.match(/^ +(X\d+) +from inside the page/m)?.[1];
  const page = id ? (await call("eye_report", { open: id })).t : "";
  want("the page probe's report is in the menu", /from inside the page \(the page probe\)/.test(page));
  want("…the CSS transition as declared", /CSS transition on transform[\s\S]*0\.3s ease-out/.test(page));
  want("…and it ran as declared", /✓ it ran as declared/.test(page));
  const blocked = (await call("eye_report", { find: "what blocked" })).t;
  want("the block is named: blockMainThread, for its own 200ms", /blockMainThread 127\.0\.0\.1:\d+:25 — ~2\d\dms of main-thread blocking/.test(blocked));
  const s1 = blocked.match(/^ +(S\d+) +main thread blocked/m)?.[1];
  const stall = s1 ? (await call("eye_report", { open: s1 })).t : "";
  want("…and opening the stall shows the press that caused it", /blockMainThread 127\.0\.0\.1:\d+:25 ran 2\d\dms/.test(stall) && /after +A\d+ +.*click "Block"/.test(stall));
  const errs = (await call("eye_report", { find: "errors" })).t;
  want("the viewer saw the freeze and why", /why:|main thread was blocked/.test(a.t));
  want("the page said the error and the exception, as noticed defects", /N\d+ +✗ the page said console\.error: fixture went wrong/.test(errs) && /N\d+ +✗ the page said uncaught Error: fixture exploded/.test(errs));
} catch (e) {
  want(`no exception: ${e.stack}`, false);
} finally {
  await call("eye_drive", { url, quit: true }).catch(() => {});
  await client.close();
  server.close();
}
console.log(failed ? `${failed} FAILED` : "all ok");
process.exit(failed ? 1 : 0);
