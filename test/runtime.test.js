// The package in every runtime: CommonJS and ESM entries, the core without Node's
// built-ins (as edge runtimes load it), the generated files, and SHA-256 in plain JS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import * as esm from "../src/index.js";
import { sha256Hex } from "../src/sha256.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(root + "package.json");
let esbuild = null;
try {
  esbuild = await import("esbuild");
} catch { /* the build checks are skipped */ }

test("sha256Hex matches node:crypto", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100000]) {
    const bytes = new Uint8Array(n).map((_, i) => (i * 31 + n) & 255);
    assert.equal(sha256Hex(bytes), createHash("sha256").update(bytes).digest("hex"), String(n));
  }
  assert.equal(sha256Hex("héllo ✓"), createHash("sha256").update("héllo ✓").digest("hex"));
});

test("only the Node entry imports node: modules", () => {
  for (const f of readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js"))) {
    const text = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    const imports = /\bfrom\s*["']node:|\bimport\s*\(\s*["']node:|\brequire\s*\(\s*["']node:/.test(text);
    assert.equal(imports, f === "node.js", f);
    // relay.js runs only on Node (relayed transfer); it reaches node: modules through
    // platform.js when called, and uses Buffer only inside its functions.
    if (f !== "relay.js" && f !== "node.js") assert.equal(/\bBuffer\b|\bprocess\.env\b/.test(text), false, f);
  }
});

test("require and import both work, with the same API", async () => {
  const cjs = require("pogoro");
  const mjs = await import("pogoro");
  assert.equal(cjs.VERSION, esm.VERSION);
  // Loading one module system from the other adds `default` (and in Deno `module.exports`).
  const names = (m) => Object.keys(m).filter((k) => k !== "default" && k !== "module.exports").sort();
  assert.deepEqual(names(cjs), names(mjs));
  assert.deepEqual(names(mjs), names(esm));
  assert.equal(typeof cjs.Client, "function");
  assert.ok(new cjs.Result({ id: "j", status: "succeeded" }, "[1]").json()[0] === 1);
  assert.equal(require("pogoro/runtimes").RUNTIMES.node.image, "node:22-slim");
  assert.equal((await import("pogoro/runtimes")).RUNTIMES.node.image, "node:22-slim");
  // A CommonJS program, as a user would write it.
  const out = spawnSync(process.execPath, ["-e", 'const { Client, newIdempotencyKey } = require("pogoro"); console.log(typeof Client, newIdempotencyKey().length)'],
    { cwd: root, encoding: "utf8" });
  assert.equal(out.stdout, "function 32\n", out.stderr);
});

test("the generated files are up to date", { skip: !esbuild && "esbuild is not installed" }, () => {
  const out = spawnSync(process.execPath, ["scripts/build.mjs", "--check"], { cwd: root, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
});

test("edge runtimes: the core bundles and runs without Node's built-ins", { skip: !esbuild && "esbuild is not installed" }, async () => {
  const built = await esbuild.build({
    stdin: { contents: 'export * from "pogoro";', resolveDir: root },
    bundle: true, write: false, format: "iife", globalName: "pogoro", platform: "neutral",
    conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"], logLevel: "silent",
  });
  const code = built.outputFiles[0].text;
  assert.doesNotMatch(code, /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']node:/);
  // Only web globals: no process, require or Buffer.
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([String(url), init.method]);
    return new Response(JSON.stringify({ kind: "api_key", account: "a" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const ctx = {
    fetch, Response, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, DOMException,
    crypto: webcrypto, setTimeout, clearTimeout, performance, console,
  };
  const p = runInNewContext(code + "\npogoro", ctx);
  assert.equal(ctx.process, undefined);
  const c = new p.Client({ baseUrl: "https://pogoro.example", token: "pgr_u_T", fetch });
  assert.equal((await c.whoami()).kind, "api_key");
  assert.deepEqual(seen, [["https://pogoro.example/v1/whoami", "GET"]]);
  assert.match(p.newIdempotencyKey(), /^[0-9a-f]{32}$/);
  assert.equal(p.fallbackIdempotencyKey("k".repeat(200)), sha256Hex("k".repeat(200)) + ":cpu");
  assert.ok(p.accelEnv().PGR_ACCEL_SHIM.length > 1000);
  assert.ok(p.cudaLibs.table().length > 10);
  assert.deepEqual([...p.part()], [0, 1]); // an array of the other realm
  assert.equal(p.configPath(), "");
  assert.throws(() => new p.Client(), (e) => e.code === "not_signed_in");
  await assert.rejects(c.runFile("x.ts"), /needs Node\.js, Bun or Deno/);
});

const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
test("the types check a typed usage under --strict, for import and require", { skip: !existsSync(tsc) && "typescript is not installed" }, () => {
  const out = spawnSync(process.execPath, [tsc, "-p", "test/types"], { cwd: root, encoding: "utf8" });
  assert.equal(out.status, 0, out.stdout + out.stderr);
});
