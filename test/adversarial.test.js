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

test("S4: a batch stopped by one item's error cancels none of the running jobs", async () => {
  for (const code of [404, 403, 400]) {
    let n = 0;
    const cancels = [];
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname.replace(/^\/v1/, "");
      if ((init.method ?? "GET") === "POST" && p === "/jobs") return json(201, { id: `j${++n}`, status: "queued" });
      if (p.endsWith("/cancel")) { cancels.push(p.split("/")[2]); return json(202, {}); }
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      const id = p.split("/")[2];
      if (id === "j1") return apiErr(code, "x", "gone");
      return json(200, { id, status: "running" });
    };
    const c = new Client({ ...OPTS, fetch, sleep: () => new Promise((ok) => setTimeout(ok, 5)) });
    await assert.rejects(c.runMany(["echo a", "echo b", "echo c", "echo d"], { parallel: 3 }), (e) => e.status === code);
    assert.deepEqual(cancels, [], String(code));
    assert.equal(n, 3, "no new submits after the stop");
  }
  // The caller's signal still cancels them.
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
