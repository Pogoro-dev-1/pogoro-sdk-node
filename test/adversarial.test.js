// Regression tests from the adversarial review of 0.4.1 (one per finding). A fake
// coordinator with the documented idempotency rules: a refused submit stores nothing; the
// same key with another body is 422 idempotency_key_reused; the same key and body replays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client, PogoroError, isTransient, setupIdempotencyKey } from "../src/node.js";

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const apiErr = (status, code, message = "x", extra = {}) => json(status, { error: { code, message, details: {}, ...extra } });
const OPTS = { baseUrl: "https://api.example.test", token: "t", env: {}, home: "/nonexistent" };
const GPU = { gpu: true, runtime: "pytorch", packages: ["requests"] };

function server({ refuse = () => null, lose = () => false } = {}) {
  const st = { keys: new Map(), jobs: new Map(), posts: [], cancels: [], n: 0 };
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/v1/, "");
    const m = init.method ?? "GET";
    if (m === "GET" && p === "/projects") return json(200, { projects: [{ id: "p1", name: "default" }] });
    if (m === "GET" && p === "/artifacts") return json(200, { artifacts: [] });
    if (m === "POST" && p === "/jobs") {
      const b = JSON.parse(init.body);
      const key = init.headers["Idempotency-Key"];
      const setup = Boolean(b.outputs?.some((o) => String(o.artifact).startsWith("pgr-pkgs-")));
      st.posts.push({ key, setup, body: b });
      let prev = st.keys.get(key);
      let replay = Boolean(prev);
      if (prev && prev.body !== init.body) return apiErr(422, "idempotency_key_reused", "another body");
      if (!prev) {
        const r = refuse(b, setup, key);
        if (r) return r;
        const id = `j${++st.n}`;
        st.jobs.set(id, { id, status: "queued", image: b.image, class: b.class, after: b.after, setup });
        prev = { body: init.body, id };
        st.keys.set(key, prev);
      }
      if (lose(b, setup, key)) throw new TypeError("fetch failed (the answer was lost)");
      return json(replay ? 200 : 201, st.jobs.get(prev.id), replay ? { "Idempotent-Replayed": "true" } : {});
    }
    if (m === "POST" && p.endsWith("/cancel")) {
      const id = p.split("/")[2];
      st.cancels.push(id);
      if (st.jobs.get(id)) st.jobs.get(id).status = "cancelled";
      return json(202, {});
    }
    if (m === "GET" && /^\/jobs\/[^/]+$/.test(p)) {
      const j = st.jobs.get(p.split("/")[2]);
      return j ? json(200, j) : apiErr(404, "not_found");
    }
    return apiErr(404, "not_found", p);
  };
  const mk = (o = {}) => new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0, ...o });
  return { st, mk, fetch };
}

test("B1: a retry never waits for a setup job an earlier call cancelled", async () => {
  let first = true;
  const f = server({ refuse: (b, setup) => (!setup && first ? ((first = false), apiErr(402, "insufficient_credit", "top up")) : null) });
  const c = f.mk();
  await assert.rejects(c.run("python t.py", { ...GPU, idempotencyKey: "order-1" }), (e) => e.status === 402);
  assert.deepEqual(f.st.cancels, ["j1"]);
  const job = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-1" });
  assert.notEqual(job.setupJob, "j1");
  assert.equal(f.st.jobs.get(job.setupJob).status, "queued");
  assert.deepEqual(job.after, [job.setupJob]);
  assert.deepEqual(f.st.posts.filter((p) => p.setup).map((p) => p.key), ["order-1:setup", "order-1:setup", "order-1:setup:2"]);
  assert.equal(setupIdempotencyKey("k".repeat(125), 2).length <= 128, true);
  assert.match(setupIdempotencyKey("k".repeat(125), 2), /^[0-9a-f]{64}:setup:2$/);
});

test("B2: an ambiguous main-submit failure keeps the setup job; the retry replays both", async () => {
  let lost = true;
  const f = server({ lose: (b, setup) => !setup && lost });
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-7" }), (e) => e.code === "connection");
  assert.deepEqual(f.st.cancels, []);
  lost = false;
  const again = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-7" });
  assert.equal(again.replayed, true);
  assert.equal(f.st.jobs.get(again.after[0]).status, "queued");
  // A 5xx after retries counts the same; a 4xx lets the setup job go.
  const g = server({ refuse: (b, setup) => (!setup ? apiErr(503, "unavailable") : null) });
  await assert.rejects(g.mk().run("python t.py", GPU), (e) => e.status === 503);
  assert.deepEqual(g.st.cancels, []);
  const h = server({ refuse: (b, setup) => (!setup ? apiErr(400, "invalid") : null) });
  await assert.rejects(h.mk().run("python t.py", GPU), (e) => e.status === 400);
  assert.deepEqual(h.st.cancels, ["j1"]);
});

test("B2 in runMany: an item whose submit got no answer keeps its setup job", async () => {
  const f = server({ lose: (b, setup) => !setup });
  await assert.rejects(f.mk().runMany([{ command: "python t.py", ...GPU, idempotencyKey: "m-1" }]), (e) => e.code === "connection");
  assert.deepEqual(f.st.cancels, []);
});

test("S8: a setup job whose first answer was lost is still this call's to cancel", async () => {
  let lost = false;
  const f = server({
    refuse: (b, setup) => (!setup ? apiErr(400, "invalid", "no") : null),
    lose: (b, setup) => setup && !lost && (lost = true),
  });
  const c = new Client({ ...OPTS, fetch: f.fetch, sleep: async () => {} }); // retries on
  await assert.rejects(c.run("python t.py", { ...GPU, idempotencyKey: "K9" }), (e) => e.status === 400);
  assert.deepEqual(f.st.cancels, ["j1"]);
});

test("S1: an abort during a wait or a batch never leaves an unhandled rejection", async () => {
  const unhandled = [];
  const on = (e) => unhandled.push(e);
  process.on("unhandledRejection", on);
  try {
    const hang = (url, init) => new Promise((ok, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)));
    const c = new Client({ ...OPTS, fetch: hang, timeout: 0.3, maxRetries: 1, retryBase: 0.1, retryMax: 0.1 });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error("caller stop")), 30);
    const t0 = Date.now();
    await assert.rejects(c.wait("j1", { signal: ctl.signal, timeout: 600 }), /caller stop/);
    assert.ok(Date.now() - t0 < 250, "the abort ends the read at once");
    // A batch halted by one item while another sleeps between polls.
    let n = 0, polls = 0;
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname.replace(/^\/v1/, "");
      if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued" });
      if (p.endsWith("/cancel")) return json(202, {});
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      const id = p.split("/")[2];
      if (id === "j1" && ++polls > 1) return apiErr(400, "bad", "bad");
      return json(200, { id, status: id === "j1" ? "running" : "succeeded" });
    };
    await assert.rejects(new Client({ ...OPTS, fetch, sleep: (s, sig) => new Promise((ok, fail) => {
      const t = setTimeout(ok, 20);
      sig?.addEventListener("abort", () => { clearTimeout(t); fail(sig.reason); }, { once: true });
    }) }).runMany(["echo a", "echo b"], { parallel: 2 }), (e) => e.status === 400);
    await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", on);
  }
});

test("S2: presigned headers in any form, never with the key", async () => {
  const seen = [];
  const c = new Client({ ...OPTS, fetch: async (url, init) => { seen.push(init.headers); return new Response("ok"); } });
  await c.raw("https://s.example/x", { method: "GET", headers: [["Authorization", "Bearer t"], ["Range", "bytes=0-0"]] });
  await c.raw("https://s.example/x", { method: "GET", headers: new Headers({ Range: "bytes=0-0", "x-amz-checksum": "abc", authorization: "x" }) });
  assert.deepEqual(seen, [{ range: "bytes=0-0" }, { range: "bytes=0-0", "x-amz-checksum": "abc" }]);
});

test("S3: a garbled or empty status answer is waited through", async () => {
  for (const bad of [() => new Response("<html>proxy</html>"), () => new Response(""), () => new Response('{"id":"j1","sta'), () => json(200, [])]) {
    let polls = 0, n = 0;
    const cancels = [];
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname.replace(/^\/v1/, "");
      if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued" });
      if (p.endsWith("/cancel")) { cancels.push(p); return json(202, {}); }
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      const id = p.split("/")[2];
      if (id === "j1" && ++polls === 2) return bad();
      return json(200, { id, status: polls > 4 ? "succeeded" : "running" });
    };
    const rs = await new Client({ ...OPTS, fetch, sleep: async () => {} }).runMany(["echo a", "echo b"], { parallel: 2 });
    assert.deepEqual(rs.map((r) => r.ok), [true, true]);
    assert.deepEqual(cancels, []);
  }
  assert.ok(isTransient(new PogoroError(0, "decode", "x")));
});

/** A fake where j1's status read fails with `code`; the other jobs run `runFor` polls, then succeed. */
function batchServer(code, { runFor = 3, cost = 0 } = {}) {
  const st = { n: 0, cancels: [], polls: {} };
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/v1/, "");
    if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++st.n}`, status: "queued" });
    if (p.endsWith("/cancel")) { st.cancels.push(p.split("/")[2]); return json(202, {}); }
    if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    const id = p.split("/")[2];
    st.polls[id] = (st.polls[id] ?? 0) + 1;
    if (id === "j1") return apiErr(code, "x", "gone");
    const done = st.polls[id] > runFor;
    return json(200, { id, status: done ? "succeeded" : "running", exit_code: done ? 0 : null, running_cost_micros: cost * st.polls[id] });
  };
  st.client = (o = {}) => new Client({ ...OPTS, fetch, sleep: () => new Promise((ok) => setTimeout(ok, 5)), ...o });
  return st;
}

test("S4: a batch stopped by one item's error follows the running jobs to their end, cancelling none", async () => {
  for (const code of [404, 403, 400]) {
    const f = batchServer(code);
    const done = [];
    await assert.rejects(f.client().runMany(["echo a", "echo b", "echo c", "echo d"], { parallel: 3, onDone: (i, r) => done.push([i, r.ok]) }),
      (e) => e.status === code);
    assert.deepEqual(f.cancels, [], String(code));
    assert.equal(f.n, 3, "no new submits after the stop");
    assert.deepEqual(done.sort(), [[1, true], [2, true]], "the running jobs ended and reported");
  }
});

test("S4: after a stop, a running job's own timeout and the total budget still cancel", async () => {
  // Its own timeout: the job never ends, so its wait times out and cancels it.
  let f = batchServer(400, { runFor: Infinity });
  await assert.rejects(f.client().runMany(["echo a", "echo b"], { parallel: 2, timeout: 0.05 }), (e) => e.status === 400);
  assert.deepEqual(f.cancels, ["j2"]);
  // The total budget: the third job's cost passes it after the stop, so the rest are cancelled.
  f = batchServer(400, { runFor: 2, cost: 1_000_000 });
  await assert.rejects(f.client().runMany(["echo a", "echo b", "echo c"], { parallel: 3, maxCostUsd: 2.5 }), (e) => e.status === 400 || e.name === "BudgetExceeded");
  assert.ok(f.cancels.length >= 1, `cancelled: ${f.cancels}`);
});

test("S4: the caller's signal still cancels running jobs", async () => {
  let n = 0;
  const cancels = [];
  const ctl = new AbortController();
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/v1/, "");
    if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued" });
    if (p.endsWith("/cancel")) { cancels.push(p.split("/")[2]); return json(202, {}); }
    if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    if (n === 2) setTimeout(() => ctl.abort(new Error("stop")), 0);
    return json(200, { id: p.split("/")[2], status: "running" });
  };
  const c = new Client({ ...OPTS, fetch, sleep: () => new Promise((ok) => setTimeout(ok, 5)) });
  await assert.rejects(c.runMany(["echo a", "echo b"], { parallel: 2, signal: ctl.signal }), /stop/);
  assert.deepEqual(cancels.sort(), ["j1", "j2"]);
});

test("B1: a replay is checked even when it answers this call's own retry", async () => {
  // An earlier call left order-2:setup cancelled; this call's first setup submit is lost
  // on the way out (never stored), and the retry replays the cancelled job.
  const f = server();
  f.st.jobs.set("old", { id: "old", status: "cancelled", setup: true });
  let dropped = false;
  const fetch = async (url, init = {}) => {
    const b = init.body ? JSON.parse(init.body) : null;
    if (!dropped && b?.outputs) {
      dropped = true;
      // Store it as the earlier call did, then lose this request.
      f.st.keys.set(init.headers["Idempotency-Key"], { body: init.body, id: "old" });
      throw new TypeError("fetch failed");
    }
    return f.fetch(url, init);
  };
  const job = await new Client({ ...OPTS, fetch, sleep: async () => {} }).run("python t.py", { ...GPU, idempotencyKey: "order-2" });
  assert.notEqual(job.setupJob, "old");
  assert.equal(f.st.jobs.get(job.setupJob).status, "queued");
});

test("B1: a replayed setup job whose status cannot be read is not guessed alive", async () => {
  const f = server();
  f.st.jobs.set("old", { id: "old", status: "queued", setup: true });
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (p === "/v1/jobs/old") return apiErr(503, "unavailable");
    const b = init.body ? JSON.parse(init.body) : null;
    if (b?.outputs && !f.st.keys.has(init.headers["Idempotency-Key"])) f.st.keys.set(init.headers["Idempotency-Key"], { body: init.body, id: "old" });
    return f.fetch(url, init);
  };
  await assert.rejects(new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0 }).run("python t.py", { ...GPU, idempotencyKey: "order-3" }),
    (e) => e.status === 503);
  assert.equal(f.st.posts.filter((p) => !p.setup).length, 0, "no GPU job waits on an unknown setup job");
});

test("no listener build-up on long-lived signals", async () => {
  const warnings = [];
  const onWarn = (w) => warnings.push(w);
  process.on("warning", onWarn);
  try {
    let n = 0;
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname.replace(/^\/v1/, "");
      if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued" });
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      return json(200, { id: p.split("/")[2], status: "succeeded", exit_code: 0 });
    };
    const c = new Client({ ...OPTS, fetch, sleep: async () => {} });
    const shutdown = new AbortController();
    await c.runMany(Array.from({ length: 25 }, (_, i) => `echo ${i}`), { parallel: 5, signal: shutdown.signal });
    for (let i = 0; i < 30; i++) await c.wait("j1", { signal: shutdown.signal });
    // Many waits at once on one signal hold one listener each while they run, and none after.
    await Promise.all(Array.from({ length: 8 }, () => c.wait("j1", { signal: shutdown.signal })));
    const { getEventListeners } = await import("node:events");
    assert.equal(getEventListeners(shutdown.signal, "abort").length, 0);
    await new Promise((ok) => setTimeout(ok, 20));
  } finally {
    process.off("warning", onWarn);
  }
  assert.deepEqual(warnings.filter((w) => w.name === "MaxListenersExceededWarning").map(String), []);
});

test("S5: the output tail is exactly the last bytes, chunk sizes aside", async () => {
  const alphabet = ["a", "é", "€", "😀", "\n", ""];
  let seed = 7;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % k; };
  for (let it = 0; it < 400; it++) {
    const max = rnd(40);
    const logs = Array.from({ length: 1 + rnd(12) }, (_, i) => ({ seq: i + 1, text: Array.from({ length: rnd(15) }, () => alphabet[rnd(alphabet.length)]).join("") }));
    let polls = 0;
    const fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/logs")) {
        const a = Number(u.searchParams.get("after_seq") ?? 0);
        const page = logs.filter((l) => l.seq > a).slice(0, 5);
        return json(200, { chunks: page, next_seq: page.length ? page.at(-1).seq : a });
      }
      return json(200, { id: "j1", status: polls++ ? "succeeded" : "running", exit_code: 0 });
    };
    const r = await new Client({ ...OPTS, fetch, sleep: async () => {} }).follow("j1", { maxOutputBytes: max });
    const raw = new TextEncoder().encode(logs.map((l) => l.text).join(""));
    const truncated = raw.length > max;
    const want = truncated ? new TextDecoder().decode(raw.subarray(raw.length - max)).replace(/^\uFFFD+/, "") : new TextDecoder().decode(raw);
    assert.deepEqual([r.output, r.truncated], [want, truncated], JSON.stringify({ max, logs: logs.map((l) => l.text) }));
  }
});

test("S6: saveArtifact refuses an unverifiable record and stops past the recorded size", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pgr-adv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = new TextEncoder().encode("hello world");
  const hex = createHash("sha256").update(data).digest("hex");
  let sent = 0;
  const client = (rec, body) => new Client({ ...OPTS, fetch: async (url) => {
    const u = new URL(url);
    if (u.pathname === "/v1/artifacts/a1") return json(200, rec);
    if (u.pathname === "/v1/artifacts/a1/get") return json(200, { url: "https://storage.example/blob" });
    return body();
  } });
  await assert.rejects(client({ id: "a1", digest: "md5:abcd" }, () => new Response(data)).saveArtifact("a1", join(dir, "a")), (e) => e.code === "artifact_mismatch");
  await assert.rejects(client({ id: "a1", digest: "md5:abcd" }, () => new Response(data)).downloadArtifact("a1", { verify: true }), (e) => e.code === "artifact_mismatch");
  const huge = () => new Response(new ReadableStream({ pull(c) { if (sent > 64 << 20) return c.close(); sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); } }));
  await assert.rejects(client({ id: "a1", digest: "sha256:" + hex, size_bytes: data.length }, huge).saveArtifact("a1", join(dir, "b")), (e) => e.code === "artifact_mismatch");
  assert.ok(sent < 16 << 20, `stopped early (read ${sent >> 20} MiB)`);
  // Many slow writes: no listener left behind.
  const big = new Uint8Array(8 << 20).fill(7);
  const bh = createHash("sha256").update(big).digest("hex");
  const warnings = [];
  const onWarn = (w) => warnings.push(w);
  process.on("warning", onWarn);
  try {
    await client({ id: "a1", digest: "sha256:" + bh, size_bytes: big.length }, () => new Response(new ReadableStream({
      start(c) { for (let i = 0; i < big.length; i += 16384) c.enqueue(big.subarray(i, i + 16384)); c.close(); },
    }))).saveArtifact("a1", join(dir, "c"));
  } finally {
    process.off("warning", onWarn);
  }
  assert.deepEqual(warnings.filter((w) => w.name === "MaxListenersExceededWarning"), []);
  assert.deepEqual(readdirSync(dir), ["c"]);
});

test("S7: transferTimeout is checked and held to what a timer can take", async () => {
  for (const bad of [0, -1, Infinity, NaN]) assert.throws(() => new Client({ ...OPTS, transferTimeout: bad }), RangeError);
  const slow = async () => new Response(new ReadableStream({ start(c) { setTimeout(() => { c.enqueue(new Uint8Array([1])); c.close(); }, 100); } }));
  const c = new Client({ ...OPTS, fetch: slow, transferTimeout: 3e6 }); // over 2^31 ms
  assert.equal((await c.raw("https://s.example/x", { method: "GET" })).length, 1);
});

test("nits: 304 is not a redirect; a redirect's body is let go", async () => {
  const c = new Client({ ...OPTS, fetch: async () => new Response(null, { status: 304 }), maxRetries: 0 });
  await assert.rejects(c.get("j1"), (e) => e.code !== "redirect_refused");
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const d = new Client({ ...OPTS, fetch: async () => new Response(body, { status: 302, headers: { location: "https://x.example/" } }) });
  await assert.rejects(d.get("j1"), /redirect_refused/);
  assert.ok(cancelled);
});

test("a redelivered submit after its setup job finished replays the job, not IdempotencyKeyReused", async () => {
  const f = server();
  const first = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-5" });
  assert.equal(first.setupJob, "j1");
  // The setup job finished and wrote the packages: a new process finds them ready.
  f.st.jobs.get("j1").status = "succeeded";
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/v1/artifacts") {
      const names = f.st.posts.find((p) => p.setup).body.outputs.map((o) => o.artifact);
      return json(200, { artifacts: names.map((n, i) => ({ id: `a${i}`, name: n, version: "v1", project_id: "p1" })) });
    }
    if (/^\/v1\/artifacts\/a\d\/get$/.test(u.pathname)) return json(200, { url: "https://storage.example/" + u.pathname.split("/")[3] });
    if (u.host === "storage.example") return new Response("x", { status: 206 });
    return f.fetch(url, init);
  };
  const again = await new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0 }).run("python t.py", { ...GPU, idempotencyKey: "order-5" });
  assert.equal(again.id, first.id);
  assert.equal(again.replayed, true);
  assert.equal(f.st.n, 2, "no new job");
  assert.deepEqual(f.st.cancels, []);
  // A reused key that never had a setup job still throws, and the setup job it tried is cancelled.
  const g = server();
  await g.mk().run("echo other", { idempotencyKey: "order-6" });
  const gfetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/v1/artifacts") return fetch(url, init);
    if (/^\/v1\/artifacts\/a\d\/get$/.test(u.pathname) || u.host === "storage.example") return fetch(url, init);
    return g.fetch(url, init);
  };
  await assert.rejects(new Client({ ...OPTS, fetch: gfetch, sleep: async () => {}, maxRetries: 0 }).run("python t.py", { ...GPU, idempotencyKey: "order-6" }),
    (e) => e.code === "idempotency_key_reused");
  assert.deepEqual(g.st.cancels, ["j2"]);
});

test("an answer cut short of its Content-Length is an error, never short data", async (t) => {
  const { createServer } = await import("node:http");
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write(req.url.includes("blob") ? "x".repeat(100) : '{"id":"j1","status":"running"}');
    setTimeout(() => res.destroy(), 10);
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const c = new Client(base, "t", { env: {}, home: "/nonexistent", maxRetries: 0 });
  await assert.rejects(c.get("j1"), (e) => e.code === "connection");
  await assert.rejects(c.raw(`${base}/blob`, { method: "GET" }), (e) => e.code === "connection");
  // A body that ends cleanly but short (another runtime's fetch) is caught by the length check.
  const short = new Client({ ...OPTS, maxRetries: 0, fetch: async () => new Response("abc", { headers: { "content-length": "10" } }) });
  await assert.rejects(short.raw("https://s.example/x", { method: "GET" }), (e) => e.code === "connection" && /3 of its 10/.test(e.message));
  await assert.rejects(short.request("GET", "/whoami"), (e) => e.code === "connection");
  const dir = mkdtempSync(join(tmpdir(), "pgr-short-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = new Client({ ...OPTS, fetch: async (url) => {
    const u = new URL(url);
    if (u.pathname === "/v1/artifacts/a1") return json(200, { id: "a1", size_bytes: 10 });
    if (u.pathname === "/v1/artifacts/a1/get") return json(200, { url: "https://storage.example/b" });
    return new Response("abc", { headers: { "content-length": "10" } });
  } });
  await assert.rejects(save.saveArtifact("a1", join(dir, "f"), { verify: false }), (e) => e.code === "connection");
  await assert.rejects(save.downloadArtifact("a1"), (e) => e.code === "connection");
  assert.deepEqual(readdirSync(dir), []);
});
