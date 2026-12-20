// Auto job size: the shared rule cases, the price, and how run() applies a pick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { Client, PogoroError, RUNTIMES, estimateAuto, inferAuto, remote } from "../src/node.js";

const shared = (name) => JSON.parse(readFileSync(new URL(`./shared/${name}`, import.meta.url), "utf8"));
const JOB_SIZE = { max_cpu: 16, min_ram_mb: 128, max_ram_mb: 65536, ram_step_mb: 64, max_parts: 8, cpu_price_per_hour_micros: 20000, ram_price_per_gb_hour_micros: 5000, tick_seconds: 30, currency: "USD" };
const GPU = [{ name: "gpu.s", price_per_tick_micros: 1667, min_gpu_count: 1, min_vram_mb: 8192 }];

test("shared Auto cases give the same plans in every SDK", () => {
  const { cases } = shared("auto_cases.json");
  assert.ok(cases.length > 30);
  for (const c of cases) {
    const f = c.facts;
    const got = inferAuto(f.command ?? "", { files: f.files ?? [], texts: f.texts ?? {}, packages: f.packages ?? [], installs: !!f.installs, dataBytes: f.data_bytes ?? 0, defaultRuntime: f.default_runtime ?? "", bounds: c.bounds, gpuClasses: c.gpu_classes });
    const w = c.want;
    assert.deepEqual(
      [got.runtime, got.jobClass, got.cpu, got.ramMb, got.reasons, got.problems, got.install],
      [w.runtime, w.gpu_class ?? "", w.cpu ?? 0, w.ram_mb ?? 0, w.reasons, w.problems, w.install ?? []],
      c.name,
    );
  }
});

test("price matches the desktop app", () => {
  for (const c of shared("price_cases.json").cases) {
    const e = estimateAuto(c.bounds, { cpu: c.cpu, ramMb: c.ram_mb, timeoutS: c.timeout_s });
    assert.deepEqual([e.tickMicros, e.maxMicros, e.hourlyMicros], [c.want.tick_micros, c.want.max_micros, c.want.hourly_micros], c.name);
  }
  const g = estimateAuto({ ...JOB_SIZE, gpu_classes: GPU }, { jobClass: "gpu.s", timeoutS: 120 });
  assert.deepEqual([g.tickMicros, g.maxMicros, g.hourlyMicros], [1667, 4 * 1667, 1667 * 120]);
  assert.equal(estimateAuto(JOB_SIZE, { jobClass: "gpu.l" }), null);
});

async function coordinator(fn) {
  const state = { posts: [], sizeReads: 0, gpu: false };
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && req.url === "/v1/job-size") {
        state.sizeReads++;
        return send(200, { ...JOB_SIZE, ...(state.gpu ? { gpu_classes: GPU } : {}) });
      }
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw);
        state.posts.push(body);
        return send(201, { id: "j1", status: "queued", image: body.image });
      }
      send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const c = new Client(`http://127.0.0.1:${srv.address().port}`, "k", { maxRetries: 0, sleep: async () => {} });
    await fn(c, state);
  } finally {
    srv.close();
  }
}

test("without Auto nothing changes", () =>
  coordinator(async (c, state) => {
    await c.run("python -c 'import torch'");
    assert.deepEqual(state.posts.at(-1), { image: RUNTIMES.node.image, command: ["sh", "-c", "python -c 'import torch'"] });
    assert.equal(state.sizeReads, 0);
    // sources alone only tell the SDK which CUDA libraries the job uses.
    await c.run("x", { sources: { "a.py": "import numpy" } });
    assert.deepEqual(state.posts.at(-1).command, ["sh", "-c", "x"]);
    await assert.rejects(c.run("x", { dataBytes: 10 }), RangeError);
    await assert.rejects(c.run("x", { resources: "big" }), RangeError);
  }));

test("an Auto pick is priced before it is sent, and declining sends nothing", () =>
  coordinator(async (c, state) => {
    const seen = [];
    await c.run("python fit.py", { resources: "auto", onEstimate: (p) => seen.push(p), sources: { "fit.py": "import pandas\n" }, timeout_s: 600 });
    assert.deepEqual([seen[0].runtime, seen[0].cpu, seen[0].ramMb], ["datascience", 2, 4096]);
    assert.equal(seen[0].estimate.maxMicros, estimateAuto(JOB_SIZE, { cpu: 2, ramMb: 4096, timeoutS: 600 }).maxMicros);
    const body = state.posts.at(-1);
    assert.deepEqual([body.cpu, body.ram_mb, body.network], [2, 4096, "egress-allowlist"]);
    assert.deepEqual(body, seen[0].submit.body);
    const before = state.posts.length;
    await assert.rejects(c.run("echo", { resources: "auto", onEstimate: async () => false }), (e) => e instanceof PogoroError && e.code === "estimate_declined");
    assert.equal(state.posts.length, before);
    assert.match(seen[0].describe(), /^pogoro auto: 2 CPUs, 4 GiB memory, python:3\.13-slim; about \$/);
  }));

test("CUDA code gets a priced GPU, or stays on CPUs and says why", () =>
  coordinator(async (c, state) => {
    const seen = [];
    const hook = (p) => seen.push(p);
    const cuda = "python -c 'import torch; torch.zeros(1).cuda()'";
    await c.run(cuda, { resources: "auto", onEstimate: hook });
    assert.deepEqual(seen.at(-1).problems, ["gpu_unpriced"]);
    assert.equal(state.posts.at(-1).class, undefined);
    state.gpu = true;
    await c.run(cuda, { resources: "auto", onEstimate: hook, timeout_s: 120 });
    assert.deepEqual([state.posts.at(-1).image, state.posts.at(-1).class, state.posts.at(-1).cpu], [RUNTIMES.pytorch.image, "gpu.s", undefined]);
    assert.equal(seen.at(-1).estimate.maxMicros, 4 * 1667);
    await c.run("python k.py", { resources: "auto", onEstimate: hook, packages: ["cupy-cuda12x"] });
    assert.deepEqual(seen.at(-1).problems, ["gpu_needs_network"]);
  }));

test("explicit settings win over Auto", () =>
  coordinator(async (c, state) => {
    state.gpu = true;
    const seen = [];
    const hook = (p) => seen.push(p);
    const cuda = "python -c 'import torch; torch.zeros(1).cuda()'";
    await c.run(cuda, { resources: "auto", onEstimate: hook, cpu: 2 });
    assert.deepEqual([state.posts.at(-1).cpu, state.posts.at(-1).ram_mb, state.posts.at(-1).class], [2, 8192, undefined]);
    await c.run("python -c 'import pandas'", { resources: "auto", onEstimate: hook, image: "me/tool:1" });
    assert.equal(state.posts.at(-1).image, "me/tool:1");
    await c.run("echo", { resources: "auto", onEstimate: hook, jobClass: "cpu.m" });
    assert.equal(state.posts.at(-1).class, "cpu.m");
    assert.equal(seen.at(-1).estimate, null);
    assert.match(seen.at(-1).describe(), /publishes no price/);
    await c.run("python t.py", { resources: "auto", onEstimate: hook, gpu: true, timeout_s: 60 });
    assert.equal(seen.at(-1).estimate.maxMicros, 2 * 1667);
  }));

test("plan() sends nothing and reads data size", () =>
  coordinator(async (c, state) => {
    const plan = await c.plan("python -c 'import numpy'", { dataBytes: 3 * 2 ** 30 });
    assert.deepEqual([plan.cpu, plan.ramMb], [2, 1024 + 6144]);
    assert.equal(state.posts.length, 0);
    await c.plan("echo", { jobSize: JOB_SIZE });
    assert.equal(state.sizeReads, 1);
  }));

test("remote functions pass their own source to Auto", () =>
  coordinator(async (c, state) => {
    const seen = [];
    const f = remote(async (n) => {
      const { Worker } = await import("node:worker_threads");
      return n + (Worker ? 1 : 0);
    }, { client: c, resources: "auto", onEstimate: (p) => seen.push(p), timeout: 0.01 });
    await assert.rejects(f(1)); // the fake coordinator never runs the job
    assert.deepEqual(seen[0].reasons, ["parallel"]);
    assert.equal(state.posts[0].image, RUNTIMES.node.image);
    assert.equal(state.posts[0].cpu, 4);
  }));
