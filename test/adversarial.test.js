// Regression tests from the adversarial review of 0.4.1 (one per finding). A fake
// coordinator with the documented idempotency rules: a refused submit stores nothing; the
// same key with another body is 422 idempotency_key_reused; the same key and body replays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client, PogoroError, isTransient } from "../src/node.js";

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

// -- second adversarial review ------------------------------------------------------------
const realSleep = (s, signal) => new Promise((ok, fail) => {
  const t = setTimeout(ok, Math.min(s, 0.02) * 1000);
  signal?.addEventListener("abort", () => { clearTimeout(t); fail(signal.reason); }, { once: true });
});
const SIGNED = "https://storage.example/obj?X-Amz-Signature=deadbeefcafe1234&X-Amz-Credential=AKIAEXAMPLE";
const leaks = (e) => /X-Amz-Signature|deadbeef|AKIAEXAMPLE/.test(String(e?.message) + JSON.stringify(e?.details ?? {}) + String(e?.stack));

test("S1: a storage error carries its status (and S3's <Code>), never the body that echoes the URL", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pgr-s1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bodies = [
    [() => new Response(`AccessDenied: request ${SIGNED} expired`, { status: 403, headers: { "content-type": "text/plain" } }), undefined],
    [() => new Response(`<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>for ${SIGNED}</Message></Error>`,
      { status: 403, headers: { "content-type": "application/xml" } }), "SignatureDoesNotMatch"],
    [() => new Response(`<Error><Code>Bad ${SIGNED}</Code></Error>`, { status: 400 }), undefined],
    [() => new Response("x".repeat(1 << 20) + SIGNED, { status: 500 }), undefined],
  ];
  for (const [answer, code] of bodies) {
    const fetch = async (url, init = {}) => {
      const u = new URL(url);
      if (u.host === "storage.example") return answer();
      const p = u.pathname.replace(/^\/v1/, "");
      if (init.method === "POST" && p === "/artifacts") return json(201, { id: "a9", put_url: SIGNED });
      if (p === "/artifacts/a1") return json(200, { id: "a1", size_bytes: 3, digest: "sha256:" + "0".repeat(64) });
      if (p === "/artifacts/a1/get") return json(200, { url: SIGNED });
      return json(200, {});
    };
    const c = new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0 });
    for (const call of [() => c.raw(SIGNED, { method: "GET" }), () => c.downloadArtifact("a1"), () => c.saveArtifact("a1", join(dir, "f.bin")),
      () => c.uploadArtifact("p1", "n", new Uint8Array([1, 2, 3]))]) {
      await assert.rejects(call(), (e) => {
        assert.equal(e.code, "storage");
        assert.ok(!leaks(e), e.message);
        assert.match(e.message, new RegExp(`storage answered ${e.status}`));
        assert.equal(e.details.storage_code, code);
        if (code) assert.ok(e.message.includes(code));
        return true;
      });
    }
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("S2: a 2xx submit answer that is not a job is no answer: sent again with the same key, never returned", async () => {
  for (const bad of [() => new Response("", { status: 201 }), () => json(201, null), () => json(201, "ok"), () => json(201, []), () => json(201, {}),
    () => json(201, { id: 7 }), () => new Response("<html>", { status: 200 })]) {
    let first = true;
    const f = server();
    const fetch = async (url, init = {}) => {
      const r = await f.fetch(url, init);
      if ((init.method ?? "GET") === "POST" && new URL(url).pathname === "/v1/jobs" && first) {
        first = false;
        return bad(); // the job was stored; its answer is unusable
      }
      return r;
    };
    // No retries: the decode error, never the bad answer.
    await assert.rejects(new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 0 }).run("echo hi", { idempotencyKey: "K" }), (e) => e.code === "decode");
    // With retries: the same key replays the stored job.
    first = true;
    const g = server();
    const gfetch = async (url, init = {}) => {
      const r = await g.fetch(url, init);
      if ((init.method ?? "GET") === "POST" && new URL(url).pathname === "/v1/jobs" && first) {
        first = false;
        return bad();
      }
      return r;
    };
    const job = await new Client({ ...OPTS, fetch: gfetch, sleep: async () => {} }).run("echo hi", { idempotencyKey: "K" });
    assert.deepEqual([job.id, job.replayed, g.st.n], ["j1", true, 1]);
    assert.ok(g.st.posts.every((p) => p.key === "K"));
  }
});

test("S3: a batch stop follows a job whose submit was in flight; a replay is never cancelled", async () => {
  for (const gpu of [false, true]) {
    const extra = gpu ? GPU : {};
    const f = server({ refuse: (b, setup, key) => (key === "item-0" ? apiErr(400, "invalid", "bad item 0") : null) });
    // An earlier delivery made item 1's job; it is running.
    const prev = await f.mk().run("python b.py", { ...extra, idempotencyKey: "item-1" });
    f.st.jobs.get(prev.id).status = "running";
    let open;
    const gate = new Promise((ok) => (open = ok));
    let polls = 0;
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname;
      if ((init.method ?? "GET") === "POST" && p === "/v1/jobs" && init.headers["Idempotency-Key"] === "item-1") await gate;
      if (p === `/v1/jobs/${prev.id}` && ++polls > 2) f.st.jobs.get(prev.id).status = "succeeded";
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      return f.fetch(url, init);
    };
    const c = new Client({ ...OPTS, fetch, sleep: realSleep, maxRetries: 0 });
    setTimeout(open, 30); // item 1's answer arrives after item 0 stopped the batch
    const done = [];
    await assert.rejects(c.runMany([{ command: "python a.py", ...extra, idempotencyKey: "item-0" }, { command: "python b.py", ...extra, idempotencyKey: "item-1" }],
      { parallel: 2, timeout: 5, onDone: (i, r) => done.push([i, r.job.id]) }), (e) => e.status === 400);
    assert.deepEqual(f.st.cancels, [], `gpu=${gpu}`);
    assert.deepEqual(done, [[1, prev.id]], "followed to its end");
  }
  // A late replay that outlives the item's timeout is still not cancelled.
  {
    const f = server({ refuse: (b, setup, key) => (key === "item-0" ? apiErr(400, "invalid", "bad item 0") : null) });
    await f.mk().run("python b.py", { idempotencyKey: "item-1" });
    f.st.jobs.get("j1").status = "running";
    const fetch = async (url, init = {}) => {
      if ((init.method ?? "GET") === "POST" && init.headers["Idempotency-Key"] === "item-1") await new Promise((ok) => setTimeout(ok, 20));
      if (new URL(url).pathname.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      return f.fetch(url, init);
    };
    await assert.rejects(new Client({ ...OPTS, fetch, sleep: realSleep, maxRetries: 0 }).runMany(
      [{ command: "python a.py", idempotencyKey: "item-0" }, { command: "python b.py", idempotencyKey: "item-1" }], { parallel: 2, timeout: 0.1 }),
    (e) => e.status === 400);
    assert.deepEqual([f.st.cancels, f.st.jobs.get("j1").status], [[], "running"]);
  }
  // Stopped by an abort: a new job that comes in is cancelled, a replay is not.
  for (const replay of [false, true]) {
    const f = server();
    if (replay) {
      await f.mk().run("python b.py", { idempotencyKey: "item-1" });
      f.st.jobs.get("j1").status = "running";
    }
    const ctl = new AbortController();
    const fetch = async (url, init = {}) => {
      if ((init.method ?? "GET") === "POST" && new URL(url).pathname === "/v1/jobs") {
        ctl.abort(new Error("caller stop"));
        await new Promise((ok) => setTimeout(ok, 5));
      }
      return f.fetch(url, init);
    };
    await assert.rejects(new Client({ ...OPTS, fetch, sleep: realSleep, maxRetries: 0 }).runMany([{ command: "python b.py", idempotencyKey: "item-1" }],
      { signal: ctl.signal }), /caller stop/);
    assert.deepEqual(f.st.cancels, replay ? [] : ["j1"], `replay=${replay}`);
  }
});

test("S5: a cancel that fails on the way is sent again", async () => {
  for (const fail of [() => apiErr(503, "unavailable"), () => { throw new TypeError("fetch failed"); }]) {
    const f = server();
    let n = 0;
    const fetch = async (url, init = {}) => {
      const p = new URL(url).pathname;
      if (p.endsWith("/cancel") && n++ === 0) return fail();
      if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
      return f.fetch(url, init);
    };
    const c = new Client({ ...OPTS, fetch, sleep: async () => {}, maxRetries: 2 });
    await assert.rejects(c.invoke("sleep 99", { timeout: 0 }), (e) => e.name === "WaitTimeout");
    assert.deepEqual([n, f.st.cancels, f.st.jobs.get("j1").status], [2, ["j1"], "cancelled"]);
    n = 0;
    const job = await c.run("sleep 99");
    await c.cancel(job.id);
    assert.equal(f.st.jobs.get(job.id).status, "cancelled");
  }
});

const hangingClient = (cancels = []) => new Client({ ...OPTS, timeout: 30, maxRetries: 3, sleep: realSleep,
  fetch: (url, init) => {
    if (new URL(url).pathname.endsWith("/cancel")) cancels.push(url);
    return new Promise((ok, fail) => init.signal?.addEventListener("abort", () => fail(init.signal.reason), { once: true }));
  } });

test("S6: wait ends near its deadline, even when every read hangs", async () => {
  const c = hangingClient();
  let t0 = performance.now();
  await assert.rejects(c.wait("j1", { timeout: 1.5 }), (e) => e.name === "WaitTimeout");
  assert.ok(performance.now() - t0 < 2200, `wait took ${performance.now() - t0} ms`);
  // A short wait still makes its first read (given 1 s).
  t0 = performance.now();
  await assert.rejects(c.wait("j1", { timeout: 0.1 }), (e) => e.name === "WaitTimeout");
  assert.ok(performance.now() - t0 < 1700, `wait took ${performance.now() - t0} ms`);
  // With no time at all, a job that already finished is returned.
  const done = new Client({ ...OPTS, fetch: async () => json(200, { id: "j1", status: "succeeded" }), sleep: realSleep });
  assert.equal((await done.wait("j1", { timeout: 0 })).status, "succeeded");
});

test("S6: follow ends near its deadline, its cancel given 2 s at most", async () => {
  // A loaded machine (a parallel full run) can stall the event loop for seconds, so up to
  // three tries: one that ends in time shows the bound holds (a cancel with no bound hangs).
  const took = [];
  for (let i = 0; i < 3; i++) {
    const cancels = [];
    const t0 = performance.now();
    await assert.rejects(hangingClient(cancels).follow("j1", { timeout: 1 }), (e) => e.name === "WaitTimeout");
    took.push(Math.round(performance.now() - t0));
    assert.ok(cancels.length >= 1, "the cancel was sent");
    if (took.at(-1) < 1000 + 2000 + 800) return;
  }
  assert.fail(`follow took ${took.join(", ")} ms`);
});

test("follow ends at its timeout and on abort when the logs never move on", async () => {
  let reads = 0;
  const fetch = async (url) => {
    const p = new URL(url).pathname;
    await new Promise((ok) => setTimeout(ok, 1));
    if (p.endsWith("/logs")) { reads++; return json(200, { chunks: [{ seq: 1, text: "x\n" }], next_seq: 1 }); }
    if (p.endsWith("/cancel")) return json(202, {});
    return json(200, { id: "j1", status: "running" });
  };
  const c = new Client({ ...OPTS, fetch, sleep: realSleep });
  let t0 = performance.now();
  await assert.rejects(c.follow("j1", { timeout: 0.2 }), (e) => e.name === "WaitTimeout");
  assert.ok(performance.now() - t0 < 1500);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(new Error("stop")), 50);
  t0 = performance.now();
  await assert.rejects(c.follow("j1", { timeout: 30, signal: ctl.signal }), /stop/);
  assert.ok(performance.now() - t0 < 1500);
  // logs() itself stops at a page that does not move after_seq on.
  reads = 0;
  const seen = [];
  for await (const ch of c.logs("j1")) seen.push(ch.seq);
  assert.deepEqual([seen, reads], [[1, 1], 2]);
});

test("after an item's error stops a batch, a later abort or budget is what is thrown", async () => {
  const slowBad = (b) => (/bad/.test(JSON.stringify(b.command)) ? new Promise((ok) => setTimeout(() => ok(apiErr(400, "invalid", "bad")), 20)) : null);
  // A later abort.
  let f = server();
  let fetch = async (url, init = {}) => {
    const b = init.body ? JSON.parse(init.body) : null;
    const slow = (init.method ?? "GET") === "POST" && b && slowBad(b);
    if (slow) return slow;
    if (new URL(url).pathname.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    return f.fetch(url, init);
  };
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(new Error("caller stop")), 80);
  await assert.rejects(new Client({ ...OPTS, fetch, sleep: realSleep }).runMany(["echo bad", "sleep 999"], { parallel: 2, signal: ctl.signal }), /caller stop/);
  assert.deepEqual(f.st.cancels, ["j1"]);
  // A later budget.
  f = server();
  let polls = 0;
  fetch = async (url, init = {}) => {
    const b = init.body ? JSON.parse(init.body) : null;
    const slow = (init.method ?? "GET") === "POST" && b && slowBad(b);
    if (slow) return slow;
    const p = new URL(url).pathname;
    if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    if (/^\/v1\/jobs\/j\d+$/.test(p)) {
      const j = f.st.jobs.get(p.split("/")[3]);
      if (JSON.stringify(j.command ?? "").includes("cheap") || j.id === "j1") {
        if (++polls > 3) Object.assign(j, { status: "succeeded", running_cost_micros: 5_000_000, exit_code: 0 });
      }
      return json(200, j);
    }
    return f.fetch(url, init);
  };
  await assert.rejects(new Client({ ...OPTS, fetch, sleep: realSleep }).runMany(["echo bad", "echo cheap", "sleep 999"], { parallel: 3, maxCostUsd: 1, timeout: 5 }),
    (e) => e.name === "BudgetExceeded");
});

test("an aborted invoke or batch item submits no job", async () => {
  // Aborted while the setup job's submit is on its way: no GPU job follows it.
  for (const call of ["invoke", "runMany"]) {
    const f = server();
    const ctl = new AbortController();
    const fetch = async (url, init = {}) => {
      const b = init.body ? JSON.parse(init.body) : null;
      if (b?.outputs) ctl.abort(new Error("caller stop"));
      return f.fetch(url, init);
    };
    const c = new Client({ ...OPTS, fetch, sleep: realSleep, maxRetries: 0 });
    const run = call === "invoke" ? c.invoke("python t.py", { ...GPU, signal: ctl.signal }) : c.runMany([{ command: "python t.py", ...GPU }], { signal: ctl.signal });
    await assert.rejects(run, /caller stop/);
    assert.equal(f.st.posts.filter((p) => !p.setup).length, 0, call);
    assert.deepEqual(f.st.cancels, []);
  }
  // Aborted before the setup job is sent (during the package check): nothing is submitted.
  for (const call of ["invoke", "runMany"]) {
    const f = server();
    const ctl = new AbortController();
    const fetch = async (url, init = {}) => {
      if (new URL(url).pathname === "/v1/artifacts") ctl.abort(new Error("caller stop"));
      return f.fetch(url, init);
    };
    const c = new Client({ ...OPTS, fetch, sleep: realSleep, maxRetries: 0 });
    const run = call === "invoke" ? c.invoke("python t.py", { ...GPU, signal: ctl.signal }) : c.runMany([{ command: "python t.py", ...GPU }], { signal: ctl.signal });
    await assert.rejects(run, /caller stop/);
    assert.equal(f.st.posts.length, 0, call);
  }
});

test("get, list and logs throw invalid_response for a 2xx that is not the answer's shape", async () => {
  let answer;
  let reads = 0;
  const fetch = async (url) => {
    const p = new URL(url).pathname;
    reads++;
    if (p.endsWith("/cancel")) return json(202, {});
    if (p.endsWith("/logs") && answer === "wait") return json(200, { chunks: [], next_seq: 0 });
    if (answer === "wait") return json(200, reads > 2 ? { id: "j1", status: "succeeded", exit_code: 0 } : null);
    return json(200, answer);
  };
  const c = new Client({ ...OPTS, fetch, sleep: async () => {} });
  const bad = (status) => (e) => e instanceof PogoroError && e.code === "invalid_response" && e.status === status && !isTransient(e);
  for (const a of [{}, [], null, { id: 7, status: "queued" }, { id: "", status: "queued" }, "j1"]) {
    reads = 0;
    answer = a;
    await assert.rejects(c.get("j1"), bad(200), JSON.stringify(a));
    assert.equal(reads, 1, "not retried");
  }
  for (const a of [[], null, "x", { jobs: {} }, { jobs: "" }, { jobs: [null] }, { jobs: [{ status: "queued" }] }]) {
    answer = a;
    await assert.rejects(c.list(), bad(200), JSON.stringify(a));
  }
  for (const a of [[], null, "x", { chunks: {} }, { chunks: 0 }, { chunks: [null] }, { chunks: [{ seq: 1 }] }]) {
    answer = a;
    await assert.rejects(c.output("j1"), bad(200), JSON.stringify(a));
  }
  // The well-formed answers still pass.
  answer = { id: "j1", status: "queued" };
  assert.equal((await c.get("j1")).id, "j1");
  answer = { jobs: [{ id: "j1", status: "queued" }] };
  assert.deepEqual((await c.list()).map((j) => j.id), ["j1"]);
  // An empty list or page may come as null or not at all (a Go nil slice).
  for (const a of [{ jobs: [] }, { jobs: null }, {}]) {
    answer = a;
    assert.deepEqual(await c.list(), [], JSON.stringify(a));
  }
  for (const a of [{ chunks: [], next_seq: 0 }, { chunks: null, next_seq: 4 }, {}]) {
    answer = a;
    assert.equal(await c.output("j1"), "", JSON.stringify(a));
  }
  // wait still polls through a read that is not a job.
  answer = "wait";
  reads = 0;
  assert.equal((await c.wait("j1", { timeout: 5 })).status, "succeeded");
});

test("a key ending in :cpu is refused everywhere: the server would give `a` the job of `a:cpu`", async () => {
  // The server's rule: a key with no record of its own is answered with the job stored
  // under `key:cpu`, bodies not compared.
  const st = { keys: new Map(), jobs: new Map(), posts: [], n: 0 };
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/v1/, "");
    const m = init.method ?? "GET";
    if (m === "POST" && p === "/jobs") {
      const key = init.headers["Idempotency-Key"];
      st.posts.push(key);
      const prev = st.keys.get(key) ?? st.keys.get(key + ":cpu");
      if (prev) return json(200, st.jobs.get(prev), { "Idempotent-Replayed": "true" });
      const id = `j${++st.n}`;
      st.jobs.set(id, { id, status: "succeeded", exit_code: 0, command: JSON.parse(init.body).command });
      st.keys.set(key, id);
      return json(201, st.jobs.get(id));
    }
    if (p.endsWith("/logs")) return json(200, { chunks: [], next_seq: 0 });
    const j = st.jobs.get(p.split("/")[2]);
    return j ? json(200, j) : apiErr(404, "not_found");
  };
  const c = new Client({ ...OPTS, fetch, sleep: async () => {} });
  // The collision itself, with keys sent past the SDK's check.
  const raw = (key, cmd) => c.exchange("POST", "/jobs", { image: "i", command: [cmd] }, undefined, { idempotencyKey: key });
  const first = (await raw("x:cpu", "zero")).data;
  assert.equal((await raw("x", "one")).data.id, first.id, "the fake models the server's fallback replay");
  st.posts.length = 0;
  const cpu = (e) => e instanceof RangeError && /:cpu/.test(e.message);
  await assert.rejects(c.runMany([{ command: "echo zero", idempotencyKey: "a:cpu" }, { command: "echo one", idempotencyKey: "a" }]), cpu);
  await assert.rejects(c.runMany([{ command: "echo one", idempotencyKey: "a" }, { command: "echo zero", idempotencyKey: "a:cpu" }]), cpu);
  await assert.rejects(c.runEach([{ command: "echo one", idempotencyKey: "b" }, { command: "echo zero", idempotencyKey: "b:cpu" }]).next(), cpu);
  await assert.rejects(c.run("echo hi", { idempotencyKey: "a:cpu" }), cpu);
  await assert.rejects(c.invoke("echo hi", { idempotencyKey: "a:cpu" }), cpu);
  await assert.rejects(c.submit({ image: "i", command: ["true"] }, { idempotencyKey: "a:cpu" }), cpu);
  await assert.rejects(c.run("echo hi", { idempotencyKey: "0".repeat(64) + ":cpu" }), cpu);
  assert.deepEqual(st.posts, [], "nothing was submitted");
  // Keys that only contain :cpu are fine.
  const ok = await c.runMany([{ command: "echo zero", idempotencyKey: "a:cpu:1" }, { command: "echo one", idempotencyKey: "a:cpux" }]);
  assert.deepEqual(ok.map((r) => r.job.id), ["j2", "j3"]);
});

test("a split job's logs: the server's last page has \"chunks\": null, and the text is kept", async () => {
  const pages = (after) => (after === 0
    ? { chunks: [{ seq: 1, text: "[part 0] hi\n" }, { seq: 2, text: "[part 1] yo\n" }], next_seq: 2, status: "succeeded" }
    : { chunks: null, next_seq: after, status: "succeeded" });
  const fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/logs")) return json(200, pages(Number(u.searchParams.get("after_seq") ?? 0)));
    if (u.pathname.endsWith("/cancel")) return json(202, {});
    return json(200, { id: "j1", status: "succeeded", exit_code: 0 });
  };
  const c = new Client({ ...OPTS, fetch, sleep: async () => {} });
  assert.equal(await c.output("j1"), "[part 0] hi\n[part 1] yo\n");
  const seen = [];
  for await (const ch of c.logs("j1")) seen.push(ch.seq);
  assert.deepEqual(seen, [1, 2]);
  const r = await c.follow("j1", { timeout: 5 });
  assert.equal(r.output, "[part 0] hi\n[part 1] yo\n");
});
