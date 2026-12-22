// GPU package setup jobs: the key comes from the setup job's body (`pgr-setup:<sha256>`),
// a replay is checked before use, and the SDK never cancels a setup job. A fake
// coordinator with the documented idempotency rules: a refused submit stores nothing;
// the same key with other bytes is 422 idempotency_key_reused; the same key and bytes
// replay the stored job with Idempotent-Replayed: true.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client, PogoroError, canonicalJson, checkIdempotencyKey, gpuSetup, setupIdempotencyKey } from "../src/node.js";

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const apiErr = (status, code, message = "x", extra = {}) => json(status, { error: { code, message, details: {}, ...extra } });
const OPTS = { baseUrl: "https://api.example.test", token: "t", env: {}, home: "/nonexistent" };
const GPU = { gpu: true, runtime: "pytorch", packages: ["requests"] };
const isSetup = (b) => Boolean(b?.outputs?.some((o) => String(o.artifact).startsWith("pgr-pkgs-")));

/**
 * `pre(req)` answers before anything is stored (a 429, a 503, a lost request);
 * `refuse(req)` refuses a new job (stores nothing); `lose(req)` stores the job and then
 * loses the answer. `req` is { m, p, key, body, setup }.
 */
function server({ pre = () => null, refuse = () => null, lose = () => false, read = () => null } = {}) {
  const st = { keys: new Map(), jobs: new Map(), posts: [], cancels: [], n: 0, artifacts: [] };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "storage.example") return new Response(new Uint8Array([1]), { status: 206 });
    const p = u.pathname.replace(/^\/v1/, "");
    const m = init.method ?? "GET";
    const key = new Headers(init.headers ?? {}).get("idempotency-key");
    const body = init.body ? JSON.parse(init.body) : undefined;
    const req = { m, p, key, body, setup: isSetup(body), raw: init.body };
    const early = await pre(req, st);
    if (early) return early;
    if (m === "GET" && p === "/job-size") {
      return json(200, { max_cpu: 16, min_ram_mb: 128, max_ram_mb: 65536, ram_step_mb: 64, cpu_price_per_hour_micros: 20000,
        ram_price_per_gb_hour_micros: 5000, tick_seconds: 30, currency: "USD", gpu_classes: [{ name: "gpu.s", price_per_tick_micros: 1 }] });
    }
    if (m === "GET" && p === "/projects") return json(200, { projects: [{ id: "p1", name: "default" }] });
    if (m === "GET" && p === "/artifacts") return json(200, { artifacts: st.artifacts });
    if (m === "GET" && /^\/artifacts\/[^/]+\/get$/.test(p)) return json(200, { url: "https://storage.example/" + p.split("/")[2] });
    if (m === "POST" && p === "/jobs") {
      st.posts.push(req);
      let prev = st.keys.get(key);
      const replay = Boolean(prev);
      if (prev && prev.raw !== init.body) return apiErr(422, "idempotency_key_reused", "another body");
      if (!prev) {
        // No await between the lookup and the store: concurrent submits with one key make one job.
        const r = refuse(req, st);
        if (r) return r;
        const id = `j${++st.n}`;
        st.jobs.set(id, { id, status: "queued", image: body.image, class: body.class, after: body.after, setup: req.setup, key });
        prev = { raw: init.body, id };
        st.keys.set(key, prev);
      }
      if (lose(req, st)) throw new TypeError("fetch failed (the answer was lost)");
      return json(replay ? 200 : 201, st.jobs.get(prev.id), replay ? { "Idempotent-Replayed": "true" } : {});
    }
    if (m === "POST" && p.endsWith("/cancel")) {
      const id = p.split("/")[2];
      st.cancels.push(id);
      const j = st.jobs.get(id);
      if (j && !["succeeded", "failed", "cancelled"].includes(j.status)) j.status = "cancelled";
      return json(202, {});
    }
    if (m === "GET" && p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    if (m === "GET" && /^\/jobs\/[^/]+$/.test(p)) {
      const got = await read(req, st);
      if (got) return got;
      const j = st.jobs.get(p.split("/")[2]);
      return j ? json(200, j) : apiErr(404, "not_found");
    }
    return apiErr(404, "not_found", p);
  };
  const mk = (o = {}) => new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0, ...o });
  /** Finish a job; a setup job that succeeds stores its packages. */
  const finish = (id, status = "succeeded") => {
    const j = st.jobs.get(id);
    j.status = status;
    if (j.setup && status === "succeeded") {
      const post = st.posts.find((x) => x.setup && st.keys.get(x.key)?.id === id);
      for (const o of post.body.outputs) st.artifacts.push({ id: "a" + st.artifacts.length, name: o.artifact, project_id: "p1", version: "v1" });
    }
  };
  const setups = () => [...st.jobs.values()].filter((j) => j.setup);
  const setupCancels = () => st.cancels.filter((id) => st.jobs.get(id)?.setup);
  return { st, fetch, mk, finish, setups, setupCancels };
}

// The setup job body run() sends for GPU in project p1.
const setupBody = (image) => gpuSetup.setupJob(gpuSetup.packageSet(image, ["requests"], [], { knownImage: true }), "p1");

test("the setup key is pgr-setup: and the SHA-256 of the canonical body that is sent", async () => {
  const f = server();
  const job = await f.mk().run("python train.py", { ...GPU, idempotencyKey: "order-9" });
  const [setup, main] = f.st.posts;
  assert.ok(setup.setup && !main.setup);
  assert.match(setup.key, /^pgr-setup:[0-9a-f]{64}$/);
  assert.equal(setup.key, "pgr-setup:" + createHash("sha256").update(Buffer.from(setup.raw, "utf8")).digest("hex"));
  // The bytes sent are the canonical JSON: sorted keys, no whitespace.
  assert.equal(setup.raw, canonicalJson(setup.body));
  assert.ok(!/[\n ]":|":\s|,\s"/.test(setup.raw));
  assert.deepEqual(Object.keys(JSON.parse(setup.raw)), Object.keys(JSON.parse(setup.raw)).sort());
  assert.equal(setup.key, setupIdempotencyKey(setup.body));
  assert.equal(main.key, "order-9");
  assert.deepEqual(job.after, [job.setupJob]);
  // The body the SDK builds for these packages is the one it sent.
  assert.equal(setupIdempotencyKey(setupBody(setup.body.image)), setup.key);
});

test("canonical JSON: sorted by code point, no whitespace, UTF-8 text as is", () => {
  assert.equal(canonicalJson({ b: [1, "x"], a: { d: null, c: true } }), '{"a":{"c":true,"d":null},"b":[1,"x"]}');
  assert.equal(canonicalJson({ "é": 1, z: 2, "\u{1F600}": 3, "\uFF5E": 4 }), '{"z":2,"é":1,"～":4,"😀":3}');
  assert.equal(canonicalJson({ s: 'q"\\\n\u0001é' }), '{"s":"q\\"\\\\\\n\\u0001é"}');
  assert.throws(() => canonicalJson({ x: NaN }), RangeError);
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
});

test("every call, item and client with the same packages shares one setup job", async () => {
  const f = server();
  const c1 = f.mk(), c2 = f.mk();
  const a = await c1.run("python a.py", { ...GPU, idempotencyKey: "msg-1" });
  const b = await c2.run("python b.py", { ...GPU, idempotencyKey: "msg-2" });
  const rs = await c2.runMany([{ command: "python c.py", ...GPU }, { command: "python d.py", ...GPU }, { command: "python e.py", ...GPU }],
    { parallel: 3, timeout: 0 }).catch((e) => e);
  assert.ok(rs instanceof PogoroError || Array.isArray(rs));
  const keys = new Set(f.st.posts.filter((p) => p.setup).map((p) => p.key));
  assert.equal(keys.size, 1);
  assert.equal(f.setups().length, 1);
  const mains = f.st.posts.filter((p) => !p.setup);
  assert.equal(mains.length, 5);
  assert.ok(mains.every((p) => JSON.stringify(p.body.after) === JSON.stringify([a.setupJob])));
  assert.equal(b.setupJob, a.setupJob);
  assert.deepEqual(f.setupCancels(), []);
});

test("two first calls at once submit one setup job (in one client, and across clients)", async () => {
  // One client: the lookup in flight is shared, so one setup POST.
  let f = server({ pre: async (r) => (r.setup ? (await new Promise((ok) => setTimeout(ok, 20)), null) : null) });
  let c = f.mk();
  const [x, y] = await Promise.all([c.run("python a.py", GPU), c.run("python b.py", GPU)]);
  assert.equal(f.st.posts.filter((p) => p.setup).length, 1);
  assert.equal(x.setupJob, y.setupJob);
  // Two clients: the server replays the first for the second.
  f = server();
  const [p, q] = await Promise.all([f.mk().run("python a.py", GPU), f.mk().run("python b.py", GPU)]);
  assert.equal(f.setups().length, 1);
  assert.equal(p.setupJob, q.setupJob);
  // A lookup that failed is dropped: the next call submits again.
  let first = true;
  f = server({ refuse: (r) => (r.setup && first ? ((first = false), apiErr(400, "invalid", "no")) : null) });
  c = f.mk();
  await assert.rejects(c.run("python a.py", GPU), (e) => e.status === 400);
  assert.ok((await c.run("python a.py", GPU)).setupJob);
});

test("no setup job is ever cancelled: refusal, lost answer then 429, abort, timeout, batch stop, CPU fallback", async () => {
  // A refused main submit.
  let f = server({ refuse: (r) => (!r.setup ? apiErr(402, "insufficient_credit", "top up") : null) });
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "K" }), (e) => e.status === 402);
  assert.deepEqual([f.st.cancels, f.setups()[0].status], [[], "queued"]);

  // The main job stored, its answer lost, then the retries get 429 (and 409, 503).
  for (const code of [429, 409, 503]) {
    let tries = 0;
    f = server({
      lose: (r) => !r.setup && tries++ === 0,
      pre: (r) => (r.m === "POST" && !r.setup && tries > 0 ? apiErr(code, code === 429 ? "rate_limited" : "x", "busy") : null),
    });
    await assert.rejects(f.mk({ maxRetries: 2 }).run("python t.py", { ...GPU, idempotencyKey: "K" }), (e) => e.status === code);
    assert.deepEqual(f.st.cancels, [], `lost then ${code}`);
  }

  // An abort and a timeout during invoke: the main job is cancelled, never its setup job.
  f = server();
  const ctl = new AbortController();
  const realSleep = (s, signal) => new Promise((ok, fail) => {
    const t = setTimeout(ok, 5);
    signal?.addEventListener("abort", () => { clearTimeout(t); fail(signal.reason); }, { once: true });
  });
  setTimeout(() => ctl.abort(new Error("stop")), 30);
  await assert.rejects(f.mk({ sleep: realSleep }).invoke("python t.py", { ...GPU, signal: ctl.signal }), /stop/);
  assert.deepEqual(f.setupCancels(), []);
  assert.equal(f.st.cancels.length, 1);
  f = server();
  await assert.rejects(f.mk({ sleep: realSleep }).invoke("python t.py", { ...GPU, timeout: 0.02 }), (e) => e.name === "WaitTimeout");
  assert.deepEqual(f.setupCancels(), []);
  assert.equal(f.st.cancels.length, 1);

  // A batch stopped by an item's error, then by an abort.
  f = server({ refuse: (r) => (!r.setup && /bad/.test(JSON.stringify(r.body.command)) ? apiErr(400, "invalid", "bad") : null) });
  const ctl2 = new AbortController();
  setTimeout(() => ctl2.abort(new Error("caller stop")), 40);
  await assert.rejects(f.mk({ sleep: realSleep }).runMany([{ command: "python bad.py", ...GPU }, { command: "python ok.py", ...GPU }],
    { parallel: 2, signal: ctl2.signal }), /caller stop/);
  assert.deepEqual(f.setupCancels(), []);

  // A CPU fallback after the GPU is refused.
  f = server({ refuse: (r) => (!r.setup && r.body.class ? apiErr(403, "identity_required", "GPU classes need a verified account") : null) });
  const cpu = await f.mk().run("python t.py", { gpuEnabled: true, packages: ["requests"], idempotencyKey: "K" });
  assert.match(cpu.fallback, /refused/);
  assert.deepEqual([f.st.cancels, f.setups()[0].status], [[], "queued"]);
});

test("a setup job that failed, was cancelled or is gone moves to :2, then :3, then setup_failed", async () => {
  const gone = new Set();
  const f = server({ read: (r) => (gone.has(r.p.split("/")[2]) ? apiErr(404, "not_found") : null) });
  const first = await f.mk().run("python t.py", GPU);
  const body = f.st.posts.find((p) => p.setup).body;
  const keys = [1, 2, 3].map((n) => setupIdempotencyKey(body, n));
  assert.equal(f.st.keys.get(keys[0]).id, first.setupJob);
  f.finish(first.setupJob, "failed");
  const second = await f.mk().run("python t.py", GPU);
  assert.notEqual(second.setupJob, first.setupJob);
  assert.equal(f.st.keys.get(keys[1]).id, second.setupJob);
  gone.add(second.setupJob); // its read answers 404
  const third = await f.mk().run("python t.py", GPU);
  assert.equal(f.st.keys.get(keys[2]).id, third.setupJob);
  f.finish(third.setupJob, "cancelled");
  const posts = f.st.posts.length;
  await assert.rejects(f.mk().run("python t.py", GPU),
    (e) => e instanceof PogoroError && e.code === "setup_failed" && e.message.includes(third.setupJob) && e.details.job_id === third.setupJob);
  assert.equal(f.st.posts.slice(posts).filter((p) => !p.setup).length, 0, "no GPU job waits on a dead setup job");
  assert.deepEqual(f.st.cancels, []);
  // Queued, running and succeeded are used as they are.
  for (const s of ["running", "succeeded"]) {
    const g = server();
    const a = await g.mk().run("python t.py", GPU);
    g.st.jobs.get(a.setupJob).status = s;
    g.st.artifacts = []; // succeeded, packages not listed yet
    assert.equal((await g.mk().run("python u.py", GPU)).setupJob, a.setupJob);
  }
});

test("a setup job's status read is retried, and one that cannot be read is raised, not guessed", async () => {
  let fails = 1;
  const flaky = (r, st) => (st.jobs.get(r.p.split("/")[2])?.setup && fails-- > 0 ? apiErr(503, "unavailable") : null);
  let f = server({ read: flaky });
  const a = await f.mk().run("python t.py", GPU);
  fails = 1;
  assert.equal((await f.mk({ maxRetries: 2 }).run("python u.py", GPU)).setupJob, a.setupJob);
  // Never readable: the read's error, and no GPU job sent.
  f = server({ read: (r, st) => (st.jobs.get(r.p.split("/")[2])?.setup ? apiErr(503, "unavailable") : null) });
  await f.mk().run("python t.py", GPU);
  const before = f.st.posts.length;
  await assert.rejects(f.mk({ maxRetries: 1 }).run("python u.py", GPU), (e) => e.status === 503);
  assert.equal(f.st.posts.slice(before).filter((p) => !p.setup).length, 0);
  // A garbled read is retried too.
  let garbled = 1;
  f = server({ read: (r, st) => (st.jobs.get(r.p.split("/")[2])?.setup && garbled-- > 0 ? json(200, { id: "x" }) : null) });
  const b = await f.mk().run("python t.py", GPU);
  garbled = 1;
  assert.equal((await f.mk({ maxRetries: 1 }).run("python u.py", GPU)).setupJob, b.setupJob);
});

test("a 5xx or a lost answer on the setup submit is retried with the same key and body", async () => {
  let fail = true, lost = true;
  const f = server({
    pre: (r) => (r.setup && fail ? ((fail = false), apiErr(503, "unavailable")) : null),
    lose: (r) => r.setup && lost && !(lost = false),
  });
  const job = await f.mk({ maxRetries: 3 }).run("python t.py", GPU);
  const sp = f.st.posts.filter((p) => p.setup);
  assert.ok(sp.length >= 2);
  assert.ok(sp.every((p) => p.key === sp[0].key && p.raw === sp[0].raw));
  assert.equal(f.setups().length, 1);
  assert.equal(job.setupJob, f.setups()[0].id);
});

test("a redelivery after the setup job succeeded replays the job, on a fresh client", async () => {
  const f = server();
  const first = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-5" });
  f.finish(first.setupJob, "succeeded");
  const jobs = f.st.n;
  const again = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "order-5" });
  assert.deepEqual([again.id, again.replayed, again.setupJob], [first.id, true, first.setupJob]);
  assert.equal(f.st.n, jobs, "no new job");
  assert.deepEqual(f.st.cancels, []);
  // Through runMany too.
  const [r] = await f.mk().runMany([{ command: "python t.py", ...GPU, idempotencyKey: "order-5" }], { timeout: 0 }).catch(() => [null]);
  assert.equal(f.st.n, jobs);
  void r;
  // A reused key that never waited for a setup job: the original error.
  const g = server();
  await g.mk().run("echo other", { idempotencyKey: "order-6" });
  await g.mk().run("python x.py", GPU);
  g.finish("j2", "succeeded");
  await assert.rejects(g.mk().run("python t.py", { ...GPU, idempotencyKey: "order-6" }), (e) => e.code === "idempotency_key_reused");
  assert.deepEqual(g.st.cancels, []);
  assert.equal(g.setups().length, 1);
});

test("a redelivery after a CPU fallback creates no setup job", async () => {
  for (const finished of [false, true]) {
    const f = server({ refuse: (r) => (!r.setup && r.body.class ? apiErr(403, "identity_required", "GPU classes need a verified account") : null) });
    const first = await f.mk().run("python t.py", { gpuEnabled: true, packages: ["requests"], idempotencyKey: "K-A" });
    if (finished) f.finish(f.setups()[0].id, "succeeded");
    for (let d = 0; d < 6; d++) {
      const j = await f.mk().run("python t.py", { gpuEnabled: true, packages: ["requests"], idempotencyKey: "K-A" });
      assert.deepEqual([j.id, j.replayed], [first.id, true]);
    }
    assert.equal(f.setups().length, 1, `setup finished: ${finished}`);
    assert.deepEqual(f.st.cancels, []);
  }
});

test("a 0.4.x redelivery whose stored job waits on an old setup key answers idempotency_key_reused", async () => {
  const f = server();
  // What 0.4.0 stored: a setup job under a random key, and the job waiting for it.
  const c = f.mk();
  await f.mk().run("python t.py", { ...GPU, idempotencyKey: "probe" });
  const s = await c.submit(f.st.posts.find((p) => p.setup).body, { idempotencyKey: "old-random-key" });
  const stored = { ...f.st.posts.find((p) => p.key === "probe").body, after: [s.id] };
  await c.submit(stored, { idempotencyKey: "msg-9" });
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-9" }), (e) => e.code === "idempotency_key_reused");
  assert.deepEqual(f.st.cancels, []);
});

test("the pgr-setup: prefix is the SDK's; a 128-character key works", async () => {
  const f = server();
  const c = f.mk();
  const reserved = "pgr-setup:" + "a".repeat(64);
  await assert.rejects(c.run("echo hi", { idempotencyKey: reserved }), RangeError);
  await assert.rejects(c.submit({ image: "i", command: ["true"] }, { idempotencyKey: "pgr-setup:x" }), RangeError);
  await assert.rejects(c.runMany([{ command: "echo", idempotencyKey: reserved }]), RangeError);
  assert.equal(f.st.posts.length, 0);
  const long = "k".repeat(128);
  assert.equal(checkIdempotencyKey(long), long);
  const job = await c.run("python t.py", { ...GPU, idempotencyKey: long });
  assert.equal(f.st.posts.at(-1).key, long);
  assert.match(f.st.posts.find((p) => p.setup).key, /^pgr-setup:[0-9a-f]{64}$/);
  f.finish(job.setupJob, "succeeded");
  assert.equal((await f.mk().run("python t.py", { ...GPU, idempotencyKey: long })).id, job.id);
});

test("the cross-SDK test vector: the shared fixture's setup job has the pinned key", async () => {
  const { readFileSync } = await import("node:fs");
  const ex = JSON.parse(readFileSync(new URL("./shared/gpu_setup.json", import.meta.url), "utf8")).example;
  const want = "pgr-setup:3105a0b2f810ab6cbfbd7c91f3288348b53c23ed23f3c45a1a24bac4a7a7eb9f";
  assert.equal(setupIdempotencyKey(ex.setup_job), want);
  assert.equal(setupIdempotencyKey(ex.setup_job, 2), want + ":2");
  // The body this SDK builds for the fixture is that one, so it sends that key.
  const { cudaLibs } = await import("../src/node.js");
  const ps = gpuSetup.packageSet(ex.image, ex.packages, cudaLibs.detect("python video.py", ex.sources, ex.packages), { knownImage: true });
  assert.equal(setupIdempotencyKey(gpuSetup.setupJob(ps, ex.setup_job.project_id)), want);
});
