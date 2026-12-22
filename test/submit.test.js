// Idempotent job submits and split jobs (`parts`), against a scripted fake coordinator. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  Client, IdempotencyKeyReused, KeyLimitExceeded, PogoroError, Result, fallbackIdempotencyKey, myShare, part, remote,
  shareBounds, splitFields, markParts, readsParts, setupIdempotencyKey, checkIdempotencyKey,
} from "../src/node.js";

const JOB = { id: "j1", status: "queued", image: "img", cpu: 1, ram_mb: 2048 };
const JOB_SIZE = { max_cpu: 16, max_ram_mb: 65536, ram_step_mb: 64, max_parts: 8, tick_seconds: 30, cpu_price_per_hour_micros: 20000, ram_price_per_gb_hour_micros: 5000, gpu_classes: [{ name: "gpu.s", price_per_tick_micros: 900 }] };

/**
 * Answers POST /v1/jobs from `script` ([status, body, headers]), one entry per
 * request; "drop" closes the connection without an answer. With the script empty,
 * a submit succeeds.
 */
async function fake(t, script = []) {
  const st = { script, seen: [] };
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      st.seen.push({ method: req.method, path: req.url, key: req.headers["idempotency-key"], body: raw ? JSON.parse(raw) : null });
      const send = (code, obj, headers = {}) => {
        res.writeHead(code, { ...headers, "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && req.url === "/v1/job-size") return send(200, JOB_SIZE);
      if (req.method === "GET" && req.url.startsWith("/v1/jobs/j1/logs")) return send(200, { chunks: [], next_seq: 0 });
      if (req.method === "GET" && req.url === "/v1/jobs/j1") return send(200, { ...JOB, status: "succeeded" });
      if (req.method !== "POST" || req.url !== "/v1/jobs") return send(404, { error: { code: "not_found", message: "no" } });
      const step = st.script.length ? st.script.shift() : [201, JOB];
      if (step === "drop") return req.socket.destroy();
      send(...step);
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); }));
  st.url = `http://127.0.0.1:${srv.address().port}`;
  st.client = (opts = {}) => new Client(st.url, "pgr_u_T", { sleep: async () => {}, ...opts });
  st.submits = () => st.seen.filter((s) => s.method === "POST" && s.path === "/v1/jobs");
  return st;
}

const err = (status, code, message = "x", extra = {}) => [status, { error: { code, message, details: {}, ...extra } }];

// -- idempotency keys -----------------------------------------------------------
test("every submit gets its own random key", async (t) => {
  const f = await fake(t);
  const c = f.client();
  await c.run("echo a");
  await c.run("echo a");
  const keys = f.submits().map((s) => s.key);
  assert.equal(keys.length, 2);
  for (const k of keys) assert.match(k, /^[0-9a-f]{32}$/);
  assert.notEqual(keys[0], keys[1]);
});

test("a dropped connection and 5xx are retried with the same key", async (t) => {
  const f = await fake(t, ["drop", err(500, "internal"), err(502, "bad_gateway"), [201, JOB, { "Idempotent-Replayed": "true" }]]);
  const job = await f.client().run("echo a");
  assert.equal(job.id, "j1");
  assert.equal(job.replayed, true);
  assert.equal(f.submits().length, 4);
  assert.equal(new Set(f.submits().map((s) => s.key)).size, 1);
});

test("a first answer is not marked replayed", async (t) => {
  const f = await fake(t);
  assert.equal((await f.client().run("echo a")).replayed, false);
});

test("the caller's key is sent as is and checked before sending", async (t) => {
  const f = await fake(t);
  const c = f.client();
  await c.run("echo a", { idempotencyKey: "queue:msg-1.A_b" });
  assert.equal(f.submits()[0].key, "queue:msg-1.A_b");
  assert.ok(!("idempotencyKey" in f.submits()[0].body) && !("idempotency_key" in f.submits()[0].body));
  for (const bad of ["", "has space", "x".repeat(129), "slash/no", "é", 5]) {
    await assert.rejects(c.run("echo a", { idempotencyKey: bad }), RangeError, String(bad));
  }
  await c.run("echo a", { idempotencyKey: "x".repeat(128) });
  assert.equal(f.submits().length, 2);
});

test("a key reused with another body is a clear error and not retried", async (t) => {
  const f = await fake(t, [err(422, "idempotency_key_reused", "this key was used for another job")]);
  await assert.rejects(f.client().run("echo b", { idempotencyKey: "k1" }),
    (e) => e instanceof IdempotencyKeyReused && e instanceof PogoroError && e.status === 422 && e.code === "idempotency_key_reused");
  assert.equal(f.submits().length, 1);
});

test("key limits and quota are never retried; a plain 429 is, with the same key", async (t) => {
  for (const code of ["key_limit_reached", "quota_exceeded"]) {
    const f = await fake(t, [err(429, code, "x", { limit: "daily_jobs" })]);
    await assert.rejects(f.client().run("echo a"), (e) => e.code === code && (code !== "key_limit_reached" || e instanceof KeyLimitExceeded));
    assert.equal(f.submits().length, 1);
  }
  const f = await fake(t, [[429, { error: { code: "rate_limited", message: "slow" } }, { "Retry-After": "0" }]]);
  await f.client().run("echo a");
  const [a, b] = f.submits();
  assert.equal(a.key, b.key);
});

test("a refused submit is not retried", async (t) => {
  const f = await fake(t, [err(400, "invalid")]);
  await assert.rejects(f.client().run("echo a"), PogoroError);
  assert.equal(f.submits().length, 1);
});

test("the CPU job after a refused GPU submit uses the same key", async (t) => {
  const f = await fake(t, [err(422, "invalid", "no gpu hosts")]);
  const job = await f.client().run("python train.py", { gpuEnabled: true, idempotencyKey: "order-7" });
  const subs = f.submits();
  assert.deepEqual(subs.map((s) => s.key), ["order-7", "order-7"]);
  assert.ok("class" in subs[0].body);
  assert.ok(!("class" in subs[1].body));
  assert.ok(job.fallback);
});

test("a GPU submit whose key ran on CPUs before replays the CPU job", async (t) => {
  const f = await fake(t, [err(422, "idempotency_key_reused", "the key was used for another job"), [201, JOB, { "Idempotent-Replayed": "true" }]]);
  const job = await f.client().run("python train.py", { gpuEnabled: true, idempotencyKey: "order-7" });
  const subs = f.submits();
  assert.deepEqual(subs.map((s) => s.key), ["order-7", "order-7"]);
  assert.ok("class" in subs[0].body && !("class" in subs[1].body));
  assert.equal(job.replayed, true);
  assert.match(job.fallback, /earlier submit/);
});

test("a key reused by both bodies throws the GPU submit's error", async (t) => {
  const f = await fake(t, [err(422, "idempotency_key_reused", "first"), err(422, "idempotency_key_reused", "second")]);
  await assert.rejects(f.client().run("python train.py", { gpuEnabled: true, idempotencyKey: "order-7" }),
    (e) => e instanceof IdempotencyKeyReused && e.message.includes("first"));
  assert.equal(f.submits().length, 2);
});

test("a refused CPU fallback throws its own error", async (t) => {
  const f = await fake(t, [err(422, "invalid", "no gpu hosts"), err(400, "invalid", "bad cpu body")]);
  await assert.rejects(f.client().run("python train.py", { gpuEnabled: true, idempotencyKey: "order-7" }), /bad cpu body/);
});

test("the old fallback key helper still answers as in 0.4.0", () => {
  assert.equal(fallbackIdempotencyKey("a"), "a:cpu");
  const long = fallbackIdempotencyKey("k".repeat(128));
  assert.ok(long.length <= 128);
  assert.equal(long, fallbackIdempotencyKey("k".repeat(128)));
  assert.match(long, /^[0-9a-f]{64}:cpu$/);
});

test("the setup key comes from the setup job's body, and callers may not use its prefix", () => {
  const body = { project_id: "p1", image: "img", cpu: 2, command: ["sh", "-c", "x"] };
  const k = setupIdempotencyKey(body);
  assert.match(k, /^pgr-setup:[0-9a-f]{64}$/);
  // Key order does not matter; any change to the body does.
  assert.equal(setupIdempotencyKey({ command: ["sh", "-c", "x"], cpu: 2, image: "img", project_id: "p1" }), k);
  assert.notEqual(setupIdempotencyKey({ ...body, project_id: "p2" }), k);
  assert.equal(setupIdempotencyKey(body, 2), k + ":2");
  assert.equal(setupIdempotencyKey(body, 3), k + ":3");
  assert.ok((k + ":3").length <= 128);
  assert.throws(() => setupIdempotencyKey("order-1"), TypeError);
  for (const bad of ["pgr-setup:x", "pgr-setup:" + "a".repeat(64)]) assert.throws(() => checkIdempotencyKey(bad), /pgr-setup:/);
  // Keys that only look alike are the caller's, as are the old :setup suffixes.
  for (const ok of ["pgr-setupx", "x:pgr-setup:", "order-1:setup", "order-1:setup:2", "k".repeat(128)]) assert.equal(checkIdempotencyKey(ok), ok);
});

test("submit sends a prepared body", async (t) => {
  const f = await fake(t, ["drop"]);
  const c = f.client();
  const { image, command, options } = c.prepare("echo hi");
  assert.equal((await c.submit({ ...options, image, command }, { idempotencyKey: "p-1" })).id, "j1");
  assert.deepEqual(f.submits().map((s) => s.key), ["p-1", "p-1"]);
  assert.deepEqual(f.submits()[0].body, { image, command });
  await assert.rejects(c.submit({ image, command }, { idempotencyKey: "a b" }), RangeError);
});

test("runMany gives each item its own key, and keeps it across a key limit", async (t) => {
  const f = await fake(t);
  const c = f.client();
  c.follow = async () => new Result({ ...JOB, status: "succeeded" });
  await c.runMany(["echo 1", { command: "echo 2", idempotencyKey: "item-2" }], { parallel: 2 });
  const keys = f.submits().map((s) => s.key);
  assert.equal(new Set(keys).size, 2);
  assert.ok(keys.includes("item-2"));
  await assert.rejects(c.runMany(["echo 1", "echo 2"], { idempotencyKey: "same" }), RangeError);

  const g = await fake(t, [err(429, "key_limit_reached", "x", { limit: "concurrent_jobs" })]);
  const d = g.client();
  d.follow = c.follow;
  await d.runMany(["echo 1"]);
  const [a, b] = g.submits();
  assert.equal(a.key, b.key);
});

test("remote functions refuse parts and keys", () => {
  assert.throws(() => remote(() => 1, { parts: 2 }), RangeError);
  assert.throws(() => remote(() => 1, { idempotencyKey: "k" }), RangeError);
});

// -- split jobs -----------------------------------------------------------------
// Splitting is Pogoro's decision: the SDK marks a program that reads its part and
// never sends a part size or count.
test("a program that reads its part is marked", async (t) => {
  const f = await fake(t);
  const c = f.client();
  await c.run("python work.py", { cpu: 8, ram_mb: 16384, sources: { "work.py": "import os\nos.environ['PGR_PART_INDEX']\n" } });
  let body = f.submits()[0].body;
  assert.deepEqual([body.splittable, body.cpu, body.ram_mb], [true, 8, 16384]);
  assert.ok(!("max_parts" in body) && !("min_part_ram_mb" in body));
  await c.run('sh -c "echo $PGR_PART_COUNT"', { cpu: 2, ram_mb: 4096 });
  assert.equal(f.submits()[1].body.splittable, true, "the command alone counts");
  await c.run("python work.py", { cpu: 2, ram_mb: 4096, sources: { "work.py": "print(1)\n" } });
  assert.ok(!("splittable" in f.submits()[2].body));
});

test("the old split options are ignored", async (t) => {
  const f = await fake(t);
  await f.client().run("python work.py", { cpu: 8, ram_mb: 16384, parts: 4, min_part_ram_mb: 2048, splittable: true });
  const body = f.submits()[0].body;
  for (const k of ["parts", "splittable", "max_parts", "min_part_ram_mb"]) assert.ok(!(k in body), k);
});

test("a class or GPU job is never marked", async (t) => {
  const f = await fake(t);
  const c = f.client();
  await c.run("echo $PGR_PART_INDEX", { jobClass: "cpu.m" });
  await c.run("echo $PGR_PART_INDEX", { gpu: true });
  for (const s of f.submits()) assert.ok(!("splittable" in s.body));
});

test("Auto size marks without growing the job", async (t) => {
  const f = await fake(t);
  await f.client().run("python work.py", { resources: "auto", onEstimate: () => true, sources: { "work.py": "PGR_PART_COUNT" } });
  const body = f.submits()[0].body;
  assert.equal(body.splittable, true);
  assert.ok(!("max_parts" in body));
});

test("markParts and readsParts", () => {
  assert.deepEqual(markParts({ cpu: 1 }, true), { cpu: 1, splittable: true });
  assert.deepEqual(markParts({ cpu: 1 }, false), { cpu: 1 });
  assert.deepEqual(markParts({ class: "gpu.s" }, true), { class: "gpu.s" });
  assert.deepEqual(markParts({ interactive: true }, true), { interactive: true });
  assert.equal(readsParts(["sh", "-c", "echo $pgr_part_index"]), true);
  assert.equal(readsParts("echo hi", { "a.py": "x" }), false);
});

test("splitFields still works for old callers", () => {
  assert.deepEqual(splitFields(2), { splittable: true, max_parts: 2, min_part_ram_mb: 1024 });
  for (const bad of [1, 0, true, 2.5, "4"]) assert.throws(() => splitFields(bad), RangeError, String(bad));
});

test("logs of one part", async (t) => {
  const f = await fake(t);
  const c = f.client();
  for await (const _ of c.logs("j1", { part: 1 })) { /* none */ }
  assert.match(f.seen.at(-1).path, /[?&]part=1(&|$)/);
  for await (const _ of c.logs("j1")) { /* none */ }
  assert.doesNotMatch(f.seen.at(-1).path, /part=/);
});

// -- the helpers inside a job -----------------------------------------------------
test("part reads the environment", () => {
  assert.deepEqual(part({}), [0, 1]);
  assert.deepEqual(part({ PGR_PART_INDEX: "2", PGR_PART_COUNT: "4" }), [2, 4]);
  for (const bad of [{ PGR_PART_INDEX: "4", PGR_PART_COUNT: "4" }, { PGR_PART_INDEX: "x", PGR_PART_COUNT: "2" },
    { PGR_PART_INDEX: "-1", PGR_PART_COUNT: "2" }, { PGR_PART_INDEX: "0", PGR_PART_COUNT: "0" }, { PGR_PART_INDEX: "1" },
    { PGR_PART_INDEX: "1.5", PGR_PART_COUNT: "3" }]) {
    assert.deepEqual(part(bad), [0, 1], JSON.stringify(bad));
  }
});

test("shares cover every item once, larger first", () => {
  for (let total = 0; total < 23; total++) {
    for (let count = 1; count < 9; count++) {
      const got = [], sizes = [];
      for (let i = 0; i < count; i++) {
        const s = myShare(Array.from({ length: total }, (_, k) => k), { index: i, count });
        got.push(...s);
        sizes.push(s.length);
      }
      assert.deepEqual(got, Array.from({ length: total }, (_, k) => k));
      assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
      assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a));
    }
  }
  assert.throws(() => shareBounds(3, 3, 3), RangeError);
});

test("myShare uses the environment", () => {
  const saved = { i: process.env.PGR_PART_INDEX, n: process.env.PGR_PART_COUNT };
  try {
    process.env.PGR_PART_INDEX = "1";
    process.env.PGR_PART_COUNT = "3";
    assert.deepEqual(part(), [1, 3]);
    assert.deepEqual(myShare("abcdefg"), ["d", "e"]);
    delete process.env.PGR_PART_INDEX;
    delete process.env.PGR_PART_COUNT;
    assert.deepEqual(myShare("abc"), ["a", "b", "c"]);
  } finally {
    for (const [k, v] of [["PGR_PART_INDEX", saved.i], ["PGR_PART_COUNT", saved.n]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
