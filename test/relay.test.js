// Relayed transfer (src/relay.js) and the uploads/transport options, without a relay:
// the signed list, the dial guard, tickets, paths, the sender's rounds and fallbacks, and
// how run() stages uploads for each transport.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { createServer } from "node:net";
import * as relay from "../src/relay.js";
import { Client, uploadName } from "../src/node.js";

// -- a signed list, as the coordinator makes it -----------------------------------------
function signer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { privateKey, pub, id: "rk-" + createHash("sha256").update(pub).digest().subarray(0, 8).toString("hex") };
}

function signList(s, list, { domain = "pogoro relay list v1", keyId = s.id } = {}) {
  const payload = Buffer.from(JSON.stringify(list));
  const sig = edSign(null, Buffer.concat([Buffer.from(domain), Buffer.from([0]), payload]), s.privateKey);
  const doc = { key_id: keyId, payload: payload.toString("base64"), signature: sig.toString("base64") };
  return { signed: Buffer.from(JSON.stringify(doc)).toString("base64"), public_keys: [s.pub.toString("base64")], input_timeout_s: 120 };
}

const pin = Buffer.alloc(32, 1).toString("base64");
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
function listOf(relays, { issued = Date.now() - 60_000, ttl = 3600_000 } = {}) {
  return { serial: 1, issued_at: iso(issued), expires_at: iso(issued + ttl), relays };
}
const r1 = { name: "a.relay.pogoro.test", quic_port: 443, tls_port: 443, key_pin: pin, region: "east" };

test("the signed relay list verifies with its key and refuses everything else", () => {
  const s = signer();
  const good = signList(s, listOf([r1]));
  const l = relay.verifyRelayList(good);
  assert.deepEqual(l.relays.map((r) => r.name), ["a.relay.pogoro.test"]);
  // A pinned key that did not sign it.
  assert.throws(() => relay.verifyRelayList(good, [signer().pub]), /unknown key id/);
  // The pinned key wins over the response's.
  assert.equal(relay.verifyRelayList(good, [s.pub]).serial, 1);
  // Domain separation: a ticket signature is not a list signature.
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([r1]), { domain: "pogoro relay ticket v1" })), /signature invalid/);
  // Expired, not yet valid, valid for too long.
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([r1], { issued: Date.now() - 7200_000 }))), /expired/);
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([r1], { issued: Date.now() + 600_000 }))), /expired or not yet valid/);
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([r1], { ttl: 31 * 24 * 3600_000 }))), /at most 30 days/);
  // Shape: unknown fields, IP literals, bad pins, bad regions, duplicates.
  assert.throws(() => relay.verifyRelayList(signList(s, { ...listOf([r1]), extra: 1 })), /unknown field/);
  for (const name of ["127.0.0.1", "[::1]", "::1", "10.0.0.1.", "relay", "1.2.3.4", "A.relay.test", "x.0x10"]) {
    assert.throws(() => relay.verifyRelayList(signList(s, listOf([{ ...r1, name }]))), /not a DNS name/, name);
  }
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([{ ...r1, key_pin: "abc" }]))), /key_pin/);
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([{ ...r1, region: "mars" }]))), /region/);
  assert.throws(() => relay.verifyRelayList(signList(s, listOf([r1, r1]))), /listed twice/);
  // A tampered payload.
  const doc = JSON.parse(Buffer.from(good.signed, "base64"));
  doc.payload = Buffer.from(JSON.stringify(listOf([{ ...r1, tls_port: 444 }]))).toString("base64");
  assert.throws(() => relay.verifyRelayList({ ...good, signed: Buffer.from(JSON.stringify(doc)).toString("base64") }), /signature invalid/);
  assert.throws(() => relay.verifyRelayList({ signed: good.signed, public_keys: [] }), /no key/);
});

test("the dial guard takes listed relay names only, never an address", () => {
  const s = signer();
  const l = relay.verifyRelayList(signList(s, listOf([r1])));
  const g = new relay.Guard(l);
  assert.equal(g.relay("a.relay.pogoro.test").tlsPort, 443);
  for (const name of ["127.0.0.1", "::1", "[::1]", "b.relay.pogoro.test", "A.RELAY.POGORO.TEST", "", "0x7f000001"]) {
    assert.throws(() => g.relay(name), (e) => e.code === "not_a_relay", name);
  }
  const late = new relay.Guard(l, () => l.expiresAt);
  assert.throws(() => late.relay("a.relay.pogoro.test"), (e) => e.code === "relay_list_expired");
});

// -- tickets ----------------------------------------------------------------------------
const uuidBytes = (u) => Buffer.from(u.replace(/-/g, ""), "hex");
function ticket({ job, role = 1, clientRelay = "a.relay.pogoro.test", hostRelay = "a.relay.pogoro.test", clientKey, hostKey = randomBytes(32), attempt = 1, ttl = 60 } = {}) {
  const u16 = Buffer.alloc(2);
  u16.writeUInt16BE(attempt);
  const tail = Buffer.alloc(24);
  tail.writeBigUInt64BE(1000n, 0);
  tail.writeBigInt64BE(1_700_000_000n, 8);
  tail.writeBigInt64BE(1_700_000_000n + BigInt(ttl), 16);
  return Buffer.concat([
    Buffer.from("PRT1"), randomBytes(8), uuidBytes(job), u16, randomBytes(16), randomBytes(16), Buffer.from([role]),
    Buffer.from([clientRelay.length]), Buffer.from(clientRelay), Buffer.from([hostRelay.length]), Buffer.from(hostRelay),
    clientKey, hostKey, tail, randomBytes(16), randomBytes(64),
  ]);
}

test("a ticket is read as the relay reads it", () => {
  const job = "0f4b5c7e-1d2a-4c3b-9e8f-112233445566";
  const ck = randomBytes(32);
  const raw = ticket({ job, clientKey: ck, hostRelay: "b.relay.pogoro.test" });
  const s = raw.toString("base64url");
  const t = relay.parseTicket(relay.ticketFromString(s));
  assert.equal(t.jobId, job);
  assert.equal(t.role, 1);
  assert.equal(t.relay, "a.relay.pogoro.test");
  assert.equal(t.hostRelay, "b.relay.pogoro.test");
  assert.ok(t.clientKey.equals(ck));
  assert.throws(() => relay.ticketFromString(s + "="), /malformed/);
  assert.throws(() => relay.parseTicket(raw.subarray(1)), /malformed/);
  assert.throws(() => relay.parseTicket(ticket({ job, clientKey: ck, ttl: 61 })), /malformed/);
  assert.throws(() => relay.parseTicket(ticket({ job, clientKey: ck, clientRelay: "127.0.0.1" })), /malformed/);
  assert.throws(() => relay.parseTicket(ticket({ job, clientKey: Buffer.alloc(32) })), /malformed/);
  assert.throws(() => relay.parseTicket(ticket({ job, clientKey: ck, role: 3 })), /malformed/);
});

// -- paths and manifest -----------------------------------------------------------------
test("transfer paths follow the manifest and transfer path rules", () => {
  assert.equal(relay.transferPath("/work/in/a.csv"), "in/a.csv");
  assert.equal(relay.transferPath("in/a.csv"), "in/a.csv");
  for (const p of ["", "/etc/passwd", "/work/", "a//b", "a/", "a/../b", "./a", "a\\b", "c:/x", "a\u0001", "a\u0085", "x".repeat(1001), "a/" + "y".repeat(256)]) {
    assert.throws(() => relay.transferPath(p), (e) => e.code === "relay_path", JSON.stringify(p));
  }
  const h = "ab".repeat(32);
  assert.throws(() => relay.transferManifest([{ path: "a/b", size: 1, sha256: h }, { path: "A/B", size: 1, sha256: h }]), /named twice/);
  assert.throws(() => relay.transferManifest([{ path: "a", size: 1, sha256: h }, { path: "a/b", size: 1, sha256: h }]), /under the file/);
  assert.throws(() => relay.transferManifest([{ path: "a", size: 1, sha256: "zz" }]), /64 hex/);
  const m = relay.transferManifest([{ path: "/work/x", size: 3, sha256: h }]);
  assert.deepEqual(m.map((f) => [f.path, f.size, f.sha256.toString("hex")]), [["x", 3, h]]);
});

test("uploadName is pgr's: the base made safe and 16 hex characters", () => {
  // The rule: regexp [^A-Za-z0-9._-]+ to "-", then trim "-" and "." at both ends.
  assert.equal(uploadName("my data (1).csv", "sha256:" + "ab".repeat(32)), "upload-my-data-1-.csv-abababababababab");
  assert.equal(uploadName(".hidden file!", "ab".repeat(32)), "upload-hidden-file-abababababababab");
  assert.equal(uploadName("..", "cd".repeat(32)), "upload-file-cdcdcdcdcdcdcdcd");
});

test("keys: per-job X25519 in the wire encoding", () => {
  const a = relay.generateKey(), b = relay.generateKey();
  assert.equal(a.public.length, 32);
  assert.ok(!a.public.equals(b.public));
  assert.ok(relay.decodeKey(relay.encodeKey(a.public)).equals(a.public));
  assert.ok(relay.decodeKey(a.public.toString("base64url")).equals(a.public));
  assert.throws(() => relay.decodeKey(Buffer.alloc(32).toString("base64")), /32 bytes/);
  assert.throws(() => relay.decodeKey("abc"), /32 bytes/);
  const k = relay.keyFromPrivate(Buffer.from(a.privateKey.export({ format: "jwk" }).d, "base64url"));
  assert.ok(k.public.equals(a.public));
});

// -- the sender's rounds and fallbacks --------------------------------------------------
async function closedPort() {
  const srv = createServer();
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const port = srv.address().port;
  await new Promise((ok) => srv.close(ok));
  return port;
}

function fakeApi(job, key, { status = "receiving", conflictAfter = Infinity } = {}) {
  const calls = { tickets: [], reports: [] };
  return {
    calls,
    ticket: async (id, req) => {
      calls.tickets.push(req);
      if (calls.tickets.length > conflictAfter) throw Object.assign(new Error("conflict"), { status: 409 });
      return { ticket: ticket({ job, clientKey: key.public, clientRelay: req.relay }).toString("base64url"), attempt: 1, peer_key: randomBytes(32).toString("base64"), client_relay: req.relay };
    },
    report: async (id, req) => { calls.reports.push(req); },
    job: async () => ({ status }),
  };
}

test("every relay twice per round, three rounds, then the store copy (durable) or an error (direct)", async () => {
  const s = signer();
  const port = await closedPort();
  const names = ["a.relay.pogoro.test", "b.relay.pogoro.test"];
  const l = relay.verifyRelayList(signList(s, listOf(names.map((name) => ({ ...r1, name, tls_port: port })))));
  const job = "0f4b5c7e-1d2a-4c3b-9e8f-112233445566";
  const key = relay.generateKey();
  const mk = (mode, api) => new relay.RelaySender({
    api, key, mode, manifest: relay.transferManifest([{ path: "a", size: 1, sha256: "00".repeat(32) }]),
    source: relay.sourceOf([{ data: new Uint8Array(1) }]), ranked: names, guard: new relay.Guard(l), lookup: async () => ["127.0.0.1"],
  });
  const durable = fakeApi(job, key);
  assert.deepEqual(await mk("durable", durable).send(job), { path: "store" });
  assert.equal(durable.calls.tickets.length, 3 * 2 * 2);
  assert.deepEqual(durable.calls.tickets.slice(0, 3).map((t) => t.relay), ["a.relay.pogoro.test", "a.relay.pogoro.test", "b.relay.pogoro.test"]);
  assert.ok(durable.calls.tickets.every((t) => t.direction === "input" && t.wait_s === 20));
  const reasons = durable.calls.reports.map((r) => `${r.direction}/${r.path}/${r.fallback}`);
  // Each failed dial, then each relay given up on, then the store.
  assert.equal(reasons.filter((r) => r === "input/relay/relay_unavailable").length, 12 + 6);
  assert.equal(reasons.at(-1), "input/store/store");
  const direct = fakeApi(job, key);
  await assert.rejects(mk("direct", direct).send(job), (e) => e.code === "inputs_unavailable");
  assert.ok(!direct.calls.reports.some((r) => r.path === "store"));
  // The job stopped taking inputs (409): done, no fallback.
  const over = fakeApi(job, key, { conflictAfter: 1 });
  assert.deepEqual(await mk("direct", over).send(job), { path: "done" });
  // No host yet (204), then the job is no longer waiting for inputs.
  const gone = { ...fakeApi(job, key, { status: "cancelled" }), ticket: async () => null };
  assert.deepEqual(await mk("direct", gone).send(job), { path: "done" });
});

test("a ticket for another job or key is not used", async () => {
  const s = signer();
  const l = relay.verifyRelayList(signList(s, listOf([r1])));
  const job = "0f4b5c7e-1d2a-4c3b-9e8f-112233445566";
  const key = relay.generateKey();
  let dialed = false;
  const api = {
    ticket: async (id, req) => ({ ticket: ticket({ job, clientKey: randomBytes(32) }).toString("base64url"), attempt: 1, peer_key: randomBytes(32).toString("base64") }),
    report: async () => {}, job: async () => ({ status: "receiving" }),
  };
  const notes = [];
  const sender = new relay.RelaySender({
    api, key, mode: "durable", manifest: [], source: relay.sourceOf([]), ranked: [r1.name], guard: new relay.Guard(l),
    lookup: async () => { dialed = true; return ["127.0.0.1"]; }, onNote: (n) => notes.push(n),
  });
  assert.deepEqual(await sender.send(job), { path: "store" });
  assert.equal(dialed, false);
  assert.ok(notes.some((n) => /not a client ticket for this job and key/.test(n)));
});

// -- run() staging ----------------------------------------------------------------------
function coordinator(routes) {
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    log.push({ method: init.method ?? "GET", path: u.pathname, body });
    const h = routes[`${init.method ?? "GET"} ${u.pathname}`] ?? routes[`${init.method ?? "GET"} *`];
    if (!h) return new Response(JSON.stringify({ error: { code: "not_found", message: "no route" } }), { status: 404 });
    const [status, data] = await h(body, u);
    return new Response(data == null ? null : JSON.stringify(data), { status, headers: { etag: '"e"' } });
  };
  return { fetch, log };
}

const artifactRoutes = (store) => ({
  "GET /v1/projects": () => [200, { projects: [{ id: "p1", name: "default" }] }],
  "GET /v1/artifacts": () => [200, { artifacts: store.list }],
  "POST /v1/artifacts": (b) => { const id = "a" + store.list.length; store.list.push({ id, name: b.name, version: "v1", project_id: b.project_id }); return [201, { id, put_url: "https://store.test/" + id }]; },
  "PUT *": (b, u) => { store.puts.push(u.pathname); return [200, null]; },
  "POST *": (b, u) => {
    const m = u.pathname.match(/^\/v1\/artifacts\/(\w+)\/complete$/);
    if (!m) return [404, { error: { code: "not_found", message: "no" } }];
    store.list.find((a) => a.id === m[1]).digest = b.digest;
    return [200, {}];
  },
});

const mkClient = (fetch, extra = {}) => new Client({ baseUrl: "http://127.0.0.1:9", token: "t", env: {}, fetch, maxRetries: 0, ...extra });

test("uploads go through the store by default, as named, with their manifest", async () => {
  const store = { list: [], puts: [] };
  const c = coordinator({ ...artifactRoutes(store), "POST /v1/jobs": (b) => [201, { id: "j1", status: "queued", body: b }] });
  const data = new TextEncoder().encode("abc");
  const job = await mkClient(c.fetch).run("cat /work/x", { uploads: [{ path: "/work/x", data }] });
  const sum = createHash("sha256").update(data).digest("hex");
  assert.deepEqual(job.body.inputs, [{ artifact: `upload-x-${sum.slice(0, 16)}`, path: "/work/x", size: 3, sha256: sum }]);
  assert.equal(job.body.project_id, "p1");
  assert.equal(job.body.transport, undefined);
  assert.equal(job.transfer, undefined);
  assert.equal(store.puts.length, 1);
  // Already in the store: not uploaded again.
  await mkClient(c.fetch).run("true", { uploads: [{ path: "/work/x", data }] });
  assert.equal(store.puts.length, 1);
  assert.ok(!c.log.some((l) => l.path === "/v1/relays"));
});

test("auto falls back to the store when the server has no relays or the list does not verify; relay refuses", async () => {
  const s = signer();
  const data = new TextEncoder().encode("abc");
  for (const [why, relays] of [
    ["does not offer relayed transfer", () => [404, { error: { code: "not_found", message: "Relayed transfer is not available" } }]],
    ["did not verify", () => [200, { ...signList(s, listOf([r1])), public_keys: [signer().pub.toString("base64")] }]],
    ["no relay on the list answered", async () => [200, signList(s, listOf([{ ...r1, tls_port: await closedPort() }]))]],
  ]) {
    const store = { list: [], puts: [] };
    const c = coordinator({ ...artifactRoutes(store), "GET /v1/relays": relays, "POST /v1/jobs": (b) => [201, { id: "j1", status: "queued", body: b }] });
    const notes = [];
    const job = await mkClient(c.fetch, { relayLookup: async () => ["127.0.0.1"] }).run("true", { uploads: [{ path: "in/x", data }], transport: "auto", onTransferNote: (n) => notes.push(n) });
    assert.equal(job.body.transport, undefined, why);
    assert.equal(job.body.inputs[0].size, 3);
    assert.equal(store.puts.length, 1, why);
    assert.match(notes.join(), new RegExp(why));
    await assert.rejects(mkClient(c.fetch, { relayLookup: async () => ["127.0.0.1"] }).run("true", { uploads: [{ path: "in/x", data }], transport: "relay" }),
      (e) => e.code === "relay_unavailable" && new RegExp(why).test(e.message), why);
  }
});

test("transport and inputsMode are checked before anything is sent", async () => {
  const c = coordinator({});
  const cl = mkClient(c.fetch);
  await assert.rejects(cl.run("true", { uploads: [{ path: "x", data: "a" }], transport: "fast" }), /transport must be/);
  await assert.rejects(cl.run("true", { uploads: [{ path: "x", data: "a" }], inputsMode: "direct" }), /inputsMode goes only with/);
  await assert.rejects(cl.run("true", { uploads: [{ path: "x", data: "a" }], transport: "relay", inputsMode: "lazy" }), /inputsMode must be/);
  await assert.rejects(cl.run("true", { transport: "relay" }), /streams uploads; this job has none/);
  await assert.rejects(cl.run("true", { uploads: [{ path: "x" }] }), /exactly one of file/);
  await assert.rejects(cl.run("true", { uploads: [{ data: "a" }] }), /needs a path/);
  assert.equal(c.log.length, 0);
});

test("relay with stored inputs too is refused; auto sends everything through the store", async () => {
  const s = signer();
  const store = { list: [], puts: [] };
  const c = coordinator({ ...artifactRoutes(store), "GET /v1/relays": () => [200, signList(s, listOf([r1]))], "POST /v1/jobs": (b) => [201, { id: "j1", status: "queued", body: b }] });
  const opts = { uploads: [{ path: "in/x", data: "abc" }], inputs: [{ artifact: "model", path: "/work/model" }] };
  await assert.rejects(mkClient(c.fetch).run("true", { ...opts, transport: "relay" }), /also names stored artifacts/);
  const job = await mkClient(c.fetch).run("true", { ...opts, transport: "auto" });
  assert.deepEqual(job.body.inputs.map((i) => i.path), ["/work/model", "in/x"]);
  assert.equal(job.body.transport, undefined);
});
