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
function server({ pre = () => null, refuse = () => null, lose = () => false, read = () => null, storage = () => null, cpuAlias = false } = {}) {
  const st = { keys: new Map(), jobs: new Map(), posts: [], cancels: [], n: 0, artifacts: [] };
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "storage.example") return (await storage(u, init)) ?? new Response(new Uint8Array([1]), { status: 206 });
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
      // cpuAlias: as the production server does, a key with no record is answered with the
      // job stored under `<key>:cpu` (the CPU fallback key of 0.4.0).
      let prev = st.keys.get(key) ?? (cpuAlias ? st.keys.get(key + ":cpu") : undefined);
      const replay = Boolean(prev);
      if (prev && prev.raw !== init.body) return apiErr(422, "idempotency_key_reused", "another body");
      if (!prev) {
        // No await between the lookup and the store: concurrent submits with one key make one job.
        const r = refuse(req, st);
        if (r) return r;
        // As the server's parseAfter: an `after` id that is no job of the account, or one that
        // already failed or was cancelled, is refused (checked after the key, so it stores nothing).
        const badDep = (id) => !st.jobs.has(id) || ["failed", "cancelled"].includes(st.jobs.get(id).status);
        if ((body.after ?? []).some(badDep)) return apiErr(422, "invalid_request", "after: a listed job was not found, failed or was cancelled");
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
  // Queued and running are used as they are.
  const g = server();
  const a = await g.mk().run("python t.py", GPU);
  g.st.jobs.get(a.setupJob).status = "running";
  assert.equal((await g.mk().run("python u.py", GPU)).setupJob, a.setupJob);
});

test("a setup job that succeeded is used only while its packages are stored", async () => {
  const f = server();
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "seed" });
  f.finish(a.setupJob, "succeeded");
  // Stored: no setup job at all.
  assert.equal((await f.mk().run("python t.py", { ...GPU, idempotencyKey: "two" })).setupJob, undefined);
  // Deleted since: the succeeded one is no use, the next key gets a new one.
  f.st.artifacts.length = 0;
  const b = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "new" });
  assert.notEqual(b.setupJob, a.setupJob);
  assert.match(f.st.jobs.get(b.setupJob).key, /:2$/);
  assert.deepEqual(f.st.cancels, []);
});

test("a redelivery after the packages were deleted replays the job that waited for the passed-over setup job", async () => {
  const f = server();
  // A waited for setup job j1, which succeeded and stored the packages; they are deleted since.
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-1" });
  f.finish(a.setupJob, "succeeded");
  f.st.artifacts.length = 0;
  const mains = () => [...f.st.jobs.values()].filter((j) => !j.setup).length;
  const before = mains();
  // The redelivery passes j1 over (its packages are gone) and starts one under :2; its own
  // body names the new one, so it is answered reused, then without a setup job (reused),
  // then with j1: A's job.
  const b = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-1" });
  assert.deepEqual([b.id, b.replayed, b.setupJob, mains()], [a.id, true, a.setupJob, before]);
  // The same after :2 has also succeeded and lost its packages: j1 is still found.
  f.finish(setupJobs(f)[1].id, "succeeded");
  f.st.artifacts.length = 0;
  const c = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-1" });
  assert.deepEqual([c.id, c.replayed, mains()], [a.id, true, before]);
  // Every setup key used up with packages gone: a fresh call says so.
  f.finish(setupJobs(f)[2].id, "succeeded");
  f.st.artifacts.length = 0;
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-2" }),
    (e) => e.code === "setup_failed" && /packages they stored are gone/.test(e.message) && e.details.job_id === setupJobs(f)[2].id);
  assert.deepEqual(f.st.cancels, []);
});
const setupJobs = (f) => f.setups().sort((x, y) => Number(x.id.slice(1)) - Number(y.id.slice(1)));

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

// -- final review --------------------------------------------------------------------------
const realSleep = (s, signal) => new Promise((ok, fail) => {
  const t = setTimeout(ok, Math.min(s, 0.01) * 1000);
  signal?.addEventListener("abort", () => { clearTimeout(t); fail(signal.reason); }, { once: true });
});

/** Packages stored by an earlier setup job, and key K first sent while they were (no setup job). */
async function storedWorld(o = {}) {
  const f = server(o);
  const s = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "seed" });
  f.finish(s.setupJob, "succeeded");
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "K" });
  assert.equal(a.setupJob, undefined);
  return { f, a };
}

test("B1: only a clear answer counts as packages not stored; a passing failure is retried, then thrown", async () => {
  const notStored = [
    ["artifact URL 404", (u) => null, (p) => /\/artifacts\/[^/]+\/get$/.test(p) && apiErr(404, "not_found")],
    ["storage 404", () => new Response("", { status: 404 })],
    ["S3 NoSuchKey", () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 403, headers: { "content-type": "application/xml" } })],
  ];
  for (const [label, storage, api] of notStored) {
    const { f, a } = await storedWorld();
    const c = f.mk({ fetch: async (u, i) => (api?.(new URL(u).pathname)) || (new URL(u).host === "storage.example" && storage?.()) || f.fetch(u, i) });
    // Not stored: a setup job is looked up, and the body that waits for it replays nothing,
    // so the body without it is sent again (S1), which replays the first job.
    const b = await c.run("python t.py", { ...GPU, idempotencyKey: "K" });
    assert.deepEqual([b.id, b.replayed], [a.id, true], label);
  }
  // 416 is an empty file, which is stored.
  {
    const { f, a } = await storedWorld({ storage: () => new Response("", { status: 416 }) });
    assert.equal((await f.mk().run("python t.py", { ...GPU, idempotencyKey: "K" })).id, a.id);
    assert.equal(f.st.posts.filter((p) => p.setup).length, 1);
  }
  const passing = [
    ["storage 503", () => new Response("busy", { status: 503 }), 503],
    ["storage 429", () => new Response("slow", { status: 429 }), 429],
    ["storage connection", () => { throw new TypeError("fetch failed"); }, 0],
    ["storage 403", () => new Response("denied", { status: 403 }), 403],
  ];
  for (const [label, fail, status] of passing) {
    const { f } = await storedWorld();
    let n = 0;
    const c = f.mk({ maxRetries: 2, fetch: async (u, i) => (new URL(u).host === "storage.example" ? (n++, fail()) : f.fetch(u, i)) });
    const before = f.st.posts.length;
    await assert.rejects(c.run("python t.py", { ...GPU, idempotencyKey: "K" }), (e) => e.status === status && e.code !== "idempotency_key_reused", label);
    assert.equal(n, status === 403 ? 1 : 3, `${label}: tries`);
    assert.equal(f.st.posts.length, before, `${label}: nothing submitted`);
  }
  // Retried, then stored: the first job replays.
  {
    const { f, a } = await storedWorld();
    let n = 0;
    const c = f.mk({ maxRetries: 2, fetch: async (u, i) => (new URL(u).host === "storage.example" && n++ === 0 ? new Response("busy", { status: 503 }) : f.fetch(u, i)) });
    assert.equal((await c.run("python t.py", { ...GPU, idempotencyKey: "K" })).id, a.id);
  }
});

test("B3: a limit or rate limit on the resend's setup lookup is thrown, not read as no setup job", async () => {
  for (const [code, status] of [["key_limit_reached", 429], ["rate_limited", 429]]) {
    const f = server();
    const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "m1" });
    f.finish(a.setupJob, "succeeded");
    const c = f.mk({ fetch: async (u, i) => (isSetup(i?.body ? JSON.parse(i.body) : null) ? apiErr(status, code, "limit") : f.fetch(u, i)) });
    await assert.rejects(c.run("python t.py", { ...GPU, idempotencyKey: "m1" }), (e) => e.status === status && e.code === code);
  }
});

test("S1: a body sent waiting for a setup job that answers reused is sent again without it", async () => {
  const f = server();
  const g = server();
  await g.mk().run("python t.py", GPU); // the packages, as another setup job stored them
  for (const o of g.st.posts.find((p) => p.setup).body.outputs) f.st.artifacts.push({ id: "a" + o.artifact, name: o.artifact, project_id: "p1", version: "v1" });
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "K" });
  assert.equal(a.setupJob, undefined);
  f.st.artifacts.length = 0; // the packages are gone: this call waits for a setup job
  const n = f.st.n;
  const b = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "K" });
  assert.deepEqual([b.id, b.replayed, b.setupJob], [a.id, true, undefined]);
  assert.equal(f.st.n, n + 1, "only the setup job is new; no second GPU job");
  assert.deepEqual(f.st.cancels, []);
});

test("S2: callers sharing a lookup share its error, and an aborted caller leaves at once", async () => {
  let tries = 0;
  const f = server({ pre: (r) => (r.setup ? (tries++, apiErr(503, "unavailable")) : null) });
  const c = f.mk({ maxRetries: 2 });
  const rs = await Promise.allSettled(Array.from({ length: 10 }, () => c.run("python t.py", GPU)));
  assert.ok(rs.every((r) => r.status === "rejected" && r.reason.status === 503));
  assert.equal(tries, 3, "one lookup with its retries");
  // Abort while the shared lookup is in flight.
  let release;
  const gate = new Promise((ok) => (release = ok));
  const g = server({ pre: async (r) => (r.setup ? (await gate, null) : null) });
  const d = g.mk({ sleep: realSleep });
  const ctl = new AbortController();
  const p1 = d.invoke("python t.py", { ...GPU, signal: ctl.signal });
  const p2 = d.run("python t.py", { ...GPU, signal: ctl.signal });
  const p3 = d.run("python t.py", GPU);
  p1.catch(() => {}); p2.catch(() => {});
  await new Promise((ok) => setTimeout(ok, 20));
  ctl.abort(new Error("stop"));
  const early = await Promise.race([Promise.allSettled([p1, p2]).then(() => "left"), new Promise((ok) => setTimeout(() => ok("waiting"), 100))]);
  assert.equal(early, "left");
  release();
  await assert.rejects(p1, /stop/);
  await assert.rejects(p2, /stop/);
  assert.ok((await p3).setupJob);
  assert.equal(g.st.posts.filter((p) => !p.setup).length, 1, "the aborted callers sent no GPU job");
  assert.deepEqual(g.st.cancels, []);
});

test("S3: a redelivery after a CPU fallback replays it before looking up a setup job", async () => {
  const refuse = (r) => (!r.setup && /^gpu/.test(r.body.class ?? "") ? apiErr(422, "invalid_request", "no GPU hosts are online") : null);
  const f = server({ refuse });
  const g = server();
  await g.mk().run("python t.py", GPU);
  for (const o of g.st.posts.find((p) => p.setup).body.outputs) f.st.artifacts.push({ id: "a" + o.artifact, name: o.artifact, project_id: "p1", version: "v1" });
  const opts = { gpuEnabled: true, packages: ["requests"], idempotencyKey: "K" };
  const a = await f.mk().run("python t.py", opts);
  assert.match(a.fallback, /refused/);
  const b = await f.mk().run("python t.py", opts);
  assert.deepEqual([b.id, b.replayed], [a.id, true]);
  assert.equal(f.st.posts.filter((p) => p.setup).length, 0, "no setup job submitted");
});

test("a 0.4.0 CPU fallback (under K:cpu) redelivered on this version replays, as the server answers K with it", async () => {
  const refuse = (r) => (!r.setup && /^gpu/.test(r.body.class ?? "") ? apiErr(422, "invalid_request", "no GPU hosts are online") : null);
  const f = server({ refuse, cpuAlias: true });
  // What 0.4.0 stored: the CPU fallback under `K:cpu`. Its body is the one this version sends.
  const probe = server({ refuse });
  await probe.mk().run("python t.py", { gpuEnabled: true, idempotencyKey: "probe" });
  const cpuBody = probe.st.posts.at(-1).body;
  // Sent past the SDK's key check, which now refuses a caller key ending in `:cpu`.
  const old = (await f.mk().exchange("POST", "/jobs", cpuBody, undefined, { idempotencyKey: "K:cpu" })).data;
  const n = f.st.n;
  const b = await f.mk().run("python t.py", { gpuEnabled: true, idempotencyKey: "K" });
  assert.deepEqual([b.id, b.replayed, f.st.n], [old.id, true, n]);
});

test("canonicalJson takes only what every SDK writes the same", () => {
  for (const bad of [0.5, 1e21, -0, 2 ** 53, NaN, Infinity]) assert.throws(() => canonicalJson({ x: bad }), RangeError, String(bad));
  for (const bad of [new Date(0), new Map(), new (class X {})()]) assert.throws(() => canonicalJson({ x: bad }), TypeError);
  assert.throws(() => canonicalJson("\ud800"), RangeError);
  assert.equal(canonicalJson({ x: Object.assign(Object.create(null), { b: 1 }) }), '{"x":{"b":1}}');
  assert.equal(canonicalJson([2 ** 53 - 1, -5, 0]), "[9007199254740991,-5,0]");
});

test("package set keys sort by code point, as Python does (the shared vector is unchanged)", () => {
  // Python: sorted(["\U0001F600pkg", "\uFF5Epkg", "apkg"]) puts U+FF5E before U+1F600 (UTF-16 order would not).
  assert.equal(gpuSetup.packageSet("img", ["\u{1F600}pkg", "\uFF5Epkg", "apkg"], [], { knownImage: false }).key, "6c7ef2a0c4ecfc7fd537cc95");
});

test("a /get answer with no URL is retried like a failed read, then thrown as decode", async () => {
  let noUrl = 1;
  const pre = (r) => (r.m === "GET" && /\/get$/.test(r.p) && noUrl-- > 0 ? json(200, {}) : null);
  const f = server({ pre });
  const seed = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "seed" });
  f.finish(seed.setupJob, "succeeded");
  // Stored, read on the second try: no setup job.
  const a = await f.mk({ maxRetries: 2 }).run("python t.py", { ...GPU, idempotencyKey: "a" });
  assert.equal(a.setupJob, undefined);
  noUrl = Infinity;
  await assert.rejects(f.mk({ maxRetries: 1 }).run("python t.py", { ...GPU, idempotencyKey: "b" }), (e) => e instanceof PogoroError && e.code === "decode");
});

// 0.4.2: regression tests from the last adversarial review (N1, N2, N3) and the follow-ups.
const mainJobs = (f) => [...f.st.jobs.values()].filter((j) => !j.setup);
// A main POST's bytes without its `after` (the resends may change only that).
const cutAfter = (raw) => raw.replace(/,?"after":\[[^\]]*\]/, "");

/**
 * `client` stored a job under key K waiting for setup job :1; then :1, :2 and :3 each
 * succeeded and lost their packages.
 */
async function allKeysGone(f, K, opts = GPU, client = f.mk()) {
  const a = await client.run("python t.py", { ...opts, idempotencyKey: K });
  f.finish(a.setupJob, "succeeded");
  for (let i = 0; i < 2; i++) {
    f.st.artifacts.length = 0;
    await f.mk().run("python t.py", opts); // a keyless call that needs the same packages: the next key
    for (const j of f.setups()) if (j.status === "queued") f.finish(j.id, "succeeded");
  }
  f.st.artifacts.length = 0;
  assert.equal(f.setups().length, 3);
  return a;
}

test("N1: every setup key passed over, and a key this client stored replays its first job before setup_failed is thrown", async () => {
  const f = server();
  const c = f.mk();
  const a = await allKeysGone(f, "msg-1", GPU, c);
  const aRaw = f.st.posts.find((p) => p.key === "msg-1").raw;
  const [mains, posts] = [mainJobs(f).length, f.st.posts.length];
  const b = await c.run("python t.py", { ...GPU, idempotencyKey: "msg-1" });
  assert.deepEqual([b.id, b.replayed, b.setupJob, mainJobs(f).length], [a.id, true, a.setupJob, mains]);
  const sent = f.st.posts.slice(posts).filter((p) => !p.setup);
  // The body without a setup job, then the passed-over one A waited for.
  assert.equal(sent.length, 2);
  assert.ok(sent.every((p) => p.key === "msg-1" && cutAfter(p.raw) === cutAfter(aRaw)), "only `after` differs from A's bytes");
  assert.deepEqual(f.st.cancels, []);
  // A keyless call in the same state: setup_failed, and not one main POST.
  let before = f.st.posts.length;
  await assert.rejects(c.run("python t.py", GPU), (e) => e.code === "setup_failed");
  assert.equal(f.st.posts.slice(before).filter((p) => !p.setup).length, 0);
  // The same key on another client, which does not know it has a record: setup_failed as in
  // 0.4.1, and not one main POST (a key with no record would make a job from it).
  before = f.st.posts.length;
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-1" }), (e) => e.code === "setup_failed");
  assert.equal(f.st.posts.slice(before).filter((p) => !p.setup).length, 0);
});

test("N1: a fresh key whose package set used up every setup key gets setup_failed and makes no job", async () => {
  const f = server();
  await allKeysGone(f, "seed");
  const [mains, posts] = [mainJobs(f).length, f.st.posts.length];
  await assert.rejects(f.mk().run("python t.py", { ...GPU, idempotencyKey: "fresh" }),
    (e) => e instanceof PogoroError && e.code === "setup_failed" && e.details.job_id === setupJobs(f)[2].id);
  assert.equal(mainJobs(f).length, mains, "no main job made");
  // Not one main POST: only a key known to have a record gets a resend.
  assert.equal(f.st.posts.slice(posts).filter((p) => !p.setup).length, 0);
  assert.equal(f.st.keys.has("fresh"), false);
  assert.deepEqual(f.st.cancels, []);
});

test("N1: the replay works when the passed-over setup jobs are mixed (failed and gone), and in auto mode", async () => {
  // A waited for :1, which failed; :2 and :3 succeeded and lost their packages.
  const f = server();
  const c = f.mk();
  const a = await c.run("python t.py", { ...GPU, idempotencyKey: "mix" });
  f.finish(a.setupJob, "failed");
  for (let i = 0; i < 2; i++) {
    f.st.artifacts.length = 0;
    await f.mk().run("python t.py", GPU);
    for (const j of f.setups()) if (j.status === "queued") f.finish(j.id, "succeeded");
  }
  f.st.artifacts.length = 0;
  const mains = mainJobs(f).length;
  const b = await c.run("python t.py", { ...GPU, idempotencyKey: "mix" });
  assert.deepEqual([b.id, b.replayed, mainJobs(f).length], [a.id, true, mains]);
  // Auto mode: A ran on the GPU waiting for :1; all three keys gone since.
  const g = server();
  const auto = { gpuEnabled: true, packages: ["requests"] };
  const h = g.mk();
  const e = await allKeysGone(g, "auto-1", auto, h);
  const n = mainJobs(g).length;
  const d = await h.run("python t.py", { ...auto, idempotencyKey: "auto-1" });
  assert.deepEqual([d.id, d.replayed, mainJobs(g).length], [e.id, true, n]);
});

test("N2: setup_failed counts the setup jobs that are gone and those that ended, whatever the order", async () => {
  for (const order of [["failed", "failed", "succeeded"], ["succeeded", "succeeded", "failed"]]) {
    const f = server();
    for (const status of order) {
      f.st.artifacts.length = 0;
      await f.mk().run("python t.py", GPU);
      f.finish(f.setups().find((j) => j.status === "queued").id, status);
    }
    f.st.artifacts.length = 0;
    const gone = order.filter((s) => s === "succeeded").length, dead = 3 - gone;
    await assert.rejects(f.mk().run("python t.py", GPU), (e) => {
      assert.equal(e.code, "setup_failed");
      assert.match(e.message, new RegExp(`${gone === 1 ? "1 setup job" : `${gone} setup jobs`} succeeded, but the packages ${gone === 1 ? "it" : "they"} stored are gone`));
      assert.match(e.message, new RegExp(`${dead === 1 ? "1 setup job" : `${dead} setup jobs`} ended without installing them`));
      assert.match(e.message, new RegExp(`the last was ${setupJobs(f)[2].id}\\b`));
      assert.equal(e.details.job_id, setupJobs(f)[2].id);
      return true;
    }, order.join(","));
  }
});

test("N3: a redelivery whose first setup job failed replays its first job", async () => {
  const f = server();
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-f" });
  const aRaw = f.st.posts.find((p) => p.key === "msg-f").raw;
  f.finish(a.setupJob, "failed");
  f.finish(a.id, "cancelled"); // the server's sweeper: dependency_failed
  const [mains, posts] = [mainJobs(f).length, f.st.posts.length];
  const b = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-f" });
  assert.deepEqual([b.id, b.replayed, b.setupJob, mainJobs(f).length], [a.id, true, a.setupJob, mains]);
  // The body for the new setup job (:2), without one, then with the failed one: at most 1 + 1 + 3.
  const sent = f.st.posts.slice(posts).filter((p) => !p.setup);
  assert.ok(sent.length <= 5, `bounded: ${sent.length}`);
  assert.ok(sent.every((p) => cutAfter(p.raw) === cutAfter(aRaw)));
  assert.deepEqual(f.st.cancels, []);
  // Every setup key failed: still the first job, on the client that stored it.
  const g = server();
  const gc = g.mk();
  const c = await gc.run("python t.py", { ...GPU, idempotencyKey: "msg-g" });
  g.finish(c.setupJob, "failed");
  for (let i = 0; i < 2; i++) {
    await g.mk().run("python t.py", GPU);
    g.finish(g.setups().find((j) => j.status === "queued").id, "failed");
  }
  const d = await gc.run("python t.py", { ...GPU, idempotencyKey: "msg-g" });
  assert.deepEqual([d.id, d.replayed], [c.id, true]);
});

test("a setup job that is lost or preempted is used: the server queues it again", async () => {
  for (const status of ["lost", "preempted"]) {
    const f = server();
    const a = await f.mk().run("python t.py", GPU);
    f.st.jobs.get(a.setupJob).status = status;
    const b = await f.mk().run("python u.py", GPU);
    assert.equal(b.setupJob, a.setupJob, status);
    assert.equal(f.setups().length, 1, status);
  }
});

test("isGpuClass reads a job's class; request bodies treat only GPU_CLASSES as GPU classes, as 0.4.1", async () => {
  const { isGpuClass, GPU_CLASSES } = await import("../src/node.js");
  assert.deepEqual([isGpuClass("gpu.xl"), isGpuClass("gpu.s"), isGpuClass("gpux"), isGpuClass(""), isGpuClass(undefined)], [true, true, false, false, false]);
  assert.deepEqual(GPU_CLASSES, ["gpu.s", "gpu.m", "gpu.l"]);
  // gpu.xl is not in GPU_CLASSES: no setup job, and emulateGpu does not refuse it (0.4.1's bodies).
  const f = server();
  const job = await f.mk().run("echo hi", { jobClass: "gpu.xl", runtime: "pytorch" });
  const main = f.st.posts.find((p) => !p.setup).body;
  assert.equal(main.class, "gpu.xl");
  assert.equal(job.setupJob, undefined);
  assert.equal(f.setups().length, 0);
  assert.doesNotThrow(() => f.mk().prepare("python t.py", { jobClass: "gpu.xl", emulateGpu: true }));
  assert.throws(() => f.mk().prepare("python t.py", { jobClass: "gpu.s", emulateGpu: true }), /emulateGpu runs on CPUs/);
});

test("a call aborted while its setup lookup is under way may still submit the setup job, even as the only caller", async () => {
  let release, gate = null;
  const f = server({ read: async () => { if (gate) await gate; return null; } });
  const first = await f.mk().run("python t.py", GPU);
  f.finish(first.setupJob, "failed");
  gate = new Promise((r) => (release = r));
  const ctl = new AbortController();
  const p = f.mk().run("python t.py", { ...GPU, signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 20)); // reading :1's status
  ctl.abort(new Error("stop"));
  await assert.rejects(p, /stop/);
  const mains = mainJobs(f).length;
  release();
  await new Promise((r) => setTimeout(r, 50));
  // The lookup went on: :2 was submitted (and left to run), but no GPU job.
  assert.equal(f.setups().length, 2);
  assert.equal(mainJobs(f).length, mains);
  assert.deepEqual(f.st.cancels, []);
});

test("N3, packages stored again: a redelivery whose first setup job failed replays its first job", async () => {
  // A waited for :1, which failed (the server cancelled A); a later call's :2 succeeded, so the
  // packages are stored when A is delivered again: its body is sent without a setup job.
  const f = server();
  const a = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-s" });
  const aRaw = f.st.posts.find((p) => p.key === "msg-s").raw;
  f.finish(a.setupJob, "failed");
  f.finish(a.id, "cancelled");
  const other = await f.mk().run("python t.py", GPU);
  f.finish(other.setupJob, "succeeded");
  const [mains, posts] = [mainJobs(f).length, f.st.posts.length];
  const b = await f.mk().run("python t.py", { ...GPU, idempotencyKey: "msg-s" });
  assert.deepEqual([b.id, b.replayed, b.setupJob, mainJobs(f).length], [a.id, true, a.setupJob, mains]);
  // Without a setup job, with :2's (reused), then with the failed :1: bounded, only `after` differs.
  const sent = f.st.posts.slice(posts).filter((p) => !p.setup);
  assert.ok(sent.length <= 1 + 3, `bounded: ${sent.length}`);
  assert.ok(sent.every((p) => p.key === "msg-s" && cutAfter(p.raw) === cutAfter(aRaw)));
  assert.deepEqual(f.st.cancels, []);
});

test("N1: a key this client only saw replayed, or stored more than 23 hours ago, gets setup_failed and no main POST", async () => {
  const f = server();
  const c = f.mk();
  const a = await allKeysGone(f, "seen", GPU, f.mk());
  // This client sees the key only as a replay (the record may be about to expire).
  f.st.artifacts.push(...new Set(f.st.posts.filter((p) => p.setup).flatMap((p) => p.body.outputs.map((o) => o.artifact))));
  const r = await c.submit(f.st.posts.find((p) => p.key === "seen").body, { idempotencyKey: "seen" });
  assert.deepEqual([r.id, r.replayed], [a.id, true]);
  f.st.artifacts.length = 0;
  const posts = f.st.posts.length;
  await assert.rejects(c.run("python t.py", { ...GPU, idempotencyKey: "seen" }), (e) => e.code === "setup_failed");
  assert.equal(f.st.posts.slice(posts).filter((p) => !p.setup).length, 0);
  // A key this client stored, 23 hours later by the wall clock (the server's), whatever the
  // monotonic clock says (it may stop while the machine sleeps): the record may have expired.
  const now = Date.now;
  const later = async (ms, key) => {
    const g = server();
    const h = g.mk();
    await allKeysGone(g, key, GPU, h);
    Date.now = () => now() + ms;
    try {
      const posts = g.st.posts.length;
      const out = await h.run("python t.py", { ...GPU, idempotencyKey: key }).then((j) => j.replayed, (e) => e.code);
      return [out, g.st.posts.slice(posts).filter((p) => !p.setup).length, g.st.cancels.length];
    } finally {
      Date.now = now;
    }
  };
  assert.deepEqual(await later(23 * 3600 * 1000 + 1000, "old"), ["setup_failed", 0, 0]);
  // The wall clock set back: how long it has been is unknown, so the same.
  assert.deepEqual(await later(-60 * 1000, "back"), ["setup_failed", 0, 0]);
  // Within the window the key's first job is replayed.
  assert.deepEqual(await later(22 * 3600 * 1000, "recent"), [true, 2, 0]);
  assert.deepEqual(f.st.cancels, []);
});

test("N1: the key's record is checked again just before the first resend, not only when the call starts", async () => {
  // Both clocks are moved forward by `skew` ms. performance.now is read-only on Node 18's
  // performance object: shadow it with an own property, then put it back.
  const H = 3600 * 1000;
  let skew = 0;
  const wall = Date.now;
  const own = Object.getOwnPropertyDescriptor(performance, "now");
  const mono = performance.now.bind(performance);
  Date.now = () => wall() + skew;
  Object.defineProperty(performance, "now", { value: () => mono() + skew, configurable: true, writable: true });
  // K is stored at 0; the redelivery starts at 22.5 hours, and `pause` passes while the call
  // waits: during its first GET /artifacts (a machine asleep), or in onEstimate.
  const redeliver = async (opts, pause, { onEstimate = false } = {}) => {
    skew = 0;
    let armed = false;
    const wait = () => { if (armed) { skew += pause; armed = false; } };
    const f = server({ pre: (r) => { if (!onEstimate && r.m === "GET" && r.p === "/artifacts") wait(); return null; } });
    const c = f.mk();
    // resources: "auto" keeps a job that installs packages on CPUs, but takes a GPU for CUDA
    // code whose library (CuPy) a setup job installs.
    const sources = { "t.py": "import torch\nimport cupy\nx = torch.zeros(1).cuda()\n" };
    const call = onEstimate ? { gpuEnabled: true, resources: "auto", sources, onEstimate: () => { wait(); return true; } } : opts;
    const a = await allKeysGone(f, "late", call, c);
    skew = 22.5 * H;
    armed = true;
    const [mains, posts] = [mainJobs(f).length, f.st.posts.length];
    const out = await c.run("python t.py", { ...call, idempotencyKey: "late" }).then((j) => (j.id === a.id && j.replayed ? "replayed" : j.id), (e) => e.code);
    return [out, f.st.posts.slice(posts).filter((p) => !p.setup).length, mainJobs(f).length - mains, f.st.cancels.length];
  };
  const AUTO = { gpuEnabled: true, packages: ["requests"] };
  try {
    // Over 23 hours by the time of the resend: setup_failed and not one main POST.
    assert.deepEqual(await redeliver(GPU, 2 * H), ["setup_failed", 0, 0, 0]);
    assert.deepEqual(await redeliver(AUTO, 2 * H), ["setup_failed", 0, 0, 0]);
    assert.deepEqual(await redeliver(AUTO, 2 * H, { onEstimate: true }), ["setup_failed", 0, 0, 0]);
    // Still inside the window: the first job is replayed, and no job is made.
    const [gpu, gpuPosts] = await redeliver(GPU, 5 * 60 * 1000);
    assert.equal(gpu, "replayed");
    assert.ok(gpuPosts > 0);
    for (const o of [[AUTO, {}], [AUTO, { onEstimate: true }]]) {
      const [out, , made, cancels] = await redeliver(o[0], 5 * 60 * 1000, o[1]);
      assert.deepEqual([out, made, cancels], ["replayed", 0, 0]);
    }
  } finally {
    Date.now = wall;
    if (own) Object.defineProperty(performance, "now", own);
    else delete performance.now;
  }
});
