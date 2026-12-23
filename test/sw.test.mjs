// Runs sw.js's fetch handler in node with stubbed caches and fetch (no browser: the page tests block service workers).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sw.js"), "utf8");
const ORIGIN = "https://kelvinlifu.github.io";

/** Answers one GET for `url` with the network giving `netRes` and the cache holding `cached` (by URL). */
async function respond(url, netRes, cached) {
  const handlers = {};
  const match = async (req) => cached[typeof req === "string" ? new URL(req, ORIGIN + "/salary-meter/").href : req.url];
  const caches = { match, open: async () => ({ put: async () => {} }), keys: async () => [], delete: async () => true };
  const self = { addEventListener: (t, f) => { handlers[t] = f; } };
  vm.runInNewContext(src, { self, caches, location: { origin: ORIGIN }, URL, Promise, setTimeout, fetch: async () => netRes });
  let answer;
  handlers.fetch({ request: { method: "GET", url }, respondWith: (p) => { answer = p; }, waitUntil: () => {} });
  return answer;
}
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, body, clone() { return this; } });

test("a 2xx from the network is served", async () => {
  const url = ORIGIN + "/salary-meter/index.html";
  assert.equal((await respond(url, res(200, "fresh"), { [url]: res(200, "old") })).body, "fresh");
});

test("a 404, 500 or a captive portal's 511 serves the cached app instead", async () => {
  const url = ORIGIN + "/salary-meter/index.html";
  for (const status of [404, 500, 511]) {
    assert.equal((await respond(url, res(status, "error"), { [url]: res(200, "cached app") })).body, "cached app");
  }
});

test("an error with nothing cached is still shown", async () => {
  const url = ORIGIN + "/salary-meter/missing.png";
  assert.equal((await respond(url, res(404, "not found"), {})).status, 404);
});

test("activate removes only this app's old caches (the other kelvinlifu.github.io apps share the origin's caches)", async () => {
  const handlers = {}, deleted = [];
  const none = { keys: async () => [], match: async () => undefined, put: async () => {} };
  const caches = { keys: async () => ["salary-meter-v22", "salary-meter-v23", "salary-meter-v24", "currency-converter-v6", "file-converter-v3", "file-converter-ffmpeg-core-0.12.10"],
    open: async () => none, delete: async (k) => { deleted.push(k); return true; } };
  const self = { addEventListener: (t, f) => { handlers[t] = f; }, clients: { claim: () => {} } };
  vm.runInNewContext(src, { self, caches, location: { origin: ORIGIN }, URL, Promise, setTimeout });
  let wait;
  handlers.activate({ waitUntil: (p) => { wait = p; } });
  await wait;
  const keep = vm.runInNewContext(src + ";CACHE", { self: { addEventListener() {} } });
  assert.deepEqual(deleted.sort(), ["salary-meter-v22", "salary-meter-v23", "salary-meter-v24"].filter((k) => k !== keep));
});

test("activate carries the fonts over from the old cache, so the numbers keep their font offline after an update", async () => {
  const css = "https://fonts.googleapis.com/css2?family=Oswald", woff = "https://fonts.gstatic.com/s/oswald/v53/a.woff2", app = ORIGIN + "/salary-meter/index.html";
  const stores = { "salary-meter-v1": new Map([[css, "css"], [woff, "font"], [app, "old app"]]), "currency-converter-v6": new Map([[ORIGIN + "/currency-converter/index.html", "x"]]) };
  const url = (r) => (typeof r === "string" ? r : r.url);
  const open = async (k) => {
    const m = (stores[k] ??= new Map());
    return { keys: async () => [...m.keys()].map((u) => ({ url: u })), match: async (r) => m.get(url(r)), put: async (r, res) => { m.set(url(r), res); } };
  };
  const handlers = {};
  vm.runInNewContext(src, { self: { addEventListener: (t, f) => { handlers[t] = f; }, clients: { claim: () => {} } },
    caches: { open, keys: async () => Object.keys(stores), delete: async (k) => delete stores[k] }, location: { origin: ORIGIN }, URL, Promise, setTimeout });
  let wait;
  handlers.activate({ waitUntil: (p) => { wait = p; } });
  await wait;
  const CACHE = vm.runInNewContext(src + ";CACHE", { self: { addEventListener() {} } });
  assert.deepEqual(Object.keys(stores).sort(), ["currency-converter-v6", CACHE].sort());
  assert.equal(stores[CACHE].get(css), "css");
  assert.equal(stores[CACHE].get(woff), "font");
  assert.equal(stores[CACHE].has(app), false);   // the app itself comes fresh from install, not from the old cache
});

test("the offline shell holds every icon the manifest names (the maskable one too)", () => {
  const shell = vm.runInNewContext(src + ";SHELL", { self: { addEventListener() {} } });
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "manifest.webmanifest"), "utf8"));
  for (const icon of manifest.icons) assert.ok(shell.includes(icon.src), icon.src);
});
