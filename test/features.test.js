// runEach, onProgress, abort signals, Result.json and runFile, against an in-memory
// coordinator passed as the client's fetch. Nothing leaves this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, JobFailed, PogoroError, Result } from "../src/node.js";

/**
 * A coordinator in memory. A job's shell line is "<polls> <output>": it succeeds after
 * that many reads of the job ("!" before the number makes it fail), printing <output>
 * and costing 1000 micros.
 */
function coordinator() {
  const st = { jobs: new Map(), submits: [], cancels: [], artifacts: [], blobs: new Map(), n: 0 };
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const path = u.pathname;
    let m;
    if (u.host === "store.example") {
      const id = path.split("/").pop();
      if (method === "PUT") {
        st.blobs.set(id, new Uint8Array(init.body));
        return new Response(null, { status: 200 });
      }
      return st.blobs.has(id) ? new Response(st.blobs.get(id).slice(0, 1), { status: 206 }) : new Response("no", { status: 404 });
    }
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    if (method === "POST" && path === "/v1/jobs") {
      const id = "j" + ++st.n;
      const line = body.command[0] === "sh" ? body.command[2] : "1 ok";
      const [polls, ...out] = line.split(" ");
      const job = { id, status: "running", body, reads: 0, need: Number(polls.replace("!", "")), fail: polls.startsWith("!"), out: out.join(" ") };
      st.jobs.set(id, job);
      st.submits.push(body);
      return json(201, view(job));
    }
    if (method === "GET" && (m = path.match(/^\/v1\/jobs\/(\w+)$/))) {
      const job = st.jobs.get(m[1]);
      if (job.status === "running" && ++job.reads >= job.need) job.status = job.fail ? "failed" : "succeeded";
      return json(200, view(job));
    }
    if (method === "GET" && (m = path.match(/^\/v1\/jobs\/(\w+)\/logs$/))) {
      const job = st.jobs.get(m[1]);
      const done = job.status !== "running" && job.status !== "cancelled";
      const chunks = done && Number(u.searchParams.get("after_seq")) < 1 ? [{ seq: 1, text: job.out }] : [];
      return json(200, { chunks, next_seq: chunks.length });
    }
    if (method === "POST" && (m = path.match(/^\/v1\/jobs\/(\w+)\/cancel$/))) {
      const job = st.jobs.get(m[1]);
      st.cancels.push(m[1]);
      if (job.status === "running") job.status = "cancelled";
      return json(200, {});
    }
    if (method === "GET" && path === "/v1/projects") return json(200, { projects: [{ id: "p1", name: "default" }] });
    if (method === "GET" && path === "/v1/artifacts") return json(200, { artifacts: st.artifacts });
    if (method === "POST" && path === "/v1/artifacts") {
      const a = { id: "a" + (st.artifacts.length + 1), name: body.name, version: body.version, project_id: body.project_id };
      st.artifacts.push(a);
      return json(201, { id: a.id, put_url: `https://store.example/${a.id}` });
    }
    if (method === "POST" && (m = path.match(/^\/v1\/artifacts\/(\w+)\/complete$/))) return json(200, {});
    if (method === "GET" && (m = path.match(/^\/v1\/artifacts\/(\w+)\/get$/))) return json(200, { url: `https://store.example/${m[1]}` });
    return json(404, { error: { code: "not_found", message: `${method} ${path}` } });
  };
  const view = (j) => ({ id: j.id, status: j.status, exit_code: j.status === "succeeded" ? 0 : j.status === "failed" ? 1 : null,
    running_cost_micros: j.status === "running" ? 0 : 1000, image: j.body.image, command: j.body.command });
  st.client = () => new Client("https://coordinator.example", "pgr_u_T", { fetch: st.fetch, sleep: async () => {} });
  st.running = () => [...st.jobs.values()].filter((j) => j.status === "running").map((j) => j.id);
  return st;
}

// -- Result.json ----------------------------------------------------------------------
test("json parses the output, or its last line", () => {
  const ok = (out) => new Result({ id: "j", status: "succeeded" }, out);
  assert.deepEqual(ok('{"a": [1, 2]}\n').json(), { a: [1, 2] });
  assert.deepEqual(ok("loading...\nstep 2\n{\"score\": 0.9}\n\n").json(), { score: 0.9 });
  assert.equal(ok("42").json(), 42);
  assert.throws(() => ok("hello\nworld").json(), (e) => e instanceof PogoroError && e.code === "output_not_json");
  assert.throws(() => new Result({ id: "j", status: "failed", exit_code: 1 }, "{}").json(), JobFailed);
});

// -- runEach ---------------------------------------------------------------------------
test("runEach yields results as they finish", async () => {
  const st = coordinator();
  const seen = [];
  for await (const r of st.client().runEach(["5 slow", "1 fast", "3 mid"], { parallel: 3 })) seen.push([r.index, r.output]);
  assert.deepEqual(seen, [[1, "fast"], [2, "mid"], [0, "slow"]]);
});

test("leaving runEach early cancels the running jobs and starts no more", async () => {
  const st = coordinator();
  const c = st.client();
  for await (const r of c.runEach(["1 a", "50 b", "50 c", "50 d", "50 e"], { parallel: 2 })) {
    assert.equal(r.output, "a");
    break;
  }
  assert.deepEqual(st.running(), []);
  assert.ok(st.submits.length <= 3, `${st.submits.length} submitted`);
  for (const j of st.jobs.values()) if (j.out !== "a") assert.equal(j.status, "cancelled", j.id);
});

test("runEach throws an item's error after the results before it; keepGoing yields it", async () => {
  const st = coordinator();
  const c = st.client();
  const bad = { command: "1 x", runtime: "nope" };
  const got = [];
  await assert.rejects(async () => {
    for await (const r of c.runEach(["1 a", bad, "40 b"], { parallel: 1 })) got.push(r.output);
  }, RangeError);
  assert.deepEqual(got, ["a"]);
  assert.deepEqual(st.running(), []);
  const all = [];
  for await (const r of c.runEach([bad, "1 a"], { parallel: 1, keepGoing: true })) all.push(r);
  assert.ok(all[0] instanceof RangeError && all[0].index === 0);
  assert.equal(all[1].output, "a");
});

test("onProgress counts jobs as they start and end", async () => {
  const st = coordinator();
  const seen = [];
  const results = await st.client().runMany(["1 a", "!2 b", "3 c"], { parallel: 2, onProgress: (p) => seen.push(p) });
  assert.deepEqual(results.map((r) => r.index), [0, 1, 2]);
  const last = seen.at(-1);
  assert.deepEqual(last, { total: 3, done: 3, failed: 1, running: 0, costUsd: 0.003 });
  assert.ok(seen.some((p) => p.running === 2));
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].done >= seen[i - 1].done);
});

test("aborting runMany cancels the jobs it started", async () => {
  const st = coordinator();
  const ctl = new AbortController();
  const p = st.client().runMany(["1 a", "60 b", "60 c", "60 d"], { parallel: 3, signal: ctl.signal, keepGoing: true, onDone: () => ctl.abort() });
  await assert.rejects(p, (e) => e.name === "AbortError");
  assert.deepEqual(st.running(), []);
  assert.equal(st.submits.length, 3);
  assert.equal(st.cancels.length, 2);
  // Aborted before it starts: nothing is sent.
  await assert.rejects(st.client().runMany(["1 a"], { signal: AbortSignal.abort() }), (e) => e.name === "AbortError");
  assert.equal(st.submits.length, 3);
});

test("an abort ends a wait at once, even mid-sleep", async () => {
  const st = coordinator();
  const c = new Client("https://coordinator.example", "pgr_u_T", { fetch: st.fetch });
  const ctl = new AbortController();
  const t0 = performance.now();
  setTimeout(() => ctl.abort(), 50);
  await assert.rejects(c.invoke("100 slow", { signal: ctl.signal }), (e) => e.name === "AbortError");
  assert.ok(performance.now() - t0 < 900, "the 1 s poll sleep was cut short");
  assert.deepEqual(st.running(), []);
});

// -- runFile ---------------------------------------------------------------------------
function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "pgr-file-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const runLocally = (dir, name, bytes, args) => {
  const path = join(dir, "out-" + name);
  writeFileSync(path, bytes);
  return spawnSync(process.execPath, [path, ...args], { encoding: "utf8" });
};

test("runFile bundles a TypeScript file with its local imports and runs it with node", async () => {
  const dir = project({
    "main.ts": 'import { twice } from "./lib.ts";\nconst n: number = Number(process.argv[2]);\nconsole.log(JSON.stringify({ n: twice(n) }));\n',
    "lib.ts": "export function twice(x: number): number {\n  return x * 2;\n}\n",
  });
  const st = coordinator();
  const c = st.client();
  const job = await c.runFile(join(dir, "main.ts"), { args: [21], cpu: 2 });
  const body = st.submits[0];
  assert.deepEqual(body.command, ["node", "/work/in/main.mjs", "21"]);
  assert.equal(body.image, "node:22-slim");
  assert.equal(body.cpu, 2);
  assert.equal(body.project_id, "p1");
  assert.equal(body.inputs.length, 1);
  assert.equal(body.inputs[0].path, "/work/in/main.mjs");
  assert.match(body.inputs[0].artifact, /^pgr-file-[0-9a-f]{24}$/);
  assert.equal(job.id, "j1");
  const bytes = st.blobs.get(st.artifacts[0].id);
  // The input manifest: the exact uploaded bytes' size and SHA-256 (bare lowercase hex).
  assert.equal(body.inputs[0].size, bytes.length);
  assert.equal(body.inputs[0].sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.ok(body.inputs[0].artifact.endsWith(body.inputs[0].sha256.slice(0, 24)));
  const out = runLocally(dir, "main.mjs", bytes, ["21"]);
  assert.equal(out.stdout, '{"n":42}\n', out.stderr);
  // The same code again: uploaded once.
  const r = await c.invokeFile(join(dir, "main.ts"), { args: [1] });
  assert.equal(st.artifacts.length, 1);
  assert.ok(r.ok);
  // Not uploaded again, but named by its content: the manifest is sent all the same.
  assert.deepEqual(st.submits[1].inputs[0].sha256, body.inputs[0].sha256);
});

test("runFile follows Node's module rules", async () => {
  const dir = project({ "tool.cjs": 'const { twice } = require("./lib.cjs");\nconsole.log(twice(2));\n', "lib.cjs": "exports.twice = (x) => x * 2;\n" });
  const st = coordinator();
  await st.client().runFile(join(dir, "tool.cjs"));
  assert.equal(st.submits[0].inputs[0].path, "/work/in/tool.cjs");
  const out = runLocally(dir, "tool.cjs", st.blobs.get(st.artifacts[0].id), []);
  assert.equal(out.stdout, "4\n", out.stderr);
});

test("runFile without esbuild: one file runs as it is, local imports need esbuild", async () => {
  const dir = project({
    "one.ts": "const n: number = 6 * 7;\nconsole.log(n);\n",
    "one.mjs": "console.log(6 * 7);\n",
    "two.mjs": 'import "./one.mjs";\n',
    "x.py": "print(1)\n",
  });
  const st = coordinator();
  const c = st.client();
  await assert.rejects(c.runFile(join(dir, "two.mjs"), { esbuild: false }), (e) => e.code === "bundler_missing" && /esbuild/.test(e.message));
  await assert.rejects(c.runFile(join(dir, "x.py")), RangeError);
  await c.runFile(join(dir, "one.mjs"), { esbuild: false });
  let out = runLocally(dir, "one.mjs", st.blobs.get(st.artifacts[0].id), []);
  assert.equal(out.stdout, "42\n", out.stderr);
  // TypeScript: stripped by the runtime where it can (Node 22.13+, Deno, Bun).
  const strips = typeof createRequire(import.meta.url)("node:module").stripTypeScriptTypes === "function" || Boolean(globalThis.Bun);
  if (!strips) {
    await assert.rejects(c.runFile(join(dir, "one.ts"), { esbuild: false }), (e) => e.code === "bundler_missing");
    return;
  }
  await c.runFile(join(dir, "one.ts"), { esbuild: false });
  assert.equal(st.submits[1].inputs[0].path, "/work/in/one.cjs"); // no import syntax, no package type: CommonJS
  out = runLocally(dir, "one.cjs", st.blobs.get(st.artifacts[1].id), []);
  assert.equal(out.stdout, "42\n", out.stderr);
});
