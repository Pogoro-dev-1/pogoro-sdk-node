// Runtimes, sign-in lookup, invoke, cost limits and remote functions. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BudgetExceeded, Client, JobFailed, PogoroError, RUNTIMES, RemoteError, Result, WaitTimeout,
  buildJob, checkServerUrl, costMicros, formatUsd, remote, resolveLogin, runtimeIds, setDefaultClient, shellQuote,
  run as pgrRun,
} from "../src/node.js";

const sh = (line) => execFileSync("sh", ["-c", line], { encoding: "utf8" });

test("runtime table is pinned and has no alpine default", () => {
  assert.deepEqual(runtimeIds(), ["python", "python-3.12", "python-3.13", "datascience", "node", "ubuntu", "cuda", "pytorch", "pytorch-cpu"]);
  for (const r of Object.values(RUNTIMES)) {
    assert.ok(!["latest", "3"].includes(r.image.split(":").pop()), r.id);
    assert.ok(!r.image.includes("alpine"), r.id);
  }
  assert.ok(RUNTIMES.cuda.gpu && RUNTIMES.pytorch.gpu && !RUNTIMES.node.gpu);
  assert.ok(!RUNTIMES["pytorch-cpu"].gpu);
  assert.equal(RUNTIMES["pytorch-cpu"].image, RUNTIMES.pytorch.image);
});

test("strings run under sh, arrays as is", () => {
  assert.deepEqual(buildJob("echo hi"), { image: "node:22-slim", command: ["sh", "-c", "echo hi"], options: {} });
  assert.deepEqual(buildJob(["python", "x.py"], { runtime: "python" }).command, ["python", "x.py"]);
});

test("bad inputs fail before sending", () => {
  const bad = [
    ["true", { runtime: "nope" }], ["true", { runtime: "python", image: "x" }], ["true", { gpu: "xl" }],
    ["true", { image: "" }], ["true", { packages: ["--registry=http://evil"] }], ["true", { packages: ["a b"] }],
    ["true", { packages: [""] }], ["true", { packages: ["x"], image: "debian:12" }], ["true", { runtime: "ubuntu", packages: ["x"] }],
    ["", {}], ["  ", {}], [[], {}], [["a", 1], {}],
  ];
  for (const [cmd, o] of bad) assert.throws(() => buildJob(cmd, o), (e) => e instanceof RangeError || e instanceof TypeError, JSON.stringify([cmd, o]));
});

test("gpu picks runtime and class", () => {
  let j = buildJob("nvidia-smi", { gpu: true });
  assert.deepEqual([j.image, j.options.class], [RUNTIMES.cuda.image, "gpu.s"]);
  j = buildJob("python t.py", { gpu: "m", defaultRuntime: "python" });
  assert.deepEqual([j.image, j.options.class], [RUNTIMES.pytorch.image, "gpu.m"]);
  assert.deepEqual(buildJob("x", { runtime: "cuda" }).options, { class: "gpu.s" });
  assert.deepEqual(buildJob("x", { runtime: "cuda", options: { cpu: 2 } }).options, { cpu: 2 });
  assert.throws(() => buildJob("x", { gpu: true, options: { class: "cpu.m" } }));
  assert.throws(() => buildJob("x", { gpu: true, options: { cpu: 4 } }));
  assert.throws(() => buildJob("x", { gpu: true, options: { network: "egress-allowlist" } }));
  assert.throws(() => buildJob("x", { gpu: true, packages: ["numpy"] }), /no network/);
});

test("packages install first with registry-only network", () => {
  const j = buildJob(["node", "-e", "console.log('it''s')"], { packages: ["lodash@4"], options: { egress_allow: ["api.example.com"] } });
  assert.equal(j.options.network, "egress-allowlist");
  assert.deepEqual(j.options.egress_allow, ["api.example.com", "registry.npmjs.org"]);
  assert.match(j.command[2], /^npm install --prefix \/ .* -- 'lodash@4' 1>&2 && exec /);
  const tail = j.command[2].split(" && ").slice(1).join(" && ").replace("exec ", "printf '%s\\n' ");
  assert.deepEqual(sh(tail).trimEnd().split("\n"), ["node", "-e", "console.log('it''s')"]);
  assert.throws(() => buildJob("x", { packages: ["a"], options: { network: "none" } }));
  const ds = buildJob("python fit.py", { runtime: "datascience", packages: ["numpy", "xgboost"] });
  assert.match(ds.command[2], /'numpy' 'pandas' 'scipy' 'scikit-learn' 'matplotlib' 'xgboost' 1>&2 && python fit.py$/);
  const own = buildJob("python x.py", { image: "me/py:1", installer: "pip", packages: ["numpy"] });
  assert.match(own.command[2], /pip install/);
});

test("shellQuote survives the shell", () => {
  for (const s of ["", "a b", "it's", "$(rm -rf /)", "`x`", "\\n"]) assert.equal(sh("printf %s " + shellQuote(s)), s);
});

test("sign-in lookup", () => {
  const home = mkdtempSync(join(tmpdir(), "pgr-"));
  assert.throws(() => resolveLogin(undefined, undefined, { env: {}, home }), (e) => e.code === "not_signed_in" && /PGR_API_KEY/.test(e.message));
  // The old prefix is not read.
  assert.throws(() => resolveLogin(undefined, undefined, { env: { SPW_API_KEY: "old", SPW_SERVER: "https://old.example" }, home }), (e) => e.code === "not_signed_in");
  assert.deepEqual(resolveLogin(undefined, undefined, { env: { PGR_TOKEN: "t", PGR_SERVER: "https://a.example" }, home }), ["https://a.example", "t"]);
  assert.deepEqual(resolveLogin(undefined, undefined, { env: { PGR_TOKEN: "t", PGR_API_KEY: "new", PGR_SERVER: " " }, home }), ["https://pogoro.net", "new"]);
  mkdirSync(join(home, ".pogoro"));
  writeFileSync(join(home, ".pogoro", "config.json"), JSON.stringify({ server: "https://pogoro.net/", token: "saved" }));
  assert.deepEqual(resolveLogin(undefined, undefined, { env: {}, home }), ["https://pogoro.net/", "saved"]);
  assert.deepEqual(resolveLogin("https://POGORO.net:443", undefined, { env: {}, home })[1], "saved");
  assert.throws(() => resolveLogin("https://evil.example", undefined, { env: {}, home }));
  assert.throws(() => resolveLogin(undefined, undefined, { env: { PGR_SERVER: "https://other.pogoro.net" }, home }));
  writeFileSync(join(home, ".pogoro", "config.json"), JSON.stringify({ version: 2, server: "https://pogoro.net", token: "x" }));
  assert.throws(() => resolveLogin(undefined, undefined, { env: {}, home }));
});

test("server URL checks", () => {
  assert.equal(checkServerUrl("https://pogoro.net/"), "https://pogoro.net");
  assert.equal(checkServerUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(checkServerUrl("http://[::1]:1"), "http://[::1]:1");
  for (const bad of ["pogoro.net", "ftp://x", "http://example.com", "https://u:p@x", "https://x/?a=1"]) assert.throws(() => checkServerUrl(bad), RangeError, bad);
  assert.equal(checkServerUrl("http://myhost.lan", { allowInsecure: true }), "http://myhost.lan");
});

test("token is not enumerable", () => {
  const c = new Client("https://pogoro.net", "secret-token");
  assert.ok(!JSON.stringify(c).includes("secret-token"));
  assert.ok(!Object.keys(c).includes("token"));
  assert.equal(c.token, "secret-token");
});

test("costs and results", () => {
  assert.equal(costMicros({ status: "running", running_cost_micros: 1500 }), 1500);
  // A finished job is reported before its usage, so estimated_cost_micros can still be
  // the maximum cost; a job cancelled in the queue keeps that maximum forever.
  assert.equal(costMicros({ status: "succeeded", running_cost_micros: 1600, estimated_cost_micros: 90000 }), 1600);
  assert.equal(costMicros({ status: "cancelled", running_cost_micros: 0, estimated_cost_micros: 90000 }), 0);
  assert.equal(formatUsd(1560), "$0.0016");
  assert.equal(formatUsd(12_345_678), "$12.35");
  const ok = new Result({ id: "j", status: "succeeded", exit_code: 0 }, "out");
  assert.equal(ok.raiseForStatus(), ok);
  assert.throws(() => new Result({ id: "j", status: "failed", exit_code: 3 }, "boom").raiseForStatus(),
    (e) => e instanceof JobFailed && e.result.output === "boom" && /exit code 3/.test(e.message));
  assert.ok(new WaitTimeout("j", "running") instanceof PogoroError);
});

// A coordinator that runs each job's command here, on this machine, and serves its
// stdout as the log. Jobs "cost" 400,000 micros per read while running.
async function fakeCoordinator(t, { runForever = false, cancel409 = false, logsFail = false } = {}) {
  const st = { posts: [], reads: 0, jobs: {} };
  const srv = createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const send = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { "Content-Length": Buffer.byteLength(b) }); res.end(b); };
      const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
      if (req.method === "POST") st.posts.push([req.url, body]);
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const id = "j" + (Object.keys(st.jobs).length + 1);
        let out = "", code = 0;
        if (!runForever) {
          const r = spawnSync(body.command[0], body.command.slice(1), { encoding: "utf8", timeout: 20000 });
          out = r.stdout; code = r.status;
        }
        st.jobs[id] = { out, code, body };
        return send(201, { id, status: "queued", image: body.image, class: "cpu.m" });
      }
      if (req.method === "POST" && req.url.endsWith("/cancel")) return cancel409 ? send(409, { error: { code: "conflict", message: "done" } }) : send(200, {});
      const m = req.url.match(/^\/v1\/jobs\/(j\d+)(\/logs)?/);
      if (m && !m[2]) {
        st.reads++;
        const j = st.jobs[m[1]];
        if (runForever) return send(200, { id: m[1], status: "running", image: "i", class: "c", running_cost_micros: 400000 * st.reads });
        return send(200, { id: m[1], status: j.code === 0 ? "succeeded" : "failed", exit_code: j.code, image: "i", class: "c", estimated_cost_micros: 90000, running_cost_micros: 1234 });
      }
      if (m && m[2]) {
        if (logsFail) return send(500, { error: { code: "internal", message: "x" } });
        const after = Number(new URL(req.url, "http://x").searchParams.get("after_seq"));
        const j = st.jobs[m[1]];
        const text = runForever ? `line${st.reads}\n` : j.out;
        const seq = runForever ? st.reads : 1;
        return send(200, { chunks: seq > after && text ? [{ seq, text }] : [], next_seq: Math.max(seq, after) });
      }
      send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srv.close(ok)));
  const c = new Client(`http://127.0.0.1:${srv.address().port}`, "k", { sleep: () => {}, maxRetries: 0 });
  return { c, st };
}

test("invoke returns output, exit code and cost", async (t) => {
  const { c } = await fakeCoordinator(t);
  const r = await c.invoke(["node", "-e", "console.log(6*7)"]);
  assert.deepEqual([r.ok, r.output, r.exitCode, r.costMicros], [true, "42\n", 0, 1234]);
  const bad = await c.invoke(["node", "-e", "process.exit(3)"]);
  assert.equal(bad.ok, false);
  assert.throws(() => bad.raiseForStatus(), JobFailed);
});

test("budget cancels once and streams logs", async (t) => {
  const { c, st } = await fakeCoordinator(t, { runForever: true });
  const seen = [];
  await assert.rejects(c.invoke("sleep 999", { maxCostUsd: 1, onLog: (s) => seen.push(s) }),
    (e) => e instanceof BudgetExceeded && e.details.cost_micros === 1200000);
  assert.deepEqual(st.posts.filter(([u]) => u.endsWith("/cancel")).length, 1);
  assert.deepEqual(seen, ["line1\n", "line2\n", "line3\n"]);
});

test("timeout cancels and tolerates a finished job", async (t) => {
  const { c, st } = await fakeCoordinator(t, { runForever: true, cancel409: true });
  await assert.rejects(c.invoke("x", { timeout: 0 }), WaitTimeout);
  assert.equal(st.posts.filter(([u]) => u.endsWith("/cancel")).length, 1);
});

test("abort signal cancels the job", async (t) => {
  const { c, st } = await fakeCoordinator(t, { runForever: true });
  const ac = new AbortController();
  await assert.rejects(c.invoke("x", { signal: ac.signal, onLog: () => ac.abort() }), (e) => e.name === "AbortError");
  assert.equal(st.posts.filter(([u]) => u.endsWith("/cancel")).length, 1);
});

test("failed log reads do not cancel", async (t) => {
  const { c, st } = await fakeCoordinator(t, { runForever: true, logsFail: true });
  await assert.rejects(c.invoke("x", { maxCostUsd: 0.5 }), BudgetExceeded);
  assert.equal(st.posts.filter(([u]) => u.endsWith("/cancel")).length, 1);
});

test("legacy run(image, command) and module helpers", async (t) => {
  const { c, st } = await fakeCoordinator(t);
  await c.run("alpine:3.22", ["true"], { jobClass: "cpu.m" });
  assert.deepEqual([st.posts[0][1].image, st.posts[0][1].class], ["alpine:3.22", "cpu.m"]);
  setDefaultClient(c);
  t.after(() => setDefaultClient(null));
  await pgrRun("true");
  assert.deepEqual(st.posts[1][1].command, ["sh", "-c", "true"]);
});

test("remote functions run, throw and validate", async (t) => {
  const { c, st } = await fakeCoordinator(t);
  const add = remote((a, b) => a + b, { client: c });
  assert.equal(await add(2, 3), 5);
  assert.equal(add.local(2, 3), 5);
  assert.equal(st.posts[0][1].image, "node:22-slim");
  assert.deepEqual(await remote(async function obj(x) { return { y: x.y * 2, s: "it's \"q\"" }; }, { client: c })({ y: 4 }), { y: 8, s: "it's \"q\"" });
  assert.equal(await remote(() => undefined, { client: c })(), null);
  await assert.rejects(remote(() => { throw new TypeError("nope"); }, { client: c })(),
    (e) => e instanceof RemoteError && e.code === "remote_exception" && /TypeError: nope$/.test(e.message));
  await assert.rejects(remote(() => 10n, { client: c })(), (e) => e.code === "result_not_json");
  await assert.rejects(remote(() => process.exit(1), { client: c })(), (e) => e.code === "result_missing");
  await assert.rejects(remote((x) => x, { client: c })(10n), TypeError);
  assert.throws(() => remote(Math.max), RangeError);
  assert.throws(() => remote(class A {}), RangeError);
  assert.throws(() => remote({ m() {} }.m), RangeError);
});
