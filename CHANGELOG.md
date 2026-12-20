# Changelog

## 0.4.0 (2026-12-20)

- First release on npm, under the Apache License 2.0.

- Uploads: `run`, `submit`, `invoke`, `runMany` and `runFile` take `uploads`
  (`{ path, file }` or `{ path, data }`), uploaded once as artifacts named as
  `pgr run --upload` names them, with each input's `size` and `sha256`. New
  `uploadName`.
- Relayed transfer of inputs (used only while the server has it on):
  `transport: "relay" | "auto"` (default
  `"store"`, unchanged) with `inputsMode: "durable" | "direct"` streams the
  uploads after the submit through a Pogoro relay to the host, matching
  Pogoro's own client: signed relay list (ed25519, `pogoro relay list v1`,
  `PGR_RELAY_TICKET_PUBLIC_KEYS` or `relayPublicKeys` to pin the key), a dial
  guard that takes listed names only, TLS 1.3 pinned by the relay's SPKI
  SHA-256 (no QUIC), the relay hello, Noise `KK_25519_AESGCM_SHA256` with a
  per-job X25519 key and key confirmation, and the 4 MiB chunk framing with
  resume. Submit sends `transport`, `inputs_mode` and `relay_client_key`;
  fallbacks are reported to `POST /v1/jobs/{id}/transfer`. Auto uses the store
  when the server answers 404, the list does not verify, no relay answers, a
  path cannot be relayed or the job names stored inputs. Durable creates the
  store copy before the submit and uploads it while the relay sends. New
  `job.transfer` (resolves to a `TransferResult`), `result.transfer`,
  `onTransferNote`, `verifyRelayList`, `RelayError`,
  `RELAY_PUBLIC_KEYS_ENV`, and the client options `relayPublicKeys` and
  `relayLookup`. Node only (Bun works). Outputs still come from the store.

- Input manifest: `runFile` sends the bundle's `size`
  and `sha256` (64 lowercase hex) on its job input, so a coordinator that
  checks input manifests has the host check the bytes before the job runs; a
  difference fails the job `input_digest_mismatch` (never billed). Both fields
  are left out for a path the input rules refuse. New `withInputManifest`,
  `inputPathAllowed` and the `JobInput` type (`SubmitOptions.inputs`).
- Uploads in parts: when the artifact create answer
  carries `multipart_above_bytes` and the data is larger, `uploadArtifact`
  uploads through `POST /v1/artifacts/{id}/multipart` (start, one signed PUT
  per part with exactly the signed headers, two retries with fresh URLs,
  complete with every part's SHA-256 and ETag; abort on any failure; no
  presigned URL in errors). Otherwise the single PUT is unchanged. New
  `uploadParts`.
- `Job.failure_reason` documents `input_digest_mismatch` and
  `egress_gateway_unavailable: <reason>`.

- Pogoro has no organizations, only single-owner accounts: doc comments say "your account" instead of "the org", the
  `org:admin` scope is called `account:admin`, and `defaultProjectId`'s
  `no_project` error says your account should have a default project. No
  method or type changes; `Whoami`'s `org` and `org_id` wire fields are
  unchanged.

- Splitting is Pogoro's decision, never the caller's:
  `run` sends `splittable: true` on its own for a CPU job whose command or
  `sources` name `PGR_PART_INDEX` or `PGR_PART_COUNT`, with no part size or
  count, and Pogoro splits it only when no single machine can run it whole.
  The `parts`, `min_part_ram_mb`, `max_parts` and `splittable` options are
  ignored with a one-time warning (they used to make every job they were given
  to a split job). New `readsParts`, `markParts`; `splitFields` is deprecated.

The Python SDK's 0.5.0 features, ported.

- Retry-safe submits: every job submit sends an `Idempotency-Key` header (a
  random 32-character key per submit, the same on all its retries), so submits
  are now retried on connection errors and 500/502/503/504 as well as 429,
  without starting a job twice. `run(cmd, { idempotencyKey })` (and `invoke`,
  `runMany` item objects, and `client.submit(body, { idempotencyKey })`, which
  now takes an options object) sends your own key; `job.replayed` says the
  coordinator answered with a job it already had; 422 `idempotency_key_reused`
  throws `IdempotencyKeyReused`. The CPU job sent after a refused GPU submit
  uses the key plus `:cpu`. 429 `key_limit_reached` and `quota_exceeded` are
  still never retried. `newIdempotencyKey`, `checkIdempotencyKey`,
  `fallbackIdempotencyKey`.
- Split jobs: `run(cmd, { parts: N })` sends `splittable`, `max_parts` N and
  `min_part_ram_mb` (`ram_mb / N` unless given); CPU jobs only. Inside the job,
  `part()` gives `[index, count]` from `PGR_PART_INDEX` and `PGR_PART_COUNT`
  (`[0, 1]` when not split) and `myShare(items)` this part's slice.
  `client.logs(jobId, { part: N })` reads one part; the Job type gains
  `splittable`, `max_parts`, `min_part_ram_mb`, `split_note` and `parts`.
  `splitFields(parts, ramMb, minPartRamMb)` shows the fields.
- CUDA libraries: `cudaLibs` holds the table (`src/cuda_libs.json`, a copy of
  pogoro-sdk-python's `tests/shared/cuda_libs.json`) of CUDA-native libraries:
  how to find each one, how it runs without a GPU and its CUDA 12 package.
  `cudaLibs.detect(command, files, packages)` finds them; `run` uses it on the
  command, `packages` and `sources` (now accepted without `resources: "auto"`).
- GPU jobs can have packages: `run` installs them in a setup job on the same
  image (network limited to the registries) and the GPU job waits for it
  (`after`) and unpacks them; CPU-only spellings become CUDA 12 builds, and
  libraries the code imports but the runtime lacks are added. The result is
  reused by hash of image, architecture and packages. `job.setupJob` names the
  setup job; `invoke` and `runMany` show its output first when it failed. The
  setup job and shell prefix are `gpuSetup`, pinned byte for byte by
  `test/shared/gpu_setup.json`. `gpuEnabled: true` now tries a GPU for jobs
  with packages too.
- Refusals before submit: a job that would run on CPUs (`emulateGpu`, or
  `gpuEnabled` with no GPU or a refused GPU) with a library that needs a real
  GPU throws `PogoroError` code `gpu_required`, naming the library.
- The CUDA fallback is shim version 2 (CPU stand-ins for CuPy, Numba, Triton,
  ONNX Runtime, DALI, xFormers, FlashAttention, Faiss, NVML and more).
- Auto picks a GPU class for code using a library from the table that only
  runs with CUDA (new cases in `test/shared/auto_cases.json`).
- `remote` refuses `parts` and `idempotencyKey` (each call is its own job).
- CommonJS: `require("pogoro")` and `require("pogoro/runtimes")` work, with
  types (`.d.cts`). `dist/cjs/` is built from `src/` by `npm run build`
  (esbuild, a devDependency) and checked in; a test fails when it is out of date.
- Runtimes: the core imports no `node:` module and uses no `Buffer` or
  `process.env` directly, so it runs in Bun, Deno, Cloudflare Workers and Vercel
  Edge as well as Node 18 or newer. Random keys use Web Crypto; SHA-256 for short
  values is plain JavaScript (`src/sha256.js`); the CUDA fallback and the CUDA
  library table are carried in the generated `src/data.js` instead of being read
  from files. Reading local files (the CLI's saved sign-in, `runFile`,
  `cudaLibs.detect` with paths) uses Node's built-ins when the runtime has them,
  through the Node entry `src/node.js` (`src/platform.js`). `npm run test:bun`
  and `npm run test:deno` run the suite there; a test runs the core with web
  globals only.
- `remote(fn)` is typed from `fn`: `(...args: Parameters<F>) =>
  Promise<Awaited<ReturnType<F>>>`, with `local: F`. `RemoteFunction` now takes
  the function type.
- `result.json<T>()` parses a job's output as JSON (the whole output, else its
  last line that is not empty); it throws `JobFailed` for a failed job and
  `PogoroError` code `output_not_json` when it does not parse.
- `client.runEach(commands, options)` (and module-level `runEach`): an async
  iterator of Results in the order the jobs finish; leaving the loop early
  cancels the jobs still running. Results from `runMany` and `runEach` carry
  `index`, and so do errors with `keepGoing`.
- `runMany` and `runEach` take `onProgress({ total, done, failed, running,
  costUsd })` and `signal`: aborting it cancels the jobs that started and throws
  its reason. An abort now also ends a wait at once instead of after the current
  poll's sleep (the client's `sleep` gets the signal as a second argument).
- `client.runFile(file, { args, ... })` and `invokeFile`: bundle a local `.js`
  or `.ts` file and its local imports with esbuild (an optional peer
  dependency), upload it once as an artifact named by its content (256 MiB at
  most) and run it with Node. Without esbuild a single file runs as it is, its
  TypeScript stripped by the runtime where it can; one with local imports throws
  `bundler_missing`.

## 0.3.0 (unreleased)

- GPU mode: `gpuEnabled: true` on `run`, `invoke`, `plan`, `runMany` and `remote`,
  or once on the client (`new Client({ gpuEnabled: true })`, `client.gpuEnabled`) or
  with `PGR_GPU_ENABLED=1`, runs a job on a GPU when one fits and otherwise on CPUs
  with its GPU code still working (no GPU price, packages to install, or a GPU submit
  refused for a GPU reason). `job.fallback` says why. The per-call value wins;
  `gpuEnabled: false` turns it off for one call. `emulateGpu: true` always uses CPUs.
  `gpu` is unchanged (a real GPU only). With no runtime or image, GPU mode picks
  `pytorch` or `pytorch-cpu`. `gpuMode()` says how a job will run.
- The CUDA fallback is pogoro-sdk-python's `pogoro/accel.py`, shipped here as
  `src/accel_shim.b64` (`accelShim()`, `accelEnv()`, `ACCEL_DIR`) and pinned by
  `test/shared/accel_shim.json`. The job's shell writes it as `sitecustomize.py`
  before the command; the prefix is byte for byte the Python SDK's.
- New runtime `pytorch-cpu`: the `pytorch` image on CPUs.
- Parallel jobs: `client.runMany(commands, options)` and `runMany(...)`, with
  `parallel` (default 4), a total `maxCostUsd`, `keepGoing`, `onDone(index, result)`
  and a per-job `timeout`; results in order; per-item settings; waits out an API
  key's limit of jobs at once.
- API key limits: `KeyLimitExceeded` for 429 `key_limit_reached` (`.limit`); 429
  `key_limit_reached` and `quota_exceeded` are no longer retried. `client.keyUsage()`,
  `listKeys`, `createKey` (default scopes `DEFAULT_KEY_SCOPES`), `updateKey`,
  `deleteKey`.
- Auto reason `cuda_fallback`.

## 0.2.0 (unreleased)

- Auto job size: `run(cmd, { resources: "auto" })` (and `invoke`, `remote`) picks the
  runtime, `cpu`, `ram_mb` and, for CUDA code, a GPU class from the command, `packages`,
  `sources` and `dataBytes`, filling only what you left unset. The pick and its estimated
  price, from the public `GET /v1/job-size`, go to `onEstimate` before anything is sent
  (printed with `console.error` by default; return `false` to send nothing).
  `client.plan(...)` shows the pick without sending. Same rules as the desktop app and the
  Python and Rust SDKs (`test/shared/auto_cases.json`).
- The package is now `pogoro` and the error class is `PogoroError`. The old package name,
  error class name, environment prefix and settings folder are gone, matching the hard cut
  in the Pogoro server and CLI.
- `new Client()` needs no arguments: it reads `PGR_SERVER` and `PGR_API_KEY` (or
  `PGR_TOKEN`), then the CLI's saved sign-in (`~/.pogoro/config.json`) for its own server.
  Plain `http://` is refused except to loopback (`allowInsecure`). The token is not
  enumerable, so it stays out of logs.
- Runtimes instead of images: `node` (default), `python`, `python-3.12`, `python-3.13`,
  `datascience`, `ubuntu`, `cuda`, `pytorch`. No more `alpine:3` in examples.
- `packages` installs from npm or PyPI when the job starts, with network limited to the
  registry; `gpu` picks a GPU class and a CUDA runtime.
- `invoke()` runs, streams logs, waits and returns a `Result` with output, exit code and
  cost; it cancels the job on timeout, abort signal or `maxCostUsd`.
- `remote(fn)` runs a self-contained JavaScript function as a job.
- Costs: `costMicros`, `formatUsd`, `Result.costUsd`, `client.spend()`,
  `client.billing()`; `client.whoami()` checks a key.
- `costMicros` (and so `Result.costUsd` and `client.spend()`) reads the running cost for
  finished jobs too. It used to read `estimated_cost_micros`, which is the job's maximum
  cost until the host reports usage (after the job is already finished) and stays the
  maximum for a job cancelled before it ran, so a short `invoke` reported its timeout's
  full price.
- `run(image, command, options)` keeps working.
- The contract fixtures now live in `test/fixtures`.

## 0.1.0 (unreleased)

- First version: jobs (run, get, cancel, list, wait), paged logs, artifacts (upload, find,
  download through presigned URLs), marketplace reads (search, all pages, detail, download URL).
- TypeScript declarations in `src/index.d.ts`.
- Contract tests against the shared fixtures in `sdk/python/tests/fixtures`.
