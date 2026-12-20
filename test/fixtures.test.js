// Replays the shared contract fixtures (copied from pogoro-sdk-python tests/fixtures) against the Node SDK.
// Loopback HTTP only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client, PogoroError } from "../src/node.js";

const FIXTURES = new URL("./fixtures/", import.meta.url);
const JID = "7d1f0c1e-0000-4000-8000-000000000001";

async function replay(t, name, mutate) {
  let steps = JSON.parse(readFileSync(fileURLToPath(new URL(name, FIXTURES)), "utf8"));
  if (mutate) steps = mutate(steps);
  const r = { steps, i: 0, errors: [], url: "", keys: [] };
  const srv = createServer((req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts);
      r.keys.push(req.headers["idempotency-key"]);
      let step = r.steps[r.i];
      if (!step) {
        r.errors.push(`unexpected extra request ${req.method} ${req.url}`);
        step = { status: 500, body: { error: { code: "x", message: "extra" } } };
      } else {
        r.i++;
        if (req.method !== step.method || req.url !== step.path) r.errors.push(`expected ${step.method} ${step.path}, got ${req.method} ${req.url}`);
        const auth = req.headers.authorization;
        if (step.storage && auth) r.errors.push(`token sent to presigned URL ${req.url}`);
        if (!step.storage && !auth?.startsWith("Bearer ")) r.errors.push(`no bearer token on ${req.url}`);
        if (step.request) assert.deepEqual(JSON.parse(body.toString()), step.request);
        if (step.storage && req.method === "PUT") r.uploaded = body.toString();
      }
      const out = step.raw !== undefined ? step.raw : JSON.stringify(step.body).replaceAll("{base}", r.url);
      res.writeHead(step.status, { ...(step.headers ?? {}), "Content-Length": Buffer.byteLength(out) });
      res.end(out);
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  r.url = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => new Promise((ok) => srv.close(ok)));
  r.done = () => r.i === r.steps.length && r.errors.length === 0;
  return r;
}

test("run, wait and logs with retry and pagination", async (t) => {
  const r = await replay(t, "run_wait_logs.json");
  const sleeps = [];
  const c = new Client(r.url, "pgr_u_T", { sleep: (s) => sleeps.push(s) });
  const job = await c.run("alpine:3", ["echo"], { jobClass: "cpu-small" });
  assert.equal(job.status, "queued");
  const done = await c.wait(job.id, { poll: 0.5, backoff: 2 });
  assert.deepEqual([done.status, done.exit_code, done.running_cost_micros], ["succeeded", 0, 900]);
  let text = "";
  for await (const ch of c.logs(job.id, { limit: 2 })) text += ch.text;
  assert.equal(text, "hello\nworld\ndone\n");
  assert.deepEqual(r.errors, []);
  assert.ok(r.done());
  // retry sleep for the 503 (Retry-After 0, base 0.5), then one wait poll of 0.5
  assert.deepEqual(sleeps, [0.5, 0.5]);
});

test("submit retried on 429", async (t) => {
  const r = await replay(t, "submit_rate_limited.json");
  const c = new Client(r.url, "t", { sleep: () => {} });
  assert.equal((await c.run("alpine:3", ["x"])).id, "7d1f0c1e-0000-4000-8000-000000000002");
  assert.ok(r.done(), r.errors.join("\n"));
});

test("submit retried on 503 with the same key", async (t) => {
  // The first answer was lost; the repeat carries the same key, so the coordinator
  // answers with the job it already made.
  const r = await replay(t, "submit_server_error.json");
  const c = new Client(r.url, "t", { sleep: () => {} });
  const job = await c.run("alpine:3", ["x"]);
  assert.equal(job.id, "7d1f0c1e-0000-4000-8000-000000000003");
  assert.equal(job.replayed, true);
  assert.ok(r.done(), r.errors.join("\n"));
  assert.equal(r.keys.length, 2);
  assert.match(r.keys[0], /^[0-9a-f]{32}$/);
  assert.equal(r.keys[0], r.keys[1]);
});

test("submit with retries exhausted throws", async (t) => {
  const r = await replay(t, "submit_server_error.json", (s) => [s[0], s[0]]);
  const c = new Client(r.url, "t", { maxRetries: 1, sleep: () => {} });
  await assert.rejects(c.run("alpine:3", ["x"], { idempotencyKey: "msg-41" }), (e) => e instanceof PogoroError && e.status === 503);
  assert.deepEqual(r.keys, ["msg-41", "msg-41"]);
});

test("retries exhausted", async (t) => {
  const r = await replay(t, "run_wait_logs.json", (s) => [s[1], s[1], s[1]]);
  const c = new Client(r.url, "t", { maxRetries: 2, sleep: () => {} });
  await assert.rejects(c.get(JID), (e) => e.code === "unavailable");
  assert.equal(r.i, 3);
});

test("artifact upload, find and download through presigned URLs", async (t) => {
  const r = await replay(t, "artifacts_roundtrip.json");
  const c = new Client(r.url, "t", { sleep: () => {} });
  const pid = await c.defaultProjectId();
  assert.equal(pid, "11111111-0000-4000-8000-000000000002");
  const id = await c.uploadArtifact(pid, "data.bin", "hello");
  assert.equal(r.uploaded, "hello");
  assert.equal(await c.findArtifact(pid, "data.bin"), id);
  assert.equal(new TextDecoder().decode(await c.downloadArtifact(id)), "hello");
  assert.ok(r.done(), r.errors.join("\n"));
});

test("marketplace search, detail, download and not-found", async (t) => {
  const r = await replay(t, "marketplace_basics.json");
  const c = new Client(r.url, "t", { sleep: () => {} });
  const names = [];
  for await (const tool of c.allTools({ q: "batch", limit: 1 })) names.push(tool.name);
  assert.deepEqual(names, ["pogoro/batch"]);
  assert.equal((await c.getTool("pogoro/batch")).tool.install_count, 3);
  assert.equal((await c.toolDownload("pogoro/batch", "0.1.0", { platform: "linux-amd64" })).size, 10);
  await assert.rejects(c.getTool("nope"), (e) => e.status === 404 && e.code === "not_found");
  assert.ok(r.done(), r.errors.join("\n"));
});
