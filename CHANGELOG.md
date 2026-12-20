# Changelog

## 0.4.1 (2026-12-20)

### Security

- API requests no longer follow redirects. A 3xx answer throws `PogoroError`
  with code `redirect_refused`, naming the target host. Following one could send
  a request body to another origin, or move from https to plain http.
- Presigned storage transfers do not follow redirects either, so a redirect
  cannot move a download or a PUT body to another host or to plain http.
- Presigned storage URLs must be https. Plain http is allowed only to loopback,
  or with `allowInsecure`. The API key is never sent to them, even when the
  caller passes an `Authorization` header to `raw`.
- In a web page (`window` and `document` both exist), `new Client()` throws
  `browser_refused` unless you pass `dangerouslyAllowBrowser: true`. Anyone who
  opens the page can read an API key in it. Web workers, service workers and
  edge runtimes are not affected.
- `runFile` no longer loads esbuild from the current directory's
  `node_modules`. It finds esbuild as this package resolves it; to use another,
  pass the `esbuild` option.
- Ids from the server are escaped in request paths, as on artifact completion.
- `Retry-After` waits at most `retryMax`. Negative, non-finite and unparseable
  values are ignored.

### Fixed

- A failed status read never cancels a job. `wait`, `follow`, `invoke` and
  `runMany` keep polling with backoff through a dropped connection, a timeout,
  a 429 or a 5xx, until your `timeout`. Only your `timeout` or your `signal`
  cancels the job (as `cancelOnExit` says), and `maxCostUsd` behaves as before.
  Any other failed read (401, 403, 404) is thrown and the job is left as it is.
  One item's outage no longer stops a `runMany` batch.
- Presigned downloads and uploads have their own timeout. A transfer that makes
  no progress for `transferTimeout` seconds (new client option, default 60) is
  given up; one that keeps moving has no cap. They used to be cut off at the
  30-second request timeout. A PUT is allowed at least 600 s, more for large
  bodies, since its progress cannot be seen.
- Relayed sends cannot hang. A relay stream where nothing moves either way for
  60 s is dropped and the next relay is tried. A whole send gives up after 6
  hours, and `job.transfer` then settles with a `relay_timeout` error.
- `follow` (and so `invoke`, `runMany` and `remote`) keeps at most
  `maxOutputBytes` of output in memory as logs arrive, rather than all of it
  until the end.
- GPU setup jobs (the ones that install a GPU job's packages):
  - A setup job is submitted under the key `<job key>:setup`, so retrying a
    submit replays it rather than starting a second one.
  - A `runMany` item retried after the concurrent-jobs limit keeps its setup job.
  - Jobs on one client that need the same packages share one setup job while it
    runs, unless that job failed.
  - A setup job is cancelled only when this client started it (not a replay) and
    no submitted job waits for it.
  - Remaining edge: if you retry a submit with your own `idempotencyKey` after
    its setup job has finished, the retry has no setup job to wait for. It sends
    another body and gets `IdempotencyKeyReused`; the first job still stands.
- The CPU fallback after a refused GPU submit is sent under the same
  idempotency key. A refused submit stores nothing, so the key is still free.
  If the key already ran on CPUs, the CPU body replays that job. If that is
  refused as reused too, the GPU submit's own error is thrown.
  `fallbackIdempotencyKey` is deprecated and unused.

### Added

- Types for `autoPlan`, `describeAuto`, and the `Client` fields `timeout`,
  `maxRetries`, `retryBase`, `retryMax`, `sleep`, `fetch`, `allowInsecure` and
  `transferTimeout`.
- Client options `transferTimeout` and `dangerouslyAllowBrowser`.
- Artifacts: `listArtifacts()` and `getArtifact(id)`. `downloadArtifact(id,
  { verify: true })` checks the bytes against the artifact's recorded size and
  SHA-256 (code `artifact_mismatch`). `saveArtifact(id, file)` streams to a
  local file, checks it the same way by default, and removes a partial file.
- New exports `setupIdempotencyKey`, `parseRetryAfter` and `isTransient`.
- `SECURITY.md`, `CONTRIBUTING.md` and CI on Node 18, 20, 22 and 24, Bun and
  Deno.

### Changed

- The npm package no longer ships `src/accel_shim.b64` and `src/cuda_libs.json`.
  They are build inputs; the runtime reads them from `src/data.js`.
- `package.json` declares `sideEffects`.

## 0.4.0 (2026-12-20)

First release on npm, under the Apache License 2.0. Earlier versions were never
published. This release includes:

- **Jobs:** run, get, cancel, list, wait and paged logs. `invoke()` returns a
  `Result` with output, exit code and cost. `remote(fn)` runs a JavaScript
  function as a job, and `runFile` runs a local `.js` or `.ts` file.
- **Runtimes:** `node`, `python`, `pytorch`, `pytorch-cpu`, `cuda` and more, or
  your own image. `packages` are installed from npm or PyPI.
- **Auto sizing and GPUs:** `resources: "auto"` sizes a job and prices it.
  `gpuEnabled` uses a GPU when one fits and the CUDA fallback on CPUs otherwise.
  GPU jobs get their packages from a setup job.
- **Many jobs:** `runMany`, `runEach` and `onProgress`, with a total budget
  (`maxCostUsd`).
- **Retry-safe submits:** an `Idempotency-Key` on every submit, your own through
  `idempotencyKey`, and `job.replayed` on a replay.
- **Data:** uploads as artifacts, uploads in parts for large files, input
  manifests with size and SHA-256, and relayed transfer of inputs
  (`transport: "relay" | "auto"`).
- **Packaging:** ESM and CommonJS, TypeScript types, and Node.js, Bun, Deno and
  edge runtimes.
