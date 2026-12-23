// Pogoro Node SDK. Hand-written from the Pogoro API's OpenAPI description (servers: {public_url}/v1).
// Mirrors the Python SDK (pogoro-sdk-python): same retry rules, runtimes and wire shapes.
// No `node:` imports here: this module loads in Node, Bun, Deno and edge runtimes. Node
// built-ins are reached through platform.js, only by the features that read files.
import { builtin, needBuiltin, processEnv, randomHex, sha256Async, sha256Base64Async, utf8Length } from "./platform.js";
import { sha256Hex } from "./sha256.js";
import { buildJob, GPU_CLASSES, RUNTIMES } from "./runtimes.js";
import { infer as inferAuto, estimate as estimateAuto, describe as describeAuto } from "./auto.js";
import * as cudaLibs from "./cuda_libs.js";
import * as gpuSetup from "./gpu_setup.js";
import * as relay from "./relay.js";

export { RUNTIMES, GPU_CLASSES, isGpuClass, ACCEL_DIR, PYPI_HOSTS, runtimeIds, getRuntime, buildJob, shellQuote, accelShim, accelEnv } from "./runtimes.js";
export { infer as inferAuto, estimate as estimateAuto, describe as describeAuto } from "./auto.js";
export { part, myShare, shareBounds } from "./parts.js";
export { cudaLibs, gpuSetup };
export { verifyRelayList, RelayError, PUBLIC_KEYS_ENV as RELAY_PUBLIC_KEYS_ENV } from "./relay.js";

export const VERSION = "0.4.2";
export const PRODUCTION_COORDINATOR = "https://pogoro.net";
export const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "lost", "preempted"]);
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
// A submit that carries an idempotency key is retried like a read, and on 500 too:
// the coordinator answers a repeat with the job it already made.
const KEYED_RETRY_STATUSES = new Set([...RETRY_STATUSES, 500]);
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const REPLAYED_HEADER = "Idempotent-Replayed";
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A 429 with one of these codes is a limit, not load: waiting seconds does not clear it. */
export const NO_RETRY_CODES = new Set(["key_limit_reached", "quota_exceeded"]);
// Sizes for GPU code running on CPUs: Auto's size for a model on the CPU.
const FALLBACK_CPU = 4, FALLBACK_RAM_MB = 8192;
// The coordinator's size for a job that names none, and its smallest part.
const SPLIT_DEFAULT_RAM_MB = 2048, SPLIT_MIN_PART_RAM_MB = 128;
// runFile: where the job finds the file, and the coordinator's limit for one input.
const FILE_INPUT_DIR = "/work/in";
const MAX_INPUT_BYTES = 256 << 20;
// Input manifest (the coordinator's path rules and file size limit): the job
// directory, the longest path (without "/work/") and the largest input it describes.
const WORK_DIR = "/work";
const MANIFEST_MAX_PATH_BYTES = 1000;
const MANIFEST_MAX_FILE_BYTES = 16 * 2 ** 30;
// Uploads in parts: the largest part the
// coordinator may plan, how often one part's PUT is tried (each retry signs a fresh URL),
// and the shortest time one part's PUT is given.
const MULTIPART_MAX_PART_BYTES = 64 << 20;
const MULTIPART_PUT_ATTEMPTS = 3;
const MULTIPART_PUT_MIN_TIMEOUT_S = 600;
// GPU package setup jobs: their keys start with this (callers may not use it), and a
// package set gets this many keys (`pgr-setup:<sha256>`, then `:2`, `:3`) for setup jobs
// that ended without installing its packages.
export const SETUP_KEY_PREFIX = "pgr-setup:";
// Every server CPU fallback key ends with this; a caller's key may not.
const CPU_KEY_SUFFIX = ":cpu";
const SETUP_KEY_TRIES = 3;
// A cancel after a wait ends gets the time left on the wait, and at least this long; a
// wait's first read is made even with no time left, and given this long.
const CANCEL_GRACE_S = 2;
const FIRST_READ_S = 1;
// The most of a storage error's body read, for its S3 <Code>.
const STORAGE_ERROR_HEAD_BYTES = 4096;
// A presigned transfer with no progress for this long is given up.
const DEFAULT_TRANSFER_IDLE_S = 60;
// The longest delay setTimeout takes; a longer one fires at once.
const MAX_TIMER_MS = 2 ** 31 - 1;
// The slowest upload rate a PUT is allowed (its body's progress cannot be seen): a PUT
// of n bytes may take n / this many seconds, at least the idle timeout and 600 s.
const MIN_PUT_BYTES_PER_S = 64 << 10;
// Relayed transfer: a relay-ticket long poll (at most 25 s) plus slack, as the Pogoro CLI.
const RELAY_TICKET_TIMEOUT_S = 40;
// Stops a job's relayed send (the wait for it ended).
const TRANSFER_STOPS = new WeakMap();

/**
 * `uploads` as `[{ path, file?, data?, name }]`: `data` as bytes, `name` the artifact
 * name base (pgr's uploadName: the file's own name, made safe).
 */
function normalizeUploads(uploads) {
  if (uploads == null) return [];
  if (!Array.isArray(uploads)) throw new TypeError("uploads must be an array of { path, file } or { path, data }");
  return uploads.map((u, i) => {
    if (!u || typeof u !== "object" || typeof u.path !== "string" || !u.path.trim()) throw new TypeError(`uploads[${i}] needs a path (where the job finds it, such as /work/data.csv)`);
    if ((u.file == null) === (u.data == null)) throw new TypeError(`uploads[${i}] needs exactly one of file (a local path) or data (bytes)`);
    const path = u.path.trim();
    const base = u.name ?? (u.file != null ? String(u.file).split(/[\\/]/).pop() : path.split("/").pop());
    return u.file != null ? { path, file: String(u.file), base } : { path, data: toBytes(u.data), base };
  });
}

/** pgr's uploadName: "upload-", the base made safe, "-" and 16 hex characters of the digest. */
export function uploadName(base, sha256) {
  const safe = String(base ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "file";
  return "upload-" + safe + "-" + String(sha256).replace(/^sha256:/, "").slice(0, 16);
}

function readLocal(file) {
  return new Uint8Array(needBuiltin("fs", "uploads").readFileSync(file));
}

/**
 * Whether `path` may carry an input manifest entry: the coordinator's input path rules (relative
 * to /work or written as /work/..., not empty, at most 1000 bytes, no "." or ".." segment,
 * no leading, trailing or doubled slash, no backslash, no control character).
 */
export function inputPathAllowed(path) {
  if (typeof path !== "string") return false;
  const rel = path.startsWith(WORK_DIR + "/") ? path.slice(WORK_DIR.length + 1) : path;
  if (rel === "" || utf8Length(rel) > MANIFEST_MAX_PATH_BYTES) return false;
  if (rel.startsWith("/") || rel.endsWith("/") || rel.includes("//") || rel.includes("\\")) return false;
  if (rel.split("/").some((seg) => seg === "." || seg === "..")) return false;
  return !/[\u0000-\u001f\u007f]/.test(rel);
}

/**
 * `input` (`{ artifact, path }`) with its manifest entry for the exact bytes uploaded:
 * `size` in bytes and `sha256` as 64 lowercase hex characters. With Pogoro's input
 * manifest on, the host checks the bytes it receives against them before the job's
 * process starts (a difference fails the job `input_digest_mismatch`, not billed). Both
 * fields are left out when the path does not pass `inputPathAllowed` or the input is
 * over 16 GiB, so the submit still works. `sha256` may be given (bare hex or
 * "sha256:" + hex) to skip hashing `data` again.
 */
export async function withInputManifest(input, data, sha256) {
  const bytes = toBytes(data);
  if (!inputPathAllowed(input?.path) || bytes.length > MANIFEST_MAX_FILE_BYTES) return input;
  const hex = (sha256 ? String(sha256).replace(/^sha256:/, "") : await sha256Async(bytes)).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("sha256 must be 64 hex characters");
  return { ...input, size: bytes.length, sha256: hex };
}
const FILE_EXTS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];

/** Scopes createKey gives a key unless others are named; never account:admin. */
export const DEFAULT_KEY_SCOPES = Object.freeze(["jobs:read", "jobs:write", "artifacts", "secrets"]);

export class PogoroError extends Error {
  constructor(status, code, message, details = {}) {
    super(`${status} ${code}: ${message}`);
    this.name = "PogoroError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * The API key reached a limit set on it on the account page (429 `key_limit_reached`):
 * its monthly spend, jobs per day or jobs at once. `limit` names which one. Raise the
 * limit or wait for it to reset; retrying at once does not help, so the client never
 * retries it.
 */
export class KeyLimitExceeded extends PogoroError {
  constructor(status, code, message, details = {}) {
    super(status, code, message, details);
    this.name = "KeyLimitExceeded";
    this.limit = String(details?.limit || "");
  }
}

/**
 * 422 `idempotency_key_reused`: the idempotency key was already used, in the last
 * 24 hours, for a submit with a different body. Use a new key for a different job;
 * nothing was submitted.
 */
export class IdempotencyKeyReused extends PogoroError {
  constructor(status, code, message, details = {}) {
    super(status, code, message, details);
    this.name = "IdempotencyKeyReused";
  }
}

export class WaitTimeout extends PogoroError {
  constructor(jobId, lastStatus) {
    super(0, "wait_timeout", `job ${jobId} still ${lastStatus} at timeout`, { job_id: jobId, status: lastStatus });
    this.name = "WaitTimeout";
    this.jobId = jobId;
    this.lastStatus = lastStatus;
  }
}

/** `result.raiseForStatus()` on a job that did not succeed; `.result` has the job and output. */
export class JobFailed extends PogoroError {
  constructor(result) {
    const j = result.job;
    const why = j.exit_code != null ? `exit code ${j.exit_code}` : (j.failure_reason || j.status);
    super(0, "job_" + j.status, `job ${j.id} ${j.status} (${why})`, { job_id: j.id, status: j.status });
    this.name = "JobFailed";
    this.result = result;
  }
}

/** The job's cost passed `maxCostUsd` while waiting; the job was cancelled. */
export class BudgetExceeded extends PogoroError {
  constructor(job, limitMicros) {
    super(0, "budget_exceeded", `job ${job.id} reached ${formatUsd(costMicros(job))}, over the ${formatUsd(limitMicros)} limit; it was cancelled`,
      { job_id: job.id, cost_micros: costMicros(job), limit_micros: limitMicros });
    this.name = "BudgetExceeded";
    this.job = job;
  }
}

// -- costs ------------------------------------------------------------------
/**
 * What a job has cost so far, in USD micros (1,000,000 = $1): the coordinator's running
 * figure, which stops when the job ends (as `pgr run` and the desktop app show it).
 * `estimated_cost_micros` is not used: until the host reports usage, and for a job that
 * never ran, it is the job's maximum cost, not what it cost.
 */
export function costMicros(job) {
  return Math.max(job?.running_cost_micros ?? 0, 0);
}

/** `$0.0123` below a dollar, `$12.35` above. */
export function formatUsd(micros) {
  const usd = micros / 1e6;
  return "$" + (Math.abs(usd) < 1 ? usd.toFixed(4) : usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

/** A finished job and its output, as `Client.invoke` returns it. */
export class Result {
  constructor(job, output = "", truncated = false) {
    this.job = job;
    this.output = output;
    this.truncated = truncated;
  }
  get ok() { return this.job.status === "succeeded"; }
  get exitCode() { return this.job.exit_code ?? null; }
  get costMicros() { return costMicros(this.job); }
  get costUsd() { return this.costMicros / 1e6; }
  /** Throw JobFailed unless the job succeeded; returns this so calls chain. */
  raiseForStatus() {
    if (!this.ok) throw new JobFailed(this);
    return this;
  }
  /**
   * The output parsed as JSON: the whole output, else its last line that is not empty
   * (for a program that logs first and prints its answer last). Throws JobFailed unless
   * the job succeeded, and PogoroError code `output_not_json` when neither parses.
   */
  json() {
    this.raiseForStatus();
    const text = this.output.trim();
    const parse = (s) => {
      try {
        return { value: JSON.parse(s) };
      } catch {
        return null;
      }
    };
    const got = parse(text) ?? parse(text.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "");
    if (got) return got.value;
    throw new PogoroError(0, "output_not_json", `job ${this.job.id} did not print JSON` +
      (this.truncated ? " (its output was cut to maxOutputBytes)" : ""), { job_id: this.job.id });
  }
}

// -- sign-in ----------------------------------------------------------------
/** PGR_<name>, else "". Blank values count as unset. */
export function getenv(name, env = processEnv()) {
  return (env["PGR_" + name] ?? "").trim();
}

/** Where the CLI saves its sign-in: ~/.pogoro/config.json ("" where the runtime has no home folder). */
export function configPath(home = builtin("os")?.homedir() ?? "") {
  if (!home) return "";
  const path = builtin("path");
  return path ? path.join(home, ".pogoro", "config.json") : home.replace(/\/+$/, "") + "/.pogoro/config.json";
}

function savedLogin(home) {
  try {
    const fs = builtin("fs"), file = configPath(home);
    if (!fs || !file) return ["", ""];
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    // The newer encrypted config (version 2) is not read here: set PGR_API_KEY instead.
    if (!d || typeof d !== "object" || d.version === 2) return ["", ""];
    return [String(d.server ?? "").trim(), String(d.token ?? "").trim()];
  } catch {
    return ["", ""];
  }
}

function canonical(url) {
  const u = new URL(url);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return `${u.protocol}//${u.hostname.toLowerCase()}:${port}`;
}

/**
 * Find the server and token the way the CLI does. Server: baseUrl, PGR_SERVER, the saved
 * sign-in's server, then https://pogoro.net. Token: token, PGR_API_KEY, PGR_TOKEN,
 * then the saved sign-in's token, only for the server it belongs to.
 */
export function resolveLogin(baseUrl, token, { env = processEnv(), home } = {}) {
  const [savedServer, savedToken] = savedLogin(home);
  const server = (baseUrl ?? "").trim() || getenv("SERVER", env) || savedServer || PRODUCTION_COORDINATOR;
  let tok = (token ?? "").trim() || getenv("API_KEY", env) || getenv("TOKEN", env);
  if (!tok && savedToken && savedServer) {
    let same = false;
    try { same = canonical(savedServer) === canonical(server); } catch { /* not a URL */ }
    if (same) tok = savedToken;
  }
  if (!tok) {
    throw new PogoroError(0, "not_signed_in", `no Pogoro API key: set PGR_API_KEY (create one at ${server.replace(/\/+$/, "")}/account), pass a token, or sign in with the CLI`);
  }
  return [server, tok];
}

// A web page (window and document both exist). Web workers, service workers and edge
// runtimes have neither, so they are not refused.
function inBrowser() {
  return typeof globalThis.window !== "undefined" && typeof globalThis.document !== "undefined";
}

function isLoopback(host) {
  // A URL's hostname is normalized: IPv4 in dotted decimal, IPv6 compressed in brackets.
  const h = host.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** The URL without a trailing slash. Plain http only to loopback unless allowInsecure. */
export function checkServerUrl(url, { allowInsecure = false } = {}) {
  let u;
  try { u = new URL(String(url).trim()); } catch { u = null; }
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) {
    throw new RangeError(`server URL must look like https://pogoro.net (got ${JSON.stringify(url)})`);
  }
  if (u.username || u.password || u.search || u.hash) throw new RangeError("server URL must not carry a user name, password, query or fragment");
  if (u.protocol === "http:" && !allowInsecure && !isLoopback(u.hostname)) {
    throw new RangeError(`refusing to send your token over plain http to ${u.hostname}; use https, or pass allowInsecure for a test server`);
  }
  return String(url).trim().replace(/\/+$/, "");
}

const defaultSleep = (s, signal) => new Promise((ok, fail) => {
  const t = setTimeout(done, s * 1000);
  function stop() {
    clearTimeout(t);
    fail(signal.reason);
  }
  function done() {
    signal?.removeEventListener("abort", stop);
    ok();
  }
  if (signal?.aborted) return stop();
  signal?.addEventListener("abort", stop, { once: true });
});

/** `promise`, or a rejection with the signal's reason as soon as it aborts. */
function unlessAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((ok, fail) => {
    const stop = () => fail(signal.reason);
    // Handled before anything else, so a sleep that rejects on the same abort is never
    // an unhandled rejection.
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener("abort", stop); ok(v); },
      (e) => { signal.removeEventListener("abort", stop); fail(e); });
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * `{ signal, dispose }`: a signal that aborts when any of `signals` does, or after `ms`
 * (when given). `dispose()` removes its listeners and timer, so linking many short-lived
 * signals to one long-lived signal leaves nothing behind on it.
 */
function linkSignals(signals, ms) {
  const list = signals.filter(Boolean);
  const ctl = new AbortController();
  const offs = [];
  let timer;
  for (const s of list) {
    if (s.aborted) {
      ctl.abort(s.reason);
      break;
    }
    const on = () => ctl.abort(s.reason);
    s.addEventListener("abort", on, { once: true });
    offs.push(() => s.removeEventListener("abort", on));
  }
  if (ms !== undefined && !ctl.signal.aborted) {
    timer = setTimeout(() => ctl.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), Math.min(ms, 2 ** 31 - 1));
  }
  return { signal: ctl.signal, dispose: () => { clearTimeout(timer); for (const off of offs) off(); } };
}

/** A signal that aborts when any of `signals` does (AbortSignal.any is not in Node 18). */
function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length <= 1) return list[0];
  const ctl = new AbortController();
  for (const s of list) {
    if (s.aborted) {
      ctl.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => ctl.abort(s.reason), { once: true, signal: ctl.signal });
  }
  return ctl.signal;
}

/**
 * Client for the /v1 API. GETs are retried on 429/502/503/504 and connection errors
 * with exponential backoff (Retry-After honored). A job submit carries an idempotency
 * key (the `Idempotency-Key` header), so it is retried on connection errors and
 * 500/502/503/504 too: the coordinator answers a repeated key with the job it already
 * made instead of making a second one. Other non-GET requests are retried only on 429
 * (the server refused them). A 429 for a key limit or quota is never retried.
 */
export class Client {
  /**
   * `new Client()` finds the server and key on its own (see resolveLogin).
   * `new Client(baseUrl, token, opts)` and `new Client({ ...opts })` also work.
   * `gpuEnabled: true` (or PGR_GPU_ENABLED=1) turns GPU mode on for every job this
   * client runs; see `run`.
   */
  constructor(baseUrl, token, opts = {}) {
    if (baseUrl && typeof baseUrl === "object") {
      opts = baseUrl;
      baseUrl = opts.baseUrl;
      token = opts.token;
    }
    if (inBrowser() && opts.dangerouslyAllowBrowser !== true) {
      throw new PogoroError(0, "browser_refused",
        "the Pogoro SDK holds an API key, and in a web page anyone who opens the page can read it. Call Pogoro from your server instead; " +
        "pass dangerouslyAllowBrowser: true only if the key is the user's own (for example a local tool they run themselves)");
    }
    const env = opts.env ?? processEnv();
    const [server, tok] = resolveLogin(baseUrl, token, { env, home: opts.home });
    this.baseUrl = checkServerUrl(server, { allowInsecure: opts.allowInsecure });
    this.allowInsecure = Boolean(opts.allowInsecure);
    // Not enumerable, so the token stays out of console.log and JSON.stringify.
    Object.defineProperty(this, "token", { value: tok, enumerable: false, writable: true });
    this.timeout = opts.timeout ?? 30;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBase = opts.retryBase ?? 0.5;
    this.retryMax = opts.retryMax ?? 10;
    this.sleep = opts.sleep ?? defaultSleep;
    this.fetch = opts.fetch ?? globalThis.fetch;
    // Presigned storage transfers: seconds with no progress before one is given up
    // (there is no cap on a transfer that keeps moving).
    this.transferTimeout = opts.transferTimeout ?? DEFAULT_TRANSFER_IDLE_S;
    if (!(Number.isFinite(this.transferTimeout) && this.transferTimeout > 0)) {
      throw new RangeError(`transferTimeout must be a number of seconds above 0 (got ${opts.transferTimeout})`);
    }
    this.gpuEnabled = opts.gpuEnabled == null
      ? ["1", "true", "yes", "on"].includes(getenv("GPU_ENABLED", env).toLowerCase())
      : Boolean(opts.gpuEnabled);
    // Relayed transfer: the coordinator's relay key(s) to verify the relay list with
    // (else the ones GET /v1/relays names), and a resolver for relay names (tests).
    this.relayPublicKeys = opts.relayPublicKeys ?? String(env[relay.PUBLIC_KEYS_ENV] ?? "").trim();
    this.relayLookup = opts.relayLookup ?? null;
  }

  // Relayed sends prepared for a submit, by the job's client key (see #stageInputs).
  #relayPlans = new Map();

  async request(method, path, body, query) {
    return (await this.exchange(method, path, body, query)).data;
  }

  /**
   * `{ data, headers }` of a request. One with `idempotencyKey` is retried like a GET,
   * since a repeat cannot make a second job; so is one marked `idempotent` (a cancel).
   * `until` (performance.now() seconds) caps each try's timeout and stops retries at
   * it. `accept(data)` checks a 2xx answer: one it refuses, or one that is not JSON, is
   * treated as no answer (a decode error, retried when the request is safe).
   */
  async exchange(method, path, body, query, { idempotencyKey = "", timeout, signal, until, idempotent = false, accept } = {}) {
    let url = this.baseUrl + "/v1" + path;
    if (query) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) q.append(k, String(v));
      const s = q.toString();
      if (s) url += "?" + s;
    }
    const headers = { Authorization: "Bearer " + this.token, Accept: "application/json", "User-Agent": `pogoro-node/${VERSION}` };
    let data;
    if (body !== undefined) {
      data = body instanceof JsonText ? body.text : JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    if (idempotencyKey) headers[IDEMPOTENCY_HEADER] = idempotencyKey;
    const safe = method === "GET" || Boolean(idempotencyKey) || idempotent;
    const statuses = idempotencyKey ? KEYED_RETRY_STATUSES : RETRY_STATUSES;
    let err;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let retryable, retryAfter = null;
      let ms = (timeout ?? this.timeout) * 1000;
      if (until !== undefined) ms = Math.min(ms, (until - performance.now() / 1000) * 1000);
      if (!(ms > 0)) throw err ?? new PogoroError(0, "connection", "no time was left for the request");
      try {
        // An API answer is never a redirect: following one would send the body (and,
        // on some runtimes, the key) to another origin, or downgrade to plain http.
        const link = linkSignals([signal], ms);
        let resp, raw;
        try {
          resp = await this.fetch(url, { method, headers, body: data, redirect: "manual", signal: link.signal });
          if (isRedirect(resp)) {
            resp.body?.cancel?.()?.catch?.(() => {});
            throw redirectRefused(resp, url);
          }
          const buf = new Uint8Array(await resp.arrayBuffer());
          checkLength(resp, buf.length);
          raw = new TextDecoder().decode(buf);
        } finally {
          link.dispose();
        }
        if (resp.ok) {
          const parsed = raw ? JSON.parse(raw) : null;
          if (accept && !accept(parsed)) throw new PogoroError(0, "decode", `${method} ${path} answered ${resp.status} with no usable body`);
          return { data: parsed, headers: resp.headers, status: resp.status, retried: attempt > 0 };
        }
        err = errorFrom(resp.status, raw);
        retryable = statuses.has(resp.status) && (safe || resp.status === 429) && !NO_RETRY_CODES.has(err.code);
        retryAfter = parseRetryAfter(resp.headers.get("retry-after"));
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        if (e instanceof PogoroError && e.code === "redirect_refused") throw e;
        if (e instanceof SyntaxError || (e instanceof PogoroError && e.code === "decode")) {
          const dec = e instanceof PogoroError ? e : new PogoroError(0, "decode", e.message);
          // An unreadable answer to a checked request (a job submit) may hide a stored
          // job: it is sent again, like a lost answer, when that is safe.
          if (!accept || !safe) throw dec;
          err = dec;
        } else {
          const conn = e instanceof PogoroError && e.code === "connection" ? e : new PogoroError(0, "connection", String(e?.message ?? e));
          if (!safe) throw conn;
          err = conn;
        }
        retryable = true;
      }
      if (!retryable || attempt >= this.maxRetries) throw err;
      const delay = Math.min(this.retryMax, this.retryBase * 2 ** attempt);
      // The server's Retry-After is honoured up to retryMax, never longer.
      const wait = retryAfter !== null ? Math.min(this.retryMax, Math.max(delay, retryAfter)) : delay * (0.5 + Math.random() * 0.5);
      // `until` (performance.now() seconds): no retry that would wait past it.
      if (until !== undefined && performance.now() / 1000 + wait >= until) throw err;
      await unlessAborted(this.sleep(wait, signal), signal);
    }
  }

  // -- jobs ---------------------------------------------------------------
  /**
   * Submit a job and return it at once.
   *
   *   c.run("echo hello")                                  // node runtime, shell line
   *   c.run(["python", "train.py"], { runtime: "pytorch" }) // GPU, torch and numpy ready
   *   c.run("node app.js", { packages: ["lodash@4"] })      // installs lodash first
   *   c.run("nvidia-smi", { gpu: true })                     // CUDA image, gpu.s
   *
   * A string runs with `sh -c`; an array runs as is. Other options are SubmitJobRequest
   * fields; use `jobClass` for the wire field `class`. The old form
   * `run(image, command, options)` still works.
   *
   * `resources: "auto"` picks the runtime, cpu, ram_mb and (for CUDA code) a GPU class
   * from the command, `packages`, `sources` (`{ path: text }`) and `dataBytes`, filling
   * only what you left unset; see `plan`. The pick and its estimated price go to
   * `onEstimate(plan)` before anything is sent (default: printed with console.error);
   * return `false` from it to send nothing.
   *
   * GPU mode is for code written for an NVIDIA GPU. `gpuEnabled: true` (the client's
   * setting when left out) runs the job on a GPU when Pogoro can give it one, and
   * otherwise on CPUs through the CUDA fallback, so `.cuda()` and the rest still work;
   * `job.fallback` says why it went to CPUs. `emulateGpu: true` always uses the CPUs
   * (for tests and CI). `gpu: true` asks for a real GPU only. A job on the CPU fallback
   * gets 4 CPUs and 8 GiB unless you size it.
   *
   * CUDA libraries (see `cudaLibs`) are found in the command, `packages` and
   * `sources`. On CPUs, one that needs a real GPU (PyCUDA, TensorRT, ...) is refused
   * before anything is sent (PogoroError code `gpu_required`). A GPU job that needs
   * packages gets them installed first, in their CUDA 12 builds, by a setup job it
   * waits for (`job.setupJob`); the next GPU job with the same packages reuses them.
   *
   * Pogoro decides on its own whether a CPU job runs as parts on separate machines (the
   * `parts` option is ignored, with a warning). A program that reads its part through
   * `part()` or `myShare()` is marked splittable.
   *
   * Each submit carries an idempotency key, so a submit that failed on the way (a
   * dropped connection, a 5xx) is sent again without starting a second job. Pass
   * `idempotencyKey` (1 to 128 of A-Z a-z 0-9 _ . : -) to dedupe your own retries
   * too, such as a queue message id: within 24 hours the same key and the same job
   * return the job already made (`job.replayed`), and the same key with a different
   * job throws IdempotencyKeyReused.
   *
   * `uploads` are local files or bytes the job reads: `{ path, file }` or
   * `{ path, data }`, where `path` is where the job finds it (under /work). By default
   * (`transport: "store"`) each is uploaded once as an artifact named by its content and
   * given to the job as an input with its size and SHA-256. `transport: "relay"` streams
   * them instead through a Pogoro relay to whichever host takes the job, end-to-end
   * encrypted with a key made for this job only, so neither side learns the other's
   * address; `"auto"` does that when the server offers it and falls back to the store
   * otherwise. With `inputsMode: "durable"` (the default) a store copy is uploaded too,
   * which the host takes if the relay stalls; `"direct"` sends the files only through the
   * relay. The send runs after the submit: `job.transfer` resolves when it is over (see
   * TransferResult). Relayed transfer needs Node.js.
   */
  async run(command, a, b) {
    let options;
    if (Array.isArray(a)) {
      // run(image, command, options)
      if (typeof command !== "string") throw new TypeError("run(image, command): image must be a string");
      options = { ...(b ?? {}) };
      if (options.runtime != null || options.image != null) throw new RangeError("run(image, command) takes no runtime or image option");
      options.image = command;
      command = a;
    } else {
      options = { ...(a ?? {}) };
    }
    return this.#runWith(command, options);
  }

  /**
   * run() after its arguments are sorted out. `signal` (invoke's, or a runMany item's)
   * is checked before each job is submitted, so an aborted call submits nothing more.
   */
  async #runWith(command, options, { signal: outer } = {}) {
    let { resources, onEstimate, sources, dataBytes, gpuEnabled, emulateGpu = false, parts, idempotencyKey,
      uploads, transport, inputsMode, onTransferNote, signal: own, ...plain } = options;
    const signal = outer ?? own;
    const key = idempotencyKey != null ? checkIdempotencyKey(idempotencyKey) : newIdempotencyKey();
    const ctx = { ownKey: idempotencyKey != null, signal };
    signal?.throwIfAborted();
    const staged = await this.#stageInputs({ uploads, transport, inputsMode, onTransferNote, inputs: plain.inputs, projectId: plain.project_id });
    if (staged) Object.assign(plain, staged.fields);
    try {
      const job = await this.#run(command, key, { resources, onEstimate, sources, dataBytes, gpuEnabled, emulateGpu, parts, plain }, ctx);
      if (ctx.ownKey) this.#stored(key, job);
      return job;
    } finally {
      if (staged?.fields.relay_client_key) this.#relayPlans.delete(staged.fields.relay_client_key);
    }
  }

  async #run(command, key, { resources, onEstimate, sources, dataBytes, gpuEnabled, emulateGpu, parts, plain }, ctx) {
    // Splitting is Pogoro's decision, never the caller's:
    // the old options are ignored, and a program that reads its part is marked.
    if (parts != null || SPLIT_OPTIONS.some((k) => k in plain)) {
      warnSplitChoiceGone();
      for (const k of SPLIT_OPTIONS) delete plain[k];
    }
    const partAware = readsParts(command, sources);
    const split = (body) => markParts(body, partAware);
    const mode = gpuMode(this.gpuEnabled, gpuEnabled, emulateGpu, plain.gpu, plain);
    const libs = cudaLibs.detect(command, sources, plain.packages);
    // Your own key, when this client knows it has a record (see #withPackages).
    const known = ctx.ownKey && this.#keyHasRecord(key) ? key : "";
    if (resources != null) {
      if (resources !== "auto") throw new RangeError("resources must be \"auto\" (or left out to size the job yourself)");
      const info = await this.jobSize();
      const planFor = (m) => autoPlan(info, command, { ...plain, sources, dataBytes, gpuMode: m }, (c, o) => this.prepare(c, o));
      const plan = planFor(mode);
      await confirmEstimate(plan, onEstimate);
      const body = split({ ...plan.submit.body });
      if (!GPU_CLASSES.includes(body.class)) {
        if (mode === "cpu" || plan.reasons.includes("cuda_fallback")) refuseCpu(libs);
        return this.#submit(body, "", { key, signal: ctx.signal });
      }
      const ready = await this.#withPackages(body, plan.submit.packages, libs, plain.image, ctx.signal, known);
      if (mode === "auto") {
        return this.#submitOrFallBack(ready, ctx, async () => {
          refuseCpu(libs);
          return planFor("cpu").submit.body;
        }, key);
      }
      return this.#submitReady(ready, key, ctx);
    }
    if (dataBytes || onEstimate != null) throw new RangeError("dataBytes and onEstimate go with resources: \"auto\"");

    const bodyFor = async (m, info) => {
      let opts = plain;
      if (m === "cpu") {
        refuseCpu(libs);
        if (plain.cpu == null && plain.ram_mb == null) opts = fallbackSize(plain, info ?? (await this.jobSize()));
      }
      if (m === "gpu") {
        // GPU mode is for PyTorch code: a GPU job on the pytorch runtime unless one is named.
        opts = { ...opts };
        if ((opts.gpu == null || opts.gpu === false) && !GPU_CLASSES.includes(opts.jobClass ?? opts.class)) opts.gpu = true;
        if (opts.runtime == null && opts.image == null && opts.installer == null) opts.runtime = "pytorch";
      }
      // A GPU job gets its packages from a setup job (it has no network).
      const { packages, ...noPackages } = opts;
      let p = this.prepare(command, { ...noPackages, emulateGpu: m === "cpu" });
      if (!GPU_CLASSES.includes(p.options.class) && packages?.length) p = this.prepare(command, { ...opts, emulateGpu: m === "cpu" });
      return split({ ...p.options, image: p.image, command: p.command });
    };
    const ready = async (m) => {
      const body = await bodyFor(m);
      if (GPU_CLASSES.includes(body.class)) return this.#withPackages(body, plain.packages, libs, plain.image, ctx.signal, known);
      return [body, ""];
    };
    if (mode === "auto") {
      const info = await this.jobSize();
      if (gpuPossible(info, plain)) return this.#submitOrFallBack(await ready("gpu"), ctx, () => bodyFor("cpu", info), key);
      return this.#submit(await bodyFor("cpu", info), "", { key, fallback: "no GPU fits this job" + whyNoGpu(info), signal: ctx.signal });
    }
    return this.#submitReady(await ready(mode), key, ctx);
  }

  /**
   * Send a POST /v1/jobs body as is, such as one from `prepare` (with `image` and
   * `command` added) or `plan(...).submit.body`. The idempotency key works as in `run`.
   */
  async submit(body, { idempotencyKey, uploads, transport, inputsMode, onTransferNote } = {}) {
    const key = idempotencyKey != null ? checkIdempotencyKey(idempotencyKey) : newIdempotencyKey();
    const out = { ...body };
    const staged = await this.#stageInputs({ uploads, transport, inputsMode, onTransferNote, inputs: out.inputs, projectId: out.project_id });
    if (staged) Object.assign(out, staged.fields);
    try {
      const job = await this.#submit(out, "", { key });
      if (idempotencyKey != null) this.#stored(key, job);
      return job;
    } finally {
      if (staged?.fields.relay_client_key) this.#relayPlans.delete(staged.fields.relay_client_key);
    }
  }

  async #submit(body, setupJob = "", { key = "", fallback = "", signal } = {}) {
    const plan = body.relay_client_key ? this.#relayPlans.get(body.relay_client_key) : undefined;
    if (plan) body = await plan.check(body);
    signal?.throwIfAborted();
    // An answer that is not a job (empty, null, no id) is no answer: the job may have been
    // stored, so it is sent again with the same key, and never returned.
    const { data: job, headers } = await this.exchange("POST", "/jobs", body, undefined, { idempotencyKey: key || newIdempotencyKey(), accept: isJobAnswer });
    job.replayed = String(headers?.get?.(REPLAYED_HEADER) ?? "").trim().toLowerCase() === "true";
    if (fallback) job.fallback = fallback;
    if (setupJob) job.setupJob = setupJob;
    if (plan && body.transport === "relay") {
      this.#relayPlans.delete(body.relay_client_key);
      plan.start(job);
    }
    return job;
  }

  /**
   * Turn `uploads` into job inputs (`fields`, merged into the submit body) for
   * `transport` store, relay or auto, as `pgr run --upload --transfer` does. Store: each
   * upload is uploaded now. Relay: the relay list is fetched and verified, the relays are
   * ranked, every upload is hashed into the manifest and a key is made for this job; a
   * durable store copy's artifacts are created now and filled in after the submit. Auto
   * falls back to the store when the server has relayed transfer off, the list does not
   * verify, no relay answers, a path cannot be relayed or the job also names stored
   * artifacts; relay throws then. Null when there is nothing to do.
   */
  async #stageInputs({ uploads, transport, inputsMode, onTransferNote, inputs, projectId }) {
    const t = transport ?? "store";
    if (!["store", "relay", "auto"].includes(t)) throw new RangeError('transport must be "store", "relay" or "auto"');
    if (inputsMode != null && t === "store") throw new RangeError('inputsMode goes only with transport "relay" or "auto"');
    const mode = inputsMode ?? "durable";
    if (mode !== "durable" && mode !== "direct") throw new RangeError('inputsMode must be "durable" or "direct"');
    const ups = normalizeUploads(uploads);
    if (!ups.length) {
      if (t === "relay") throw new RangeError('transport "relay" streams uploads; this job has none');
      return null;
    }
    const note = (text) => {
      try {
        onTransferNote?.(text);
      } catch { /* a note is best effort */ }
    };
    for (const u of ups) {
      Object.assign(u, u.file != null ? await relay.fileDigest(u.file) : { sha256: await sha256Async(u.data), size: u.data.length });
      u.name = uploadName(u.base, u.sha256);
    }
    const stored = [...(inputs ?? [])];
    const project = async () => String(projectId ?? (await this.defaultProjectId()));
    const toStore = async (reason) => {
      if (reason) {
        if (t === "relay") throw new PogoroError(0, "relay_unavailable", `transport "relay": ${reason}. Use transport "store" or "auto"`);
        note(`Sending files through the store: ${reason}.`);
      }
      const pid = await project();
      const added = await this.#storeUploads(pid, ups);
      return { fields: { project_id: pid, inputs: [...stored, ...added] } };
    };
    if (t === "store") return toStore("");
    if (stored.length) return toStore("a relayed job takes all its inputs through the relay, and this one also names stored artifacts (inputs)");
    let resp;
    try {
      resp = await this.request("GET", "/relays");
    } catch (e) {
      if (!(e instanceof PogoroError)) throw e;
      if (e.status === 404) return toStore("this server does not offer relayed transfer");
      return toStore(`the relay list could not be fetched (${e.message})`);
    }
    let pinned;
    try {
      pinned = relay.parsePublicKeys(this.relayPublicKeys);
    } catch (e) {
      throw new PogoroError(0, "relay_bad_key", `${e.message}; fix the keys or unset it`);
    }
    let list, ranked;
    try {
      list = relay.verifyRelayList(resp, pinned);
    } catch (e) {
      return toStore(`the relay list did not verify (${e.message})`);
    }
    try {
      ranked = await relay.rankRelays(list, { lookup: this.relayLookup ?? undefined });
    } catch (e) {
      return toStore(e.message);
    }
    const relayInputs = [];
    for (const u of ups) {
      if (!inputPathAllowed(u.path) || u.size > MANIFEST_MAX_FILE_BYTES) return toStore(`the job path ${u.path} cannot be checked against a manifest`);
      relayInputs.push({ artifact: u.name, path: u.path, size: u.size, sha256: u.sha256 });
    }
    let manifest;
    try {
      manifest = relay.transferManifest(relayInputs);
    } catch (e) {
      return toStore(e.message);
    }
    const key = relay.generateKey();
    const pid = mode === "durable" ? await project() : undefined;
    const pending = mode === "durable" ? await this.#createStoreCopy(pid, ups) : [];
    const sender = new relay.RelaySender({
      api: {
        ticket: async (id, req) => (await this.exchange("POST", `/jobs/${encodeURIComponent(id)}/relay-ticket`, req, undefined, { timeout: RELAY_TICKET_TIMEOUT_S })).data,
        report: (id, req) => this.request("POST", `/jobs/${encodeURIComponent(id)}/transfer`, req),
        // A status answer that is not a job reads as "no longer awaiting inputs", as before.
        job: (id) => this.get(id).catch((e) => { if (e?.code === "invalid_response") return null; throw e; }),
      },
      key, mode, manifest, source: relay.sourceOf(ups), ranked, guard: new relay.Guard(list), lookup: this.relayLookup ?? undefined, onNote: note,
    });
    const fields = { transport: "relay", inputs_mode: mode, relay_client_key: relay.encodeKey(key.public), inputs: relayInputs };
    if (pid) fields.project_id = pid;
    const client = this;
    this.#relayPlans.set(fields.relay_client_key, {
      // A body that gained stored inputs on the way (a GPU job's packages) cannot be
      // relayed: relay refuses, auto sends the files through the store after all.
      async check(body) {
        const own = new Set(relayInputs.map((i) => i.path));
        if ((body.inputs ?? []).every((i) => own.has(i.path))) return body;
        const why = "a relayed job takes all its inputs through the relay, and this one also names stored artifacts (its packages)";
        if (t === "relay") throw new PogoroError(0, "relay_unavailable", `transport "relay": ${why}. Use transport "store" or "auto"`);
        note(`Sending files through the store: ${why}.`);
        const storePid = String(body.project_id ?? pid ?? (await client.defaultProjectId()));
        await client.#storeUploads(storePid, ups);
        const { transport: _t, inputs_mode: _m, relay_client_key: _k, ...rest } = body;
        return { ...rest, project_id: storePid };
      },
      start(job) {
        const ctl = new AbortController();
        const run = (async () => {
          const copy = client.#fillStoreCopy(pending, note, ctl.signal);
          let result;
          try {
            result = await sender.send(job.id, ctl.signal);
          } catch (e) {
            const err = e instanceof PogoroError ? e : new PogoroError(0, e?.code ?? "relay_failed", String(e?.message ?? e));
            result = { path: "none", error: err };
          }
          await copy;
          return result;
        })();
        Object.defineProperty(job, "transfer", { value: run, enumerable: false, configurable: true });
        TRANSFER_STOPS.set(job, () => ctl.abort(new PogoroError(0, "transfer_stopped", "the job's wait ended")));
      },
    });
    return { fields };
  }

  /** Upload each of `ups` to the store (unless already there, complete) and return their inputs. */
  async #storeUploads(projectId, ups) {
    const have = await this.#completeArtifacts(projectId);
    const out = [];
    for (const u of ups) {
      if (!have.has(u.name)) await this.uploadArtifact(projectId, u.name, u.data ?? readLocal(u.file));
      const input = { artifact: u.name, path: u.path };
      out.push(inputPathAllowed(u.path) && u.size <= MANIFEST_MAX_FILE_BYTES ? { ...input, size: u.size, sha256: u.sha256 } : input);
    }
    return out;
  }

  /** Names of v1 artifacts in `projectId` whose bytes arrived (they have a digest). */
  async #completeArtifacts(projectId) {
    const names = new Set();
    for (const a of (await this.request("GET", "/artifacts"))?.artifacts ?? []) {
      if ((a.version ?? "v1") === "v1" && String(a.project_id ?? projectId) === String(projectId) && a.digest) names.add(a.name);
    }
    return names;
  }

  /** Create the durable store copy's artifacts now, so the claim names them; their bytes follow. */
  async #createStoreCopy(projectId, ups) {
    const have = await this.#completeArtifacts(projectId);
    const pending = [];
    for (const u of ups) {
      if (have.has(u.name)) continue;
      pending.push({ u, created: await this.request("POST", "/artifacts", { project_id: projectId, name: u.name, version: "v1" }) });
    }
    return pending;
  }

  /** Upload the durable store copy's bytes; a failure is a note (the relay still sends them). */
  async #fillStoreCopy(pending, note, signal) {
    for (const { u, created } of pending) {
      if (signal.aborted) return;
      try {
        await this.#putArtifact(created, u.data ?? readLocal(u.file));
      } catch (e) {
        if (!signal.aborted) note(`The store copy of ${u.file ?? u.path} was not uploaded (${e?.message ?? e}); the relay still sends it.`);
        return;
      }
    }
  }

  /**
   * Submit a GPU job (`[body, setup job id]`); if the coordinator refuses it for a GPU
   * reason (no GPU hosts, account not verified for GPUs), submit the CPU fallback
   * instead, under the same key: a refused submit stores nothing, so the key is still
   * free. When the key already names a job with another body (idempotency_key_reused:
   * an earlier call with this key fell back to CPUs), the CPU body is sent with it too,
   * which replays that job. If that is refused as reused as well, the GPU submit's own
   * error is thrown. Never runs a job twice. A setup job sent for the GPU job is left
   * to run (see #findSetup).
   */
  async #submitOrFallBack(gpu, ctx, cpuBody, key = "") {
    key ||= newIdempotencyKey();
    // The key already names a job with another body: if it ran on CPUs, the CPU body
    // replays it (a key with a record never makes a job), before any setup job is looked up.
    const cpuReplay = async () => {
      let body;
      try {
        body = await cpuBody();
      } catch (r) {
        if (r instanceof PogoroError && r.code === "gpu_required") return null;
        throw r;
      }
      try {
        return await this.#submit(body, "", { key, fallback: "an earlier submit with this key ran on CPUs", signal: ctx.signal });
      } catch (r) {
        if (isKeyReused(r)) return null;
        throw r;
      }
    };
    try {
      return await this.#submitReady(gpu, key, ctx, cpuReplay);
    } catch (e) {
      if (!(e instanceof PogoroError) || isKeyReused(e) || !gpuRefused(e)) throw e;
      let body;
      try {
        body = await cpuBody();
      } catch (r) {
        if (!(r instanceof PogoroError) || r.code !== "gpu_required") throw r;
        throw new PogoroError(0, r.code, `the GPU job was refused (${e.message}), and ${plainMessage(r)}`, r.details);
      }
      try {
        return await this.#submit(body, "", { key, fallback: `the GPU job was refused (${e.message})`, signal: ctx.signal });
      } catch (r) {
        if (isKeyReused(r)) throw e;
        throw r;
      }
    }
  }

  /**
   * Submit `[body, setup job id]` from #withPackages. When your own key already names a
   * job with another body (IdempotencyKeyReused), that job may be this one as an earlier
   * call sent it, and these resends look for it, none of which can make a new job under
   * the key (a key with a record only replays or is refused as reused):
   * - `cpuReplay` (auto mode): the CPU fallback body, for a job that ran on CPUs.
   * - Sent waiting for a setup job: the same body without it, for a job sent when the
   *   packages were stored, then the body waiting for each setup job the lookup passed
   *   over (see #resendPassedOver).
   * - Sent without one (the packages are stored): the setup key replays the id of the
   *   setup job an earlier call waited for (one that succeeded too), and the body that
   *   waits for it is sent, then the body that waits for each failed or cancelled setup
   *   job passed over on the way. The API has no lookup by key, so this submits the setup
   *   job: if none was stored under its key, that makes one, left running (at most one
   *   per package set in the idempotency window, since the key then names it).
   * - No setup job to wait for (every setup key passed over: `setup_failed`), for a key
   *   this client knows has a record: the same resends as the second case (see
   *   #afterSetupFailed).
   * When none of them replays the job, the first error is thrown.
   */
  async #submitReady(ready, key, ctx, cpuReplay = null) {
    if (ready.setupFailed) return this.#afterSetupFailed(ready, key, ctx, cpuReplay);
    try {
      return await this.#submit(ready[0], ready[1], { key, signal: ctx.signal });
    } catch (e) {
      if (!isKeyReused(e)) throw e;
      if (cpuReplay) {
        const job = await cpuReplay();
        if (job) return job;
      }
      if (!ctx.ownKey) throw e;
      if (ready[1] && ready.withoutSetup) {
        const job = await this.#resendPassedOver(ready, key, ctx);
        if (job) return job;
        throw e;
      }
      if (!ready[1] && ready.retryWithSetup) {
        // The live setup job's id first, then each failed or cancelled one passed over on
        // the way (the earlier call may have been sent before it died): at most SETUP_KEY_TRIES.
        const { id, skipped } = await this.#findSetup(ready.setupBody, { replayOnly: true, signal: ctx.signal });
        for (const s of id ? [id, ...skipped] : skipped) {
          try {
            return await this.#submit(ready.retryWithSetup(s), s, { key, signal: ctx.signal });
          } catch (r) {
            if (!isKeyReused(r)) throw r;
          }
        }
      }
      throw e;
    }
  }

  /**
   * The resends for a key known to have a record (each POST replays or is refused as
   * reused; none can make a job): the body without a setup job, then the body that waits
   * for each setup job the lookup passed over (failed, cancelled, gone, or succeeded with
   * its packages deleted since), which an earlier call may have waited for. At most
   * 1 + SETUP_KEY_TRIES POSTs. The job, or null.
   */
  async #resendPassedOver(ready, key, ctx) {
    try {
      return await this.#submit(ready.withoutSetup(), "", { key, signal: ctx.signal });
    } catch (r) {
      if (!isKeyReused(r)) throw r;
    }
    for (const id of ready.skippedSetups) {
      try {
        return await this.#submit(ready.retryWithSetup(id), id, { key, signal: ctx.signal });
      } catch (r) {
        if (!(r instanceof PogoroError && r.status === 422)) throw r;
      }
    }
    return null;
  }

  /**
   * Every setup key was passed over (`ready.setupFailed`, a `setup_failed` error) for a
   * call with your own key that this client knows has a record (see #withPackages): an
   * earlier call stored its job, waiting for one of those setup jobs or for none. Each
   * resend goes only to that key, so it replays or is refused as reused, and never makes a
   * job: the CPU fallback body (auto mode), then #resendPassedOver. When none of them
   * replays the job, the setup_failed error is thrown. At most 1 + 1 + SETUP_KEY_TRIES POSTs.
   * The key's record is checked again here, just before the first resend: the call may have
   * waited a long time since #run checked it (onEstimate, or a machine asleep during a read).
   */
  async #afterSetupFailed(ready, key, ctx, cpuReplay) {
    const e = ready.setupFailed;
    if (!(ctx.ownKey && this.#keyHasRecord(key))) throw e;
    if (cpuReplay) {
      const job = await cpuReplay();
      if (job) return job;
    }
    const job = await this.#resendPassedOver(ready, key, ctx);
    if (job) return job;
    throw e;
  }

  /**
   * `[body, setup job id]`: a GPU job's body with its packages ready, and the id of
   * the setup job that installs them ("" when they were stored before, or none are
   * needed). See gpu_setup.js. When no setup job can install them, `setup_failed` is thrown,
   * as in 0.4.1; but for `knownKey`, your own key that this client knows has a record (see
   * #keyHasRecord), an empty array with `setupFailed` set instead, for #submitReady's
   * resends to that key (it is never sent).
   */
  async #withPackages(body, packages, libs, image, signal, knownKey = "") {
    const ps = gpuSetup.packageSet(body.image, packages, libs, { knownImage: image == null, arch: body.arch });
    if (ps === null) return [body, ""];
    if (body.image === RUNTIMES.cuda.image) {
      throw new RangeError(`the cuda runtime has no Python, so it cannot take packages (${ps.packages.join(", ")}); use runtime "pytorch" or your own image`);
    }
    const project = String(body.project_id || (await this.defaultProjectId()));
    let setup = "", skipped = [], failed = null;
    if (!(await this.#artifactsReady(project, ps.artifacts))) {
      signal?.throwIfAborted(); // an aborted call submits no setup job either
      try {
        ({ id: setup, skipped } = await this.#setupFor(gpuSetup.setupJob(ps, project), signal));
      } catch (e) {
        if (!(knownKey && e instanceof PogoroError && e.code === "setup_failed" && e[PASSED_OVER])) throw e;
        failed = e;
        skipped = e[PASSED_OVER];
      }
    }
    const ready = failed ? [] : [gpuSetup.addPackages(body, ps, project, setup || null), setup];
    // For #submitReady: the same job as an earlier call may have sent it, waiting for
    // another setup job or for none.
    Object.defineProperty(ready, "retryWithSetup", { value: (id) => gpuSetup.addPackages(body, ps, project, id) });
    if (failed) Object.defineProperty(ready, "setupFailed", { value: failed });
    if (setup || failed) {
      Object.defineProperty(ready, "withoutSetup", { value: () => gpuSetup.addPackages(body, ps, project, null) });
      Object.defineProperty(ready, "skippedSetups", { value: skipped });
    } else {
      Object.defineProperty(ready, "setupBody", { get: () => gpuSetup.setupJob(ps, project) });
    }
    return ready;
  }

  // This client's setup lookups in flight, by setup key: calls that need the same
  // packages at the same time share one. An entry goes when it settles.
  #setups = new Map();

  // Your own idempotency keys this client stored a job under (a new job, not a replay),
  // each with when: `wall` (Date.now() ms) and `mono` (performance.now() ms). At most
  // KNOWN_KEYS_MAX, the oldest dropped first.
  #knownKeys = new Map();

  /** Note that `job`, the answer to a submit with your own `key`, may be its first record. */
  #stored(key, job) {
    // A replay's record may be close to expiring: only a new job dates it.
    if (!job || job.replayed) return;
    this.#knownKeys.delete(key);
    this.#knownKeys.set(key, { wall: Date.now(), mono: performance.now() });
    while (this.#knownKeys.size > KNOWN_KEYS_MAX) this.#knownKeys.delete(this.#knownKeys.keys().next().value);
  }

  /**
   * Whether this client stored a job under `key` within KNOWN_KEY_TTL_S, so the server
   * still holds its record and a POST with it can only replay or be refused as reused.
   * Both clocks must agree: the server's window runs on wall time, which the monotonic
   * clock may fall behind (it can stop while the machine sleeps), and the wall clock can
   * be set back.
   */
  #keyHasRecord(key) {
    const at = this.#knownKeys.get(key);
    if (at === undefined) return false;
    const ttl = KNOWN_KEY_TTL_S * 1000, wall = Date.now() - at.wall, mono = performance.now() - at.mono;
    if (wall >= 0 && wall < ttl && mono < ttl) return true;
    this.#knownKeys.delete(key);
    return false;
  }

  /**
   * `{ id, skipped }` of a setup job for the setup job body `body` (see #findSetup),
   * shared with the calls that need it now: each gets the shared lookup's answer or its
   * error. A caller whose `signal` aborts leaves at once; the lookup goes on (for the
   * others, or for no one when it was the only caller) and may still submit its setup job.
   */
  async #setupFor(body, signal) {
    const name = setupIdempotencyKey(body);
    let p = this.#setups.get(name);
    if (!p) {
      p = this.#findSetup(body);
      this.#setups.set(name, p);
      const drop = () => {
        if (this.#setups.get(name) === p) this.#setups.delete(name);
      };
      p.then(drop, drop);
    }
    return unlessAborted(p, signal);
  }

  /**
   * The setup job for setup job body `body`. Its key comes from the body (see
   * setupIdempotencyKey), so every call, process and retry with the same packages in
   * the same project replays one setup job. A replay is checked: queued, running or
   * succeeded is used; failed, cancelled or gone moves on to the next key (`:2`, then
   * `:3`), and after the last PogoroError `setup_failed` is thrown. The SDK never cancels
   * a setup job: cancelling one that a stored GPU job waits for would strand that job,
   * and its output, the package cache, is what the next call reuses.
   *
   * A succeeded one is used only while its packages are still stored (they were found
   * missing before the lookup, and may have been deleted since).
   *
   * `replayOnly` (the reused-key resend): only an earlier setup job's id is wanted, a
   * succeeded one too; "" when none answers as a replay (a setup job this sends is left
   * to run). `skipped` then lists the dead replayed ones passed over on the way.
   *
   * Returns `{ id, skipped }`: `skipped` lists the replayed setup jobs passed over (failed,
   * cancelled or gone, or succeeded with their packages gone), any of which an earlier
   * call's GPU job may have waited for; at most one per setup key. The `setup_failed` error
   * carries them too (see #withPackages).
   */
  async #findSetup(body, { replayOnly = false, signal } = {}) {
    // The bytes sent are the canonical JSON the key is made from, the same in every SDK.
    const text = new JsonText(canonicalJson(body));
    let last = "";
    const count = { gone: 0, dead: 0, held: 0 }; // why each setup key gave no setup job
    const skipped = []; // replayed and passed over: an earlier call may wait for one
    const none = { id: "", skipped };
    for (let n = 1; n <= SETUP_KEY_TRIES; n++) {
      let job;
      try {
        job = await this.#submit(text, "", { key: setupIdempotencyKey(body, n), signal });
      } catch (e) {
        // A refusal stored nothing: for the resend, there was no setup job under this key.
        // A limit or a timeout (408, 429) says nothing about that, and is thrown.
        if (replayOnly && isRefusal(e) && !isKeyReused(e)) return none;
        if (!isKeyReused(e)) throw e;
        count.held++;
        continue; // another body holds this key (none this SDK sends): the next key
      }
      if (!job.replayed) return replayOnly ? none : { id: job.id, skipped };
      const status = await this.#setupStatus(job.id);
      if (status === "succeeded" && !replayOnly) {
        const names = (body.outputs ?? []).map((o) => o.artifact);
        if (await this.#artifactsReady(String(body.project_id), names)) return { id: job.id, skipped };
        count.gone++;
      } else if (status !== "dead") return { id: job.id, skipped };
      else count.dead++;
      // An earlier call's GPU job may wait for this one: sent before it died, or before its
      // packages were deleted.
      if (!skipped.includes(job.id)) skipped.push(job.id);
      last = job.id;
    }
    if (replayOnly) return none;
    throw setupFailed(last, count, skipped);
  }

  /**
   * Setup job `id`'s status for a GPU job to wait on it: its status (queued, running,
   * succeeded, lost, preempted, ...), or "dead" when it failed, was cancelled, ended
   * otherwise or is gone (a 404). Lost and preempted are not dead: the server queues
   * those jobs again. The read is retried like any read; one that still fails is thrown,
   * not guessed.
   */
  async #setupStatus(id) {
    let job;
    try {
      job = (await this.exchange("GET", `/jobs/${encodeURIComponent(id)}`, undefined, undefined, { accept: isJobRead })).data;
    } catch (e) {
      if (e instanceof PogoroError && e.status === 404) return "dead";
      throw e;
    }
    return job.status === "succeeded" || REQUEUED_STATUSES.has(job.status) || !TERMINAL_STATUSES.has(job.status) ? job.status : "dead";
  }

  /**
   * Whether every named artifact exists in the project and its file was written (a job's
   * output is listed from the moment the job starts). Only a clear answer counts as not
   * stored: not listed, a 404 for its URL, or a 404 (or S3's NoSuchKey) from storage; 416
   * is an empty file, which is stored. A failure that may pass (a 5xx, a 429, no answer, a
   * timeout) is tried again like a read, then thrown, as is any other answer.
   */
  async #artifactsReady(projectId, names) {
    const found = new Map();
    for (const a of (await this.request("GET", "/artifacts"))?.artifacts ?? []) {
      if ((a.version ?? "v1") === "v1" && String(a.project_id ?? projectId) === String(projectId)) found.set(a.name, String(a.id));
    }
    if (!names.every((n) => found.has(n))) return false;
    for (const n of names) {
      if (!(await this.#artifactStored(found.get(n)))) return false;
    }
    return true;
  }

  async #artifactStored(id) {
    for (let attempt = 0; ; attempt++) {
      let url;
      try {
        // A 2xx with no URL is retried like a failed read, then thrown (code `decode`).
        const hasUrl = (d) => isPlainObject(d) && typeof d.url === "string" && d.url !== "";
        url = (await this.exchange("GET", `/artifacts/${encodeURIComponent(id)}/get`, undefined, undefined, { accept: hasUrl })).data.url;
      } catch (e) {
        if (e instanceof PogoroError && e.status === 404) return false;
        throw e;
      }
      try {
        await this.raw(url, { method: "GET", headers: { Range: "bytes=0-0" } });
        return true;
      } catch (e) {
        if (!(e instanceof PogoroError)) throw e;
        if (e.status === 416) return true; // an empty file, which exists
        if (e.status === 404 || (e.status === 403 && e.details?.storage_code === "NoSuchKey")) return false;
        const passing = e.status === 429 || e.status >= 500 || (e.status === 0 && ["connection", "timeout"].includes(e.code));
        if (!passing || attempt >= this.maxRetries) throw e;
      }
      const delay = Math.min(this.retryMax, this.retryBase * 2 ** attempt);
      await this.sleep(delay * (0.5 + Math.random() * 0.5)); // then a fresh URL
    }
  }

  /** A failed GPU job whose setup job failed: the setup job's output first, since that is where the reason is. */
  async #setupOutput(job, result) {
    if (!job.setupJob) return result;
    result.job = { ...result.job, setupJob: job.setupJob };
    if (result.ok) return result;
    let setup, text;
    try {
      setup = await this.get(job.setupJob);
      if (setup?.status === "succeeded") return result;
      text = await this.output(job.setupJob);
    } catch (e) {
      if (!(e instanceof PogoroError)) throw e;
      return result;
    }
    const head = `pogoro: the setup job ${job.setupJob} that installs this job's packages ${setup.status}:\n${text}\n`;
    return new Result(result.job, head + result.output, result.truncated);
  }

  /** The coordinator's public size bounds and prices (GET /v1/job-size), with GPU class prices while GPU jobs are accepted. */
  async jobSize() {
    return (await this.request("GET", "/job-size")) ?? {};
  }

  /**
   * The Auto pick for a job and its estimated price, without sending it. Only what you
   * left unset is picked. `plan.submit.body` is what `run(..., { resources: "auto" })`
   * sends. Reads GET /v1/job-size unless you pass its answer as `jobSize`. Takes
   * `gpuEnabled` and `emulateGpu` like `run`.
   */
  async plan(command, { jobSize, gpuEnabled, emulateGpu = false, ...options } = {}) {
    const mode = gpuMode(this.gpuEnabled, gpuEnabled, emulateGpu, options.gpu, options);
    const info = jobSize ?? (await this.jobSize());
    return autoPlan(info, command, { ...options, gpuMode: mode }, (c, o) => this.prepare(c, o));
  }

  /** `{ image, command, options }` that `run` would send, without sending it. */
  prepare(command, options = {}) {
    const { runtime, image, packages, gpu, installer, jobClass, defaultRuntime, emulateGpu = false, ...rest } = options;
    const opts = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null));
    if (jobClass != null) opts.class = jobClass;
    if (opts.after != null) opts.after = opts.after.map((j) => (typeof j === "object" ? j.id : j));
    return buildJob(command, { runtime, image, packages, gpu, installer, defaultRuntime: defaultRuntime ?? "node", options: opts, emulateGpu });
  }

  /**
   * Run a command, wait for it and return a Result with its output: one call, like
   * invoking a function. The job is cancelled if the wait times out, the signal aborts,
   * or the cost passes `maxCostUsd` (checked at each poll). `onLog(text)` gets each log
   * chunk. Only the last `maxOutputBytes` are kept. A failed job is returned, not thrown;
   * call `.raiseForStatus()` to throw.
   */
  async invoke(command, { timeout = 600, maxCostUsd, maxOutputBytes = 1 << 20, onLog, signal, ...runOptions } = {}) {
    signal?.throwIfAborted();
    const job = await this.#runWith(command, runOptions, { signal });
    return this.#finish(job, { timeout, maxCostUsd, maxOutputBytes, onLog, signal });
  }

  /** Follow a job `run` returned to its Result, keeping what the SDK set on it. */
  async #finish(job, followOptions) {
    let r;
    try {
      r = await this.follow(job.id, followOptions);
    } finally {
      TRANSFER_STOPS.get(job)?.();
    }
    if (job.fallback) r.job = { ...r.job, fallback: job.fallback };
    const out = await this.#setupOutput(job, r);
    if (job.transfer) out.transfer = await job.transfer;
    return out;
  }

  /** Wait for a submitted job while reading its logs; see `invoke`. */
  async follow(jobId, { timeout = 600, maxCostUsd, maxOutputBytes = 1 << 20, onLog, signal, cancelOnExit = true } = {}) {
    const limit = maxCostUsd == null ? undefined : Math.round(maxCostUsd * 1e6);
    const deadline = performance.now() / 1000 + timeout;
    const out = new OutputTail(maxOutputBytes);
    let seq = 0;
    const drain = async (until) => {
      // Logs are best effort: a failed log read must never cancel or fail the job.
      try {
        for await (const c of this.#logPages(jobId, { afterSeq: seq, signal, until })) {
          seq = Math.max(seq, c.seq);
          onLog?.(c.text);
          out.push(c.text);
        }
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        if (!(e instanceof PogoroError)) throw e;
      }
    };
    let job;
    try {
      job = await this.wait(jobId, { timeout, maxCostMicros: limit, onPoll: () => drain(deadline), signal });
    } catch (e) {
      // Only the caller's own limits stop the job: its deadline or its signal. A failed
      // read (a 401, a 404) is thrown with the job left as it is; BudgetExceeded has
      // cancelled it already.
      if (cancelOnExit && (e instanceof WaitTimeout || signal?.aborted)) await this.#cancelQuietly(jobId, cancelUntil(deadline));
      throw e;
    }
    // The last lines can land after the final status: read for at most what is left of
    // the wait, or a few seconds.
    await drain(cancelUntil(deadline));
    const [text, truncated] = out.text();
    return new Result(job, text, truncated);
  }

  /**
   * Run many jobs, `parallel` at a time, and return their Results in the order given.
   *
   *   const results = await c.runMany(Array.from({ length: 20 }, (_, i) => `python score.py --part ${i}`),
   *     { parallel: 10, gpuEnabled: true, maxCostUsd: 5 });
   *
   * Each item is a command, or an object with `command` and settings for that item
   * only (over the other options, which are `invoke`'s; an item's `maxCostUsd` is
   * that job's own limit). `timeout` is per job (default 3600 seconds). `maxCostUsd`
   * caps the total: once the jobs that finished cost more, nothing more starts, the
   * running ones are cancelled and BudgetExceeded is thrown. A job refused because the
   * API key is at its limit of jobs at once is submitted again when one finishes, so
   * `parallel` may be higher than that limit. A failed job is a Result like any
   * other. An error (a refused submit, a failed read, an item's own timeout) stops new
   * submits, and is thrown once the jobs already running have ended: they are followed
   * to their end under their own `timeout` and `maxCostUsd` and the total, not cancelled
   * (only `signal` and the total `maxCostUsd` cancel them early, and are then what is
   * thrown), as is a job whose submit answers after the stop. With `keepGoing: true`
   * the error is put in its item's place while the rest run.
   * `onDone(index, result)` is called as each one ends, and `onProgress(counts)` each
   * time a job starts or ends. Aborting `signal` cancels the jobs that started and
   * throws its reason. An item object may carry its own `idempotencyKey`; an item
   * submitted again after a key limit keeps it.
   */
  async runMany(commands, options = {}) {
    const items = Array.from(commands);
    const results = new Array(items.length).fill(null);
    await this.#runAll(items, options, (i, value) => {
      results[i] = value;
    });
    return results;
  }

  /**
   * `runMany`, as an async iterator: each Result as its job ends, in the order they
   * finish (`result.index` is its place in `commands`).
   *
   *   for await (const r of c.runEach(commands, { parallel: 8 })) console.log(r.index, r.output);
   *
   * Leaving the loop early (break, return, a throw) cancels the jobs still running and
   * starts no more. Takes `runMany`'s options; with `keepGoing: true` an error is
   * yielded in its item's place (with `index`) instead of ending the loop.
   */
  async *runEach(commands, options = {}) {
    const items = Array.from(commands);
    const ctl = new AbortController();
    const queue = [];
    let wake = null, ended = false, failure = null;
    const engine = this.#runAll(items, { ...options, signal: anySignal([options.signal, ctl.signal]) }, (i, value) => {
      queue.push(value);
      wake?.();
    }).then(
      () => { ended = true; wake?.(); },
      (e) => { ended = true; failure = { e }; wake?.(); });
    try {
      for (;;) {
        if (queue.length) {
          yield queue.shift();
          continue;
        }
        if (ended) {
          if (failure) throw failure.e;
          return;
        }
        await new Promise((ok) => (wake = ok));
        wake = null;
      }
    } finally {
      // Left early: stop the rest, and wait until the running jobs are cancelled.
      if (!ended) ctl.abort();
      await engine;
    }
  }

  /**
   * The engine of runMany and runEach: runs the items `parallel` at a time and calls
   * `emit(index, value)` as each one ends, with its Result (or, with keepGoing, its
   * error). Rejects with the error that stopped it.
   */
  async #runAll(items, { parallel = 4, timeout = 3600, maxCostUsd, keepGoing = false, onDone, onProgress, signal, ...runOptions } = {}, emit) {
    if (!(parallel >= 1)) throw new RangeError("parallel must be at least 1");
    if (runOptions.idempotencyKey != null && items.length > 1) {
      throw new RangeError("idempotencyKey names one job: give each item its own in its object");
    }
    // Every key is checked before any item is submitted.
    if (runOptions.idempotencyKey != null) checkIdempotencyKey(runOptions.idempotencyKey);
    for (const item of items) {
      if (item && typeof item === "object" && !Array.isArray(item) && item.idempotencyKey != null) checkIdempotencyKey(item.idempotencyKey);
    }
    signal?.throwIfAborted();
    const limit = maxCostUsd == null ? undefined : Math.round(maxCostUsd * 1e6);
    // Aborted to stop every item: their waits end and their jobs are cancelled (the
    // caller's signal, the total budget). After another error, `detaching` only wakes
    // items waiting for a key-limit slot: nothing new is submitted, and the jobs that
    // are running are followed to their end under their own timeout and budgets.
    const stopping = new AbortController();
    const detaching = new AbortController();
    const counts = { total: items.length, done: 0, failed: 0, running: 0, costUsd: 0 };
    const progress = () => onProgress?.({ ...counts });
    let spent = 0, stop = null, next = 0;

    const halt = (e, { cancel = false } = {}) => {
      if (stop !== null) {
        // After an item's error, a later abort or budget still cancels the rest, and is
        // what is thrown.
        if (cancel && !stopping.signal.aborted) {
          stop = e;
          stopping.abort();
        }
        return;
      }
      stop = e;
      (cancel ? stopping : detaching).abort();
    };
    const onAbort = () => halt(signal.reason, { cancel: true });
    signal?.addEventListener("abort", onAbort, { once: true });

    const one = async (i) => {
      const item = items[i];
      let opts = { ...runOptions };
      let cmd = item;
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const { command, ...own } = item;
        if (command == null) throw new RangeError(`runMany item ${i} has no command`);
        cmd = command;
        opts = { ...opts, ...own };
      }
      const itemLink = linkSignals([stopping.signal, opts.signal]);
      try {
        return await runItem(i, cmd, opts, itemLink.signal);
      } finally {
        itemLink.dispose();
      }
    };

    const runItem = async (i, cmd, opts, itemSignal) => {
      const { maxCostUsd: perJob, maxOutputBytes, onLog, signal: _own, timeout: jobTimeout = timeout, ...submit } = opts;
      // One key for every try of this item: a refused submit is not stored, so
      // trying it again with the same key is a new submit.
      submit.idempotencyKey ??= newIdempotencyKey();
      let delay = 1, job;
      for (;;) {
        if (stop !== null) return;
        itemSignal.throwIfAborted();
        try {
          job = await this.#runWith(cmd, { ...submit }, { signal: itemSignal });
          break;
        } catch (e) {
          if (!(e instanceof KeyLimitExceeded) || e.limit !== "concurrent_jobs") throw e;
          const pause = linkSignals([itemSignal, detaching.signal]);
          try {
            await unlessAborted(this.sleep(delay, pause.signal), pause.signal); // a slot frees when one of ours ends
          } catch (s) {
            if (stop !== null && !itemSignal.aborted) return; // the batch stopped: submit no more
            throw s;
          } finally {
            pause.dispose();
          }
          delay = Math.min(delay * 2, 30);
        }
      }
      // Submitted while the batch was stopping. Cancelled when the stop cancels jobs (the
      // signal, the total budget), unless it is a replay: that job is an earlier call's,
      // made under the item's own key, and is never cancelled. Otherwise it is followed
      // like a running sibling.
      const lateReplay = stop !== null && job.replayed;
      if (stopping.signal.aborted) {
        if (!lateReplay) await this.cancelQuietly(job.id);
        return;
      }
      counts.running++;
      progress();
      let r;
      try {
        r = await this.#finish(job, { timeout: jobTimeout, maxCostUsd: perJob, maxOutputBytes, onLog, signal: itemSignal, cancelOnExit: !lateReplay });
      } finally {
        counts.running--;
      }
      r.index = i;
      spent += r.costMicros;
      counts.done++;
      if (!r.ok) counts.failed++;
      counts.costUsd = spent / 1e6;
      emit(i, r);
      onDone?.(i, r);
      progress();
      if (limit !== undefined && spent > limit) halt(new BudgetExceeded(r.job, limit), { cancel: true });
    };

    const worker = async () => {
      while (stop === null && next < items.length) {
        const i = next++;
        try {
          await one(i);
        } catch (e) {
          if (stop !== null) return; // stopping: this is the stop's own echo
          if (!keepGoing) {
            halt(e);
            return;
          }
          if (e && typeof e === "object") {
            try { e.index = i; } catch { /* a frozen error keeps no index */ }
          }
          counts.done++;
          counts.failed++;
          emit(i, e);
          progress();
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, items.length)) }, worker));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (stop !== null) throw stop;
  }

  /**
   * Run a local JavaScript or TypeScript file with Node on Linux, and return the job.
   *
   *   const job = await c.runFile("score.ts", { args: ["--fast"], cpu: 4 });
   *
   * The file and the local files it imports are bundled into one file with esbuild
   * (an optional peer dependency: `npm install --save-dev esbuild`), which also strips
   * TypeScript. Imported packages are not bundled: list them in `packages` so the job
   * installs them. Without esbuild, a file that imports no local file still runs, and
   * TypeScript is stripped by the runtime where it can (Node 22.13 or newer, Deno,
   * Bun). `esbuild` passes the module yourself, or `false` to not bundle.
   *
   * The result is uploaded once as an artifact named by its content (at most 256 MiB)
   * and given to the job as an input. `args` follow the file on the command line. The
   * other options are `run`'s (the runtime is `node` unless you name one).
   */
  async runFile(file, { args = [], esbuild, ...options } = {}) {
    const code = await bundleFile(file, esbuild);
    if (code.bytes.length > MAX_INPUT_BYTES) {
      throw new RangeError(`${file} bundles to ${code.bytes.length} bytes; a job input may be at most 256 MiB`);
    }
    if (options.transport === "relay" || options.transport === "auto") {
      // The bundle goes as one more upload, streamed with the others.
      const path = `${FILE_INPUT_DIR}/${code.name}`;
      const opts = { ...options, uploads: [...(options.uploads ?? []), { path, data: code.bytes, name: code.name }] };
      if (opts.runtime == null && opts.image == null) opts.runtime = "node";
      if (opts.resources != null && opts.sources == null) opts.sources = { [code.name]: code.text };
      return this.run(["node", path, ...Array.from(args, String)], opts);
    }
    const project = String(options.project_id ?? (await this.defaultProjectId()));
    const digest = await sha256Async(code.bytes);
    const name = "pgr-file-" + digest.slice(0, 24);
    if (!(await this.#artifactsReady(project, [name]))) await this.uploadArtifact(project, name, code.bytes);
    const path = `${FILE_INPUT_DIR}/${code.name}`;
    // The artifact is named by its content, so these are its bytes whether or not it was uploaded now.
    const input = await withInputManifest({ artifact: name, path }, code.bytes, digest);
    const opts = { ...options, project_id: project, inputs: [...(options.inputs ?? []), input] };
    if (opts.runtime == null && opts.image == null) opts.runtime = "node";
    // Auto reads the code it runs.
    if (opts.resources != null && opts.sources == null) opts.sources = { [code.name]: code.text };
    return this.run(["node", path, ...Array.from(args, String)], opts);
  }

  /** `runFile`, then wait for the job and return its Result, as `invoke` does. */
  async invokeFile(file, { timeout = 600, maxCostUsd, maxOutputBytes = 1 << 20, onLog, signal, ...runOptions } = {}) {
    signal?.throwIfAborted();
    const job = await this.runFile(file, runOptions);
    return this.#finish(job, { timeout, maxCostUsd, maxOutputBytes, onLog, signal });
  }

  /** Cancel, ignoring a refusal (the job may have finished meanwhile) or a cancel that did not get through. */
  async cancelQuietly(jobId) {
    return this.#cancelQuietly(jobId);
  }

  async #cancelQuietly(jobId, until) {
    try {
      await this.#cancel(jobId, until);
    } catch (e) {
      if (!(e instanceof PogoroError)) throw e;
    }
  }

  /**
   * GET /v1/jobs/{id}. `signal` ends the read (and its retries) when it aborts. A 2xx that
   * is not a job (an object with a string `id`) throws PogoroError code `invalid_response`.
   */
  async get(jobId, { signal } = {}) {
    const { data, status } = await this.exchange("GET", `/jobs/${encodeURIComponent(jobId)}`, undefined, undefined, { signal });
    if (!isJobAnswer(data)) throw invalidResponse(status, `GET /jobs/${jobId}`, "a job");
    return data;
  }

  /** POST /v1/jobs/{id}/cancel. A cancel can be repeated, so one that gets no answer (or a 5xx) is sent again, like a read. */
  async cancel(jobId) {
    await this.#cancel(jobId);
  }

  // `until` (performance.now() seconds) bounds each try and the retries.
  async #cancel(jobId, until) {
    await this.exchange("POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, undefined, undefined, { idempotent: true, until });
  }

  /** The newest `limit` jobs (the API has no cursor for /jobs). */
  async list({ limit = 50 } = {}) {
    const { data, status } = await this.exchange("GET", "/jobs", undefined, { limit });
    // `"jobs": null` (or none) is an empty list, as a Go nil slice encodes.
    const jobs = isPlainObject(data) ? (data.jobs ?? []) : null;
    if (!Array.isArray(jobs) || !jobs.every(isJobAnswer)) throw invalidResponse(status, "GET /jobs", "a list of jobs");
    return jobs;
  }

  /**
   * Poll until the job is terminal, or throw WaitTimeout at `timeout` seconds; the interval
   * grows by `backoff` up to `maxPoll` seconds. A read that fails on its own (no answer, a
   * timeout, 429, a 5xx, an answer that is not a job) is tried again at the next poll, so a
   * passing outage never ends the wait early; any other failed read is thrown. With
   * `maxCostMicros`, a job whose cost passes it is cancelled and BudgetExceeded thrown.
   * `onPoll(job)` runs after each read. An aborted `signal` stops the wait at once, even
   * mid-read (it does not cancel the job). No read runs past the deadline: each is given
   * at most the time left.
   */
  async wait(jobId, { timeout = 600, poll = 1, backoff = 1.5, maxPoll = 15, maxCostMicros, onPoll, signal } = {}) {
    const deadline = performance.now() / 1000 + timeout;
    // The first read is made even with no time left (a finished job is returned), and given FIRST_READ_S.
    let until = Math.max(deadline, performance.now() / 1000 + FIRST_READ_S);
    let lastStatus = "unknown";
    for (;;) {
      signal?.throwIfAborted();
      let job;
      try {
        // Not retried or read past the deadline (`until`), so the wait ends on time.
        job = (await this.exchange("GET", `/jobs/${encodeURIComponent(jobId)}`, undefined, undefined, { signal, until })).data;
        until = deadline;
        if (!job || typeof job !== "object" || typeof job.status !== "string") {
          throw new PogoroError(0, "decode", "the job read answered no job");
        }
      } catch (e) {
        until = deadline;
        if (signal?.aborted) throw signal.reason;
        if (!isTransient(e)) throw e;
        const now = performance.now() / 1000;
        if (now >= deadline) {
          const t = new WaitTimeout(jobId, lastStatus);
          t.cause = e;
          throw t;
        }
        await unlessAborted(this.sleep(Math.min(poll, Math.max(0, deadline - now)), signal), signal);
        poll = Math.min(maxPoll, poll * backoff);
        continue;
      }
      lastStatus = job.status;
      if (onPoll) await onPoll(job);
      if (TERMINAL_STATUSES.has(job.status)) return job;
      if (maxCostMicros != null && costMicros(job) > maxCostMicros) {
        await this.#cancelQuietly(jobId, cancelUntil(deadline));
        throw new BudgetExceeded(job, maxCostMicros);
      }
      const now = performance.now() / 1000;
      if (now >= deadline) throw new WaitTimeout(jobId, job.status);
      await unlessAborted(this.sleep(Math.min(poll, Math.max(0, deadline - now)), signal), signal);
      poll = Math.min(maxPoll, poll * backoff);
    }
  }

  /**
   * Every stored log chunk after `afterSeq`, following pages. For a job that ran as
   * parts every part's lines come merged, each prefixed "[part N] "; `part: N` reads
   * that part alone.
   */
  async *logs(jobId, { afterSeq = 0, limit = 500, part, signal } = {}) {
    yield* this.#logPages(jobId, { afterSeq, limit, part, signal });
  }

  // logs(), and the drain of follow: `until` (performance.now() seconds) bounds each read,
  // and no page is read past it. A page that does not move `after_seq` on is the last.
  async *#logPages(jobId, { afterSeq = 0, limit = 500, part, signal, until }) {
    const p = part == null ? undefined : Math.trunc(Number(part));
    for (;;) {
      signal?.throwIfAborted();
      if (until !== undefined && performance.now() / 1000 >= until) return;
      const { data: page, status } = await this.exchange("GET", `/jobs/${encodeURIComponent(jobId)}/logs`, undefined, { after_seq: afterSeq, limit, part: p }, { signal, until });
      // `"chunks": null` (or none) is an empty page: the server sends null for a split job's.
      const chunks = isPlainObject(page) ? (page.chunks ?? []) : null;
      if (!Array.isArray(chunks) || !chunks.every((c) => isPlainObject(c) && typeof c.text === "string")) {
        throw invalidResponse(status, `GET /jobs/${jobId}/logs`, "a page of log chunks");
      }
      if (chunks.length === 0) return;
      yield* chunks;
      const next = Math.max(Number(page.next_seq ?? 0), Number(chunks[chunks.length - 1]?.seq));
      if (!(next > afterSeq)) return;
      afterSeq = next;
    }
  }

  /** Every stored log line of a job, as one string. */
  async output(jobId) {
    let s = "";
    for await (const c of this.logs(jobId)) s += c.text;
    return s;
  }

  // -- account and costs ----------------------------------------------------
  /** Who this token is (GET /v1/whoami): a quick check that the key works. */
  async whoami() {
    return (await this.request("GET", "/whoami")) ?? {};
  }

  /**
   * This API key's limits and what it has used (the `key` part of whoami):
   * monthly_spend_limit_micros, daily_job_limit, concurrent_job_limit, expires_at and
   * `usage` (spend_this_month_micros, jobs_today, jobs_running, day_resets_at,
   * month_resets_at). `{}` when signed in as a person, or when the coordinator does not
   * report key limits.
   */
  async keyUsage() {
    return { ...((await this.whoami())?.key ?? {}) };
  }

  // -- API keys (needs a person's sign-in or an account:admin key) -----------
  async listKeys() {
    return [...((await this.request("GET", "/keys"))?.keys ?? [])];
  }

  /** Create an API key; the answer holds the secret once, in `token`. `scopes`
   * default to DEFAULT_KEY_SCOPES (jobs, artifacts, secrets; no account:admin). */
  async createKey(name, { scopes, monthlySpendLimitUsd, dailyJobLimit, concurrentJobLimit, expiresAt } = {}) {
    const body = { name };
    body.scopes = [...(scopes ?? DEFAULT_KEY_SCOPES)];
    Object.assign(body, keyLimits({ monthlySpendLimitUsd, dailyJobLimit, concurrentJobLimit, expiresAt }));
    return (await this.request("POST", "/keys", body)) ?? {};
  }

  /** Change a key's name or limits. Left out: unchanged. 0 (or "" for expiresAt) removes that limit. */
  async updateKey(keyId, { name, monthlySpendLimitUsd, dailyJobLimit, concurrentJobLimit, expiresAt } = {}) {
    const body = keyLimits({ monthlySpendLimitUsd, dailyJobLimit, concurrentJobLimit, expiresAt });
    if (name != null) body.name = name;
    return (await this.request("PATCH", `/keys/${encodeURIComponent(keyId)}`, body)) ?? {};
  }

  /** Revoke a key at once; requests that use it then get 401. */
  async deleteKey(keyId) {
    await this.request("DELETE", `/keys/${encodeURIComponent(keyId)}`);
  }

  /** Your account's billing summary in USD micros (GET /v1/billing). A person's sign-in only; API keys get 403. */
  async billing() {
    return (await this.request("GET", "/billing")) ?? {};
  }

  /** Cost of the newest `limit` jobs, from the job list (works with an API key). */
  async spend({ limit = 50 } = {}) {
    const jobs = await this.list({ limit });
    const rows = jobs.map((j) => ({ id: j.id, status: j.status, cost_micros: costMicros(j) }));
    const total = rows.reduce((a, r) => a + r.cost_micros, 0);
    return { total_micros: total, total_usd: total / 1e6, jobs: rows };
  }

  // -- projects and artifacts -------------------------------------------
  /** Your account's project named "default", else its first project. */
  async defaultProjectId() {
    const projects = (await this.request("GET", "/projects"))?.projects ?? [];
    const p = projects.find((x) => x.name === "default") ?? projects[0];
    if (!p) throw new PogoroError(0, "no_project", "no project found; your account should have a default project");
    return String(p.id);
  }

  /**
   * Create name@version, PUT `data` to its presigned URL, complete it; returns the id.
   * When the coordinator advertises `multipart_above_bytes` and `data` is larger, the
   * bytes go in parts instead (`uploadParts`).
   */
  async uploadArtifact(projectId, name, data, { version = "v1" } = {}) {
    const bytes = toBytes(data);
    const created = await this.request("POST", "/artifacts", { project_id: projectId, name, version });
    return this.#putArtifact(created, bytes);
  }

  /** The bytes of an artifact POST /v1/artifacts created, then its completion; returns the id. */
  async #putArtifact(created, data) {
    const bytes = toBytes(data);
    const above = Number(created.multipart_above_bytes ?? 0);
    if (above > 0 && bytes.length > above) await this.uploadParts(String(created.id), bytes);
    else await this.raw(created.put_url, { method: "PUT", headers: created.headers ?? {}, body: bytes }, { firstByteMs: this.#putMs(bytes.length) });
    const digest = "sha256:" + (await sha256Async(bytes));
    await this.request("POST", `/artifacts/${encodeURIComponent(created.id)}/complete`, { digest, size_bytes: bytes.length });
    return String(created.id);
  }

  /**
   * Upload `data` to the (not yet completed) artifact `artifactId` in parts, through
   * POST /v1/artifacts/{id}/multipart: start, then for each part in turn sign a PUT bound
   * to its length and SHA-256, PUT it with exactly the signed headers and keep its ETag
   * (a failed PUT is tried twice more, each time with a fresh URL), then complete with
   * every part. Any failure aborts the upload, so no parts are left behind. Error
   * messages never carry a presigned URL. `uploadArtifact` calls this when the
   * coordinator asks for parts; the artifact's own `/complete` is still the caller's.
   */
  async uploadParts(artifactId, data) {
    const bytes = toBytes(data);
    const size = bytes.length;
    if (size <= 0) throw new RangeError(`a multipart upload needs at least one byte, got ${size}`);
    const route = `/artifacts/${encodeURIComponent(artifactId)}/multipart`;
    const sign = (req) => this.request("POST", route, { ...req, size_bytes: size });
    const start = await sign({ action: "start" });
    const uploadId = typeof start?.upload_id === "string" ? start.upload_id : "";
    try {
      const partSize = Number(start?.part_size), partCount = Number(start?.part_count);
      if (!uploadId || !Number.isSafeInteger(partSize) || partSize <= 0 || partSize > MULTIPART_MAX_PART_BYTES ||
        !Number.isSafeInteger(partCount) || partCount !== Math.ceil(size / partSize)) {
        throw new PogoroError(0, "decode", "multipart start: the server's part plan does not fit the file");
      }
      const done = [];
      let off = 0;
      for (let n = 1; n <= partCount; n++) {
        const part = bytes.subarray(off, Math.min(off + partSize, size));
        off += part.length;
        const digest = await sha256Base64Async(part);
        const etag = await this.#putPart(sign, uploadId, n, digest, part);
        done.push({ number: n, sha256: digest, etag });
      }
      // The file must end exactly where the declared size says.
      if (off !== size) throw new PogoroError(0, "decode", "multipart upload: the parts do not end at the file's size");
      await sign({ action: "complete", upload_id: uploadId, parts: done });
    } catch (e) {
      if (uploadId) {
        try {
          await sign({ action: "abort", upload_id: uploadId });
        } catch {
          // The store removes uploads no one aborted (a lifecycle rule).
        }
      }
      throw e;
    }
  }

  /** Sign and PUT one part, retrying a failed PUT with a fresh URL; returns its ETag. */
  async #putPart(sign, uploadId, n, digest, part) {
    let last;
    for (let attempt = 0; attempt < MULTIPART_PUT_ATTEMPTS; attempt++) {
      const signed = await sign({ action: "parts", upload_id: uploadId, parts: [{ number: n, sha256: digest }] });
      const p = signed?.parts;
      if (!Array.isArray(p) || p.length !== 1 || Number(p[0]?.number) !== n || typeof p[0]?.url !== "string" || !p[0].url) {
        throw new PogoroError(0, "decode", `multipart part ${n}: the server signed no URL for it`);
      }
      try {
        return await this.#putSigned(p[0], part);
      } catch (e) {
        last = e;
      }
    }
    throw new PogoroError(last?.status ?? 0, "storage", `multipart part ${n}: ${last?.why ?? "PUT failed"}`);
  }

  // How long a PUT of `n` bytes may take to answer: its upload progress cannot be seen.
  #putMs(n) {
    return Math.min(MAX_TIMER_MS, Math.max(this.#idleMs(), MULTIPART_PUT_MIN_TIMEOUT_S * 1000, (n / MIN_PUT_BYTES_PER_S) * 1000));
  }

  // One part to its presigned URL. Throws { status, why } with no URL in it: the URL carries a signature.
  async #putSigned(p, part) {
    const headers = {};
    for (const [k, v] of Object.entries(p.headers ?? {})) {
      if (k.toLowerCase() === "content-length") {
        // fetch sends the length of the body itself; it must be the length signed.
        if (String(v) !== String(part.length)) throw { status: 0, why: "the signed length is not the part's" };
        continue;
      }
      headers[k] = String(v);
    }
    let resp;
    try {
      resp = await this.#transfer(p.url, { method: "PUT", headers, body: part }, { firstByteMs: this.#putMs(part.length) });
      await readBody(resp, this.#idleMs(), resp.abortTransfer).catch(() => {}); // the answer's body is not needed
    } catch (e) {
      throw { status: 0, why: e?.code === "storage" || e?.code === "redirect_refused" ? e.message : `PUT did not complete (${e?.code ?? "error"})` };
    }
    if (!resp.ok) throw { status: resp.status, why: `PUT status ${resp.status}` };
    const etag = resp.headers.get("etag");
    if (!etag) throw { status: 0, why: "PUT answered no ETag" };
    return etag;
  }

  /** The id of name@version in `projectId`, or null. */
  async findArtifact(projectId, name, { version = "v1" } = {}) {
    const list = (await this.request("GET", "/artifacts"))?.artifacts ?? [];
    const a = list.find((x) => x.name === name && (x.version ?? "v1") === version && String(x.project_id ?? projectId) === String(projectId));
    return a ? String(a.id) : null;
  }

  /** GET /v1/artifacts: every artifact the key can see (`{ id, name, version, digest, size_bytes, ... }`). */
  async listArtifacts() {
    return (await this.request("GET", "/artifacts"))?.artifacts ?? [];
  }

  /** GET /v1/artifacts/{id}: one artifact, with its `digest` and `size_bytes` once complete. */
  getArtifact(artifactId) {
    return this.request("GET", `/artifacts/${encodeURIComponent(artifactId)}`);
  }

  /**
   * The bytes of an artifact, fetched through its presigned GET URL. With `verify: true`
   * the artifact's recorded size and SHA-256 are read first and the bytes checked
   * against them (PogoroError code `artifact_mismatch` when they differ).
   */
  async downloadArtifact(artifactId, { verify = false } = {}) {
    const want = verify ? await this.getArtifact(artifactId) : null;
    if (want) checkArtifactRecord(artifactId, want);
    const { url } = await this.request("GET", `/artifacts/${encodeURIComponent(artifactId)}/get`);
    const bytes = await this.raw(url, { method: "GET" });
    if (want) checkArtifact(artifactId, want, bytes.length, await sha256Async(bytes));
    return bytes;
  }

  /**
   * Stream an artifact to the local file `file` (Node, Bun, Deno), without holding it in
   * memory, and return `{ path, size, sha256 }`. By default (`verify: true`) its recorded
   * size and SHA-256 are checked; on a difference, or any failure, the partial file is
   * removed. The file is written next to `file` first and renamed into place at the end.
   */
  async saveArtifact(artifactId, file, { verify = true } = {}) {
    const fs = needBuiltin("fs", "saveArtifact"), crypto = needBuiltin("crypto", "saveArtifact");
    const want = verify ? await this.getArtifact(artifactId) : null;
    if (want) checkArtifactRecord(artifactId, want);
    const limit = typeof want?.size_bytes === "number" ? want.size_bytes : Infinity;
    const { url } = await this.request("GET", `/artifacts/${encodeURIComponent(artifactId)}/get`);
    const resp = await this.#transfer(url, { method: "GET" });
    if (!resp.ok) throw await storageFailure(resp, this.#idleMs());
    const tmp = `${file}.pgr-${randomHex(6)}.part`;
    let out;
    const h = crypto.createHash("sha256");
    let size = 0;
    try {
      out = fs.createWriteStream(tmp, { flags: "wx", mode: 0o600 });
      await onceEvent(out, "open");
      await readBody(resp, this.#idleMs(), resp.abortTransfer, async (chunk) => {
        size += chunk.length;
        if (size > limit) {
          throw new PogoroError(0, "artifact_mismatch", `artifact ${artifactId}: more than the ${limit} bytes its record says`, { artifact_id: artifactId });
        }
        h.update(chunk);
        if (!out.write(chunk)) await onceEvent(out, "drain");
      });
      await new Promise((ok, fail) => out.end((e) => (e ? fail(e) : ok())));
      const sha256 = h.digest("hex");
      if (want) checkArtifact(artifactId, want, size, sha256);
      fs.renameSync(tmp, file);
      return { path: file, size, sha256 };
    } catch (e) {
      resp.abortTransfer?.(e);
      resp.body?.cancel?.()?.catch?.(() => {});
      out?.on("error", () => {}); // a write still pending fails once destroyed: not an error now
      out?.destroy();
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      throw e;
    }
  }


  // Presigned URLs carry their own authorization: the API token is never sent there, and
  // they must be https (plain http only to loopback, or with allowInsecure). A transfer
  // is given up after transferTimeout seconds with no progress; one that keeps moving
  // has no cap. Error messages never carry the URL (it holds a signature).
  async raw(url, init = {}, { firstByteMs } = {}) {
    const resp = await this.#transfer(url, init, { firstByteMs });
    if (!resp.ok) throw await storageFailure(resp, this.#idleMs());
    return readBody(resp, this.#idleMs(), resp.abortTransfer);
  }

  // The idle timeout in ms, within what a timer can hold (about 24.8 days).
  #idleMs() {
    const s = Number(this.transferTimeout);
    return Math.min(MAX_TIMER_MS, (Number.isFinite(s) && s > 0 ? s : DEFAULT_TRANSFER_IDLE_S) * 1000);
  }

  /**
   * fetch a presigned URL: https checked, no Authorization, and a timer that gives up
   * when the answer's headers do not come within `firstByteMs` (default the idle
   * timeout). The response carries `abortTransfer` for reading its body under the idle timer.
   */
  async #transfer(url, init, { firstByteMs } = {}) {
    checkTransferUrl(url, this.allowInsecure);
    // Any form fetch takes (an object, [name, value] pairs, Headers), with no Authorization.
    const h = new Headers(init.headers ?? {});
    h.delete("authorization");
    const headers = Object.fromEntries(h.entries());
    const ctl = new AbortController();
    const outer = init.signal;
    const onOuter = () => ctl.abort(outer.reason);
    if (outer) outer.aborted ? onOuter() : outer.addEventListener("abort", onOuter, { once: true });
    const wait = firstByteMs ?? this.#idleMs();
    const timer = setTimeout(() => ctl.abort(new PogoroError(0, "timeout", `no answer from storage in ${Math.round(wait / 1000)} s`)), wait);
    let resp;
    try {
      // Never followed: a redirect would skip the https check above, and a 307 or 308
      // would send a PUT's body on to wherever it points.
      resp = await this.fetch(url, { ...init, headers, redirect: "manual", signal: ctl.signal });
      if (isRedirect(resp)) {
        resp.body?.cancel?.().catch?.(() => {});
        throw redirectRefused(resp, url, "storage");
      }
    } catch (e) {
      if (e instanceof PogoroError && e.code === "redirect_refused") throw e;
      const r = ctl.signal.reason;
      if (r instanceof PogoroError) throw r;
      throw new PogoroError(0, "connection", `storage transfer failed (${e?.cause?.code ?? e?.name ?? "error"})`);
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener?.("abort", onOuter);
    }
    resp.abortTransfer = (reason) => ctl.abort(reason);
    return resp;
  }

  // -- marketplace (public read endpoints; mounted when the coordinator enables the marketplace) --
  /** One page of published tools: { tools, next_cursor? }. */
  searchTools({ q, category, cursor, limit } = {}) {
    return this.request("GET", "/marketplace/tools", undefined, { q, category, limit, cursor });
  }

  /** Every published tool matching the query, following next_cursor. */
  async *allTools({ q, category, limit } = {}) {
    let cursor;
    for (;;) {
      const page = await this.searchTools({ q, category, cursor, limit });
      yield* page?.tools ?? [];
      cursor = page?.next_cursor;
      if (!cursor || !(page?.tools?.length)) return;
    }
  }

  /** One published tool by id or name, with its versions: { tool, versions }. */
  getTool(idOrName) {
    return this.request("GET", `/marketplace/tools/${encodeURIComponent(idOrName)}`);
  }

  /** A short-lived presigned download for a published build. */
  toolDownload(idOrName, version, { platform } = {}) {
    return this.request("GET", `/marketplace/tools/${encodeURIComponent(idOrName)}/versions/${encodeURIComponent(version)}/download`, undefined, { platform });
  }
}

/**
 * Apply the Auto rules to a job and price the result. `prepare` is `Client.prepare`.
 * `gpuMode` is what `gpuMode()` returns: with "cpu" (emulateGpu), or "auto"
 * (gpuEnabled) when the code uses CUDA but no GPU fits, the job runs on CPUs with the
 * CUDA fallback (reason `cuda_fallback`).
 */
export function autoPlan(info, command, options, prepare) {
  let { sources, dataBytes = 0, runtime, image, packages, gpu, defaultRuntime = "node", gpuMode: mode, ...rest } = options;
  if (mode === "gpu" && (gpu == null || gpu === false) && rest.jobClass == null && rest.class == null) {
    gpu = true;
    mode = undefined;
  }
  const line = typeof command === "string" ? command : Array.from(command).join(" ");
  const pkgs = [...(packages ?? [])];
  const explicitClass = rest.jobClass ?? rest.class;
  const explicitSize = rest.cpu != null || rest.ram_mb != null;
  let installs = pkgs.length > 0 || (rest.network != null && rest.network !== "none");
  if (runtime != null && RUNTIMES[runtime]?.packages?.length) installs = true;
  const sizingFixed = (gpu != null && gpu !== false) || explicitClass != null;
  // A size you typed means CPUs: Auto then never turns the job into a GPU job.
  const gpuClasses = sizingFixed || explicitSize || mode === "cpu" ? [] : (info.gpu_classes ?? []);
  const plan = inferAuto(line, { texts: sources ?? {}, packages: pkgs, installs, dataBytes, defaultRuntime, bounds: info, gpuClasses });
  if (sizingFixed || explicitSize) plan.problems = plan.problems.filter((p) => p !== "gpu_unpriced");

  const cudaLeft = plan.problems.filter((p) => p === "gpu_needs_network" || p === "gpu_unpriced");
  const fallback = (mode === "cpu" && !sizingFixed) || (mode === "auto" && !plan.jobClass && cudaLeft.length > 0);
  if (fallback) {
    plan.problems = plan.problems.filter((p) => !cudaLeft.includes(p));
    plan.reasons.push("cuda_fallback");
    if (runtime == null && image == null) plan.runtime = "pytorch-cpu";
    if (!explicitSize) {
      const sized = fallbackSize({}, info);
      plan.cpu = Math.max(plan.cpu, sized.cpu);
      plan.ramMb = Math.max(plan.ramMb, sized.ram_mb);
    }
  }
  const final = { ...rest };
  let runRuntime = runtime, runGpu = gpu;
  if (runtime == null && image == null) runRuntime = plan.runtime;
  if (!sizingFixed) {
    if (plan.jobClass && !explicitSize) runGpu = plan.jobClass;
    else {
      if (final.cpu == null) final.cpu = plan.cpu;
      if (final.ram_mb == null) final.ram_mb = plan.ramMb;
    }
  }
  const kw = { ...final, runtime: runRuntime, image, gpu: runGpu, defaultRuntime, emulateGpu: fallback };
  // A GPU job gets its packages from a setup job (see Client.run).
  let prepared = prepare(command, kw);
  const gpuPackages = GPU_CLASSES.includes(prepared.options.class) ? pkgs : [];
  if (pkgs.length && !gpuPackages.length) prepared = prepare(command, { ...kw, packages: pkgs });
  const body = { ...prepared.options, image: prepared.image, command: prepared.command };
  const timeoutS = Number(body.timeout_s) || 3600;
  plan.estimate = body.class
    ? estimateAuto(info, { jobClass: body.class, timeoutS })
    : estimateAuto(info, { cpu: Number(body.cpu) || 1, ramMb: Number(body.ram_mb) || 2048, timeoutS });
  plan.submit = { runtime: runRuntime, image: prepared.image, body, packages: gpuPackages };
  plan.describe = () => describeAuto(plan, formatUsd);
  return plan;
}

async function confirmEstimate(plan, onEstimate) {
  const hook = onEstimate ?? ((p) => console.error(p.describe()));
  if ((await hook(plan)) === false) {
    throw new PogoroError(0, "estimate_declined", "onEstimate returned false; the job was not submitted", { plan: plan.describe() });
  }
}

// -- runFile -----------------------------------------------------------------------
// An import, export-from or require of a relative path: a file that needs bundling.
const LOCAL_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']\.\.?\//;
const ESM_SYNTAX = /^\s*(?:import\s*[\w{*"']|export\s)/m;

/**
 * esbuild as this package resolves it (its own node_modules, then the folders above
 * it, as for any import); null when it is not found. It is never loaded from the
 * current directory: code there is not trusted to run just because the SDK runs. Pass
 * the module as runFile's `esbuild` option to use another one.
 */
async function loadEsbuild() {
  const name = "esbuild"; // a variable, so tools that bundle this SDK leave it alone
  const pick = (m) => (typeof m?.build === "function" ? m : m?.default);
  try {
    return pick(await import(name)) ?? null;
  } catch {
    return null;
  }
}

/** The `type` of the package.json nearest to `dir` ("" when there is none or it has none). */
function packageType(fs, path, dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).type ?? "");
    } catch { /* none here */ }
    if (path.dirname(d) === d) return "";
  }
}

/** `{ name, text, bytes }`: the file, bundled with its local imports, as Node runs it. */
async function bundleFile(file, esbuild) {
  const fs = needBuiltin("fs", "runFile"), path = needBuiltin("path", "runFile");
  const abs = path.resolve(String(file));
  const ext = path.extname(abs).toLowerCase();
  if (!FILE_EXTS.includes(ext)) throw new RangeError(`runFile runs a .js, .mjs, .cjs, .ts, .mts or .cts file (got ${file})`);
  const source = fs.readFileSync(abs, "utf8");
  // Node's rules: .mjs/.mts are modules, .cjs/.cts CommonJS, others follow package.json,
  // and without a type there, their syntax.
  let esm;
  if (ext === ".mjs" || ext === ".mts") esm = true;
  else if (ext === ".cjs" || ext === ".cts") esm = false;
  else {
    const type = packageType(fs, path, path.dirname(abs));
    esm = type ? type === "module" : ESM_SYNTAX.test(source);
  }
  const name = (path.basename(abs, path.extname(abs)).replace(/[^A-Za-z0-9._-]/g, "_") || "main") + (esm ? ".mjs" : ".cjs");
  const eb = esbuild === undefined ? await loadEsbuild() : esbuild || null;
  let text;
  if (eb) {
    let out;
    try {
      out = await eb.build({
        entryPoints: [abs], bundle: true, write: false, platform: "node", format: esm ? "esm" : "cjs",
        target: "node22", packages: "external", outfile: name, logLevel: "silent",
      });
    } catch (e) {
      throw new PogoroError(0, "bundle_failed", `esbuild could not bundle ${file}: ${e.message}`);
    }
    text = out.outputFiles.find((f) => f.path.endsWith(name))?.text ?? out.outputFiles[0].text;
  } else {
    const install = "install esbuild (npm install --save-dev esbuild)";
    if (LOCAL_IMPORT.test(source)) throw new PogoroError(0, "bundler_missing", `${file} imports other local files, so it must be bundled: ${install}`);
    if (ext.endsWith("ts")) {
      // Node 22.13+ and Deno strip types themselves; Bun has its transpiler.
      const bunTs = globalThis.Bun?.Transpiler && new globalThis.Bun.Transpiler({ loader: "ts" });
      const strip = builtin("module")?.stripTypeScriptTypes ?? (bunTs ? (s) => bunTs.transformSync(s) : null);
      if (typeof strip !== "function") throw new PogoroError(0, "bundler_missing", `running TypeScript needs esbuild, or a runtime that strips types (Node.js 22.13 or newer, Deno, Bun): ${install}`);
      try {
        text = strip(source);
      } catch (e) {
        throw new PogoroError(0, "bundler_missing", `Node's type stripping cannot run ${file} (${e.message}): ${install}`);
      }
    } else text = source;
  }
  return { name, text, bytes: new TextEncoder().encode(text) };
}

function toBytes(data) {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError("data must be a string, Uint8Array or ArrayBuffer");
}

function errorFrom(status, raw) {
  try {
    const e = JSON.parse(raw).error;
    if (e && typeof e === "object") {
      let d = e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details : {};
      if (e.limit && !("limit" in d)) d = { ...d, limit: e.limit };
      const Cls = { key_limit_reached: KeyLimitExceeded, idempotency_key_reused: IdempotencyKeyReused }[e.code] ?? PogoroError;
      return new Cls(status, String(e.code ?? ""), String(e.message ?? ""), d);
    }
  } catch {
    // fall through
  }
  return new PogoroError(status, "unknown", String(raw).slice(0, 200));
}

/**
 * The whole body of `resp`, giving up (through `abort`) when no bytes arrive for
 * `idleMs`. A body that keeps moving has no time limit.
 */
/**
 * The PogoroError (code "storage") for a storage answer that is not 2xx: its status and,
 * when the body is S3's XML error, its <Code>. Never the body itself, which may echo
 * the presigned URL and its signature. At most STORAGE_ERROR_HEAD_BYTES are read.
 */
async function storageFailure(resp, idleMs) {
  let head = new Uint8Array(0);
  const enough = {};
  try {
    await readBody(resp, idleMs, resp.abortTransfer, (chunk) => {
      const room = STORAGE_ERROR_HEAD_BYTES - head.length;
      const next = new Uint8Array(head.length + Math.min(room, chunk.length));
      next.set(head);
      next.set(chunk.subarray(0, room), head.length);
      head = next;
      if (head.length >= STORAGE_ERROR_HEAD_BYTES) throw enough;
    });
  } catch {
    // The status is the error; the body is only for its code.
  }
  return storageError(resp.status, resp.headers?.get?.("content-type") ?? "", new TextDecoder().decode(head));
}

function storageError(status, contentType, text) {
  const xml = /xml/i.test(contentType) || /^\s*<(\?xml|Error[\s>])/.test(text);
  const code = xml ? /<Code>\s*([A-Za-z0-9.]{1,64})\s*<\/Code>/.exec(text)?.[1] : undefined;
  return new PogoroError(status, "storage", `storage answered ${status}${code ? ` (${code})` : ""}`, code ? { storage_code: code } : {});
}

async function readBody(resp, idleMs, abort, sink) {
  if (!resp.body?.getReader) {
    const all = new Uint8Array(await resp.arrayBuffer());
    checkLength(resp, all.length);
    if (!sink) return all;
    await sink(all);
    return new Uint8Array(0);
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0, got = 0, timer, idle = false;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idle = true;
      abort?.(new PogoroError(0, "timeout", `storage transfer stalled: no data for ${Math.round(idleMs / 1000)} s`));
      reader.cancel().catch(() => {});
    }, idleMs);
  };
  try {
    for (arm(); ; arm()) {
      let r;
      try {
        r = await reader.read();
      } catch (e) {
        if (idle) break;
        throw new PogoroError(0, "connection", `storage transfer failed (${e?.cause?.code ?? e?.name ?? "error"})`);
      }
      if (idle) break;
      if (r.done) break;
      got += r.value.length;
      if (sink) {
        clearTimeout(timer); // a slow disk is not a stalled transfer
        try {
          await sink(r.value);
        } catch (e) {
          reader.cancel().catch(() => {}); // the rest is not wanted
          throw e;
        }
        continue;
      }
      chunks.push(r.value);
      size += r.value.length;
    }
  } finally {
    clearTimeout(timer);
  }
  if (idle) throw new PogoroError(0, "timeout", `storage transfer stalled: no data for ${Math.round(idleMs / 1000)} s`);
  checkLength(resp, got);
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * The last `max` bytes of a job's output, kept as it arrives: memory stays near `max`
 * however much the job prints.
 */
class OutputTail {
  constructor(max) {
    this.max = Math.max(0, Math.trunc(Number(max)) || 0);
    this.chunks = []; // UTF-8 bytes, in order
    this.size = 0;
    this.dropped = false;
  }
  push(text) {
    let bytes = new TextEncoder().encode(text);
    if (bytes.length >= this.max) {
      // This chunk alone fills the tail: nothing before it can be in it.
      if (bytes.length > this.max || this.size > 0) this.dropped = true;
      bytes = bytes.subarray(bytes.length - this.max);
      this.chunks = [];
      this.size = 0;
    }
    this.chunks.push(bytes);
    this.size += bytes.length;
    while (this.chunks.length > 1 && this.size - this.chunks[0].length >= this.max) {
      this.size -= this.chunks.shift().length;
      this.dropped = true;
    }
  }
  /** `[text, truncated]`: the last `max` bytes, decoded (a character cut at the start is left out). */
  text() {
    const all = new Uint8Array(this.size);
    let off = 0;
    for (const c of this.chunks) {
      all.set(c, off);
      off += c.length;
    }
    const truncated = this.dropped || all.length > this.max;
    const tail = all.length > this.max ? all.subarray(all.length - this.max) : all;
    const text = new TextDecoder().decode(tail);
    return [truncated ? text.replace(/^\uFFFD+/, "") : text, truncated];
  }
}

/**
 * Resolves on `event` from emitter `em`, rejects on its "error"; removes both listeners
 * either way, so waiting many times leaks none.
 */
function onceEvent(em, event) {
  return new Promise((ok, fail) => {
    const done = () => { em.off("error", bad); ok(); };
    const bad = (e) => { em.off(event, done); fail(e); };
    em.once(event, done);
    em.once("error", bad);
  });
}

/** Throws artifact_mismatch when the record has neither a SHA-256 digest nor a size to check against. */
function checkArtifactRecord(id, rec) {
  const digest = String(rec?.digest ?? "");
  if (!/^sha256:[0-9a-fA-F]{64}$/.test(digest) && typeof rec?.size_bytes !== "number") {
    throw new PogoroError(0, "artifact_mismatch", `artifact ${id} has no recorded SHA-256 or size to check (not complete?)`, { artifact_id: id });
  }
}

/** Throws artifact_mismatch when `size` or `sha256` (hex) differ from what the artifact record holds. */
function checkArtifact(id, rec, size, sha256) {
  checkArtifactRecord(id, rec);
  const wantSize = rec?.size_bytes;
  const digest = String(rec?.digest ?? "");
  if (typeof wantSize === "number" && wantSize !== size) {
    throw new PogoroError(0, "artifact_mismatch", `artifact ${id}: got ${size} bytes, its record says ${wantSize}`, { artifact_id: id });
  }
  if (digest.startsWith("sha256:") && digest.slice(7).toLowerCase() !== sha256) {
    throw new PogoroError(0, "artifact_mismatch", `artifact ${id}: its SHA-256 is not the one recorded`, { artifact_id: id });
  }
}

/**
 * Throws when the body ended short of the Content-Length the answer gave (the server
 * closed the connection early). An encoded body (gzip, ...) is not checked: fetch
 * decodes it, and the length counts the encoded bytes.
 */
function checkLength(resp, got) {
  const h = resp.headers;
  if (!h?.get || h.get("content-encoding")) return;
  const want = h.get("content-length");
  if (want === null || !/^\d+$/.test(want.trim())) return;
  if (Number(want) !== got) {
    throw new PogoroError(0, "connection", `the answer ended after ${got} of its ${Number(want)} bytes`);
  }
}

/** Retry-After in seconds; null when absent, not a number of seconds, negative or not finite. */
export function parseRetryAfter(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Whether `resp` is a redirect (a 3xx, or the opaque answer browsers give for redirect: "manual"). */
function isRedirect(resp) {
  return resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400 && resp.status !== 304);
}

/** The error for a redirect the SDK will not follow, naming where it pointed (host only). */
function redirectRefused(resp, from, what = "the server") {
  let where = "another address";
  try {
    const loc = resp.headers?.get?.("location");
    if (loc) where = new URL(loc, from).host || where;
  } catch { /* an unreadable Location */ }
  const hint = what === "storage" ? "" : " (check the server URL)";
  return new PogoroError(resp.status || 0, "redirect_refused",
    `${what === "storage" ? "storage" : "the server"} answered with a redirect to ${where}; the SDK never follows redirects${hint}`, { location_host: where });
}

/**
 * A failure that may pass on its own: no answer (a dropped connection or a timeout),
 * an answer that cannot be read (decode), 429, or a 5xx. Waiting for a job keeps going
 * through these; it never cancels the job.
 */
export function isTransient(e) {
  if (!(e instanceof PogoroError)) return false;
  if (e.status === 0) return e.code === "connection" || e.code === "decode";
  return e.status === 429 || e.status >= 500;
}

/** Whether `url` is https, or plain http allowed (loopback, or allowInsecure). */
function checkTransferUrl(url, allowInsecure) {
  let u;
  try { u = new URL(String(url)); } catch { u = null; }
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) {
    throw new PogoroError(0, "storage", "the server gave a storage URL that is not http(s)");
  }
  if (u.protocol === "http:" && !allowInsecure && !isLoopback(u.hostname)) {
    throw new PogoroError(0, "storage", `refusing to move data over plain http to ${u.hostname}; storage URLs must be https`);
  }
}

/**
 * How a job uses GPU mode: undefined (a plain job), "gpu" (a GPU was named), "cpu"
 * (the CUDA fallback) or "auto" (a GPU when one fits, else the fallback).
 * `defaultEnabled` is the client's setting; `gpuEnabled` (per call) wins over it.
 */
export function gpuMode(defaultEnabled, gpuEnabled, emulateGpu, gpu, options = {}) {
  const namedGpu = (gpu != null && gpu !== false) || GPU_CLASSES.includes(options.jobClass || options.class);
  if (emulateGpu) {
    if (namedGpu) throw new RangeError("emulateGpu runs on CPUs; leave out gpu and the GPU jobClass");
    return "cpu";
  }
  const enabled = gpuEnabled == null ? Boolean(defaultEnabled) : Boolean(gpuEnabled);
  if (!enabled) return undefined;
  return namedGpu ? "gpu" : "auto";
}

/**
 * Whether a GPU submit is worth trying: GPU prices are published, the job needs no
 * network (GPU jobs get none) and is not sized. Packages do not count: a setup job
 * installs them.
 */
function gpuPossible(info, options) {
  if (!info.gpu_classes?.length) return false;
  if (options.network != null && options.network !== "none") return false;
  if (options.cpu != null || options.ram_mb != null) return false;
  const r = options.runtime != null && Object.hasOwn(RUNTIMES, options.runtime) ? RUNTIMES[options.runtime] : null;
  return !(r && r.installer && r.packages.length);
}

function whyNoGpu(info) {
  if (!info.gpu_classes?.length) return ": Pogoro publishes no GPU price now";
  return "";
}

/** Throw before submitting a job that would run on CPUs with a library that needs a real GPU. */
function refuseCpu(libs) {
  const need = cudaLibs.needsGpu(libs);
  if (!need.length) return;
  const names = need.map((l) => `${l.title} (${l.found.join(", ")})`).join(", ");
  throw new PogoroError(0, "gpu_required",
    `${names} ${need.length === 1 ? "needs" : "need"} a real NVIDIA GPU, so this job cannot run on CPUs; run it with gpu: true`,
    { libraries: need.map((l) => l.id) });
}

/** An error's message without the "status code: " the constructor puts first. */
function plainMessage(e) {
  const head = `${e.status} ${e.code}: `;
  return e.message.startsWith(head) ? e.message.slice(head.length) : e.message;
}

function gpuRefused(e) {
  if (e.status === 403 && e.code === "identity_required") return true;
  return (e.status === 400 || e.status === 422) && /gpu/i.test(e.message ?? "");
}

/** 4 CPUs and 8 GiB for GPU code on CPUs, within the coordinator's limits, unless the caller sized the job. */
function fallbackSize(options, info) {
  const opts = { ...options };
  if (opts.cpu != null || opts.ram_mb != null) return opts;
  let cpu = FALLBACK_CPU, ram = FALLBACK_RAM_MB;
  const maxCpu = Math.trunc(Number(info.max_cpu) || 0), maxRam = Math.trunc(Number(info.max_ram_mb) || 0);
  if (maxCpu > 0) cpu = Math.min(cpu, maxCpu);
  if (maxRam > 0) {
    const step = Math.trunc(Number(info.ram_step_mb) || 0) || 64;
    ram = Math.min(ram, Math.floor(maxRam / step) * step);
  }
  opts.cpu = cpu;
  opts.ram_mb = ram;
  return opts;
}

/** A fresh random idempotency key (32 hex characters). */
export function newIdempotencyKey() {
  return randomHex(16);
}

/**
 * `key` if it is 1 to 128 characters of A-Z a-z 0-9 _ . : -, else RangeError. Keys
 * starting with `pgr-setup:` are the SDK's own (setup jobs), and refused too, as are keys
 * ending in `:cpu`: the server answers a key with no record of its own with the job stored
 * under its CPU fallback key (`key:cpu`), so `a:cpu` and `a` would share one job.
 */
export function checkIdempotencyKey(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) throw new RangeError("idempotencyKey must be 1 to 128 characters of A-Z a-z 0-9 _ . : -");
  if (key.startsWith(SETUP_KEY_PREFIX)) throw new RangeError(`idempotencyKey may not start with ${SETUP_KEY_PREFIX} (the SDK's keys for setup jobs)`);
  if (key.endsWith(CPU_KEY_SUFFIX)) throw new RangeError(`idempotencyKey may not end with ${CPU_KEY_SUFFIX} (the server's CPU fallback keys)`);
  return key;
}

const byCodePoint = (a, b) => {
  // Code point order (as Python and Rust sort strings), not UTF-16 unit order.
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
};

/**
 * The canonical JSON the Pogoro SDKs hash a setup job body with, and send it as: keys
 * sorted by code point, no whitespace, strings as JSON.stringify writes them, sent as
 * UTF-8. It takes what setup bodies hold: strings, safe integers, booleans, null, arrays
 * and plain objects (keys whose value is undefined are left out). For those it is the
 * same text as Python's `json.dumps(v, sort_keys=True, separators=(",", ":"),
 * ensure_ascii=False)`. Anything else, which the SDKs could write differently (a
 * fraction, -0, an integer past 2^53, a string with an unpaired surrogate, a Date, a Map,
 * a class instance), throws.
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (LONE_SURROGATE.test(value)) throw new RangeError("canonical JSON takes no string with an unpaired surrogate");
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new RangeError(`canonical JSON takes whole numbers up to 2^53 only (got ${Object.is(value, -0) ? "-0" : value})`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("canonical JSON takes plain objects only");
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(byCodePoint);
    return "{" + keys.map((k) => canonicalJson(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new TypeError(`canonical JSON cannot hold a ${typeof value}`);
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The idempotency key of a GPU package setup job: `pgr-setup:` and the SHA-256 (hex) of
 * the canonical JSON of its body (`gpuSetup.setupJob(...)`), then `:2`, `:3` (`attempt`)
 * for the next tries when an earlier one ended without installing the packages. It
 * depends only on the package set and project, so every call, item, retry and process
 * with the same packages replays the same setup job.
 */
export function setupIdempotencyKey(setupBody, attempt = 1) {
  if (!setupBody || typeof setupBody !== "object" || Array.isArray(setupBody)) throw new TypeError("setupIdempotencyKey takes a setup job body");
  const n = Number(attempt);
  return SETUP_KEY_PREFIX + sha256Hex(canonicalJson(setupBody)) + (Number.isInteger(n) && n > 1 ? `:${n}` : "");
}

// A request body that is already JSON text, sent as is.
class JsonText {
  constructor(text) {
    this.text = text;
  }
}

/** A 2xx answer to a job submit that is a job: an object with an id. */
function isJobAnswer(d) {
  return d !== null && typeof d === "object" && !Array.isArray(d) && typeof d.id === "string" && d.id !== "";
}

const isPlainObject = (d) => d !== null && typeof d === "object" && !Array.isArray(d);

/** PogoroError code `invalid_response`: a 2xx answer that is not what the request returns. */
function invalidResponse(status, what, want) {
  return new PogoroError(status, "invalid_response", `${what} answered ${status}, not ${want}`);
}

/** A job read that is a job: an object with a status. */
function isJobRead(d) {
  return d !== null && typeof d === "object" && !Array.isArray(d) && typeof d.status === "string";
}

/** When a cancel after a wait (that ends at `deadline`) is given up: the time left, and at least CANCEL_GRACE_S. */
function cancelUntil(deadline) {
  return Math.max(deadline, performance.now() / 1000 + CANCEL_GRACE_S);
}

/** A definite refusal (a 4xx that is not a timeout or a limit): the server stored nothing, and trying again does not change that. */
function isRefusal(e) {
  return e instanceof PogoroError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429 && !NO_RETRY_CODES.has(e.code);
}

// How long after a new job this client counts on its key's record (see #keyHasRecord):
// the server keeps one for 24 hours, less an hour's margin. And how many keys it keeps.
const KNOWN_KEY_TTL_S = 23 * 3600;
const KNOWN_KEYS_MAX = 4096;

/** Statuses the server queues a job again from: a setup job in one is still alive. */
const REQUEUED_STATUSES = new Set(["lost", "preempted"]);

// The setup jobs a lookup passed over, on its setup_failed error (see #withPackages).
const PASSED_OVER = Symbol("pogoro.passedOverSetups");

/**
 * The setup_failed error after every setup key gave no setup job to wait for: `count` says
 * why for each key (gone: succeeded, packages deleted since; dead: failed, cancelled or no
 * longer known; held: another body holds the key). `skipped` goes with it, not enumerable.
 */
function setupFailed(last, { gone, dead, held }, skipped) {
  const jobs = (k) => (k === 1 ? "1 setup job" : `${k} setup jobs`);
  const why = [];
  if (gone) why.push(`${jobs(gone)} succeeded, but the packages ${gone === 1 ? "it" : "they"} stored are gone`);
  if (dead) why.push(`${jobs(dead)} ended without installing them (failed, cancelled or no longer known; a failed one's output says why)`);
  if (held) why.push(`${held === 1 ? "1 key is" : `${held} keys are`} held by another body`);
  const msg = !last
    ? "the setup job that installs this GPU job's packages could not be submitted: another body holds every setup key; try again later"
    : `no setup job can install this GPU job's packages under any of the ${SETUP_KEY_TRIES} setup keys: ${why.join("; ")} (the last was ${last}). ` +
      "Change the package set to try again now, or try again once the setup keys expire (24 hours)";
  const e = new PogoroError(0, "setup_failed", msg, last ? { job_id: last } : {});
  Object.defineProperty(e, PASSED_OVER, { value: Object.freeze([...skipped]) });
  return e;
}

function isKeyReused(e) {
  return e instanceof IdempotencyKeyReused || (e instanceof PogoroError && e.code === "idempotency_key_reused");
}

/**
 * Deprecated, and no longer used: since 0.4.1 the CPU fallback is sent under the GPU
 * submit's own key (a refused submit stores nothing). Kept for callers that import it.
 * It returns what 0.4.0 used: `key:cpu`, or a SHA-256 of a long key plus ":cpu".
 */
export function fallbackIdempotencyKey(key) {
  if (key.length + 4 <= 128) return key + ":cpu";
  return sha256Hex(key) + ":cpu";
}

const SPLIT_OPTIONS = ["splittable", "min_part_ram_mb", "max_parts"];
const PART_MARKERS = ["pgr_part_index", "pgr_part_count"];
export const SPLIT_CHOICE_GONE =
  "parts, splittable, min_part_ram_mb and max_parts are ignored: Pogoro decides on its own whether a job runs as parts, " +
  "only when no single machine can run it, and only for a program that reads PGR_PART_INDEX or PGR_PART_COUNT";
let splitWarned = false;
function warnSplitChoiceGone() {
  if (splitWarned) return;
  splitWarned = true;
  if (typeof console !== "undefined" && console.warn) console.warn("pogoro: " + SPLIT_CHOICE_GONE);
}

/**
 * Whether the command or a source text names a part variable (the same rule the
 * coordinator and the CLI use).
 */
export function readsParts(command, sources) {
  const texts = [Array.isArray(command) ? command.join(" ") : String(command ?? "")];
  for (const t of Object.values(sources ?? {})) texts.push(String(t));
  return texts.some((t) => PART_MARKERS.some((m) => t.toLowerCase().includes(m)));
}

/**
 * `body` with `splittable` set when the program reads its part and the job is a CPU
 * size (no class) and not a live session. The part size and count are left to
 * Pogoro, which splits only when no single machine can run the job.
 */
export function markParts(body, partAware) {
  if (!partAware || body.class || body.interactive) return { ...body };
  return { ...body, splittable: true };
}

/**
 * Deprecated: the submit fields that ask for a job to run as up to `parts` parts. `run`
 * never sends them, since Pogoro chooses the parts; this stays exported so code that
 * builds its own submit body keeps working.
 */
export function splitFields(parts, ramMb, minPartRamMb) {
  if (!Number.isInteger(parts) || parts < 2) {
    throw new RangeError("parts must be a whole number from 2 (the coordinator's limit is in jobSize().max_parts)");
  }
  const ram = Math.trunc(Number(ramMb) || SPLIT_DEFAULT_RAM_MB);
  const min = minPartRamMb ?? Math.max(SPLIT_MIN_PART_RAM_MB, Math.floor(ram / parts / 64) * 64);
  if (min * 2 > ram) throw new RangeError(`ram_mb ${ram} is too small to split: each part needs at least ${min} MB; raise ram_mb`);
  return { splittable: true, max_parts: parts, min_part_ram_mb: Math.trunc(min) };
}

function keyLimits({ monthlySpendLimitUsd, dailyJobLimit, concurrentJobLimit, expiresAt }) {
  const out = {};
  if (monthlySpendLimitUsd != null) out.monthly_spend_limit_micros = Math.round(monthlySpendLimitUsd * 1e6);
  if (dailyJobLimit != null) out.daily_job_limit = Math.trunc(dailyJobLimit);
  if (concurrentJobLimit != null) out.concurrent_job_limit = Math.trunc(concurrentJobLimit);
  if (expiresAt != null) out.expires_at = expiresAt;
  return out;
}

// -- module-level helpers -------------------------------------------------------
let shared = null;

/** The Client the module-level helpers use, created on first use. */
export function getDefaultClient() {
  shared ??= new Client();
  return shared;
}

/** Use `client` for the module-level helpers (null: find one again on next use). */
export function setDefaultClient(client) {
  shared = client;
}

/** `Client.run` on the default client. */
export function run(command, options) {
  return getDefaultClient().run(command, options);
}

/** `Client.invoke` on the default client: run, wait, return the output. */
export function invoke(command, options) {
  return getDefaultClient().invoke(command, options);
}

/** `Client.runMany` on the default client: run many jobs, `parallel` at a time. */
export function runMany(commands, options) {
  return getDefaultClient().runMany(commands, options);
}

/** `Client.runEach` on the default client: each Result as its job ends. */
export function runEach(commands, options) {
  return getDefaultClient().runEach(commands, options);
}

/** `Client.runFile` on the default client: bundle a local file and run it with Node. */
export function runFile(file, options) {
  return getDefaultClient().runFile(file, options);
}

/** `Client.invokeFile` on the default client: runFile, wait, return the output. */
export function invokeFile(file, options) {
  return getDefaultClient().invokeFile(file, options);
}

// -- JavaScript functions as jobs -------------------------------------------------
/** A remote function failed: `code` is remote_exception, result_missing or result_not_json. */
export class RemoteError extends PogoroError {
  constructor(code, message, details = {}) {
    super(0, code, message, details);
    this.name = "RemoteError";
    this.remoteType = details.type ?? "";
    this.remoteStack = details.stack ?? "";
  }
}

function remoteProgram(source, args, tag) {
  // JSON is valid JavaScript, so the arguments are embedded as a literal. The result is
  // printed on its own line after a per-call tag, and read back from the job's logs.
  return `const T=${JSON.stringify(tag)};const say=(o)=>process.stdout.write("\\n"+T+" "+JSON.stringify(o)+"\\n");
(async()=>{let v;try{const f=(${source});v=await f(...${JSON.stringify(args)});}
catch(e){say({ok:false,error:{type:String(e?.name??"Error"),message:String(e?.message??e).slice(0,4000),stack:String(e?.stack??"").slice(-8000)}});return;}
let out;try{out=JSON.stringify({ok:true,value:v===undefined?null:v});}catch(e){say({ok:false,error:{code:"result_not_json",message:String(e?.message??e)}});return;}
process.stdout.write("\\n"+T+" "+out+"\\n");})();`;
}

function functionSource(fn) {
  if (typeof fn !== "function") throw new TypeError("remote() takes a function");
  const src = Function.prototype.toString.call(fn);
  if (/\{\s*\[native code\]\s*\}\s*$/.test(src)) throw new RangeError("built-in and bound functions cannot run remotely");
  if (/^class\b/.test(src)) throw new RangeError("classes cannot run remotely; pass a function");
  // A method shorthand (`name() {}`) is not an expression on its own.
  if (!/^(async\s+)?(function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(src)) {
    throw new RangeError("pass a function declaration, function expression or arrow function, not a method");
  }
  return src;
}

/**
 * Run a JavaScript function as a job when it is called.
 *
 *   const add = remote((a, b) => a + b);
 *   await add(2, 3);                       // 5, computed on a remote host
 *   const sum = remote(async (xs) => {
 *     const _ = (await import("lodash")).default;
 *     return _.sum(xs);
 *   }, { packages: ["lodash@4"] });
 *
 * The function is shipped as source: it must not use variables from outside its own
 * body (import what it needs inside it). Arguments and the return value must be JSON.
 * Options are `invoke` options (runtime, image, packages, gpu, cpu, timeout, maxCostUsd,
 * client, ...). The default runtime is `node`. Your code and arguments run on
 * third-party hosts: never pass secrets as arguments.
 */
export function remote(fn, options = {}) {
  const source = functionSource(fn);
  const { client, ...opts } = options;
  for (const name of ["parts", "idempotencyKey"]) {
    // Each call is its own job, so neither can apply to a call.
    if (opts[name] != null) throw new RangeError(`${name} does not apply to a remote function; use client.run`);
  }
  const call = async (...args) => {
    let json;
    try {
      json = JSON.stringify(args);
    } catch (e) {
      throw new TypeError(`arguments must be JSON: ${e.message}`);
    }
    if (JSON.stringify(JSON.parse(json)) !== json) throw new TypeError("arguments must be JSON");
    const tag = "__pgr_result_" + randomHex(8) + "__";
    const c = client ?? getDefaultClient();
    const res = await c.invoke(["node", "-e", remoteProgram(source, JSON.parse(json), tag)], {
      runtime: opts.image == null && opts.runtime == null ? "node" : opts.runtime,
      maxOutputBytes: 8 << 20,
      // Auto reads the function's own source.
      ...(opts.resources != null ? { sources: { "function.js": source } } : {}),
      ...opts,
    });
    const line = res.output.split("\n").reverse().find((l) => l.startsWith(tag + " "));
    if (line === undefined) {
      throw new RemoteError("result_missing", `job ${res.job.id} ended ${res.job.status} without a result` +
        (res.job.failure_reason ? `: ${res.job.failure_reason}` : ""), { job_id: res.job.id, status: res.job.status });
    }
    let env;
    try {
      env = JSON.parse(line.slice(tag.length + 1));
    } catch {
      throw new RemoteError("result_missing", "the job wrote an unreadable result", { job_id: res.job.id });
    }
    if (!env?.ok) {
      const err = env?.error ?? {};
      throw new RemoteError(err.code ?? "remote_exception", (err.type ? `${err.type}: ` : "") + (err.message ?? "the remote call failed"),
        { ...err, job_id: res.job.id });
    }
    return env.value;
  };
  call.local = fn;
  return call;
}
