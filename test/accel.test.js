// The CUDA fallback (gpuEnabled / emulateGpu), runMany and API key limits. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCEL_DIR, BudgetExceeded, Client, KeyLimitExceeded, PogoroError, RUNTIMES, accelShim, buildJob, gpuMode,
} from "../src/node.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const PIN = JSON.parse(read("./shared/accel_shim.json"));
const JOB_SIZE = { max_cpu: 16, min_ram_mb: 128, max_ram_mb: 65536, ram_step_mb: 64, cpu_price_per_hour_micros: 20000, ram_price_per_gb_hour_micros: 5000, tick_seconds: 30, currency: "USD" };
const GPU = [{ name: "gpu.s", price_per_tick_micros: 1667, min_gpu_count: 1, min_vram_mb: 8192 }];

// -- the shim ---------------------------------------------------------------------
test("the shipped shim is the pinned one", () => {
  const copy = "copy tests/shared/accel_shim.b64 and accel_shim.json from pogoro-sdk-python (after running its scripts/accel-shim.py) to test/shared/ and src/accel_shim.b64";
  assert.equal(createHash("sha256").update(accelShim()).digest("hex"), PIN.b64_sha256, copy);
  assert.equal(read("./shared/accel_shim.b64").trim(), accelShim(), copy);
  assert.equal(accelShim(), accelShim());
});

// -- the job ----------------------------------------------------------------------
test("cpu fallback job", () => {
  const { image, command, options } = buildJob("python train.py", { emulateGpu: true, options: { cpu: 4, ram_mb: 8192 } });
  assert.equal(image, RUNTIMES["pytorch-cpu"].image);
  assert.deepEqual(command.slice(0, 2), ["sh", "-c"]);
  assert.ok(command[2].endsWith("unset PGR_ACCEL_SHIM; python train.py"), command[2]);
  assert.equal(options.env.PGR_ACCEL, "auto");
  assert.equal(options.env.PGR_ACCEL_SHIM, accelShim());
  assert.equal(options.class, undefined);
  assert.equal(options.network, undefined); // no install: the job keeps no network
});

test("fallback keeps the user's env, array commands and packages", () => {
  const { command, options } = buildJob(["python", "it's.py"], { emulateGpu: true, packages: ["opencv-python-headless"], options: { env: { A: "1" } } });
  assert.equal(options.env.A, "1");
  assert.equal(options.env.PGR_ACCEL_EMULATE, undefined);
  assert.equal(options.network, "egress-allowlist");
  const line = command[2];
  assert.ok(line.indexOf("PGR_ACCEL_SHIM") < line.indexOf("pip install"));
  assert.ok(line.endsWith(`&& exec 'python' 'it'"'"'s.py'`), line);
});

test("fallback maps GPU runtimes and refuses a GPU", () => {
  assert.equal(buildJob("x", { emulateGpu: true, runtime: "pytorch" }).image, RUNTIMES["pytorch-cpu"].image);
  assert.equal(buildJob("x", { emulateGpu: true, image: "me/img:1" }).image, "me/img:1");
  for (const o of [{ gpu: true }, { runtime: "cuda" }, { options: { class: "gpu.m" } }]) {
    assert.throws(() => buildJob("x", { emulateGpu: true, ...o }), RangeError, JSON.stringify(o));
  }
});

test("gpuMode", () => {
  assert.equal(gpuMode(false, undefined, false, undefined, {}), undefined);
  assert.equal(gpuMode(true, undefined, false, undefined, {}), "auto");
  assert.equal(gpuMode(true, false, false, undefined, {}), undefined);
  assert.equal(gpuMode(false, true, false, undefined, {}), "auto");
  assert.equal(gpuMode(false, true, false, "l", {}), "gpu");
  assert.equal(gpuMode(false, true, false, undefined, { jobClass: "gpu.m" }), "gpu");
  assert.equal(gpuMode(false, false, true, undefined, {}), "cpu");
  assert.throws(() => gpuMode(false, undefined, true, true, {}), RangeError);
  assert.throws(() => gpuMode(false, undefined, true, undefined, { class: "gpu.s" }), RangeError);
});

test("the prefix installs the shim in a real shell", (t) => {
  // The job's shell writes the shim and puts it first on PYTHONPATH; any Python the
  // command starts then loads it.
  const { command, options } = buildJob(["python3", "-c",
    "import sys, os; m = sys.modules.get('sitecustomize'); print(getattr(m, 'SHIM_VERSION', None), 'PGR_ACCEL_SHIM' in os.environ)"],
  { image: "local", emulateGpu: true });
  const tmp = mkdtempSync(join(tmpdir(), "pgr-accel-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const line = command[2].replaceAll(ACCEL_DIR, tmp + "/pgr-accel");
  const out = spawnSync("sh", ["-c", line], { env: { ...process.env, ...options.env }, encoding: "utf8", timeout: 60000 });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), `${PIN.version} False`, out.stderr);
});

// -- a coordinator ------------------------------------------------------------------
async function coordinator(t) {
  const st = { posts: [], keyPosts: [], patches: [], deletes: [], polls: {}, cancelled: new Set(), gpu: false, cost: 1000, refuse: null };
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (code, obj) => {
        const b = obj === undefined ? "" : JSON.stringify(obj);
        res.writeHead(code, { "Content-Length": Buffer.byteLength(b) });
        res.end(b);
      };
      const body = raw ? JSON.parse(raw) : undefined;
      const url = new URL(req.url, "http://x");
      const parts = url.pathname.split("/");
      if (req.method === "PATCH") {
        st.patches.push([url.pathname, body]);
        return send(200, { id: "k1", ...body });
      }
      if (req.method === "DELETE") {
        st.deletes.push(url.pathname);
        return send(204);
      }
      if (req.method === "GET") {
        if (url.pathname === "/v1/whoami") return send(200, { kind: "api_key", key: { id: "k1", daily_job_limit: 50, usage: { jobs_today: 3 } } });
        if (url.pathname === "/v1/keys") return send(200, { keys: [{ id: "k1", name: "ci" }] });
        if (url.pathname === "/v1/job-size") return send(200, { ...JOB_SIZE, ...(st.gpu ? { gpu_classes: GPU } : {}) });
        if (url.pathname.startsWith("/v1/jobs/") && parts[4] === "logs") {
          const after = Number(url.searchParams.get("after_seq"));
          return send(200, { chunks: after < 1 ? [{ seq: 1, text: `out ${parts[3]}\n` }] : [], next_seq: 1, status: "running" });
        }
        if (url.pathname.startsWith("/v1/jobs/")) {
          const id = parts[3];
          if (st.cancelled.has(id)) return send(200, { id, status: "cancelled", image: "i" });
          const n = (st.polls[id] ?? 0) + 1;
          st.polls[id] = n;
          const done = n >= 2;
          return send(200, { id, status: done ? "succeeded" : "running", image: "i", exit_code: done ? 0 : null, running_cost_micros: st.cost });
        }
      }
      if (req.method === "POST") {
        if (url.pathname.endsWith("/cancel")) {
          st.cancelled.add(parts[3]);
          return send(202, {});
        }
        if (url.pathname === "/v1/keys") {
          st.keyPosts.push(body);
          return send(201, { id: "k2", secret: "pgr_x", ...body });
        }
        if (url.pathname === "/v1/jobs") {
          st.posts.push(body);
          const got = st.refuse?.(body);
          if (got) return send(got[0], { error: got[1] });
          return send(201, { id: "j" + st.posts.length, status: "queued", image: body.image ?? "" });
        }
      }
      send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srv.close(ok)));
  const c = new Client(`http://127.0.0.1:${srv.address().port}`, "k", { sleep: () => {}, maxRetries: 2 });
  return { c, st };
}

test("auto without GPU prices runs the fallback", async (t) => {
  const { c, st } = await coordinator(t);
  const job = await c.run("python pose.py", { gpuEnabled: true });
  assert.equal(st.posts.length, 1);
  const body = st.posts[0];
  assert.deepEqual([body.cpu, body.ram_mb, body.image], [4, 8192, RUNTIMES["pytorch-cpu"].image]);
  assert.ok("PGR_ACCEL_SHIM" in body.env);
  assert.match(job.fallback, /no GPU price/);
});

test("auto with packages runs the fallback", async (t) => {
  const { c, st } = await coordinator(t);
  st.gpu = true;
  const job = await c.run("python pose.py", { gpuEnabled: true, packages: ["opencv-python-headless"], cpu: 8, ram_mb: 16384 });
  assert.equal(st.posts.length, 1);
  assert.deepEqual([st.posts[0].cpu, st.posts[0].ram_mb], [8, 16384]);
  assert.ok(job.fallback);
});

test("auto takes the GPU and falls back when refused", async (t) => {
  const { c, st } = await coordinator(t);
  st.gpu = true;
  let job = await c.run("python train.py", { gpuEnabled: true });
  assert.equal(st.posts[0].class, "gpu.s");
  assert.ok(!job.fallback);
  st.posts = [];
  st.refuse = (b) => (b.class ? [403, { code: "identity_required", message: "GPU classes requires a verified account." }] : null);
  job = await c.run("python train.py", { gpuEnabled: true });
  const [first, second] = st.posts;
  assert.equal(st.posts.length, 2);
  assert.equal(first.class, "gpu.s");
  assert.equal(second.class, undefined);
  assert.equal(second.env.PGR_ACCEL, "auto");
  assert.match(job.fallback, /refused/);
});

test("the gpuEnabled switch", async (t) => {
  const { c, st } = await coordinator(t);
  assert.equal(c.gpuEnabled, false);
  await c.run("python a.py");
  assert.equal(st.posts.at(-1).env, undefined); // off: a plain job
  const on = new Client(c.baseUrl, "k", { sleep: () => {}, gpuEnabled: true });
  assert.equal(on.gpuEnabled, true);
  await on.run("python a.py");
  assert.ok("PGR_ACCEL_SHIM" in st.posts.at(-1).env);
  await on.run("python a.py", { gpuEnabled: false });
  assert.equal(st.posts.at(-1).env, undefined);
  for (const v of ["1", "true", "YES", "on"]) assert.equal(new Client({ baseUrl: c.baseUrl, token: "k", env: { PGR_GPU_ENABLED: v } }).gpuEnabled, true, v);
  for (const v of ["", "0", "no"]) assert.equal(new Client({ baseUrl: c.baseUrl, token: "k", env: { PGR_GPU_ENABLED: v } }).gpuEnabled, false, v);
  assert.equal(new Client({ baseUrl: c.baseUrl, token: "k", env: { PGR_GPU_ENABLED: "1" }, gpuEnabled: false }).gpuEnabled, false);
  await assert.rejects(c.run("x", { emulateGpu: true, gpu: true }), RangeError);
  // A GPU named with GPU mode on is a plain GPU job on the pytorch runtime.
  await on.run("python a.py", { gpu: "m" });
  assert.deepEqual([st.posts.at(-1).class, st.posts.at(-1).image], ["gpu.m", RUNTIMES.pytorch.image]);
});

test("other refusals are thrown", async (t) => {
  const { c, st } = await coordinator(t);
  st.gpu = true;
  st.refuse = () => [400, { code: "invalid", message: "timeout_s is too big" }];
  await assert.rejects(c.run("x", { gpuEnabled: true }), PogoroError);
  assert.equal(st.posts.length, 1);
});

test("auto with resources auto falls back for CUDA code", async (t) => {
  const { c, st } = await coordinator(t);
  const sources = { "t.py": "import torch\nx = torch.zeros(1).cuda()\n" };
  await c.run("python t.py", { resources: "auto", gpuEnabled: true, onEstimate: () => true, sources });
  assert.equal(st.posts.length, 1);
  const body = st.posts[0];
  assert.equal(body.image, RUNTIMES["pytorch-cpu"].image);
  assert.deepEqual([body.cpu, body.ram_mb], [4, 8192]);
  assert.ok("PGR_ACCEL_SHIM" in body.env);
  const plan = await c.plan("python t.py", { emulateGpu: true, jobSize: JOB_SIZE, sources });
  assert.ok(plan.reasons.includes("cuda_fallback"));
  assert.ok(!plan.problems.includes("gpu_unpriced"));
  assert.match(plan.describe(), /CUDA fallback/);
});

test("resources auto takes a priced GPU and falls back when refused", async (t) => {
  const { c, st } = await coordinator(t);
  st.gpu = true;
  st.refuse = (b) => (b.class ? [422, { code: "invalid", message: "no GPU hosts" }] : null);
  const sources = { "t.py": "import torch\nx = torch.zeros(1).cuda()\n" };
  const job = await c.run("python t.py", { resources: "auto", gpuEnabled: true, onEstimate: () => true, sources });
  assert.deepEqual(st.posts.map((b) => b.class), ["gpu.s", undefined]);
  assert.equal(st.posts[1].image, RUNTIMES["pytorch-cpu"].image);
  assert.match(job.fallback, /refused/);
});

test("a key limit is typed and not retried", async (t) => {
  const { c, st } = await coordinator(t);
  st.refuse = () => [429, { code: "key_limit_reached", limit: "monthly_spend", message: "this key reached its monthly spend limit" }];
  await assert.rejects(c.run("x"), (e) => e instanceof KeyLimitExceeded && e instanceof PogoroError && e.limit === "monthly_spend");
  assert.equal(st.posts.length, 1);
  st.posts = [];
  st.refuse = () => [429, { code: "quota_exceeded", message: "out of credit" }];
  await assert.rejects(c.run("x"), (e) => !(e instanceof KeyLimitExceeded) && e.code === "quota_exceeded");
  assert.equal(st.posts.length, 1);
  st.posts = [];
  st.refuse = () => [429, { code: "key_limit_reached", message: "x", details: { limit: "daily_jobs" } }];
  await assert.rejects(c.run("x"), (e) => e.limit === "daily_jobs");
});

test("keys", async (t) => {
  const { c, st } = await coordinator(t);
  assert.equal((await c.keyUsage()).usage.jobs_today, 3);
  assert.equal((await c.listKeys())[0].name, "ci");
  await c.createKey("ci", { monthlySpendLimitUsd: 12.5, concurrentJobLimit: 2 });
  assert.deepEqual(st.keyPosts.at(-1), { name: "ci", scopes: ["jobs:read", "jobs:write", "artifacts", "secrets"], monthly_spend_limit_micros: 12_500_000, concurrent_job_limit: 2 });
  await c.updateKey("k1", { dailyJobLimit: 0, expiresAt: "" });
  assert.deepEqual(st.patches, [["/v1/keys/k1", { daily_job_limit: 0, expires_at: "" }]]);
  await c.deleteKey("k1");
  assert.deepEqual(st.deletes, ["/v1/keys/k1"]);
});

test("runMany runs all, in order", async (t) => {
  const { c, st } = await coordinator(t);
  const seen = [];
  const rs = await c.runMany(["a", { command: "b", env: { X: "1" } }, "c"], { parallel: 2, onDone: (i) => seen.push(i) });
  assert.deepEqual(rs.map((r) => r.job.status), ["succeeded", "succeeded", "succeeded"]);
  assert.deepEqual(seen.sort(), [0, 1, 2]);
  assert.deepEqual(st.posts.map((p) => p.command[2]).sort(), ["a", "b", "c"]);
  assert.deepEqual(st.posts.filter((p) => p.command[2] === "b").map((p) => p.env), [{ X: "1" }]);
  assert.ok(rs.every((r) => r.output.startsWith("out j")));
  // Results are in the order given, whatever order the jobs were submitted in.
  for (const [i, cmd] of ["a", "b", "c"].entries()) {
    const id = rs[i].job.id;
    assert.equal(st.posts[Number(id.slice(1)) - 1].command[2], cmd);
  }
});

test("runMany waits out the key's concurrency limit", async (t) => {
  const { c, st } = await coordinator(t);
  let hits = 0;
  st.refuse = (b) => {
    if (b.command[2] === "b" && hits < 2) {
      hits++;
      return [429, { code: "key_limit_reached", limit: "concurrent_jobs", message: "2 at once" }];
    }
    return null;
  };
  const rs = await c.runMany(["a", "b"], { parallel: 2 });
  assert.equal(rs.length, 2);
  assert.ok(rs.every((r) => r.ok));
  assert.equal(hits, 2);
});

test("runMany's budget stops the rest", async (t) => {
  const { c, st } = await coordinator(t);
  st.cost = 600_000;
  await assert.rejects(c.runMany(["a", "b", "c", "d"], { parallel: 1, maxCostUsd: 1 }), BudgetExceeded);
  assert.ok(st.posts.length <= 3, String(st.posts.length));
});

test("runMany errors", async (t) => {
  const { c, st } = await coordinator(t);
  st.refuse = (b) => (b.command[2] === "b" ? [400, { code: "invalid", message: "bad" }] : null);
  const rs = await c.runMany(["a", "b"], { keepGoing: true });
  assert.equal(rs[0].job.status, "succeeded");
  assert.ok(rs[1] instanceof PogoroError);
  await assert.rejects(c.runMany(["a", "b"]), PogoroError);
  await assert.rejects(c.runMany(["a"], { parallel: 0 }), RangeError);
});
