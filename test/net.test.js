import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { checkUrl, classifyAddress, guardedLookup, LocalOnlyError, requestJson, verifyUrl } from "../src/net.js";

test("addresses are sorted into this machine, local network and remote", () => {
  assert.equal(classifyAddress("127.0.0.1"), "loopback");
  assert.equal(classifyAddress("127.10.0.5"), "loopback");
  assert.equal(classifyAddress("::1"), "loopback");
  assert.equal(classifyAddress("[::1]"), "loopback");
  assert.equal(classifyAddress("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyAddress("192.168.1.20"), "lan");
  assert.equal(classifyAddress("10.0.0.7"), "lan");
  assert.equal(classifyAddress("172.20.1.1"), "lan");
  assert.equal(classifyAddress("fe80::1%eth0"), "lan");
  assert.equal(classifyAddress("fd00::5"), "lan");
  assert.equal(classifyAddress("172.32.0.1"), "remote");
  assert.equal(classifyAddress("8.8.8.8"), "remote");
  assert.equal(classifyAddress("::ffff:8.8.8.8"), "remote");
  assert.equal(classifyAddress("2001:db8::1"), "remote");
  assert.equal(classifyAddress("0.0.0.0"), "unspecified");
  // The URL parser writes mapped addresses in hex: [::ffff:0.0.0.0] becomes [::ffff:0:0].
  assert.equal(classifyAddress("::ffff:0:0"), "unspecified");
  assert.equal(classifyAddress("::ffff:7f00:1"), "loopback");
  assert.equal(classifyAddress("::ffff:c0a8:101"), "lan");
  assert.equal(classifyAddress("::ffff:808:808"), "remote");
  assert.throws(() => checkUrl("http://[::ffff:0.0.0.0]:11434"), /0\.0\.0\.0 or ::/);
  assert.throws(() => checkUrl("http://[::ffff:8.8.8.8]:11434"), /not on this machine/);
  assert.equal(checkUrl("http://[::ffff:127.0.0.1]:11434").kind, "loopback");
});

test("checkUrl: loopback is allowed, the rest needs an explicit flag", () => {
  assert.equal(checkUrl("http://127.0.0.1:11434").kind, "loopback");
  assert.equal(checkUrl("http://localhost:11434").kind, "loopback");
  assert.equal(checkUrl("http://[::1]:8080/v1").kind, "loopback");
  assert.throws(() => checkUrl("http://192.168.1.20:11434"), (e) => e instanceof LocalOnlyError && /--allow-lan/.test(e.message));
  assert.equal(checkUrl("http://192.168.1.20:11434", { allowLan: true }).kind, "lan");
  assert.equal(checkUrl("https://api.example.com/v1").kind, "name", "names are checked when connecting");
  assert.throws(() => checkUrl("http://203.0.113.9:11434", { allowLan: true }), (e) => e instanceof LocalOnlyError && /leave it/.test(e.message));
  assert.equal(checkUrl("http://203.0.113.9:11434", { allowRemote: true }).kind, "remote");
  assert.throws(() => checkUrl("http://0.0.0.0:11434"), /Use 127\.0\.0\.1/);
  assert.throws(() => checkUrl("ftp://127.0.0.1/"), TypeError);
  assert.throws(() => checkUrl("http://user:secret@127.0.0.1/"), /user name or password/);
  assert.throws(() => checkUrl("not a url"), TypeError);
});

test("host names are checked against every address they resolve to", async () => {
  const fakeDns = (table) => (host, options, cb) => cb(null, table[host] ?? []);
  const dns = fakeDns({
    "nas.local": [{ address: "192.168.1.5", family: 4 }],
    "evil.example": [{ address: "127.0.0.1", family: 4 }, { address: "93.184.216.34", family: 4 }],
    "me.example": [{ address: "127.0.0.1", family: 4 }],
  });
  const lookup = (policy, host) => new Promise((resolve, reject) => guardedLookup(policy, dns)(host, {}, (err, address) => (err ? reject(err) : resolve(address))));
  assert.equal(await lookup({}, "me.example"), "127.0.0.1");
  await assert.rejects(lookup({}, "nas.local"), LocalOnlyError);
  assert.equal(await lookup({ allowLan: true }, "nas.local"), "192.168.1.5");
  await assert.rejects(lookup({ allowLan: true }, "evil.example"), /93\.184\.216\.34/, "one remote address is enough to refuse");
  const all = await new Promise((resolve, reject) => guardedLookup({}, dns)("me.example", { all: true }, (e, list) => (e ? reject(e) : resolve(list))));
  assert.deepEqual(all, [{ address: "127.0.0.1", family: 4 }]);
  assert.equal((await verifyUrl("http://nas.local:11434", { allowLan: true }, dns)).kind, "lan");
  await assert.rejects(verifyUrl("http://evil.example", {}, dns), LocalOnlyError);
});

test("a refused URL is refused before any connection", async () => {
  await assert.rejects(requestJson("http://203.0.113.9:11434", "/api/chat", { body: {}, timeoutMs: 500 }), LocalOnlyError);
  await assert.rejects(requestJson("http://10.1.2.3:11434", "/api/chat", { body: {}, timeoutMs: 500 }), LocalOnlyError);
});

test("requests: redirects are not followed, errors are short and clear", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://203.0.113.9/steal" });
      return res.end();
    }
    if (req.url === "/fail") {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "model not loaded" } }));
    }
    if (req.url === "/text") return res.end("not json");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, auth: req.headers.authorization ?? null, proxy: req.headers["proxy-authorization"] ?? null }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await requestJson(base, "/ok", { method: "GET" }), { ok: true, auth: null, proxy: null });
    assert.equal((await requestJson(base, "/ok", { method: "GET", apiKey: "k-test" })).auth, "Bearer k-test");
    await assert.rejects(requestJson(base, "/redirect", { method: "GET" }), /Redirects are not followed/);
    await assert.rejects(requestJson(base, "/fail", { body: {} }), /answered 500: model not loaded/);
    await assert.rejects(requestJson(base, "/text", { method: "GET" }), /did not answer with JSON/);
  } finally {
    server.close();
  }
  await assert.rejects(requestJson(base, "/ok", { method: "GET", timeoutMs: 2000 }), /Cannot reach .*Is the model server running/);
});

test("HTTP_PROXY in the environment is not used", async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy };
  process.env.HTTP_PROXY = process.env.http_proxy = "http://203.0.113.9:3128";
  try {
    const r = await requestJson(`http://127.0.0.1:${server.address().port}`, "/x", { method: "GET", timeoutMs: 2000 });
    assert.equal(r.path, "/x");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    server.close();
  }
});

test("DNS is checked again on connect, so a name cannot switch to a remote address", async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{\"ok\":true}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  let answer = "127.0.0.1";
  const resolver = (host, options, cb) => cb(null, [{ address: answer, family: 4 }]);
  try {
    assert.deepEqual(await requestJson(`http://models.test:${port}`, "/", { method: "GET", resolver }), { ok: true });
    answer = "203.0.113.9";
    await assert.rejects(requestJson(`http://models.test:${port}`, "/", { method: "GET", resolver }), LocalOnlyError);
  } finally {
    server.close();
  }
});
