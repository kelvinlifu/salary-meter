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
  const caches = { keys: async () => ["salary-meter-v22", "salary-meter-v23", "salary-meter-v24", "currency-converter-v6", "file-converter-v3", "file-converter-ffmpeg-core-0.12.10"], delete: async (k) => { deleted.push(k); return true; } };
  const self = { addEventListener: (t, f) => { handlers[t] = f; }, clients: { claim: () => {} } };
  vm.runInNewContext(src, { self, caches, location: { origin: ORIGIN }, URL, Promise, setTimeout });
  let wait;
  handlers.activate({ waitUntil: (p) => { wait = p; } });
  await wait;
  const keep = vm.runInNewContext(src + ";CACHE", { self: { addEventListener() {} } });
  assert.deepEqual(deleted.sort(), ["salary-meter-v22", "salary-meter-v23", "salary-meter-v24"].filter((k) => k !== keep));
});
