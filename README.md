# pogoro (Node)

The Node SDK for Pogoro. Run a command or a JavaScript function on a remote CPU
or GPU with one call: no image to pick, no container to build, no polling loop
to write. Zero dependencies, TypeScript types included, `import` and `require`
both work. Node 18 or newer, Bun, Deno and edge runtimes.

```sh
npm install pogoro
```

## Where it runs

```js
import { Client } from "pogoro";          // ESM
const { Client } = require("pogoro");     // CommonJS
```

| Runtime | `import` | `require` | Reads local files |
| --- | --- | --- | --- |
| Node.js 18 or newer | yes | yes | yes |
| Bun | yes | yes | yes |
| Deno (`npm:pogoro`) | yes | yes | yes |
| Cloudflare Workers, Vercel Edge | yes | | no |

The core uses only `fetch`, Web Crypto and `AbortSignal`, so it loads anywhere
they exist. Reading local files needs Node, Bun or Deno: the CLI's saved sign-in,
`runFile`, `uploads`, and `cudaLibs.detect` with paths. Relayed transfer
(`transport: "relay"`) needs Node's `tls` and `crypto`: tested on Node and Bun. In an edge runtime pass the key
yourself (`new Client({ token: env.PGR_API_KEY })`); `runFile` there throws a
clear error. The CommonJS and ESM builds are separate copies, so load the
package one way in a program if you compare errors with `instanceof`.

### Browsers

Do not use the SDK in a web page. An API key in a page can be read by anyone
who opens it, so call Pogoro from your server instead. In a page (`window` and
`document` both exist), `new Client()` throws `browser_refused`. To allow it,
pass `dangerouslyAllowBrowser: true`, and only when the key is the user's own,
such as a local tool they run themselves. Web workers, service workers and
edge runtimes are not affected.

## Sign in

Create an API key on your account page (`https://pogoro.net/account`) and set it:

```sh
export PGR_API_KEY=<your API key>
```

`new Client()` with no arguments then works. It looks, in order, at:

- **Server:** the `baseUrl` you pass, `PGR_SERVER`, the server of your CLI
  sign-in, then `https://pogoro.net`.
- **Key:** the `token` you pass, `PGR_API_KEY`, `PGR_TOKEN`, then the key the
  CLI saved at sign-in, but only for the server that sign-in belongs to.

Plain
`http://` is refused except to this machine, because the key goes with every
request (`allowInsecure: true` for a test server). The key is kept out of
`console.log` and `JSON.stringify` of the client. `await c.whoami()` checks it.

## Run a command

```js
import { invoke } from "pogoro";

const r = await invoke("node -e 'console.log(6 * 7)'");
console.log(r.output);    // "42\n"
console.log(r.exitCode);  // 0
console.log(r.costUsd);   // what the run cost, in US dollars
r.raiseForStatus();       // throws JobFailed unless it succeeded
```

`r.json()` parses the output as JSON: the whole output, else its last line that
is not empty, so a program can log first and print its answer last. It throws
`JobFailed` unless the job succeeded. In TypeScript, `r.json<Score>()` types the
answer (it is not checked at run time).

`invoke` submits the job, streams its logs, waits and returns a `Result`.
`run` submits and returns the job at once. A string runs with `sh -c`; an
array runs as it is. Other options are the job's settings (`cpu`, `ram_mb`,
`env`, `timeout_s`, `secrets`, `jobClass`, ...).

```js
import { Client } from "pogoro";

const c = new Client();
const job = await c.run(["python", "train.py"], { runtime: "pytorch", env: { EPOCHS: "3" } });
for await (const chunk of c.logs(job.id)) process.stdout.write(chunk.text);
console.log((await c.wait(job.id)).status);
```

## Runtimes

Pick a runtime instead of an image. Every runtime is a pinned public image.

| runtime       | image                                            | notes |
|---------------|--------------------------------------------------|-------|
| `node`        | `node:22-slim`                                   | the default |
| `python`      | `python:3.13-slim`                               | |
| `python-3.12` | `python:3.12-slim`                               | |
| `python-3.13` | `python:3.13-slim`                               | |
| `datascience` | `python:3.13-slim`                               | installs NumPy, pandas, SciPy, scikit-learn, Matplotlib at start |
| `ubuntu`      | `ubuntu:24.04`                                   | |
| `cuda`        | `nvidia/cuda:12.6.3-runtime-ubuntu24.04`         | GPU (`gpu.s`) |
| `pytorch`     | `pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime` | GPU (`gpu.s`); torch and NumPy included |
| `pytorch-cpu` | `pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime` | the same image on CPUs; used when GPU code runs on CPUs |

```js
await invoke("nvidia-smi", { gpu: true });                          // cuda runtime, gpu.s
await invoke("python train.py", { runtime: "pytorch", gpu: "m" });  // gpu.m
await invoke("node app.js", { packages: ["lodash@4"] });
await invoke("python fit.py", { runtime: "python", packages: ["numpy"] });
await invoke("my-tool --x", { image: "ghcr.io/me/tool:1.2" });      // your own image
```

- **Packages** are installed from npm (or PyPI) when the job starts, under `/`
  so every script finds them. The job then gets network access to that
  registry only, plus any `egress_allow` hosts you list. Each entry is one
  package with an optional version; anything starting with `-` is refused.
  With your own image, pass `installer: "npm"` or `"pip"`.
- **GPU jobs** run with no network at all, so `run` installs their (pip)
  packages first, in a short setup job on CPUs that the GPU job waits for
  (`job.setupJob`); the next GPU job with the same packages and image skips
  it. Use the `pytorch` runtime (it has torch and NumPy) or your own image with
  Python; the `cuda` runtime has no Python and takes no packages. Packages for
  a GPU job may take up to 512 MiB packed; past that, build an image with them.
- `gpu: true` means `gpu.s`; `"m"` and `"l"` ask for bigger GPUs. A GPU job
  takes its size from its class, so `cpu` and `ram_mb` are refused with it.
  The SDK builds GPU job bodies for the classes in `GPU_CLASSES` (`gpu.s`,
  `gpu.m`, `gpu.l`). The coordinator's classes can grow, and every GPU class
  starts with `gpu.`: `isGpuClass(job.class)` tells whether a job you read is
  a GPU job.
- The coordinator checks every image for known critical vulnerabilities and
  refuses one that fails; the error says why.

`c.prepare(...)` shows what `run` would send without sending it.

## Run a JavaScript function remotely

```js
import { remote } from "pogoro";

const add = remote((a, b) => a + b);
console.log(await add(2, 3));     // 5, computed on a remote host
console.log(add.local(2, 3));     // 5, here

const sum = remote(async (xs) => {
  const _ = (await import("lodash")).default;
  return _.sum(xs);
}, { packages: ["lodash@4"], cpu: 2 });
```

- The function is shipped as its source text, so it cannot use variables from
  outside its own body: import what it needs inside it. Methods, classes and
  built-in or bound functions are refused.
- Arguments and the return value must be JSON (`undefined` comes back as
  `null`). A thrown error comes back as a `RemoteError` with code
  `remote_exception`; a value that is not JSON gives `result_not_json`; a job
  that ends without a result gives `result_missing`.
- The result travels in the job's log, so keep it small; use artifacts for
  large data.
- The function's source and its JSON arguments travel in the job's command
  line, as one argument, and a job's command has a size limit. Pass large
  inputs as `uploads` or artifacts, and send only their paths or ids as
  arguments.
- Options are the `invoke` options, plus `client`.
- In TypeScript the remote function keeps the function's types:
  `remote((a: number, b: number) => a + b)` is
  `(a: number, b: number) => Promise<number>`.

## Run a local file

```js
import { invokeFile } from "pogoro";

const r = await invokeFile("score.ts", { args: ["--fast"], cpu: 4, packages: ["lodash@4"] });
console.log(r.output);
```

`runFile` (returns the job) and `invokeFile` (waits, returns the Result) run a
`.js`, `.mjs`, `.cjs`, `.ts`, `.mts` or `.cts` file with Node on Linux:

- The file and the local files it imports are bundled into one file with
  [esbuild](https://esbuild.github.io), which also strips TypeScript. esbuild is
  an optional peer dependency: `npm install --save-dev esbuild`. It is found
  as this package resolves it, never from the current directory; to use
  another copy, pass the module as the `esbuild` option.
- Packages it imports are not bundled: list them in `packages` and the job
  installs them.
- Without esbuild, a file that imports no other local file still runs, and
  TypeScript is stripped by the runtime where it can (Node 22.13 or newer, Deno,
  Bun). A file with local imports then throws `PogoroError` code
  `bundler_missing`.
- The bundle is uploaded once, as an artifact named by its content, and the job
  gets it as an input; it may be at most 256 MiB. The input carries its `size`
  and `sha256`, so where Pogoro checks inputs the host runs the job only on
  exactly those bytes (otherwise it fails `input_digest_mismatch`, unbilled).
- `args` follow the file on the command line. Other options are `run`'s
  (`gpuEnabled`, `cpu`, `env`, ...); the runtime is `node` unless you name one.
  `esbuild` passes the module yourself, or `false` to send the file as it is.

**Your code and arguments run on third-party hosts.** Do not pass credentials as
arguments; store them as project secrets.

## Files for the job

```js
const job = await c.run("python fit.py /work/data.csv", {
  uploads: [{ path: "/work/data.csv", file: "./data.csv" }, { path: "/work/cfg.json", data: JSON.stringify(cfg) }],
});
```

`uploads` are local files (`file`) or bytes (`data`), each at the `path` the job
reads it from (under `/work`). They also work with `submit`, `invoke`,
`runMany` and `runFile`. Each is uploaded once, as an artifact named like
`pgr run --upload` names it (`upload-<name>-<16 hex of its SHA-256>`), and the
job gets it as an input with its `size` and `sha256`, so where Pogoro checks
inputs the host runs the job only on exactly those bytes. A file already in the
store is not uploaded again. Files are read into memory for the upload.

### Relayed transfer

```js
const job = await c.run("python fit.py", { uploads, transport: "auto" });
const sent = await job.transfer; // { path: "relay", relay: "use1.relay.pogoro.net", bytes: ... }
```

With `transport: "relay"` the files are not uploaded first: after the submit
they stream straight to whichever host takes the job, through a Pogoro relay,
like `pgr run --transfer relay`. Only while the server has relayed transfer on;
`"auto"` uses it when it can and the store otherwise,
`"relay"` throws `PogoroError` code `relay_unavailable` instead. The default
stays `"store"`.

- **Privacy.** The SDK dials only relays named on the coordinator's signed relay
  list (an ed25519 signature checked here, with the key from
  `PGR_RELAY_TICKET_PUBLIC_KEYS` or `relayPublicKeys` when set, else the one
  the server names), by name, never an IP address, and checks each relay's TLS
  key against the SHA-256 pin on that list. You never learn the host's address
  and the host never learns yours.
- **Encryption.** Inside the relay, the SDK and the host run a Noise
  `KK_25519_AESGCM_SHA256` handshake: your side with an X25519 key made for this
  job only (sent with the submit as `relay_client_key`, so no host can link two
  of your jobs), the host's side with the key the coordinator pins. Relays see
  ciphertext, sizes and timing only.
- **The send.** Files go in 4 MiB chunks with offsets; a dropped link resumes
  where the host's acknowledgements stopped. The host checks every file's size
  and SHA-256 against the manifest the coordinator holds. Relays are ranked by
  TCP round trip; each is tried twice, every relay three times round. Each
  fallback is reported to the coordinator (metrics only).
- **`inputsMode`.** `"durable"` (default) also uploads a store copy, created
  before the submit and filled while the relay sends, which the host takes if
  no relay can carry the files. `"direct"` sends them only through the relay:
  the job then fails `inputs_unavailable` if they stop arriving.
- **When `"auto"` falls back to the store:** the server answers 404 (off),
  the list does not verify or has expired, no relay answers, a path cannot go
  in a manifest, or the job also names stored `inputs` (a relayed job takes
  all its inputs through the relay; this includes a GPU job's packages).
- **`job.transfer`** (not enumerable) resolves when the send is over and never
  rejects: `path` is `relay`, `store` (the host takes the durable copy), `done`
  (the job took no more inputs) or `none` with `error` (`input_digest_mismatch`
  when a file changed after it was hashed, `inputs_unavailable` for a direct
  send no relay could carry, `relay_timeout` after 6 hours in all). A relay
  stream where nothing moves for 60 s is dropped and the next relay tried. `invoke` waits for it and puts it on
  `result.transfer`. A Node process stays up until the send ends.
  `onTransferNote` gets notes along the way.
- QUIC is not used: every relay also takes TLS 1.3 on TCP. Job outputs
  still come back through the store.
- **What to trust.** The relay list's signature adds trust only when you pin
  the key (`PGR_RELAY_TICKET_PUBLIC_KEYS` or `relayPublicKeys`). Without it, the
  SDK checks the list against the key the same server names, which guards
  against a bad relay but not against the server. The host's key (`peer_key`)
  also comes from the coordinator. So end-to-end encryption protects your files
  from relays, not from the coordinator. See
  [SECURITY.md](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/SECURITY.md).

## Auto size

Let Pogoro pick the runtime, CPUs, memory and, for CUDA code, a GPU from the job
itself. The pick and its price are shown before anything is sent:

```js
import { readFileSync } from "node:fs";
import { invoke } from "pogoro";
const r = await invoke("python train.py", {
  resources: "auto",
  sources: { "train.py": readFileSync("train.py", "utf8") },
});
```

- Auto reads the command, `packages`, `sources` (`{ path: text }`, only scanned, never
  uploaded) and `dataBytes` (input the job reads, to size memory). The only request is
  the public price list.
- It fills only what you left unset: `runtime`, `image`, `gpu`, `jobClass`, `cpu` or
  `ram_mb` you pass are kept. A `cpu` or `ram_mb` you pass keeps the job on CPUs.
- Rules: 1 CPU and 2 GiB by default; NumPy, pandas, scikit-learn and similar get 2 CPUs
  and 4 GiB; PyTorch, TensorFlow or JAX on the CPU get 4 CPUs and 8 GiB (PyTorch uses
  the `pytorch` image); parallel code (`worker_threads`, multiprocessing, `make -j`) gets
  at least 4 CPUs; memory is at least twice `dataBytes` plus 1 GiB. All capped at the
  coordinator's limits.
- A GPU is picked only when the code uses CUDA, the coordinator publishes GPU prices, and
  the job installs nothing (GPU jobs have no network). Otherwise it stays on CPUs and
  `plan.problems` says why.
- **The price comes first.** `onEstimate(plan)` gets the pick with `plan.estimate`
  (`maxMicros` for the whole time limit, `hourlyMicros`) before the job is sent; by
  default `plan.describe()` is printed with `console.error`. Return `false` to send
  nothing (`PogoroError` code `estimate_declined`). The estimate is the base price; the
  submitted job's `estimated_cost_micros` is the coordinator's maximum.
- `await client.plan(command, options)` returns the same plan without sending;
  `plan.submit.body` is exactly what would be sent. `remote(fn, { resources: "auto" })`
  reads the function's own source.

## GPU code anywhere

Turn on GPU mode and code written for an NVIDIA GPU runs on Pogoro whether or
not a GPU is free.

```js
const c = new Client({ gpuEnabled: true });            // every job from this client
// or: export PGR_GPU_ENABLED=1                        // every client in this process

await invoke("python train.py", { gpuEnabled: true }); // one job
```

| Setting | What the job gets |
| --- | --- |
| `gpuEnabled: true` | A GPU when Pogoro can give one; otherwise CPUs, with the GPU code still working. `job.fallback` says why it went to CPUs. |
| `emulateGpu: true` | Always CPUs, with the GPU code working. For tests and CI. |
| `gpu: true` (or `"m"`, `"l"`) | A real GPU only; refused when there is none. |
| none of these (default) | A plain CPU job, as before. |

`c.gpuEnabled` shows the client's setting; `gpuEnabled: false` on a call turns
it off for that call.

- On CPUs, `.cuda()`, `.to("cuda")`, `device="cuda"`, GPU checkpoints, CUDA
  autocast and `torch.cuda` calls all work. The job uses the `pytorch-cpu`
  runtime unless you name one, and gets 4 CPUs and 8 GiB unless you size it.
  Unlike a GPU job, it can install `packages`. On a GPU it uses `pytorch`.
- A GPU is tried only when Pogoro publishes GPU prices and you did not size
  the job (`cpu`, `ram_mb`). A refused GPU submit started nothing, so nothing
  runs twice. With
  `resources: "auto"`, CUDA code that gets no GPU goes to CPUs the same way
  (reason `cuda_fallback`).
- On CPUs with AMX or AVX512-BF16, CUDA float16 autocast becomes bfloat16;
  elsewhere it runs at full precision. Math libraries use exactly the job's
  CPUs, so a job neither wastes nor oversubscribes them.
- Other CUDA libraries work on CPUs too where they can; see the next section.
  A CPU is slower than a GPU: split long work with `runMany` (below).

The CPU side is a Python file from pogoro-sdk-python (`pogoro/accel.py`). It
reaches the job in its environment and is loaded by every Python the job
starts. It only touches Python programs.

## Libraries that need CUDA

`run` looks at the command, `packages` and `sources` (`{ path: source }`, the
files your job runs; only scanned, never uploaded) for libraries built for
NVIDIA GPUs, and makes the job fit them:

- **On a GPU** (`gpu: true`, or `gpuEnabled: true` when a GPU is free), the
  CUDA 12 build of each library is installed for you: `packages: ["cupy"]`
  installs `cupy-cuda12x`, `onnxruntime` becomes `onnxruntime-gpu`, `jax`
  becomes `jax[cuda12]`, and a library your code imports but the runtime lacks
  (CuPy, DALI, xFormers, ...) is added. With your own image, only the
  `packages` you list are installed.
- **On CPUs** (`emulateGpu: true`, or `gpuEnabled: true` with no GPU), these
  run without a GPU:

  | Library | On CPUs |
  | --- | --- |
  | PyTorch | the CPU (see above) |
  | CuPy, `cupyx.scipy` | NumPy and SciPy (custom kernels need a GPU) |
  | Numba `@cuda.jit` | Numba's CUDA simulator |
  | Triton kernels | Triton's interpreter |
  | ONNX Runtime | the CPU provider |
  | NVIDIA DALI | its CPU operators; the GPU video reader becomes a CPU reader (needs `av` or `opencv-python-headless`) |
  | xFormers, FlashAttention | PyTorch's `scaled_dot_product_attention` |
  | TensorFlow, JAX, bitsandbytes, spconv, Warp, MMCV ops | the CPU |
  | Faiss GPU indexes | CPU indexes |
  | `nvidia-smi`, NVML (`pynvml`) | describe the emulated device |

- **Needs a real GPU:** PyCUDA, CUDA Python, TensorRT and Torch-TensorRT,
  vLLM, DeepSpeed, Apex, Transformer Engine, Mamba kernels, Unsloth, RAPIDS
  (cuDF, cuML, cuGraph, cuCIM), tiny-cuda-nn, OpenCV's CUDA module, and your
  own CUDA code (`.cu` files, `CUDAExtension`, `nvcc`). A job that would run
  them on CPUs is refused before it is sent (`PogoroError` with code
  `gpu_required`), and with `gpuEnabled: true` a refused GPU throws the same
  error instead of falling back. Run such a job with `gpu: true`.

**GPU setup jobs.** A GPU job has no network, so its packages are installed
by a setup job it waits for (`job.setupJob`), and saved as two artifacts in
your project that later GPU jobs with the same packages reuse.

- The SDK never cancels setup jobs. A setup job's key comes from its package
  set (`pgr-setup:<sha256>`), so all calls with the same packages share one
  setup job within the idempotency window, and its output (the package cache)
  is reused. A GPU submit that is refused after its setup job was sent leaves
  that setup job running; it may bill for up to about an hour of 2-CPU time.
- The key is `pgr-setup:` and the SHA-256 of the setup job's body as canonical
  JSON (sorted keys, no whitespace, UTF-8), which is also the exact body sent
  (`setupIdempotencyKey`, `canonicalJson`, which takes what setup bodies hold:
  strings, whole numbers up to 2^53, booleans, null, arrays and plain
  objects, and throws on anything else). Your own keys may not start with
  `pgr-setup:`.
- A setup job that answers as a replay is checked first. Queued, running,
  lost or preempted (the server queues those two again) or succeeded (with its
  packages still stored) is used. If it failed, was cancelled or is gone, the next key is
  tried (`:2`, then `:3`); after that the call throws `PogoroError` with code
  `setup_failed`, naming the last setup job (`details.job_id`); its message
  says how many setup jobs ended without installing the packages and how many
  succeeded but lost them since. Those keys stay used until they expire (24
  hours): change the package set to try again sooner. A status read
  that keeps failing is thrown, not guessed. A `/get` answer with no URL for a
  package artifact is retried like a failed read, then thrown (code `decode`).
- A retry with your own `idempotencyKey` replays the first job, however the
  packages stood each time. The SDK sends the body as it is now; if the key
  answers `IdempotencyKeyReused`, it tries, in order, the bodies an earlier
  call may have sent, none of which can start a second job under the key:
  - in auto mode, the CPU fallback body (the first call ran on CPUs);
  - when this body waits for a setup job, the same body without it (the
    packages were stored when the first call ran), then the body that waits
    for each setup job the lookup passed over (the first call waited for it):
    one that failed or was cancelled, or one that succeeded but whose packages
    are gone since;
  - when it does not, the body that waits for the setup job of these packages
    (the first call ran before they were stored, one that has since succeeded
    included), then the body that waits for each setup job of theirs that
    failed or was cancelled before it. The API has no lookup by key, so finding that setup job means
    submitting it: if none was stored under its key, the submit starts one and
    leaves it running. That is at most one setup job per package set in the
    idempotency window, since the key then names it.
- When every setup key was passed over (`setup_failed`), nothing is sent for
  the job, as in 0.4.1, unless the call has your own `idempotencyKey` and this
  client stored a job under it (a new job, not a replay, less than 23 hours
  before the first resend, by the wall clock and by the monotonic clock), so
  the key surely has a record. Then the client resends to that key
  the bodies the first call may have sent (the CPU fallback body in auto mode,
  the body without a setup job, then one per passed-over setup job), each of
  which only replays or is refused as reused, before it throws `setup_failed`.
  A key this client does not know of is never sent a body here: one with no
  record would make a job that cannot get its packages.
- If none of them replays the job, the first `IdempotencyKeyReused` (or
  `setup_failed`) is thrown and the first job stands. A first job that waited
  for a setup job that failed or was cancelled can never run (the server
  cancels it); the retry returns it, and you submit it again under a new key.
  A GPU job with packages that 0.4.0 stored also ends this way (see the
  CHANGELOG).
- Whether the packages are stored is decided only on a clear answer: not
  listed, a 404 for the artifact's URL, or a 404 (or S3's `NoSuchKey`) from
  storage. A failure that may pass (a 5xx, a 429, no answer) is retried like
  a read and then thrown, rather than read as "not stored". A setup job that
  succeeded is reused only while its packages are still stored; once they are
  gone, the next key gets a new one.
- Reuse goes by artifact name: anyone who can write artifacts in your project
  can change what later GPU jobs unpack. See
  [SECURITY.md](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/SECURITY.md).

`cudaLibs.detect(command, files, packages)` shows what was found (`files` is
`{ path: source }` or paths to read), and `cudaLibs.table()` lists every
library.

## Parallel jobs

```js
const results = await c.runMany(Array.from({ length: 20 }, (_, i) => `python score.py --part ${i}`),
  { parallel: 10, maxCostUsd: 5 });
```

- `parallel`: how many jobs run at the same time (default 4).
- `maxCostUsd`: the most all of them may cost together. Past it nothing more
  starts, the running jobs are cancelled and it throws `BudgetExceeded`.
- `keepGoing: true`: an error takes that item's place in the results instead
  of stopping the rest. Without it, an error starts no more jobs and is thrown
  once the running ones have ended (they are not cancelled).
- `onDone(index, result)`: called as each job ends.
- `onProgress({ total, done, failed, running, costUsd })`: called each time a
  job starts or ends. `done` counts the items that ended, failed ones included;
  `costUsd` is what the ended jobs cost together.
- `signal`: aborting it cancels the jobs that started, starts no more, and
  throws its reason.
- `timeout`: seconds per job (default an hour).

Results come back in the order given, each with `index`, its place in the list.
Each item is a command, or an object with `command` and settings for that item
only. If the API key is at its limit of jobs at once, `runMany` waits for one to
finish instead of failing. The module-level `runMany(...)` uses the default client.

`runEach` takes the same options and gives each Result as its job ends, in the
order they finish:

```js
for await (const r of c.runEach(commands, { parallel: 8 })) {
  console.log(r.index, r.ok, r.output);
  if (r.output.includes("found")) break;  // cancels the jobs still running
}
```

Leaving the loop early (`break`, `return` or a throw) cancels the jobs still
running and starts no more. An error starts no more jobs and ends the loop once
the running jobs have ended and given their results; with `keepGoing: true` it
is given in its item's place instead, with `index`.

## Split jobs

Pogoro can run one job as several parts on separate machines at once. You do
not choose this: Pogoro decides, and only as a last resort, because a split
costs more (every part fetches the environment and the inputs again, and one
lost part restarts them all). A job runs whole on one machine whenever one can
take it, and is split only when no machine could hold it whole, or when the
one that could has not freed up after a while.

Only a CPU job (no `jobClass`, no GPU) whose program reads its part can be
split. `run` notices that by itself when the command or `sources` name
`PGR_PART_INDEX` or `PGR_PART_COUNT`, and Pogoro picks the number and size of
the parts:

```js
const job = await c.run("python score.py", {
  cpu: 32, ram_mb: 131072,
  sources: { "score.py": await readFile("score.py", "utf8") },  // it calls part()
});
```

The old `parts`, `min_part_ram_mb`, `max_parts` and `splittable` options are
ignored, with a one-time warning.

Every part runs the same command with the same inputs and cannot reach the
other parts, so each one picks its own share of the work:

```js
import { part, myShare } from "pogoro";

const [index, count] = part();                  // [0, 1] when not split
for (const path of myShare(allFiles.sort())) {  // this part's consecutive slice
  // ...
}
```

`part()` reads `PGR_PART_INDEX` (from 0) and `PGR_PART_COUNT`; a job that does
not install this package can read them itself, with defaults 0 and 1.

- **Outputs.** Each part's output files are saved separately, as
  `part-<index>/<name>` for an output named `<name>`, so parts never overwrite
  each other. Join them yourself after the job (in index order, if order matters).
- **Logs.** `c.logs(job.id)` gives every part's lines merged, each prefixed
  `[part N] `; `c.logs(job.id, { part: N })` gives one part's.
- **Status.** The job succeeds when every part succeeds. If one part fails, the
  job fails and the other parts are stopped. If a part's machine is lost, the
  whole job is queued again and every part starts over. `job.parts` lists each
  part's status, size and exit code once the job is planned.
- **Cost.** The job costs what its parts cost together.

## Retry-safe submits

Every submit carries an idempotency key (the `Idempotency-Key` header, a random
32-character key per submit), and the client sends the same key on each retry
of that submit. So a submit whose answer was lost (a dropped connection, a
500, 502, 503 or 504) is retried safely: Pogoro answers a repeated key with the
job it already made instead of starting a second one.

Pass your own key to dedupe across your own retries, such as a web app that may
handle the same queue message twice:

```js
const job = await c.run("python render.py", { idempotencyKey: message.id });  // 1-128 of A-Z a-z 0-9 _ . : -
job.replayed;  // true when this key had already made this job
```

- Keys are kept for 24 hours, per account. The same key with a different job
  throws `IdempotencyKeyReused` and submits nothing.
- A refused submit (a 4xx) is not kept, so its key can be used again.
- When a GPU submit is refused and the job goes to CPUs, the CPU job is sent
  with the same key: a refused submit is not kept. If the key already ran on
  CPUs, the retry replays that job.
- In `runMany`, give each item its own key in its object. Every item's key is
  checked before any is submitted.
- A key may not start with `pgr-setup:` (the SDK's setup jobs) or end with
  `:cpu`: the server answers a key it has no record of with the job stored
  under `key:cpu` (its CPU fallback key), so `a` would get `a:cpu`'s job. Both
  throw `RangeError`.
- `c.submit(body, { idempotencyKey })` sends a body from `prepare` or `plan`
  the same way.
- A coordinator that does not support keys ignores them; there a retried
  submit after a lost answer can start a second job.

## API keys and their limits

Keys made on the account page can carry a monthly spend limit, a daily job
limit, a limit of jobs at once and an end date. A job refused by one of them
throws `KeyLimitExceeded` (`.limit` names which); the client never retries it.
`await c.keyUsage()` shows the key's limits and what it has used. With a
person's sign-in or an admin key, `listKeys`, `createKey`, `updateKey` (0
removes a limit) and `deleteKey` manage keys from code. `createKey` gives the
key `DEFAULT_KEY_SCOPES` (jobs, artifacts, secrets) unless you name others in
`scopes`, and its answer holds the secret once, in `token`.

```js
const { token } = await c.createKey("ci", { monthlySpendLimitUsd: 20, concurrentJobLimit: 4 });
await c.updateKey(id, { dailyJobLimit: 0 });  // no daily limit
```

## Costs

`r.costMicros` and `r.costUsd` (USD micros: 1,000,000 is $1). `costMicros(job)`
reads the same from any job: the coordinator's running cost, which stops when the
job ends (a job that never ran cost nothing). It is the figure `pgr run` and the
desktop app show; the bill can differ from it by at most one 30-second tick, and
the account's billing (`client.billing()`) is the record. `formatUsd(micros)` prints it.

```js
await invoke("node long.js", { maxCostUsd: 0.5 });  // cancels the job past 50 cents
console.log((await c.spend({ limit: 20 })).total_usd);  // the newest 20 jobs
console.log(await c.billing());  // plan, balance, this month (a signed-in person only)
```

`maxCostUsd` is checked each time the job is read, so a fast-growing job can
pass it by one read's worth before it is cancelled; it throws `BudgetExceeded`.

## Timeouts, cancels and failures

- `invoke` (and `follow` and `runMany`) cancels the job only when the wait
  times out (`WaitTimeout`), when its `signal` aborts, or when it passes
  `maxCostUsd`. `cancelOnExit: false` on `follow` leaves the job running in the
  first two cases. Cancelling a job that already finished is not an error. A
  cancel that gets no answer or a 5xx is sent again.
- A wait ends near its `timeout`: each read gets at most the time left (the
  first read is always made, and given at least a second), and the cancel
  after a timeout gets the time left or 2 seconds, whichever is longer. `invoke` checks its `signal` before each submit, so an early abort
  submits nothing. A call aborted while its setup lookup is under way leaves at
  once, but the lookup goes on and may still submit the setup job (left to
  run), even when that call is the only one that needed it. The lookup is
  shared by the calls that need the same packages.
- A failed status read never cancels a job. A dropped connection, a timeout, an
  answer that cannot be read, a 429 or a 5xx is retried at the next poll, with
  backoff, until the wait's `timeout`. Any other failed read (401, 403, 404) is
  thrown, and the job is left as it is. Aborting `signal` ends a wait at once,
  even mid-read.
- In `runMany`, one item's outage stops nothing. An error that stops the batch
  (without `keepGoing`) stops new submits, and is thrown once the jobs already
  running have ended. Those jobs are not cancelled: each runs to its end under
  its own `timeout` and `maxCostUsd`, and the total `maxCostUsd` still applies.
  So is a job whose submit answered after the stop. Only `signal` and the total
  `maxCostUsd` cancel running jobs early, and then they are what is thrown, even
  after an item's error stopped the batch. A job whose submit answered after a
  stop as a replay of an earlier call's job (the item's own `idempotencyKey`)
  is never cancelled by the batch: not by the stop, its `timeout` or `signal`.
- A failed job is returned, not thrown: check `r.ok` or call
  `r.raiseForStatus()`. `r.output` keeps the last 1 MiB (`maxOutputBytes`),
  and no more is held in memory while the logs arrive; `r.truncated` says when
  it was cut.
- API requests never follow redirects: a 3xx throws `PogoroError` with code
  `redirect_refused`, naming where it pointed.
- A 2xx submit answer that is not a job (empty, `null`, no `id`) counts as no
  answer: the submit is sent again with the same key, and the bad answer is
  never returned.
- `get`, `list` and `logs` throw `PogoroError` with code `invalid_response`
  (and the answer's status) for a 2xx that is not a job, a `jobs` array or a
  `chunks` array. `wait` polls through such a read as through any failed one.
- A storage error (code `storage`) gives its HTTP status and, for S3's XML
  errors, the `<Code>` (`details.storage_code`), never the answer's text, which
  can echo the presigned URL.
- Presigned downloads have no time cap while bytes keep arriving, and are given
  up after `transferTimeout` seconds (default 60, at most about 24 days) with
  none. An upload's progress cannot be seen, so a PUT gets a fixed limit: at
  least 600 s, plus one second per 64 KiB of its body. Storage URLs must be
  https, are never followed through a redirect, and never receive your key.
- A failed log read never fails or cancels the job.
- Reads are retried on 429, 502, 503 and 504 and on connection errors, with
  backoff that honors `Retry-After` up to `retryMax` (default 10 s). Submits are retried the same way (and on
  500), with one idempotency key for all tries, so a retry never starts the job
  twice (see Retry-safe submits). A 429 for a limit (`key_limit_reached`,
  `quota_exceeded`) is never retried.
- Mistakes the client can see (an empty command, an unknown runtime, ...) throw `RangeError` or `TypeError` before anything is sent.

## Errors

API errors are `PogoroError` (`status`, `code`, `message`, `details`).
`WaitTimeout`, `JobFailed`, `BudgetExceeded`, `KeyLimitExceeded`,
`IdempotencyKeyReused` and `RemoteError` extend it.

## Also here

Artifacts (`uploadArtifact`, `listArtifacts`, `getArtifact`, `findArtifact`,
`downloadArtifact` through presigned URLs, which never receive your key;
`downloadArtifact(id, { verify: true })` checks the bytes against the recorded
size and SHA-256, and `saveArtifact(id, file)` streams to a file and checks them
by default) and the marketplace reads
(`searchTools`, `allTools`, `getTool`, `toolDownload`). When the coordinator
asks for it (`multipart_above_bytes`), `uploadArtifact` sends a larger file in
parts (`uploadParts`): each part's PUT is bound to its length and SHA-256, a
failed part is retried twice with a fresh URL, and any failure aborts the
upload. `withInputManifest(input, data)` adds an input's `size` and `sha256`
for your own `inputs` (`inputPathAllowed` says whether its path may carry
them).

## Tests

```sh
npm install         # esbuild and TypeScript, for the build and type checks
npm test            # Node
npm run test:bun    # the same tests under Bun
npm run test:deno   # and under Deno
npm run test:types  # tsc --strict on test/types (also part of npm test)
```

`npm test` also bundles the core for an edge runtime and runs it with web globals
only, loads the package with `require` and `import`, and fails when a generated
file is out of date. Generated files are checked in, so a checkout works without
a build: `src/data.js` (the two shared files below, as JavaScript, so edge
runtimes need not read files) and `dist/cjs/` (the CommonJS build and its
types). After changing `src/`, run `npm run build`.

`test/fixtures` holds the shared contract fixtures, the same as the Python
SDK's `tests/fixtures`; keep the two in step. The remote
function tests run the jobs' commands on this machine, so they need `node` and
`sh`. The CUDA fallback test runs its shell prefix here too, so it needs
`python3`, `base64` and `gunzip`; the GPU packages test unpacks with `tar` and
`gzip` and is skipped without them.

`src/accel_shim.b64` is the CUDA fallback as jobs receive it. It comes from
the Python SDK: after changing `pogoro/accel.py` there, run its
`scripts/accel-shim.py`, then copy `tests/shared/accel_shim.b64` to `src/` and
`test/shared/`, and `accel_shim.json` to `test/shared/`, and run `npm run build`.
A test checks the copy.
The same goes for `tests/shared/cuda_libs.json` (to `src/` and `test/shared/`)
and `gpu_setup.json` (to `test/shared/`): tests check that the table is the
same and that the setup job and its shell prefix match the Python SDK's byte
for byte. `auto_cases.json` comes from the same place.

## License

Apache License 2.0; see [LICENSE](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/LICENSE). Security
reports: see [SECURITY.md](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/SECURITY.md). Contributing: see
[CONTRIBUTING.md](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/CONTRIBUTING.md). Changes: see
[CHANGELOG.md](https://github.com/Pogoro-dev-1/pogoro-sdk-node/blob/main/CHANGELOG.md).
