// Typed usage of the ESM entry; `npm run test:types` checks it with tsc --strict.
import { Client, invoke, remote, runEach, type Result, type RunError, type RunProgress } from "pogoro";
import { RUNTIMES } from "pogoro/runtimes";

const add = remote((a: number, b: number) => a + b);
const n: number = await add(2, 3);
const local: number = add.local(2, 3);
// @ts-expect-error a string is not a number
await add("2", 3);
// @ts-expect-error two arguments
await add(1);

const fetchRows = remote(async (url: string, opts: { limit: number }) => [{ id: 1, url, limit: opts.limit }]);
const rows = await fetchRows("u", { limit: 2 });
const id: number = rows[0].id;
// @ts-expect-error the promise is unwrapped once: rows is an array, not a promise
rows.then;

interface Score { name: string; score: number }
const r: Result = await invoke("python score.py");
const s = r.json<Score>();
const name: string = s.name;
const unknownByDefault: unknown = r.json();

const c = new Client({ token: "t" });
const progress: RunProgress[] = [];
const ctl = new AbortController();
for await (const each of c.runEach(["echo 1", "echo 2"], { parallel: 2, signal: ctl.signal, onProgress: (p) => progress.push(p) })) {
  const i: number = each.index;
  const out: string = each.output;
  if (i === 1) break;
}
for await (const each of runEach(["x"], { keepGoing: true })) {
  if (each instanceof Error) {
    const e: RunError = each;
    const i: number = e.index;
  } else {
    const out: string = each.output;
  }
}
const all: Result[] = await c.runMany(["a", "b"], { onProgress: ({ done, failed, running, costUsd }) => done + failed + running + costUsd });
const mixed: (Result | RunError)[] = await c.runMany(["a"], { keepGoing: true });
// @ts-expect-error with keepGoing an item may be an error
const notAll: Result[] = await c.runMany(["a"], { keepGoing: true });

const job = await c.runFile("score.ts", { args: ["--fast", 3], gpuEnabled: true, cpu: 2 });
const jobId: string = job.id;
const res: Result = await c.invokeFile("score.ts", { timeout: 60, esbuild: false });
const nodeImage: string = RUNTIMES.node.image;

export { n, local, id, name, unknownByDefault, all, mixed, notAll, jobId, res, nodeImage };

// Uploads and relayed transfer.
const relayed = await c.run("python fit.py", {
  uploads: [{ path: "/work/data.csv", file: "data.csv" }, { path: "/work/cfg.json", data: "{}" }],
  transport: "auto", inputsMode: "durable", onTransferNote: (note: string) => console.error(note),
});
const sent = await relayed.transfer;
const how: "relay" | "store" | "done" | "none" | undefined = sent?.path;
// @ts-expect-error an upload needs file or data
await c.run("true", { uploads: [{ path: "/work/x" }] });
// @ts-expect-error transport is store, relay or auto
await c.run("true", { transport: "quic" });

// 0.4.1: client fields, options and helpers.
import { autoPlan, canonicalJson, describeAuto, isTransient, parseRetryAfter, setupIdempotencyKey, SETUP_KEY_PREFIX } from "pogoro";
const c2 = new Client({ token: "t", transferTimeout: 120, dangerouslyAllowBrowser: false });
const secs: number = c2.timeout + c2.maxRetries + c2.retryBase + c2.retryMax + c2.transferTimeout;
const insecure: boolean = c2.allowInsecure;
const f2: typeof globalThis.fetch = c2.fetch;
const sk: string = setupIdempotencyKey({ image: "python:3.12", project_id: "p1" }, 2);
const cj: string = canonicalJson({ b: 1, a: [true, null] });
const pre: "pgr-setup:" = SETUP_KEY_PREFIX;
await c2.run("true", { signal: new AbortController().signal });
// @ts-expect-error the setup key comes from the setup job's body, not a caller's key
setupIdempotencyKey("k");
for await (const chunk of c2.logs("j1", { signal: new AbortController().signal })) chunk.text;
const ra: number | null = parseRetryAfter("3");
const tr: boolean = isTransient(new Error("x"));
const info = await c2.jobSize();
const plan2 = autoPlan(info, "python a.py", { gpuMode: "auto" }, (cmd, o) => c2.prepare(cmd, o));
const line: string = describeAuto(plan2, (m) => `$${m / 1e6}`);
// @ts-expect-error gpuMode is gpu, cpu or auto
autoPlan(info, "x", { gpuMode: "tpu" }, (cmd, o) => c2.prepare(cmd, o));
const arts = await c2.listArtifacts();
const dg: string = arts[0].digest;
const saved: { path: string; size: number; sha256: string } = await c2.saveArtifact("a1", "/tmp/x", { verify: true });
const bytes2: Uint8Array = await c2.downloadArtifact("a1", { verify: true });
