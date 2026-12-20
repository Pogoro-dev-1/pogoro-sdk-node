// Relayed transfer of job inputs, the client side, byte for byte the same protocol as the
// Pogoro CLI: the signed relay list, the client's own splice ticket, the hello, TLS over TCP
// to a relay pinned by its key, Noise KK_25519_AESGCM_SHA256 and the sealed frames, the
// sender side of the 4 MiB chunk framing, and rounds over the relays with fallback reports.
//
// The job's inputs go from this process to a Pogoro relay and on to whichever host holds
// the job, sealed end to end with a key made for this job only. This side dials only
// relays named on a list the coordinator signed, by name, never an IP address, so it
// never learns the host's address and the host never learns this one.
//
// Node.js only (node:crypto, node:tls, node:dns, node:fs), reached through platform.js
// when used, so the core still loads in edge runtimes. QUIC is not used: every relay
// also listens for TLS 1.3 on TCP with the same framing (the CLI's fallback).
import { builtin, processEnv } from "./platform.js";

// -- constants (the protocol's values) -------------------------------------------------
/** The largest piece of one file in one DATA message. */
export const CHUNK_SIZE = 4 << 20;
/** Chunks that may be unacknowledged at once. */
export const WINDOW = 4;
/** How many times every relay is tried. */
export const ROUNDS = 3;
/** The relay protocol's ALPN. */
export const ALPN = "pgr-relay/1";
/** Pins the coordinator's relay key(s) instead of trusting the response. */
export const PUBLIC_KEYS_ENV = "PGR_RELAY_TICKET_PUBLIC_KEYS";
const DOMAIN_RELAY_LIST = "pogoro relay list v1";
const MAX_RELAYS = 64;
const MAX_DOC_BYTES = 64 << 10;
const MAX_VALIDITY_MS = 30 * 24 * 3600 * 1000;
const LIST_SKEW_MS = 5 * 60 * 1000;
const TICKET_MAGIC = "PRT1";
const TICKET_TTL_S = 60;
const TICKET_MAX = 4 + 8 + 16 + 2 + 16 + 16 + 1 + 2 * (1 + 253) + 32 + 32 + 8 + 8 + 8 + 16 + 64;
const TICKET_MAX_BYTES = 2n ** 40n;
const HELLO_MAGIC = "PGRL";
const HELLO_VERSION = 1;
const KIND_JOIN = 1;
const E2E_VERSION = 1;
const TAG = 16;
const MAX_PAYLOAD = 65535 - TAG;
const PROLOGUE = "pogoro relay transfer v1\x00";
const NOISE_NAME = "Noise_KK_25519_AESGCM_SHA256";
const TLS_TIMEOUT_MS = 10_000;
const JOIN_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 3_000;
// A joined relay stream with nothing moving either way for this long is given up (and
// the next relay tried).
export const IDLE_TIMEOUT_MS = 60_000;
// The longest one job's relayed send may take, waiting for a host included; then
// job.transfer settles with a relay_timeout error.
export const SEND_TIMEOUT_MS = 6 * 3600 * 1000;
const XFER_MAX_PATH_BYTES = 1024;
const XFER_MAX_NAME_BYTES = 255;
const MANIFEST_MAX_PATH_BYTES = 1000;

// xfer message types and codes.
const MSG_STATE = 1, MSG_DATA = 2, MSG_ACK = 3, MSG_DONE = 4, MSG_ERROR = 5;
const DATA_HEADER = 1 + 4 + 8 + 4;
const CODE = { protocol: 1, digest: 2, limit: 3, local: 4 };
const CODE_TEXT = { 1: "protocol", 2: "input_digest_mismatch", 3: "limit", 4: "local_error" };

// wire statuses (never renumbered upstream).
const STATUS_TEXT = [
  "ok", "ticket refused", "ticket expired", "ticket already used", "ticket is for another relay",
  "this side of the splice is already connected", "rate limited", "connection from outside the allowed countries",
  "the other side did not join in time", "relay could not reach the host's relay", "relay shutting down",
];
const STATUS_PEER_TIMEOUT = 8;

/** Fallback reasons the client reports (transfermetrics). */
export const REASON = Object.freeze({ relayUnavailable: "relay_unavailable", refused: "refused", peerTimeout: "peer_timeout", store: "store" });

/** An error of relayed transfer. `code` is stable; `reason`, when set, is a fallback reason. */
export class RelayError extends Error {
  constructor(code, message, { reason, status } = {}) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    if (reason) this.reason = reason;
    if (status !== undefined) this.status = status;
  }
}

function node(name) {
  const m = builtin(name);
  if (!m) throw new RelayError("relay_unsupported", `relayed transfer needs Node.js (node:${name}); this runtime has none`);
  return m;
}

// -- encodings ------------------------------------------------------------------------
const B64 = {
  std: /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
  rawStd: /^[A-Za-z0-9+/]*$/,
  url: /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2}==|[A-Za-z0-9_-]{3}=)?$/,
  rawUrl: /^[A-Za-z0-9_-]*$/,
};

/** Strict base64 in one alphabet (standard or URL, padded or not); null when it is not. */
function b64(s, form) {
  if (typeof s !== "string" || !B64[form].test(s)) return null;
  if ((form === "rawStd" || form === "rawUrl") && s.length % 4 === 1) return null;
  return Buffer.from(s, form === "std" || form === "rawStd" ? "base64" : "base64url");
}

/** Any of the four base64 forms. */
function b64Any(s) {
  s = String(s ?? "").trim();
  for (const f of ["std", "rawStd", "url", "rawUrl"]) {
    const b = b64(s, f);
    if (b) return b;
  }
  return null;
}

const enc = new TextEncoder();
const isZero = (b) => b.every((x) => x === 0);

/** A 32-byte X25519 public key, standard base64 with padding. */
export function encodeKey(k) {
  return Buffer.from(k).toString("base64");
}

/** 32 bytes in any base64 form, not all zero. */
export function decodeKey(s) {
  const b = b64Any(s);
  if (!b || b.length !== 32 || isZero(b)) throw new RelayError("relay_bad_key", "relay key: want 32 bytes, base64");
  return b;
}

// -- relay key and signed list (relaykey, relaylist) -------------------------------------
/** A key's ID: "rk-" and the first 8 bytes of the key's SHA-256, in hex. */
export function keyId(pub) {
  return "rk-" + node("crypto").createHash("sha256").update(pub).digest().subarray(0, 8).toString("hex");
}

/** Comma-separated base64 ed25519 public keys. */
export function parsePublicKeys(text) {
  const out = [];
  for (const part of String(text ?? "").split(",")) {
    const p = part.trim();
    if (!p) continue;
    const raw = b64Any(p);
    if (!raw || raw.length !== 32) throw new RelayError("relay_bad_key", `${PUBLIC_KEYS_ENV}: ${JSON.stringify(p)} is not a base64 32-byte ed25519 public key`);
    out.push(raw);
  }
  return out;
}

function verifyEd25519(pub, domain, msg, sig) {
  const crypto = node("crypto");
  const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub).toString("base64url") }, format: "jwk" });
  const signed = Buffer.concat([Buffer.from(domain), Buffer.from([0]), msg]);
  return sig.length === 64 && crypto.verify(null, signed, key, sig);
}

/**
 * A valid relay name: a lowercase DNS name of at least two labels whose last label is
 * not numeric. An IP address in any spelling is refused.
 */
export function validRelayName(name) {
  if (typeof name !== "string" || name === "" || name.length > 253) return false;
  const net = builtin("net");
  const bare = name.replace(/^\[|\]$/g, "");
  if (net?.isIP?.(bare) || /^[0-9.]+$/.test(bare) || bare.includes(":")) return false;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  for (const l of labels) {
    if (l === "" || l.length > 63 || l[0] === "-" || l[l.length - 1] === "-" || !/^[a-z0-9-]+$/.test(l)) return false;
  }
  const last = labels[labels.length - 1];
  return !(/^[0-9]+$/.test(last) || last.startsWith("0x"));
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function strictObject(v, keys, what) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new RelayError("relay_list_invalid", `relaylist: ${what} is not an object`);
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new RelayError("relay_list_invalid", `relaylist: unknown field ${JSON.stringify(k)} in ${what}`);
  }
  return v;
}

function parseTime(v, what) {
  if (typeof v !== "string" || !RFC3339.test(v)) throw new RelayError("relay_list_invalid", `relaylist: ${what} is not an RFC 3339 time`);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new RelayError("relay_list_invalid", `relaylist: ${what} is not a time`);
  return t;
}

/** Validate the decoded relay list payload. Returns the list with times in ms. */
function validateList(raw) {
  const bad = (m) => new RelayError("relay_list_invalid", "relaylist: " + m);
  strictObject(raw, ["serial", "issued_at", "expires_at", "relays"], "the list");
  if (!Number.isSafeInteger(raw.serial) || raw.serial <= 0) throw bad("serial must be positive");
  const issued = parseTime(raw.issued_at, "issued_at"), expires = parseTime(raw.expires_at, "expires_at");
  if (!(expires > issued) || expires - issued > MAX_VALIDITY_MS) throw bad("validity must be positive and at most 30 days");
  if (!Array.isArray(raw.relays) || raw.relays.length === 0 || raw.relays.length > MAX_RELAYS) throw bad(`want 1 to ${MAX_RELAYS} relays`);
  const seen = new Set();
  const relays = raw.relays.map((r) => {
    strictObject(r, ["name", "quic_port", "tls_port", "key_pin", "region"], "a relay");
    if (!validRelayName(r.name)) throw bad(`relay name ${JSON.stringify(r.name)} is not a DNS name`);
    if (seen.has(r.name)) throw bad(`${r.name} listed twice`);
    seen.add(r.name);
    const port = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;
    if (!port(r.quic_port) || !port(r.tls_port)) throw bad(`${r.name}: ports must be 1 to 65535`);
    const pin = b64(r.key_pin, "std");
    if (!pin || pin.length !== 32) throw bad(`${r.name}: key_pin must be a base64 SHA-256`);
    const region = r.region ?? "";
    if (!["", "east", "central", "south", "west"].includes(region)) throw bad(`${r.name}: region must be east, central, south or west`);
    return { name: r.name, quicPort: r.quic_port, tlsPort: r.tls_port, keyPin: r.key_pin, region };
  });
  return { serial: raw.serial, issuedAt: issued, expiresAt: expires, relays };
}

/**
 * Verify GET /v1/relays's answer as the CLI does: the
 * signed document's ed25519 signature (domain "pogoro relay list v1") by one of `pinned`
 * (PGR_RELAY_TICKET_PUBLIC_KEYS), else by a key the response names; the list's shape;
 * and `now` inside its validity. Returns `{ serial, issuedAt, expiresAt, relays }`.
 */
export function verifyRelayList(resp, pinned = [], now = Date.now()) {
  let keys = pinned;
  if (!keys.length) {
    keys = [];
    for (const s of resp?.public_keys ?? []) keys.push(...parsePublicKeys(s));
  }
  if (!keys.length) throw new RelayError("relay_list_invalid", "relay list: no key to verify it with");
  const doc = b64(resp?.signed, "std");
  if (!doc) throw new RelayError("relay_list_invalid", "relay list: signed is not base64");
  if (doc.length > MAX_DOC_BYTES) throw new RelayError("relay_list_invalid", `relaylist: document over ${MAX_DOC_BYTES} bytes`);
  let signed;
  try {
    signed = JSON.parse(doc.toString("utf8"));
  } catch (e) {
    throw new RelayError("relay_list_invalid", "relaylist: " + e.message);
  }
  strictObject(signed, ["key_id", "payload", "signature"], "the signed document");
  const id = String(signed.key_id ?? "").trim();
  if (!/^rk-[0-9a-fA-F]{16}$/.test(id)) throw new RelayError("relay_list_invalid", `relay key id ${JSON.stringify(signed.key_id)}: want rk- and 16 hex characters`);
  const payload = b64(signed.payload, "std");
  if (!payload) throw new RelayError("relay_list_invalid", "relaylist: payload is not base64");
  const sig = b64(signed.signature, "std");
  if (!sig) throw new RelayError("relay_list_invalid", "relaylist: signature is not base64");
  const key = keys.find((k) => keyId(k) === id.toLowerCase());
  if (!key) throw new RelayError("relay_list_invalid", "relay key: unknown key id");
  if (!verifyEd25519(key, DOMAIN_RELAY_LIST, payload, sig)) throw new RelayError("relay_list_invalid", "relay key: signature invalid");
  let raw;
  try {
    raw = JSON.parse(payload.toString("utf8"));
  } catch (e) {
    throw new RelayError("relay_list_invalid", "relaylist: " + e.message);
  }
  const list = validateList(raw);
  if (now < list.issuedAt - LIST_SKEW_MS || !(now < list.expiresAt)) {
    throw new RelayError("relay_list_expired", "relaylist: relay list expired or not yet valid");
  }
  return list;
}

/**
 * The dial guard: the only way to a relay. `relay(name)` returns the listed relay named
 * `name`, and refuses an IP literal, a name not on the list, and every name once the
 * list has expired. Nothing in this module takes an address.
 */
export class Guard {
  constructor(list, now = Date.now) {
    this.list = list;
    this.now = now;
  }
  relay(name) {
    if (!this.list) throw new RelayError("not_a_relay", "relaylist: not a relay on the signed relay list");
    if (!(this.now() < this.list.expiresAt)) throw new RelayError("relay_list_expired", "relaylist: relay list expired or not yet valid");
    const r = validRelayName(name) ? this.list.relays.find((x) => x.name === name) : undefined;
    if (!r) throw new RelayError("not_a_relay", "relaylist: not a relay on the signed relay list; only relay host names from the coordinator's list may be dialed");
    return r;
  }
}

// -- splice ticket (enough for the holder to read its own) ----------------------------
/** A ticket from its text: base64url without padding. */
export function ticketFromString(s) {
  if (typeof s !== "string" || s.length > Math.ceil((TICKET_MAX * 4) / 3)) throw new RelayError("relay_bad_ticket", "ticket: malformed");
  const b = b64(s, "rawUrl");
  if (!b) throw new RelayError("relay_bad_ticket", "ticket: malformed");
  return b;
}

const hex = (b) => Buffer.from(b).toString("hex");
const uuidOf = (b) => { const h = hex(b); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

/**
 * Parse a ticket without the signature (the relay checks that): the fields this side needs
 * and the checks the relay makes. Role 1 is the client.
 */
export function parseTicket(raw) {
  const bad = () => new RelayError("relay_bad_ticket", "ticket: malformed");
  if (raw.length > TICKET_MAX || raw.length < 4 + 64) throw bad();
  const body = raw.subarray(0, raw.length - 64);
  let off = 0;
  const take = (n) => {
    if (off + n > body.length) throw bad();
    const out = body.subarray(off, off + n);
    off += n;
    return out;
  };
  if (Buffer.from(take(4)).toString("latin1") !== TICKET_MAGIC) throw bad();
  take(8); // key id
  const job = take(16);
  const attempt = Buffer.from(take(2)).readUInt16BE(0);
  const nodeId = take(16), lease = take(16);
  const role = take(1)[0];
  const clientRelay = Buffer.from(take(take(1)[0])).toString("latin1");
  const hostRelay = Buffer.from(take(take(1)[0])).toString("latin1");
  const clientKey = Buffer.from(take(32)), hostKey = Buffer.from(take(32));
  const tail = Buffer.from(take(24));
  take(16); // nonce
  if (off !== body.length) throw bad();
  const maxBytes = tail.readBigUInt64BE(0), issued = tail.readBigInt64BE(8), expires = tail.readBigInt64BE(16);
  if (isZero(job) || isZero(nodeId) || isZero(lease) || attempt < 1 || (role !== 1 && role !== 2) ||
    !validRelayName(clientRelay) || !validRelayName(hostRelay) || isZero(clientKey) || isZero(hostKey) ||
    maxBytes < 1n || maxBytes > TICKET_MAX_BYTES || expires - issued !== BigInt(TICKET_TTL_S)) throw bad();
  return { jobId: uuidOf(job), attempt, role, clientRelay, hostRelay, clientKey, hostKey, relay: role === 1 ? clientRelay : hostRelay };
}

// -- byte streams -----------------------------------------------------------------------
/** Exact reads and flow-controlled writes over a socket (exported for tests; not part of the public API). */
export class Pipe {
  constructor(sock) {
    this.sock = sock;
    this.chunks = [];
    this.len = 0;
    this.err = null;
    this.ended = false;
    this.wake = null;
    this.active = Date.now();
    this.watchdog = null;
    sock.on("data", (d) => {
      this.active = Date.now();
      this.chunks.push(d);
      this.len += d.length;
      this.#notify();
    });
    const end = (e) => {
      if (e && !this.err) this.err = e;
      this.ended = true;
      this.#notify();
    };
    sock.on("end", () => end());
    sock.on("close", () => end());
    sock.on("error", (e) => end(e));
  }
  /**
   * From now on, close the stream when nothing arrives and nothing written is flushed
   * for `idleMs`, so a stalled relay fails rather than hangs.
   */
  watch(idleMs = IDLE_TIMEOUT_MS) {
    if (this.watchdog || !(idleMs > 0)) return;
    this.active = Date.now();
    this.watchdog = setInterval(() => {
      if (this.ended || Date.now() - this.active < idleMs) return;
      this.err ??= new RelayError("relay_timeout", `relay stream: nothing moved for ${Math.round(idleMs / 1000)} s`);
      this.close();
    }, Math.max(10, Math.min(idleMs / 4, 5000)));
    this.watchdog.unref?.();
  }
  #notify() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  /** Exactly `n` bytes, or a rejection when the stream ends first. */
  async read(n) {
    while (this.len < n) {
      if (this.ended) throw this.err ?? new RelayError("relay_closed", "relay stream closed");
      await new Promise((ok) => (this.wake = ok));
    }
    const out = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - got);
      c.copy(out, got, 0, k);
      got += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.len -= n;
    return out;
  }
  async write(buf) {
    if (this.ended) throw this.err ?? new RelayError("relay_closed", "relay stream closed");
    if (this.sock.write(buf, () => { this.active = Date.now(); })) return;
    await new Promise((ok, fail) => {
      const done = (e) => {
        this.sock.off("drain", drained);
        this.sock.off("close", closed);
        e ? fail(e) : ok();
      };
      const drained = () => done();
      const closed = () => done(this.err ?? new RelayError("relay_closed", "relay stream closed"));
      this.sock.on("drain", drained);
      this.sock.on("close", closed);
    });
  }
  close() {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.sock.destroy();
  }
}

// -- TLS to a relay (transport.dialTLS, ClientTLS) ---------------------------------------
/** DER: the raw bytes of the TLV at `off`, and where it ends. */
function derTLV(b, off) {
  if (off + 2 > b.length) throw new Error("der");
  let len = b[off + 1], hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || off + 2 + n > b.length) throw new Error("der");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[off + 2 + i];
    hdr += n;
  }
  const end = off + hdr + len;
  if (end > b.length) throw new Error("der");
  return { tag: b[off], start: off + hdr, end, raw: b.subarray(off, end) };
}

/**
 * The certificate's SubjectPublicKeyInfo exactly as encoded in it (as Go's crypto/x509
 * RawSubjectPublicKeyInfo): tbsCertificate's 7th field, or 6th without a version.
 */
export function certSPKI(der) {
  const cert = derTLV(der, 0);
  const tbs = derTLV(der, cert.start);
  let off = tbs.start;
  let f = derTLV(der, off);
  if (f.tag === 0xa0) {
    off = f.end;
    f = derTLV(der, off);
  }
  // serialNumber, signature, issuer, validity, subject, then subjectPublicKeyInfo.
  for (let i = 0; i < 5; i++) {
    off = f.end;
    f = derTLV(der, off);
  }
  if (f.tag !== 0x30) throw new Error("der");
  return f.raw;
}

/** A relay's pin: base64 SHA-256 of the certificate's SubjectPublicKeyInfo. */
export function keyPin(der) {
  return node("crypto").createHash("sha256").update(certSPKI(der)).digest("base64");
}

async function defaultLookup(name) {
  const dns = node("dns");
  const found = await dns.promises.lookup(name, { all: true, verbatim: true });
  return found.map((a) => a.address);
}

function connectTLS(address, relay, timeoutMs) {
  const tls = node("tls");
  return new Promise((ok, fail) => {
    // The relay is authenticated by the SHA-256 pin of its key from the signed list,
    // checked below before a byte is sent, not by a certificate authority.
    const sock = tls.connect({
      host: address, port: relay.tlsPort, servername: relay.name, ALPNProtocols: [ALPN],
      minVersion: "TLSv1.3", rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      sock.destroy();
      fail(new RelayError("relay_unavailable", `relay ${relay.name}: TLS dial timed out`));
    }, timeoutMs);
    const failed = (e) => {
      clearTimeout(timer);
      sock.destroy();
      fail(e);
    };
    sock.once("error", failed);
    sock.once("secureConnect", () => {
      clearTimeout(timer);
      sock.off("error", failed);
      let pin = "";
      try {
        const cert = sock.getPeerCertificate(true);
        if (cert?.raw) pin = keyPin(cert.raw);
      } catch { /* no usable certificate: refused below */ }
      if (!pin || pin !== relay.keyPin) return failed(new RelayError("relay_pin", "relay transport: relay key does not match the signed relay list"));
      if (sock.alpnProtocol !== ALPN) return failed(new RelayError("relay_unavailable", "relay transport: the relay did not agree on " + ALPN));
      ok(sock);
    });
  });
}

/** Dial TLS: each address the relay's listed name resolves to, in turn. */
async function dialTLS(guard, name, lookup, timeoutMs = TLS_TIMEOUT_MS) {
  const relay = guard.relay(name);
  const addrs = await (lookup ?? defaultLookup)(relay.name);
  let last = new RelayError("relay_unavailable", "relay transport: no address for relay");
  for (const a of addrs ?? []) {
    try {
      return await connectTLS(a, relay, timeoutMs);
    } catch (e) {
      if (e?.code === "relay_pin") throw e;
      last = e;
    }
  }
  throw last;
}

/** TCP connect time to the relay's TLS port, in ms. */
export async function probeRelay(relay, lookup) {
  const net = node("net");
  const addrs = await (lookup ?? defaultLookup)(relay.name);
  if (!addrs?.length) throw new RelayError("relay_unavailable", `resolve ${relay.name}: no address`);
  const start = performance.now();
  await new Promise((ok, fail) => {
    const s = net.connect({ host: addrs[0], port: relay.tlsPort });
    const t = setTimeout(() => { s.destroy(); fail(new RelayError("relay_unavailable", "probe timed out")); }, PROBE_TIMEOUT_MS);
    s.once("connect", () => { clearTimeout(t); s.destroy(); ok(); });
    s.once("error", (e) => { clearTimeout(t); s.destroy(); fail(e); });
  });
  return performance.now() - start;
}

/** Relays that answered, fastest first (by name on a tie). */
export async function rankRelays(list, { lookup, probe } = {}) {
  const p = probe ?? ((r) => probeRelay(r, lookup));
  const got = [];
  await Promise.all(list.relays.map(async (r) => {
    try {
      got.push({ name: r.name, rtt: await p(r) });
    } catch { /* skipped */ }
  }));
  if (!got.length) throw new RelayError("relay_unavailable", "no relay on the list answered");
  got.sort((a, b) => (a.rtt - b.rtt) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return got.map((g) => g.name);
}

/**
 * Open over TLS: join the splice named by `rawTicket` at the ticket's own
 * relay, and resolve with the Pipe once the relay says the other side is present.
 */
async function openSplice(guard, rawTicket, { lookup, joinTimeoutMs = JOIN_TIMEOUT_MS, signal } = {}) {
  const t = parseTicket(rawTicket);
  let sock;
  try {
    sock = await dialTLS(guard, t.relay, lookup);
  } catch (e) {
    if (e?.code === "not_a_relay" || e?.code === "relay_list_expired") throw e;
    throw new RelayError("relay_unavailable", `relay transport: ${t.relay} unreachable over TLS: ${e?.message ?? e}`, { reason: REASON.relayUnavailable });
  }
  const pipe = new Pipe(sock);
  const onAbort = () => pipe.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => pipe.close(), joinTimeoutMs);
  try {
    const hello = Buffer.alloc(8 + rawTicket.length);
    hello.write(HELLO_MAGIC, 0, "latin1");
    hello[4] = HELLO_VERSION;
    hello[5] = KIND_JOIN;
    hello.writeUInt16BE(rawTicket.length, 6);
    Buffer.from(rawTicket).copy(hello, 8);
    await pipe.write(hello);
    const [status] = await pipe.read(1);
    if (status !== 0) {
      const text = STATUS_TEXT[status] ?? `status ${status}`;
      throw new RelayError("relay_refused", "relay: " + text, { reason: status === STATUS_PEER_TIMEOUT ? REASON.peerTimeout : REASON.refused, status });
    }
    return pipe;
  } catch (e) {
    pipe.close();
    if (signal?.aborted) throw signal.reason ?? e;
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// -- Noise KK_25519_AESGCM_SHA256 (e2e) -------------------------------------------------
/** A fresh X25519 key pair: per job on the client. `public` is 32 raw bytes. */
export function generateKey() {
  const crypto = node("crypto");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("x25519");
  return { privateKey, public: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url") };
}

/** An X25519 key pair from its 32-byte private half (tests). */
export function keyFromPrivate(priv) {
  const crypto = node("crypto");
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(priv)]), format: "der", type: "pkcs8",
  });
  const pub = crypto.createPublicKey(privateKey).export({ format: "jwk" }).x;
  return { privateKey, public: Buffer.from(pub, "base64url") };
}

function dh(privateKey, pubRaw) {
  const crypto = node("crypto");
  const publicKey = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(pubRaw).toString("base64url") }, format: "jwk" });
  const out = crypto.diffieHellman({ privateKey, publicKey });
  if (isZero(out)) throw new RelayError("relay_handshake", "e2e: the other end of the relayed stream did not prove the pinned key");
  return out;
}

const sha256 = (...parts) => { const h = node("crypto").createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const hmac = (key, ...parts) => { const h = node("crypto").createHmac("sha256", key); for (const p of parts) h.update(p); return h.digest(); };

/** Noise's HKDF with two outputs. */
function hkdf2(ck, ikm) {
  const temp = hmac(ck, ikm);
  const o1 = hmac(temp, Buffer.from([1]));
  return [o1, hmac(temp, o1, Buffer.from([2]))];
}

/** A Noise CipherState for AESGCM: 32-byte key, nonce = 4 zero bytes and the counter, big endian. */
class CipherState {
  constructor(key) {
    this.key = key;
    this.n = 0n;
  }
  #nonce() {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(this.n, 4);
    this.n++;
    return iv;
  }
  encrypt(ad, plain) {
    const c = node("crypto").createCipheriv("aes-256-gcm", this.key, this.#nonce());
    if (ad?.length) c.setAAD(ad);
    const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    return out;
  }
  decrypt(ad, sealed) {
    if (sealed.length < TAG) throw new RelayError("relay_handshake", "e2e: the other end of the relayed stream did not prove the pinned key");
    const d = node("crypto").createDecipheriv("aes-256-gcm", this.key, this.#nonce());
    if (ad?.length) d.setAAD(ad);
    d.setAuthTag(sealed.subarray(sealed.length - TAG));
    try {
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
    } catch {
      throw new RelayError("relay_handshake", "e2e: the other end of the relayed stream did not prove the pinned key");
    }
  }
}

/** e2e.prologue: the text, the job id's 16 bytes and the attempt (u16, big endian). */
function prologue(jobId, attempt) {
  const id = Buffer.from(String(jobId).replace(/-/g, ""), "hex");
  if (id.length !== 16) throw new RelayError("relay_bad_job", "e2e: job id is not a UUID");
  const a = Buffer.alloc(2);
  a.writeUInt16BE(attempt, 0);
  return Buffer.concat([Buffer.from(PROLOGUE, "latin1"), id, a]);
}

/** An end-to-end encrypted stream: 2-byte length and an AES-256-GCM sealed payload per frame. */
class SecureConn {
  constructor(pipe, send, recv) {
    this.pipe = pipe;
    this.send = send;
    this.recv = recv;
    this.plain = [];
    this.plainLen = 0;
  }
  async writeFrame(p) {
    const sealed = this.send.encrypt(null, p);
    const hdr = Buffer.alloc(2);
    hdr.writeUInt16BE(sealed.length, 0);
    await this.pipe.write(Buffer.concat([hdr, sealed]));
  }
  /** Seal `buf` in frames of at most 65519 bytes. */
  async write(buf) {
    for (let off = 0; off < buf.length; off += MAX_PAYLOAD) await this.writeFrame(buf.subarray(off, Math.min(buf.length, off + MAX_PAYLOAD)));
  }
  async readFrame() {
    const n = (await this.pipe.read(2)).readUInt16BE(0);
    return this.recv.decrypt(null, await this.pipe.read(n));
  }
  /** Exactly `n` opened bytes. */
  async read(n) {
    while (this.plainLen < n) {
      const p = await this.readFrame();
      if (p.length) {
        this.plain.push(p);
        this.plainLen += p.length;
      }
    }
    const out = Buffer.concat(this.plain, this.plainLen);
    this.plain = out.length > n ? [out.subarray(n)] : [];
    this.plainLen = out.length - n;
    return out.subarray(0, n);
  }
  close() {
    this.pipe.close();
  }
}

/**
 * The Noise handshake as the client (the Noise initiator): `local` is the job's key, `remote`
 * the host's pinned transfer key, the prologue binds job and attempt. After the two
 * messages the client sends one empty sealed frame (key confirmation).
 */
export async function handshake(pipe, { local, remote, jobId, attempt }) {
  if (!remote || remote.length !== 32 || isZero(remote)) throw new RelayError("relay_handshake", "e2e: no pinned remote key");
  const name = Buffer.alloc(32);
  name.write(NOISE_NAME, 0, "latin1");
  let h = name, ck = name, k = null;
  const mixHash = (d) => { h = sha256(h, d); };
  const mixKey = (ikm) => { const [a, b] = hkdf2(ck, ikm); ck = a; k = new CipherState(b); };
  const encryptAndHash = (p) => { const c = k.encrypt(h, p); mixHash(c); return c; };
  const decryptAndHash = (c) => { const p = k.decrypt(h, c); mixHash(c); return p; };
  mixHash(prologue(jobId, attempt));
  mixHash(local.public); // pre-message -> s
  mixHash(remote); // pre-message <- s
  // -> e, es, ss
  const e = generateKey();
  mixHash(e.public);
  mixKey(dh(e.privateKey, remote));
  mixKey(dh(local.privateKey, remote));
  const msg1 = Buffer.concat([Buffer.from([E2E_VERSION]), e.public, encryptAndHash(Buffer.alloc(0))]);
  const rec = Buffer.alloc(2);
  rec.writeUInt16BE(msg1.length, 0);
  await pipe.write(Buffer.concat([rec, msg1]));
  // <- e, ee, se
  const n = (await pipe.read(2)).readUInt16BE(0);
  const msg2 = await pipe.read(n);
  const fail = () => new RelayError("relay_handshake", "e2e: the other end of the relayed stream did not prove the pinned key");
  if (msg2.length < 1 + 32 + TAG || msg2[0] !== E2E_VERSION) throw fail();
  const re = msg2.subarray(1, 33);
  mixHash(re);
  mixKey(dh(e.privateKey, re));
  mixKey(dh(local.privateKey, re));
  decryptAndHash(msg2.subarray(33));
  const [k1, k2] = hkdf2(ck, Buffer.alloc(0));
  const conn = new SecureConn(pipe, new CipherState(k1), new CipherState(k2));
  await conn.writeFrame(Buffer.alloc(0)); // key confirmation
  return conn;
}

// -- manifest and paths -----------------------------------------------------------------
/**
 * The transfer path of a job input path: relative to /work and
 * within the transfer rules. Throws RelayError `relay_path` otherwise.
 */
export function transferPath(p) {
  const bad = (why) => new RelayError("relay_path", `input path ${JSON.stringify(p)} cannot be relayed: ${why}`);
  if (typeof p !== "string") throw bad("not a string");
  const rel = p.startsWith("/work/") ? p.slice(6) : p;
  const bytes = enc.encode(rel).length;
  if (rel === "") throw bad("it is empty");
  if (bytes > MANIFEST_MAX_PATH_BYTES || bytes > XFER_MAX_PATH_BYTES) throw bad(`it is over ${MANIFEST_MAX_PATH_BYTES} bytes`);
  if (rel.startsWith("/")) throw bad("it is absolute; give it relative to /work");
  if (rel.endsWith("/") || rel.includes("//")) throw bad("it has a trailing or doubled slash");
  if (/[\\:]/.test(rel)) throw bad("it has a backslash or colon");
  if (/[\u0000-\u001f\u007f-\u009f]/.test(rel)) throw bad("it has a control character");
  if (/[\ud800-\udfff]/.test(rel.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""))) throw bad("it is not UTF-8");
  for (const seg of rel.split("/")) {
    if (seg === "." || seg === "..") throw bad('it has a "." or ".." segment');
    if (enc.encode(seg).length > XFER_MAX_NAME_BYTES) throw bad(`a segment is over ${XFER_MAX_NAME_BYTES} bytes`);
  }
  return rel;
}

/**
 * The transfer manifest, validated: `entries` ({ path, size, sha256 })
 * to the transfer manifest ({ path (relative), size, sha256 (32 bytes) }), refusing two
 * paths that differ only in case and a path under another file.
 */
export function transferManifest(entries) {
  const m = entries.map((e) => {
    const path = transferPath(e.path);
    const sum = /^[0-9a-fA-F]{64}$/.test(String(e.sha256 ?? "").trim()) ? Buffer.from(String(e.sha256).trim(), "hex") : null;
    if (!sum) throw new RelayError("relay_path", `input ${JSON.stringify(e.path)}: sha256 must be 64 hex characters`);
    if (!Number.isSafeInteger(e.size) || e.size < 0) throw new RelayError("relay_path", `input ${JSON.stringify(e.path)}: bad size`);
    return { path, size: e.size, sha256: sum };
  });
  const seen = new Set();
  for (const f of m) {
    const key = f.path.toLowerCase();
    if (seen.has(key)) throw new RelayError("relay_path", `xfer: path not allowed: ${JSON.stringify(f.path)} named twice`);
    seen.add(key);
  }
  for (const f of m) {
    const key = f.path.toLowerCase();
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
      if (seen.has(key.slice(0, i))) throw new RelayError("relay_path", `xfer: path not allowed: ${JSON.stringify(f.path)} is under the file ${JSON.stringify(key.slice(0, i))}`);
    }
  }
  return m;
}

/**
 * Where the files come from: `open(i)` resolves to `{ read(buf, offset, length, position)
 * -> bytesRead, close() }`. `sources` are `{ file }` (a local path, read as it is sent)
 * or `{ data }` (bytes).
 */
export function sourceOf(sources) {
  return {
    async open(i) {
      const s = sources[i];
      if (!s) throw new RelayError("relay_local", `xfer: no local file for entry ${i}`);
      if (s.file != null) {
        const h = await node("fs").promises.open(s.file, "r");
        return { read: async (buf, off, len, pos) => (await h.read(buf, off, len, pos)).bytesRead, close: () => h.close() };
      }
      const d = s.data;
      return {
        read: async (buf, off, len, pos) => {
          const n = Math.max(0, Math.min(len, d.length - pos));
          buf.set(d.subarray(pos, pos + n), off);
          return n;
        },
        close: async () => {},
      };
    },
  };
}

// -- xfer sender ----------------------------------------------------------------------
async function readMessage(conn, maxFiles) {
  const [typ] = await conn.read(1);
  switch (typ) {
    case MSG_STATE: {
      const count = (await conn.read(4)).readUInt32BE(0);
      if (count > maxFiles) throw new RelayError("relay_protocol", `xfer: protocol violation: state for ${count} files`);
      const b = await conn.read(8 * count);
      const offsets = [];
      for (let i = 0; i < count; i++) offsets.push(b.readBigUInt64BE(8 * i));
      return { typ, offsets };
    }
    case MSG_ACK: {
      const b = await conn.read(12);
      return { typ, file: b.readUInt32BE(0), offset: b.readBigUInt64BE(4) };
    }
    case MSG_DONE:
      return { typ };
    case MSG_ERROR:
      return { typ, code: (await conn.read(1))[0] };
    case MSG_DATA:
      // A receiver never sends data.
      throw new RelayError("relay_protocol", "xfer: protocol violation: unexpected message 2");
    default:
      throw new RelayError("relay_protocol", `xfer: protocol violation: message type ${typ}`);
  }
}

function remoteError(code) {
  if (code === CODE.digest) {
    return new RelayError("input_digest_mismatch", "xfer: the other end stopped the transfer: input_digest_mismatch (a file does not match the manifest: SHA-256 or size)");
  }
  return new RelayError("relay_remote", "xfer: the other end stopped the transfer: " + (CODE_TEXT[code] ?? "unknown"));
}

const errorMsg = (code) => Buffer.from([MSG_ERROR, code]);

/**
 * Send: stream every byte the receiver does not have yet, and resolve once it
 * reports every file verified. The receiver says where each file stands first, so a call
 * on a new stream after a dropped link resumes from the last acknowledged offset.
 * `onChunk(n)` is called after each chunk is written.
 */
export async function sendManifest(conn, manifest, source, { window = WINDOW, onChunk } = {}) {
  const m = manifest;
  const first = await readMessage(conn, m.length);
  if (first.typ === MSG_ERROR) throw remoteError(first.code);
  if (first.typ !== MSG_STATE || first.offsets.length !== m.length) {
    await conn.write(errorMsg(CODE.protocol)).catch(() => {});
    throw new RelayError("relay_protocol", "xfer: protocol violation: expected the receiver's state");
  }
  const acked = first.offsets.map((o, i) => {
    if (o > BigInt(m[i].size)) return -1;
    return Number(o);
  });
  if (acked.includes(-1)) {
    await conn.write(errorMsg(CODE.protocol)).catch(() => {});
    throw new RelayError("relay_protocol", "xfer: protocol violation: state past the end of a file");
  }
  const sent = [...acked];
  let inflight = 0, slotWake = null, finished = null;
  const wakeWriter = () => { const w = slotWake; slotWake = null; w?.(); };
  // The receiver's answers, read while the chunks go out.
  const done = (async () => {
    for (;;) {
      const msg = await readMessage(conn, m.length);
      if (msg.typ === MSG_ACK) {
        const f = msg.file;
        const ok = f < m.length && msg.offset <= BigInt(sent[f]) && msg.offset > BigInt(acked[f]);
        if (!ok) throw new RelayError("relay_protocol", "xfer: protocol violation: bad acknowledgement");
        acked[f] = Number(msg.offset);
        if (inflight === 0) throw new RelayError("relay_protocol", "xfer: protocol violation: acknowledgement with nothing in flight");
        inflight--;
        wakeWriter();
      } else if (msg.typ === MSG_DONE) {
        return;
      } else if (msg.typ === MSG_ERROR) {
        throw remoteError(msg.code);
      } else {
        throw new RelayError("relay_protocol", `xfer: protocol violation: unexpected message ${msg.typ}`);
      }
    }
  })().then(() => { finished = { ok: true }; wakeWriter(); }, (e) => { finished = { e }; wakeWriter(); });
  const buf = Buffer.allocUnsafe(DATA_HEADER + Math.min(CHUNK_SIZE, Math.max(1, ...m.map((f) => f.size))));
  try {
    for (let i = 0; i < m.length; i++) {
      const f = m[i];
      let off = acked[i];
      if (off >= f.size) continue;
      let r;
      try {
        r = await source.open(i, f);
      } catch (e) {
        await conn.write(errorMsg(CODE.local)).catch(() => {});
        throw new RelayError("relay_local", `xfer: open ${JSON.stringify(f.path)}: ${e?.message ?? e}`);
      }
      try {
        while (off < f.size) {
          const n = Math.min(CHUNK_SIZE, f.size - off);
          buf[0] = MSG_DATA;
          buf.writeUInt32BE(i, 1);
          buf.writeBigUInt64BE(BigInt(off), 5);
          buf.writeUInt32BE(n, 13);
          let got = 0;
          while (got < n) {
            const k = await r.read(buf, DATA_HEADER + got, n - got, off + got);
            if (!k) break;
            got += k;
          }
          if (got !== n) {
            await conn.write(errorMsg(CODE.local)).catch(() => {});
            throw new RelayError("relay_local", `xfer: read ${JSON.stringify(f.path)}: unexpected end of file (the file changed since the manifest was made?)`);
          }
          while (inflight >= window && !finished) await new Promise((ok) => (slotWake = ok));
          if (finished) {
            if (finished.e) throw finished.e;
            throw new RelayError("relay_protocol", "xfer: protocol violation: receiver finished early");
          }
          inflight++;
          sent[i] = off + n;
          await conn.write(buf.subarray(0, DATA_HEADER + n));
          onChunk?.(n);
          off += n;
        }
      } finally {
        await r.close();
      }
    }
    await done;
    if (finished?.e) throw finished.e;
  } catch (e) {
    // The receiver's own reason, when it gave one, says more than a failed write.
    await Promise.race([done, new Promise((ok) => setTimeout(ok, 50))]);
    if (finished?.e && finished.e.code !== "relay_closed" && e?.code !== "input_digest_mismatch") throw finished.e;
    throw e;
  }
}

// -- the client side --------------------------------------------------------------------
const AWAITING = new Set(["queued", "assigned", "receiving"]);

/**
 * Streams one job's inputs to whichever host holds the job: the nearest relay first, then
 * the next; every relay `ROUNDS` times; each relay twice in a row. After every relay
 * failed, durable inputs are left to the store copy (reported as fallback `store`);
 * direct inputs throw. Each fallback is reported to POST /v1/jobs/{id}/transfer.
 *
 * `api` is `{ ticket(jobId, body) -> response | null (204), report(jobId, body), job(jobId) }`;
 * `ticket` throws an error with `status: 409` when the job no longer takes inputs.
 */
export class RelaySender {
  constructor({ api, key, mode, manifest, source, ranked, guard, lookup, waitS = 20, joinTimeoutMs, idleTimeoutMs = IDLE_TIMEOUT_MS,
    sendTimeoutMs = SEND_TIMEOUT_MS, onNote }) {
    Object.assign(this, { api, key, mode, manifest, source, ranked, guard, lookup, waitS, joinTimeoutMs, idleTimeoutMs, sendTimeoutMs, onNote });
  }

  note(text) {
    try {
      this.onNote?.(text);
    } catch { /* a note is best effort */ }
  }

  async report(jobId, body) {
    try {
      await this.api.report(jobId, { direction: "input", ...body });
    } catch { /* metrics only */ }
  }

  /**
   * Resolves `{ path: "relay", relay, bytes }`, `{ path: "store" }` or `{ path: "done" }`
   * (the job took no more). Throws relay_timeout after `sendTimeoutMs` in all.
   */
  async send(jobId, signal) {
    const ctl = new AbortController();
    const timeout = new RelayError("relay_timeout", `the relayed send did not finish in ${Math.round(this.sendTimeoutMs / 1000)} s`);
    const timer = setTimeout(() => ctl.abort(timeout), this.sendTimeoutMs);
    const onAbort = () => ctl.abort(signal.reason);
    if (signal) signal.aborted ? onAbort() : signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.#send(jobId, ctl.signal);
    } catch (e) {
      if (ctl.signal.reason === timeout) throw timeout;
      throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async #send(jobId, signal) {
    for (let round = 0; round < ROUNDS; round++) {
      for (const name of this.ranked) {
        for (let tries = 0; tries < 2; tries++) {
          signal?.throwIfAborted();
          const fallbacks = [];
          try {
            const bytes = await this.sendVia(jobId, name, fallbacks, signal);
            for (const r of fallbacks) await this.report(jobId, { path: "relay", fallback: r });
            this.note(`Sent ${bytes} input bytes through relay ${name}.`);
            return { path: "relay", relay: name, bytes };
          } catch (e) {
            for (const r of fallbacks) await this.report(jobId, { path: "relay", fallback: r });
            if (e?.code === "relay_inputs_done") return { path: "done" };
            if (signal?.aborted) throw signal.reason ?? e;
            if (e?.code === "input_digest_mismatch") {
              throw new RelayError("input_digest_mismatch", `a file changed while it was sent (${e.message}); submit the job again`);
            }
            this.note(`Relay ${name}: ${e?.message ?? e}; trying again.`);
          }
        }
        await this.report(jobId, { path: "relay", fallback: REASON.relayUnavailable });
      }
    }
    if (this.mode === "durable") {
      await this.report(jobId, { path: "store", fallback: REASON.store });
      this.note("No relay could carry the inputs; the host takes the store copy.");
      return { path: "store" };
    }
    throw new RelayError("inputs_unavailable", 'no relay could carry the inputs, and with inputsMode "direct" there is no store copy: the job fails with inputs_unavailable. Submit it again, or use inputsMode "durable"');
  }

  /** Wait for a host to hold the job, join it through relay `name` and send what it lacks. */
  async sendVia(jobId, name, fallbacks, signal) {
    let resp = null;
    while (!resp) {
      signal?.throwIfAborted();
      let r;
      try {
        r = await this.api.ticket(jobId, { relay: name, direction: "input", wait_s: this.waitS });
      } catch (e) {
        if (e?.status === 409) throw new RelayError("relay_inputs_done", "the job no longer takes relayed inputs");
        throw e;
      }
      if (!r) {
        const job = await this.api.job(jobId);
        if (!AWAITING.has(job?.status)) throw new RelayError("relay_inputs_done", "the job no longer takes relayed inputs");
        continue;
      }
      resp = r;
    }
    const raw = ticketFromString(resp.ticket);
    const t = parseTicket(raw);
    if (t.role !== 1 || t.jobId !== String(jobId).toLowerCase() || !t.clientKey.equals(Buffer.from(this.key.public))) {
      throw new RelayError("relay_bad_ticket", "ticket: not a client ticket for this job and key");
    }
    const peer = decodeKey(resp.peer_key);
    let pipe;
    try {
      pipe = await openSplice(this.guard, raw, { lookup: this.lookup, joinTimeoutMs: this.joinTimeoutMs, signal });
    } catch (e) {
      if (e?.reason) fallbacks.push(e.reason);
      throw e;
    }
    const onAbort = () => pipe.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    pipe.watch(this.idleTimeoutMs);
    let bytes = 0;
    try {
      const conn = await handshake(pipe, { local: this.key, remote: peer, jobId, attempt: Number(resp.attempt) || t.attempt });
      await sendManifest(conn, this.manifest, this.source, { onChunk: (n) => { bytes += n; } });
      return bytes;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      pipe.close();
    }
  }
}

/** PGR_RELAY_TICKET_PUBLIC_KEYS from `env`, parsed ([] when unset). */
export function pinnedKeys(env = processEnv()) {
  const raw = String(env[PUBLIC_KEYS_ENV] ?? "").trim();
  return raw ? parsePublicKeys(raw) : [];
}

/** SHA-256 (hex) and size of a local file, read as a stream. */
export async function fileDigest(file) {
  const fs = node("fs");
  const h = node("crypto").createHash("sha256");
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    h.update(chunk);
    size += chunk.length;
  }
  return { sha256: h.digest("hex"), size };
}
