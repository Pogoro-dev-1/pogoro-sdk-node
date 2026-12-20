// What the SDK needs beyond the web platform (fetch, Web Crypto, TextEncoder). The core
// imports no `node:` module, so it loads in Bun, Deno and edge runtimes (Cloudflare
// Workers, Vercel Edge). Features that need Node's built-ins (the CLI's saved sign-in,
// reading files) reach them here, when they are used: through the Node entry
// (node.js, which hands them over), else process.getBuiltinModule where the runtime has
// it. Where neither is there, those features say so.

const given = Object.create(null);

/** Hand over Node built-ins by name (fs, os, path, module, url); the Node entry calls this. */
export function provide(modules) {
  Object.assign(given, modules);
}

/** A Node built-in (`fs`, `os`, ...), or null when the runtime has none. */
export function builtin(name) {
  if (given[name]) return given[name];
  const get = globalThis.process?.getBuiltinModule;
  if (typeof get !== "function") return null;
  try {
    const m = get.call(globalThis.process, "node:" + name);
    if (m) given[name] = m;
    return m ?? null;
  } catch {
    return null;
  }
}

/** Like `builtin`, but throws a clear error naming the feature when it is missing. */
export function needBuiltin(name, feature) {
  const m = builtin(name);
  if (!m) throw new Error(`${feature} needs Node.js, Bun or Deno (it reads local files); this runtime has no node:${name}`);
  return m;
}

/** The process environment, or {} where there is none (edge runtimes). */
export function processEnv() {
  return globalThis.process?.env ?? {};
}

function webCrypto() {
  const c = globalThis.crypto ?? builtin("crypto")?.webcrypto;
  if (!c?.getRandomValues) throw new Error("this runtime has no Web Crypto (crypto.getRandomValues)");
  return c;
}

/** `n` random bytes as lowercase hex. */
export function randomHex(n) {
  const b = webCrypto().getRandomValues(new Uint8Array(n));
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

/** SHA-256 of bytes, as lowercase hex, with Web Crypto. */
export async function sha256Async(bytes) {
  const d = new Uint8Array(await webCrypto().subtle.digest("SHA-256", bytes));
  let s = "";
  for (const x of d) s += x.toString(16).padStart(2, "0");
  return s;
}

/** SHA-256 of bytes, as standard base64 (the form of S3's x-amz-checksum-sha256), with Web Crypto. */
export async function sha256Base64Async(bytes) {
  const d = new Uint8Array(await webCrypto().subtle.digest("SHA-256", bytes));
  let s = "";
  for (const x of d) s += String.fromCharCode(x);
  return btoa(s);
}

const utf8 = new TextEncoder();

/** Byte length of a string in UTF-8. */
export function utf8Length(s) {
  return utf8.encode(s).length;
}

export { utf8 };
