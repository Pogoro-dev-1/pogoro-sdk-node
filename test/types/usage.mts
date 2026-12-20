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
