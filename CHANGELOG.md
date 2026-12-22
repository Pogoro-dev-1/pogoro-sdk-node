# Changelog

## 0.4.1 (2026-12-20)

### Upgrading from 0.4.0

- **CPU fallback key.** 0.4.0 sent the CPU fallback after a refused GPU submit
  under `<key>:cpu`; 0.4.1 sends it under `<key>`. If a message whose CPU
  fallback ran on 0.4.0 is delivered again after you upgrade, 0.4.1 does not
  find that job and can start a second CPU job. Let such retries finish on
  0.4.0, or check for the earlier job (`c.list()`) before resubmitting.
- **runMany stops differently.** An error that stops a batch no longer cancels
  the jobs that are running. runMany follows them to their end (under their own
  `timeout` and budgets) and then throws, so it can return later than in 0.4.0.
  `signal` and the total `maxCostUsd` still cancel them.
- **`transferTimeout`**, a new option, throws `RangeError` for 0, a negative
  number or `Infinity`.
- **Setup jobs are never cancelled.** The SDK never cancels setup jobs. A setup
  job's key comes from its package set (`pgr-setup:<sha256>`), so all calls
  with the same packages share one setup job within the idempotency window, and
  its output (the package cache) is reused. A GPU submit that is refused after
  its setup job was sent leaves that setup job running; it may bill for up to
  about an hour of 2-CPU time. (0.4.0 cancelled it when the GPU was refused
  for a GPU reason and the job fell back to CPUs; it no longer does.)
- **A redelivered GPU job with packages may answer `IdempotencyKeyReused`
  once.** A job that 0.4.0 stored waits on a setup job 0.4.0 submitted under a
  random key. When the same message is delivered again on 0.4.1, the SDK
  cannot find that setup job by its package set, so the key answers
  `idempotency_key_reused` and that error is thrown. The first job stands.
- **Keys starting with `pgr-setup:`** are the SDK's own, for setup jobs:
  `idempotencyKey` values with that prefix throw `RangeError`.

### Security

- Storage errors no longer carry the storage service's answer, which can echo
  the presigned URL with its signature. A failed `raw`, `downloadArtifact`,
  `saveArtifact` or single-PUT `uploadArtifact` throws `PogoroError` with code
  `storage`, its HTTP status and, when the answer is S3's XML error, its
  `<Code>` (also in `details.storage_code`). At most 4 KiB of the answer is read.
- API requests no longer follow redirects. A 3xx answer (other than 304)
  throws `PogoroError` with code `redirect_refused`, naming the target host. Following one could send
  a request body to another origin, or move from https to plain http.
- Presigned storage transfers do not follow redirects either, so a redirect
  cannot move a download or a PUT body to another host or to plain http.
- Presigned storage URLs must be https. Plain http is allowed only to loopback,
  or with `allowInsecure`. The API key is never sent to them, even when the
  caller passes an `Authorization` header to `raw` (in any form: an object,
  `[name, value]` pairs or `Headers`).
- In a web page (`window` and `document` both exist), `new Client()` throws
  `browser_refused` unless you pass `dangerouslyAllowBrowser: true`. Anyone who
  opens the page can read an API key in it. Web workers, service workers and
  edge runtimes are not affected. Tests that run under jsdom or happy-dom (which
  define both) need the option too.
- `runFile` no longer loads esbuild from the current directory's
  `node_modules`. It finds esbuild as this package resolves it; to use another,
  pass the `esbuild` option.
- Ids from the server are escaped in request paths, as on artifact completion.
- `Retry-After` waits at most `retryMax`. Negative, non-finite and unparseable
  values are ignored.

### Fixed

- A failed status read never cancels a job (an unreadable answer, such as a
  proxy's HTML page or an empty body, counts as one). `wait`, `follow`, `invoke` and
  `runMany` keep polling with backoff through a dropped connection, a timeout,
  a 429 or a 5xx, until your `timeout`. Only your `timeout` or your `signal`
  cancels the job (as `cancelOnExit` says), and `maxCostUsd` behaves as before.
  Any other failed read (401, 403, 404) is thrown and the job is left as it is.
  One item's outage no longer stops a `runMany` batch. An error that stops a
  batch stops new submits and is thrown once the running jobs have ended. They
  are not cancelled; each runs under its own `timeout` and budgets. Aborting `signal` ends a wait at once, even during a read
  and its retries, and a status read is not retried past the wait's deadline.
- An abort while a `runMany` item or a wait was sleeping no longer causes an
  unhandled promise rejection, which crashed Node.
- Presigned downloads and uploads have their own timeout. A transfer that makes
  no progress for `transferTimeout` seconds (new client option, default 60) is
  given up; one that keeps moving has no cap. They used to be cut off at the
  30-second request timeout. A PUT's progress cannot be seen, so it gets a fixed
  limit: at least 600 s, plus one second per 64 KiB. `transferTimeout` must be
  above 0 and finite (a `RangeError` otherwise), and is held to about 24 days.
- Relayed sends cannot hang. A relay stream where nothing moves either way for
  60 s is dropped and the next relay is tried. A whole send gives up after 6
  hours, and `job.transfer` then settles with a `relay_timeout` error.
- `follow` (and so `invoke`, `runMany` and `remote`) keeps at most
  `maxOutputBytes` of output in memory as logs arrive, rather than all of it
  until the end.
- GPU setup jobs (the ones that install a GPU job's packages):
  - A setup job's key comes from its body: `pgr-setup:` and the SHA-256 of the
    body as canonical JSON (sorted keys, no whitespace, UTF-8), which is also the
    exact body sent. Every call, `runMany` item, retry, redelivery and process
    with the same packages in the same project replays one setup job, so a
    retried GPU submit sends the same body and replays the first job.
  - Calls on one client that need the same packages at the same time share one
    lookup.
  - A replayed setup job is checked first. Queued, running or succeeded is used;
    one that failed, was cancelled or is gone moves to the next key (`:2`, then
    `:3`), and then the call throws `setup_failed`, naming the last setup job.
    A status read that keeps failing is thrown, not guessed.
  - A retry with your own `idempotencyKey` after the setup job finished finds the
    packages installed, so its body has no setup job and the key answers
    `IdempotencyKeyReused`. The SDK then finds the setup job by its key (one
    that succeeded too) and sends the body that waits for it, which replays the
    first job. When no setup job answers as a replay, or that body is reused
    too, the first error is thrown. The API has no lookup by key, so finding
    the setup job means submitting it: if none existed under the key, that
    submit starts one, and it is left running.
  - The SDK never cancels a setup job (see Upgrading).
- A 2xx answer to a submit that is not a job (empty, `null`, not an object, or
  no string `id`) is treated as no answer: the submit is sent again with the
  same key, which replays the stored job, and the bad answer is never returned.
  Without retries left it throws `PogoroError` with code `decode`.
- `runMany`: a job whose submit answered after an error stopped the batch is
  followed to its end like the other running jobs, not cancelled. After an abort
  or a budget stop it is cancelled, unless it is a replay (an earlier call's job
  under the item's own key), which the batch never cancels (not on the stop, its
  `timeout` or `signal`). After an item's error has
  stopped a batch, a later abort or budget stop is what is thrown.
- `invoke` and `runMany` items check `signal` before each submit (the setup job
  and the job), so an early abort submits nothing more.
- A cancel is sent again when it gets no answer or a 5xx, like a read.
- `wait` and `follow` end near their deadline: each read gets at most the time
  left (no longer the full request timeout past it; the first read is always
  made, with at least a second), and the cancel after a timeout gets the time
  left or 2 seconds, whichever is longer.
- `follow` ends at its timeout and on abort even when the server's logs never
  move on: a log page that does not advance `after_seq` is the last (`logs()`
  too), and the log reads stop at the deadline. `logs()` takes `signal`.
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
  Both refuse a record with neither a SHA-256 digest nor a size, and
  `saveArtifact` stops as soon as more bytes arrive than the record says.
- New exports `setupIdempotencyKey(setupBody, attempt)`, `canonicalJson`,
  `SETUP_KEY_PREFIX`, `parseRetryAfter` and `isTransient`.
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
