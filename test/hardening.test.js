// 0.4.1 hardening: redirects, Retry-After, presigned transfers, waits through outages,
// setup jobs, bounded output, the browser guard, relay timeouts. Loopback and stubs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer, connect } from "node:net";
import {
  Client, IdempotencyKeyReused, PogoroError, WaitTimeout, isTransient, parseRetryAfter, setupIdempotencyKey,
} from "../src/node.js";
import { Pipe, RelaySender } from "../src/relay.js";

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const apiErr = (status, code, message = "x", extra = {}) => json(status, { error: { code, message, details: {}, ...extra } });

/** A client over a stub fetch: `route(method, path, init)` answers each request; every request is logged. */
function stub(route, opts = {}) {
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/v1/, "");
    const m = init.method ?? "GET";
    log.push({ m, p, url: String(url), init });
    const r = await route(m, p, init, u);
    if (r === undefined) return apiErr(404, "not_found", p);
    return r;
  };
  const sleeps = [];
  const c = new Client({ baseUrl: "https://api.example.test", token: "pgr_u_T", fetch, env: {}, home: "/nonexistent",
    sleep: async (s) => { sleeps.push(s); }, ...opts });
  return { c, log, sleeps };
}

// -- redirects ------------------------------------------------------------------------
test("an API redirect is refused, never followed, and names the host", async () => {
  const { c, log } = stub(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/v1/jobs" } }));
  await assert.rejects(c.get("j1"), (e) => e instanceof PogoroError && e.code === "redirect_refused" && e.message.includes("elsewhere.example"));
  assert.equal(log.length, 1);
  assert.equal(log[0].init.redirect, "manual");
  // Not retried either, even for a keyed submit.
  log.length = 0;
  await assert.rejects(c.submit({ image: "i", command: ["true"] }), /redirect_refused/);
  assert.equal(log.length, 1);
});

test("a real redirect reaches no other server", async (t) => {
  const seen = [];
  const other = createServer((req, res) => { seen.push(req.url); res.end("{}"); });
  await new Promise((ok) => other.listen(0, "127.0.0.1", ok));
  const api = createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}${req.url}` });
    res.end();
  });
  await new Promise((ok) => api.listen(0, "127.0.0.1", ok));
  t.after(() => { other.close(); api.close(); });
  const c = new Client(`http://127.0.0.1:${api.address().port}`, "pgr_SECRET", { env: {}, home: "/nonexistent" });
  await assert.rejects(c.get("j1"), /redirect_refused/);
  assert.deepEqual(seen, []);
});

// -- Retry-After ----------------------------------------------------------------------
test("Retry-After: seconds only, never negative or unparseable", () => {
  assert.equal(parseRetryAfter("3"), 3);
  assert.equal(parseRetryAfter(" 1.5 "), 1.5);
  for (const v of [null, undefined, "", "-1", "NaN", "Infinity", "1e400", "soon", "Wed, 21 Oct 2015 07:28:00 GMT", "0x10"]) {
    assert.equal(parseRetryAfter(v), null, String(v));
  }
});

test("a long Retry-After waits retryMax at most", async () => {
  let n = 0;
  const { c, sleeps } = stub(() => (n++ < 2 ? apiErr(503, "busy", "x", {}) : json(200, { id: "j1", status: "queued" })), { retryMax: 7 });
  const orig = c.fetch;
  c.fetch = async (u, i) => {
    const r = await orig(u, i);
    if (r.status === 503) return new Response(await r.text(), { status: 503, headers: { "retry-after": "86400" } });
    return r;
  };
  await c.get("j1");
  assert.deepEqual(sleeps, [7, 7]);
});

// -- presigned transfers --------------------------------------------------------------
test("presigned URLs: https only (loopback aside), and never the API key", async () => {
  const blobs = [];
  const { c } = stub((m, p, init, u) => {
    if (p === "/artifacts/a1/get") return json(200, { url: "http://storage.example/blob" });
    if (p === "/artifacts/a2/get") return json(200, { url: "https://storage.example/blob?sig=1" });
    if (u.host === "storage.example") {
      blobs.push(init.headers);
      return new Response("data");
    }
  });
  await assert.rejects(c.downloadArtifact("a1"), (e) => e.code === "storage" && /plain http/.test(e.message) && !e.message.includes("blob"));
  assert.equal(new TextDecoder().decode(await c.downloadArtifact("a2")), "data");
  await c.raw("https://storage.example/blob", { method: "GET", headers: { Authorization: "Bearer leak", Range: "bytes=0-0" } });
  for (const h of blobs) assert.ok(!Object.keys(h).some((k) => k.toLowerCase() === "authorization"));
  assert.equal(blobs.at(-1).Range, "bytes=0-0");
});

test("presigned transfers never follow a redirect, for GET or PUT", async () => {
  const hosts = [];
  const { c } = stub((m, p, init, u) => {
    hosts.push(u.host);
    if (m === "POST" && p === "/artifacts") return json(201, { id: "a1", put_url: "https://storage.example/put" });
    if (p === "/artifacts/a1/get") return json(200, { url: "https://storage.example/blob" });
    if (u.host === "storage.example") {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 307, headers: { location: "http://evil.example/x?sig=1" } });
    }
    if (u.host === "evil.example") return new Response("stolen");
  });
  await assert.rejects(c.downloadArtifact("a1"), (e) => e.code === "redirect_refused" && e.message.includes("evil.example") && !e.message.includes("sig"));
  await assert.rejects(c.uploadArtifact("p1", "n", new Uint8Array([1])), (e) => e.code === "redirect_refused");
  assert.ok(!hosts.includes("evil.example"));
});

test("a slow transfer that keeps moving outlives the request timeout; a stalled one fails", async (t) => {
  let stall = false;
  const srv = createServer((req, res) => {
    res.writeHead(200);
    let i = 0;
    const tick = setInterval(() => {
      if (stall && i === 1) return; // one chunk, then nothing
      res.write("x".repeat(1024));
      if (++i === 5) {
        clearInterval(tick);
        res.end();
      }
    }, 150);
    res.on("close", () => clearInterval(tick));
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}/blob`;
  const c = new Client({ baseUrl: "https://api.example.test", token: "t", timeout: 0.3, transferTimeout: 0.5, env: {}, home: "/nonexistent" });
  assert.equal((await c.raw(url, { method: "GET" })).length, 5 * 1024); // ~750 ms in all, over `timeout`
  stall = true;
  const t0 = Date.now();
  await assert.rejects(c.raw(url, { method: "GET" }), (e) => e.code === "timeout" && /stalled/.test(e.message));
  assert.ok(Date.now() - t0 < 5000);
});

test("artifact ids from the server are escaped in paths", async () => {
  const paths = [];
  const { c } = stub((m, p, init, u) => {
    paths.push(u.pathname);
    if (m === "POST" && p === "/artifacts") return json(201, { id: "a/../x", put_url: "https://storage.example/put" });
    if (u.host === "storage.example") return new Response("", { status: 200 });
    if (m === "POST") return json(200, { id: "a/../x" });
  });
  await c.uploadArtifact("p1", "n", new Uint8Array([1]));
  assert.ok(paths.includes("/v1/artifacts/a%2F..%2Fx/complete"), paths.join(" "));
});

// -- waiting through outages ----------------------------------------------------------
function jobServer(statuses, { logs = [] } = {}) {
  const st = { cancels: 0, polls: 0 };
  const r = stub((m, p, init, u) => {
    if (m === "POST" && p.endsWith("/cancel")) {
      st.cancels++;
      return json(202, {});
    }
    if (m === "GET" && p.endsWith("/logs")) {
      const after = Number(u.searchParams.get("after_seq") ?? 0);
      const page = logs.filter((l) => l.seq > after).slice(0, 50);
      return json(200, { chunks: page, next_seq: page.length ? page.at(-1).seq : after });
    }
    if (m === "GET" && /^\/jobs\/[^/]+$/.test(p)) {
      const s = statuses[Math.min(st.polls++, statuses.length - 1)];
      if (typeof s === "number") return apiErr(s, s === 429 ? "rate_limited" : "unavailable");
      if (s === "drop") throw new TypeError("fetch failed");
      return json(200, { id: "j1", status: s, image: "i", exit_code: s === "succeeded" ? 0 : null });
    }
  }, { maxRetries: 0 });
  return { ...r, st };
}

test("transient read failures never cancel a job: the wait goes on", async () => {
  const f = jobServer(["running", 503, "drop", 429, 502, "succeeded"]);
  const r = await f.c.follow("j1", { timeout: 600 });
  assert.equal(r.job.status, "succeeded");
  assert.equal(f.st.cancels, 0);
});

test("a 404 or 401 ends the wait without cancelling", async () => {
  for (const code of [404, 401, 403]) {
    const f = jobServer(["running", code]);
    await assert.rejects(f.c.follow("j1"), (e) => e.status === code);
    assert.equal(f.st.cancels, 0, String(code));
  }
});

test("the caller's deadline and signal still cancel, outage or not", async () => {
  let f = jobServer([503]);
  await assert.rejects(f.c.follow("j1", { timeout: 0 }), (e) => e instanceof WaitTimeout && isTransient(e.cause));
  assert.equal(f.st.cancels, 1);
  f = jobServer(["running"]);
  const ctl = new AbortController();
  f.c.sleep = async () => ctl.abort(new Error("stop"));
  await assert.rejects(f.c.follow("j1", { signal: ctl.signal }), /stop/);
  assert.equal(f.st.cancels, 1);
  f = jobServer(["running"]);
  await assert.rejects(f.c.follow("j1", { timeout: 0, cancelOnExit: false }), WaitTimeout);
  assert.equal(f.st.cancels, 0);
});

test("runMany: one item's outage cancels nothing", async () => {
  let n = 0;
  const polls = {};
  const cancels = [];
  const { c } = stub((m, p) => {
    if (m === "GET" && p === "/job-size") return json(200, { max_cpu: 16, min_ram_mb: 128, max_ram_mb: 65536, ram_step_mb: 64, cpu_price_per_hour_micros: 1, ram_price_per_gb_hour_micros: 1, tick_seconds: 30 });
    if (m === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued", image: "i" });
    if (m === "POST" && p.endsWith("/cancel")) {
      cancels.push(p);
      return json(202, {});
    }
    if (m === "GET" && p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    const id = p.split("/")[2];
    polls[id] = (polls[id] ?? 0) + 1;
    if (id === "j2" && polls[id] < 4) return apiErr(503, "unavailable");
    return json(200, { id, status: "succeeded", image: "i", exit_code: 0 });
  }, { maxRetries: 0 });
  const rs = await c.runMany(["echo a", "echo b", "echo c"], { parallel: 3 });
  assert.deepEqual(rs.map((r) => r.ok), [true, true, true]);
  assert.deepEqual(cancels, []);
});

// -- output ---------------------------------------------------------------------------
test("follow keeps only the last maxOutputBytes as the logs arrive", async () => {
  const logs = Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, text: `line ${String(i).padStart(4, "0")} ` + "y".repeat(90) + "\n" }));
  const f = jobServer(["running", "succeeded"], { logs });
  const r = await f.c.follow("j1", { maxOutputBytes: 1000 });
  assert.ok(r.truncated);
  assert.equal(new TextEncoder().encode(r.output).length, 1000);
  assert.ok(r.output.endsWith(logs.at(-1).text));
  const all = logs.map((l) => l.text).join("");
  assert.equal(r.output, all.slice(all.length - 1000));
  // Under the cap: whole, not truncated.
  const g = jobServer(["running", "succeeded"], { logs: logs.slice(0, 3) });
  const small = await g.c.follow("j1", { maxOutputBytes: 1 << 20 });
  assert.equal(small.truncated, false);
  assert.equal(small.output, logs.slice(0, 3).map((l) => l.text).join(""));
});

// -- setup jobs (GPU packages) --------------------------------------------------------
function gpuServer({ mainRefusals = 0, replaySetup = false, setupStatus = "queued", refuseMain } = {}) {
  let n = 0;
  const st = { submits: [], cancels: [] };
  const r = stub((m, p, init) => {
    if (m === "GET" && p === "/projects") return json(200, { projects: [{ id: "p1", name: "default" }] });
    if (m === "GET" && p === "/artifacts") return json(200, { artifacts: [] });
    if (m === "POST" && p === "/jobs") {
      const b = JSON.parse(init.body);
      const setup = Boolean(b.outputs?.some((o) => String(o.artifact).startsWith("pgr-pkgs-")));
      st.submits.push({ setup, key: init.headers["Idempotency-Key"], body: b });
      if (!setup && refuseMain) return refuseMain(b);
      if (!setup && mainRefusals-- > 0) return apiErr(429, "key_limit_reached", "at once", { limit: "concurrent_jobs" });
      const id = `j${++n}`;
      return json(201, { id, status: "queued", image: b.image }, setup && replaySetup ? { "Idempotent-Replayed": "true" } : {});
    }
    if (m === "POST" && p.endsWith("/cancel")) {
      st.cancels.push(p.split("/")[2]);
      return json(202, {});
    }
    if (m === "GET" && p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    if (m === "GET" && /^\/jobs\/[^/]+$/.test(p)) {
      const id = p.split("/")[2];
      return json(200, { id, status: id === "j1" ? setupStatus : "succeeded", image: "i", exit_code: 0 });
    }
  });
  return { ...r, st };
}
const GPU_ITEM = { command: "python train.py", gpu: true, runtime: "pytorch", packages: ["requests"] };

test("the setup job's key is the job's key plus :setup", async () => {
  const f = gpuServer();
  const job = await f.c.run("python train.py", { gpu: true, runtime: "pytorch", packages: ["requests"], idempotencyKey: "order-9" });
  const [setup, main] = f.st.submits;
  assert.ok(setup.setup && !main.setup);
  assert.deepEqual([setup.key, main.key], ["order-9:setup", "order-9"]);
  assert.equal(job.setupJob, "j1");
  assert.equal(setupIdempotencyKey("order-9"), "order-9:setup");
});

test("runMany: a key-limit retry keeps its setup job; items with the same packages share one", async () => {
  let f = gpuServer({ mainRefusals: 3 });
  await f.c.runMany([GPU_ITEM], { parallel: 1 });
  assert.deepEqual(f.st.submits.map((s) => s.setup), [true, false, false, false, false]);
  const mains = f.st.submits.filter((s) => !s.setup);
  assert.ok(mains.every((s) => s.key === mains[0].key && JSON.stringify(s.body.after) === '["j1"]'));
  assert.deepEqual(f.st.cancels, []);
  f = gpuServer();
  await f.c.runMany([GPU_ITEM, GPU_ITEM, GPU_ITEM], { parallel: 3 });
  assert.equal(f.st.submits.filter((s) => s.setup).length, 1);
  assert.ok(f.st.submits.filter((s) => !s.setup).every((s) => JSON.stringify(s.body.after) === '["j1"]'));
  assert.deepEqual(f.st.cancels, []);
});

test("a setup job is cancelled only when this call made it and gave up", async () => {
  // Made here, main refused: cancelled.
  let f = gpuServer({ refuseMain: () => apiErr(400, "invalid", "no") });
  await assert.rejects(f.c.run("python train.py", { gpu: true, runtime: "pytorch", packages: ["requests"] }), /no/);
  assert.deepEqual(f.st.cancels, ["j1"]);
  // A replay (an earlier call made it): left alone.
  f = gpuServer({ replaySetup: true, refuseMain: () => apiErr(400, "invalid", "no") });
  await assert.rejects(f.c.run("python train.py", { gpu: true, runtime: "pytorch", packages: ["requests"] }), /no/);
  assert.deepEqual(f.st.cancels, []);
  // Shared by another item whose job waits for it: left alone.
  let calls = 0;
  f = gpuServer({ refuseMain: (b) => (calls++ === 0 ? apiErr(400, "invalid", "no") : json(201, { id: "jm", status: "queued", image: b.image })) });
  const rs = await f.c.runMany([GPU_ITEM, GPU_ITEM], { parallel: 2, keepGoing: true });
  assert.ok(rs[0] instanceof PogoroError && rs[1].ok);
  assert.equal(f.st.submits.filter((s) => s.setup).length, 1);
  assert.deepEqual(f.st.cancels, []);
});

test("a failed shared setup job is not waited for again", async () => {
  const f = gpuServer({ setupStatus: "failed" });
  await f.c.run("python train.py", { gpu: true, runtime: "pytorch", packages: ["requests"] });
  await f.c.run("python train.py", { gpu: true, runtime: "pytorch", packages: ["requests"] });
  assert.equal(f.st.submits.filter((s) => s.setup).length, 2);
});

test("IdempotencyKeyReused stays its own class", () => {
  assert.ok(new IdempotencyKeyReused(422, "idempotency_key_reused", "x") instanceof PogoroError);
});

// -- browsers -------------------------------------------------------------------------
test("a web page needs dangerouslyAllowBrowser; workers do not", () => {
  const had = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = {};
    globalThis.document = {};
    assert.throws(() => new Client("https://pogoro.net", "pgr_u_T", { env: {}, home: "/nonexistent" }), (e) => e.code === "browser_refused");
    assert.ok(new Client("https://pogoro.net", "pgr_u_T", { env: {}, home: "/nonexistent", dangerouslyAllowBrowser: true }));
    delete globalThis.document; // a worker has no document
    assert.ok(new Client("https://pogoro.net", "pgr_u_T", { env: {}, home: "/nonexistent" }));
  } finally {
    for (const [k, v] of Object.entries(had)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

// -- relay timeouts -------------------------------------------------------------------
test("a relay stream with nothing moving is closed", async (t) => {
  const held = [];
  const srv = createNetServer((s) => held.push(s)); // accepts, then says nothing
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => { for (const s of held) s.destroy(); srv.close(); });
  const sock = connect(srv.address().port, "127.0.0.1");
  await new Promise((ok) => sock.once("connect", ok));
  const pipe = new Pipe(sock);
  pipe.watch(100);
  const t0 = Date.now();
  await assert.rejects(pipe.read(1), (e) => e.code === "relay_timeout");
  assert.ok(Date.now() - t0 < 3000);
});

test("a relayed send that never finds a host ends with relay_timeout", async () => {
  const sender = new RelaySender({
    api: { ticket: () => new Promise((ok) => setTimeout(() => ok(null), 10)), report: async () => {}, job: async () => ({ status: "queued" }) },
    key: { public: new Uint8Array(32) }, mode: "durable", manifest: [], source: null, ranked: ["r1"], sendTimeoutMs: 100,
  });
  await assert.rejects(sender.send("j1"), (e) => e.code === "relay_timeout");
});

// -- artifact downloads ---------------------------------------------------------------
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

function artifactServer(body, rec) {
  return stub((m, p, init, u) => {
    if (p === "/artifacts/a1") return json(200, rec);
    if (p === "/artifacts/a1/get") return json(200, { url: "https://storage.example/blob" });
    if (u.host === "storage.example") return new Response(body);
  });
}
const hex = (b) => createHash("sha256").update(b).digest("hex");

test("downloadArtifact verify checks the recorded size and digest", async () => {
  const data = new TextEncoder().encode("hello");
  let { c } = artifactServer(data, { id: "a1", digest: "sha256:" + hex(data), size_bytes: 5 });
  assert.equal(new TextDecoder().decode(await c.downloadArtifact("a1", { verify: true })), "hello");
  ({ c } = artifactServer(data, { id: "a1", digest: "sha256:" + hex("other"), size_bytes: 5 }));
  await assert.rejects(c.downloadArtifact("a1", { verify: true }), (e) => e.code === "artifact_mismatch");
  assert.equal((await c.downloadArtifact("a1")).length, 5); // no verify: as before
});

test("saveArtifact streams to a file, and leaves nothing behind on a mismatch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pgr-save-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = new Uint8Array(300_000).map((_, i) => i % 251);
  let { c } = artifactServer(data, { id: "a1", digest: "sha256:" + hex(data), size_bytes: data.length });
  const out = await c.saveArtifact("a1", join(dir, "m.bin"));
  assert.deepEqual([out.size, out.sha256], [data.length, hex(data)]);
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, "m.bin"))), data);
  ({ c } = artifactServer(data, { id: "a1", digest: "sha256:" + hex(data), size_bytes: 1 }));
  await assert.rejects(c.saveArtifact("a1", join(dir, "bad.bin")), (e) => e.code === "artifact_mismatch");
  assert.deepEqual(readdirSync(dir), ["m.bin"]);
});
