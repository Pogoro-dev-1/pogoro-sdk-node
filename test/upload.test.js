// Input manifest entries and uploads in parts, against an
// in-memory coordinator and store passed as the client's fetch. Nothing leaves this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client, PogoroError, inputPathAllowed, withInputManifest } from "../src/node.js";

const hex = (b) => createHash("sha256").update(b).digest("hex");
const b64 = (b) => createHash("sha256").update(b).digest("base64");

test("inputPathAllowed follows the coordinator's input path rules", () => {
  for (const ok of ["a", "in/x.bin", "/work/in/main.mjs", "/work/a b", "ü/é", "x".repeat(1000), "/work/" + "x".repeat(1000)]) {
    assert.ok(inputPathAllowed(ok), ok);
  }
  for (const bad of ["", "/work/", "/work", "/etc/passwd", "/work//a", "a/", "a//b", "./a", "a/./b", "a/..", "../a", "/work/../a",
    "a\\b", "a\nb", "a\u0000b", "a\u007fb", "x".repeat(1001), "é".repeat(501), null, 3]) {
    assert.ok(!inputPathAllowed(bad), JSON.stringify(bad));
  }
});

test("withInputManifest adds size and sha256 together, or neither", async () => {
  const data = new TextEncoder().encode("hello");
  assert.deepEqual(await withInputManifest({ artifact: "a", path: "/work/in/x" }, data),
    { artifact: "a", path: "/work/in/x", size: 5, sha256: hex(data) });
  assert.deepEqual(await withInputManifest({ artifact: "a", path: "in/x" }, "hello", "sha256:" + hex(data).toUpperCase()),
    { artifact: "a", path: "in/x", size: 5, sha256: hex(data) });
  assert.deepEqual(await withInputManifest({ artifact: "a", path: "../x" }, data), { artifact: "a", path: "../x" });
  await assert.rejects(withInputManifest({ artifact: "a", path: "x" }, data, "abc"), TypeError);
});

const SIGNED = "X-Amz-Signature=deadbeefsecret";

/** A coordinator with uploads in parts on (threshold `above`, parts of `partSize`) and its store. */
function store({ above = 10, partSize = 4, failPuts = {}, failComplete = false, planCount, noEtag = false } = {}) {
  const st = { calls: [], puts: [], parts: new Map(), aborted: false, completed: null, single: null, signs: 0, finished: null };
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (u.host === "store.example") {
      assert.equal(init.headers?.Authorization, undefined, "token sent to the store");
      const body = new Uint8Array(init.body);
      if (u.pathname === "/single") {
        st.single = body;
        return new Response(null, { status: 200 });
      }
      const n = Number(u.searchParams.get("part"));
      st.puts.push({ n, headers: init.headers, len: body.length });
      if (failPuts[n] > 0) {
        failPuts[n]--;
        if (failPuts[n] % 2) throw new TypeError(`fetch failed for ${url}`);
        return new Response("<Error>denied " + url + "</Error>", { status: 403 });
      }
      assert.equal(init.headers["x-amz-checksum-sha256"], b64(body));
      st.parts.set(n, body);
      return new Response(null, { status: 200, headers: noEtag ? {} : { ETag: `"e${n}"` } });
    }
    const body = init.body ? JSON.parse(init.body) : null;
    st.calls.push({ method, path: u.pathname, body });
    if (method === "POST" && u.pathname === "/v1/artifacts") {
      return json(201, { id: "a1", put_url: "https://store.example/single?" + SIGNED, headers: {}, ...(above === null ? {} : { multipart_above_bytes: above }) });
    }
    if (method === "POST" && u.pathname === "/v1/artifacts/a1/multipart") {
      const size = body.size_bytes;
      if (body.action === "start") return json(200, { upload_id: "u1", part_size: partSize, part_count: planCount ?? Math.ceil(size / partSize) });
      assert.equal(body.upload_id, "u1");
      if (body.action === "parts") {
        assert.ok(body.parts.length >= 1 && body.parts.length <= 100);
        st.signs++;
        return json(200, { parts: body.parts.map((p) => {
          const len = Math.min(partSize, size - (p.number - 1) * partSize);
          return { number: p.number, sha256: p.sha256, url: `https://store.example/up?part=${p.number}&s=${st.signs}&${SIGNED}`,
            headers: { "content-length": String(len), "x-amz-checksum-sha256": p.sha256 } };
        }) });
      }
      if (body.action === "complete") {
        if (failComplete) return json(409, { error: { code: "conflict", message: "size differs" } });
        st.completed = body.parts;
        return json(200, {});
      }
      if (body.action === "abort") {
        st.aborted = true;
        return json(200, {});
      }
    }
    if (method === "POST" && u.pathname === "/v1/artifacts/a1/complete") {
      st.finished = body;
      return json(200, {});
    }
    return json(404, { error: { code: "not_found", message: `${method} ${u.pathname}` } });
  };
  st.client = () => new Client("https://coordinator.example", "pgr_u_T", { fetch: st.fetch, sleep: async () => {} });
  return st;
}

const DATA = new TextEncoder().encode("0123456789abcdefghij-"); // 21 bytes: parts of 4, 4, 4, 4, 4, 1

test("a file over multipart_above_bytes goes in parts, then completes as before", async () => {
  const st = store();
  const id = await st.client().uploadArtifact("p1", "big.bin", DATA);
  assert.equal(id, "a1");
  assert.equal(st.single, null);
  assert.equal(st.puts.length, 6);
  for (const p of st.puts) {
    assert.equal(p.headers["content-length"], undefined, "fetch sets the length itself");
    assert.equal(p.headers["x-amz-checksum-sha256"] !== undefined, true);
  }
  const joined = new Uint8Array([...st.parts.keys()].sort((a, b) => a - b).flatMap((n) => [...st.parts.get(n)]));
  assert.deepEqual(joined, DATA);
  assert.deepEqual(st.completed, [1, 2, 3, 4, 5, 6].map((n) => ({ number: n, sha256: b64(st.parts.get(n)), etag: `"e${n}"` })));
  for (const c of st.calls.filter((x) => x.path.endsWith("/multipart"))) assert.equal(c.body.size_bytes, DATA.length);
  assert.deepEqual(st.finished, { digest: "sha256:" + hex(DATA), size_bytes: DATA.length });
  assert.equal(st.aborted, false);
});

test("at or below the threshold, or with no threshold, the single PUT is unchanged", async () => {
  for (const above of [0, null, DATA.length]) {
    const st = store({ above });
    await st.client().uploadArtifact("p1", "f", DATA);
    assert.deepEqual(st.single, DATA);
    assert.equal(st.puts.length, 0);
    assert.ok(!st.calls.some((c) => c.path.endsWith("/multipart")));
  }
});

test("a failed part PUT is retried twice with fresh URLs", async () => {
  const st = store({ failPuts: { 2: 2 } });
  await st.client().uploadArtifact("p1", "big.bin", DATA);
  const tries = st.puts.filter((p) => p.n === 2);
  assert.equal(tries.length, 3);
  assert.equal(st.completed.length, 6);
  assert.equal(st.aborted, false);
  // Each try had its own signed URL.
  const signs = st.calls.filter((c) => c.body?.action === "parts" && c.body.parts[0].number === 2);
  assert.equal(signs.length, 3);
});

test("a part that fails three times aborts the upload; no presigned URL in the error", async () => {
  for (const failPuts of [{ 3: 3 }, { 3: 4 }]) {
    const st = store({ failPuts });
    await assert.rejects(st.client().uploadArtifact("p1", "big.bin", DATA), (e) => {
      assert.ok(e instanceof PogoroError && e.code === "storage", String(e));
      assert.match(e.message, /multipart part 3/);
      assert.ok(!e.message.includes("store.example") && !e.message.includes("Signature"), e.message);
      return true;
    });
    assert.equal(st.aborted, true);
    assert.equal(st.completed, null);
    assert.equal(st.finished, null);
    assert.equal(st.puts.filter((p) => p.n === 4).length, 0, "no part after the failed one");
  }
});

test("a refused complete, a missing ETag or a plan that does not fit aborts the upload", async () => {
  const cases = [[{ failComplete: true }, (e) => e.status === 409], [{ noEtag: true }, (e) => /ETag/.test(e.message)],
    [{ planCount: 5 }, (e) => e.code === "decode"], [{ partSize: (64 << 20) + 1 }, (e) => e.code === "decode"]];
  for (const [opts, check] of cases) {
    const st = store(opts);
    await assert.rejects(st.client().uploadArtifact("p1", "big.bin", DATA), (e) => e instanceof PogoroError && check(e));
    assert.equal(st.aborted, true, JSON.stringify(opts));
    assert.equal(st.finished, null);
  }
});
