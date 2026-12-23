# Changelog

## 0.4.2 (2026-12-22)

A patch release; the API changes only by addition. Main-job request bodies are
byte for byte those of 0.4.1 for the same inputs (so a redelivery replays). The one
change is for a `jobClass` that starts with `gpu.` but is not in `GPU_CLASSES`
(below): calls 0.4.1 refused now send a body, and one it sent now throws.

### Fixed

- **A redelivery whose first setup job failed returns its first job.** A GPU job
  with packages whose setup job failed (or was cancelled) is cancelled by the
  server. Delivered again with the same `idempotencyKey`, 0.4.1 threw
  `IdempotencyKeyReused`; 0.4.2 also resends the body waiting for each failed or
  cancelled setup job the lookup passed over, so the redelivery returns the first
  job (as the Python SDK 0.5.1 does). That holds whether the packages are missing
  at the redelivery or were stored since by a later setup job. At most one resend
  per setup key; the key has a record, so each resend only replays or is refused
  as reused.
- **Every setup key used up no longer hides your first job.** When all three setup
  keys of a package set were passed over (`setup_failed`), a call with your own
  `idempotencyKey` now looks for the job that key names before it throws: it sends
  its body waiting for `pgr-no-setup-job`, which is no job id. A key with a record
  answers `IdempotencyKeyReused`, and the usual resends follow (CPU fallback body
  in auto mode, the body without a setup job, then one per passed-over setup job:
  at most 6 job POSTs). A key with no record is refused for that `after`, which stores
  nothing, and `setup_failed` is thrown as before. Calls without your own key are
  unchanged.
- **The `setup_failed` message describes every setup key**: how many setup jobs
  ended without installing the packages, how many succeeded but lost them since,
  and how many keys another body holds, then the last setup job's id (still
  `details.job_id`). 0.4.1 described only the last one. The keys stay used until
  they expire (24 hours); change the package set to try again sooner.
- **A setup job that is lost or preempted is used.** The server queues those jobs
  again, so a replayed setup job in either state is waited for like a queued one;
  0.4.1 read them as dead and moved to the next setup key.
- **Any class that starts with `gpu.` is a GPU class.** The coordinator's GPU classes
  can grow; 0.4.1 knew only `gpu.s`, `gpu.m` and `gpu.l`. For such a `jobClass`
  (say `"gpu.xl"`):
  - with `packages`, it gets them from a setup job like any GPU job. 0.4.1 refused
    the call on the `pytorch` runtime ("cannot install packages"), or with your own
    image and `installer` built a body that installs them with pip when it starts,
    which a GPU job (no network) cannot;
  - with `gpuEnabled: true`, it runs as a GPU job on the `pytorch` runtime. 0.4.1
    threw `RangeError` ("gpu asks for gpu.s but jobClass is ...");
  - with `emulateGpu: true`, it throws `RangeError` ("emulateGpu runs on CPUs"),
    as `gpu.s` does. 0.4.1 sent a CPU-sized body with that GPU class.
  Without these options the body is the same as 0.4.1's.
  `isGpuClass(jobClass)` is new and exported; `GPU_CLASSES` and the `gpu` option
  (`true`, `"s"`, `"m"`, `"l"`) are unchanged.

### Docs

- A call aborted while its setup lookup is under way may still submit the setup
  job, even when it is the only caller (it is left to run, as every setup job is).

## 0.4.1 (2026-12-20)

### Upgrading from 0.4.0

- **CPU fallback key.** 0.4.0 sent the CPU fallback after a refused GPU submit
  under `<key>:cpu`; 0.4.1 sends it under `<key>`. The Pogoro server answers a
  key that has no record with the job stored under `<key>:cpu`, so a message
  whose CPU fallback ran on 0.4.0 and is delivered again on 0.4.1 replays that
  job; no second CPU job starts.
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
- **A redelivered GPU job with packages answers `IdempotencyKeyReused`.** A
  GPU job with packages that 0.4.0 stored waits on a setup job 0.4.0 submitted
  under a random key. The SDK cannot find that setup job by its package set,
  so every redelivery of that message on 0.4.1 answers
  `idempotency_key_reused`, and that error is thrown. The first job stands.
  (The lookup may start one setup job for the package set, left running.)
- **Keys starting with `pgr-setup:`** are the SDK's own, for setup jobs:
  `idempotencyKey` values with that prefix throw `RangeError`.
- **Keys ending in `:cpu`** throw `RangeError` too (see Security).
- **`signal` is no longer sent.** 0.4.0 put `run` and `runFile`'s `signal`
  into the job body as `"signal":{}`; 0.4.1 does not. So a call with `signal`
  and your own `idempotencyKey` that ran on 0.4.0 and is delivered again on
  0.4.1 sends other bytes, and gets `IdempotencyKeyReused`. The first job
  stands. (`prepare` and `plan` still copy a `signal` you pass them into the
  body, as 0.4.0 did, so their bodies keep their 0.4.0 bytes.)

### Security

- An `idempotencyKey` ending in `:cpu` throws `RangeError` in `run`, `submit`,
  `invoke`, `runMany` and `runEach`. The server answers a key with no record of
  its own with the job stored under its CPU fallback key (`key:cpu`), without
  comparing bodies. So in `runMany([{ ..., idempotencyKey: "a:cpu" }, { ...,
  idempotencyKey: "a" }])` the second item was given the first item's job and
  output. `runMany` now checks every item's key before it submits any.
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
  - A replayed setup job is checked first. Queued, running or succeeded is used
    (succeeded only while its packages are still stored); one that failed, was
    cancelled or is gone moves to the next key (`:2`, then `:3`), and then the
    call throws `setup_failed`, naming the last setup job (and saying so when
    it succeeded but its packages are gone). A status read that keeps failing
    is thrown, not guessed.
  - Calls on one client that share a lookup share its answer or its error; one
    whose `signal` aborts leaves at once while the lookup goes on for the
    others, and may still submit its setup job. `run` takes `signal` too,
    checked before each submit.
  - Whether the packages are stored is decided only on a clear answer (not
    listed, a 404 for the artifact's URL, a storage 404 or S3 `NoSuchKey`; 416
    is an empty file, which is stored). A 5xx, a 429, no answer, a timeout or
    a `/get` answer with no URL is retried like a read and then thrown. It used to count as "not stored", so a
    retry sent a different body and got `IdempotencyKeyReused`.
  - A retry with your own `idempotencyKey` whose body differs from the first
    call's because the packages were stored in between (either way) answers
    `IdempotencyKeyReused`. The SDK then tries the bodies the first call may
    have sent, none of which can start a second job under the key: in auto
    mode the CPU fallback body first; then, for a body that waits for a setup
    job, the same body without it, then the body that waits for each setup job
    the lookup passed over because its packages were deleted since (the first
    call waited for it); for one that does not, the body that waits
    for the setup job of these packages, found by its key (one that succeeded
    too). The API has no lookup by key, so finding that setup job means
    submitting it: if none was stored under its key, the submit starts one and
    leaves it running, at most one per package set in the idempotency window.
    A limit or rate limit (408, 429) on that lookup is thrown as itself. When
    none replays the job, the first error is thrown.
  - If the setup job the first job waited for failed or was cancelled, that job
    can never run, and every retry with the same key gets
    `IdempotencyKeyReused`. Submit it again under a new key.
  - The SDK never cancels a setup job (see Upgrading).
- A 2xx answer to a submit that is not a job (empty, `null`, not an object, or
  no string `id`) is treated as no answer: the submit is sent again with the
  same key, which replays the stored job, and the bad answer is never returned.
  Without retries left it throws `PogoroError` with code `decode`.
- `get`, `list` and `logs` (and `output`) throw `PogoroError` with code
  `invalid_response`, carrying the answer's status, for a 2xx that is not what
  they return: `get` a job (an object with a string `id`), `list` a `jobs` array
  of jobs, `logs` a `chunks` array of `{ text }` chunks (`null` or none is an
  empty list or page, as the server sends for a split job's last log page).
  Before, `get` returned
  the bad answer as it was and `list`/`logs` read it as empty. `wait` still polls
  through such a read, and `follow` still treats a bad log page as best effort.
- `runMany`: a job whose submit answered after an error stopped the batch is
  followed to its end like the other running jobs, not cancelled. After an abort
  or a budget stop it is cancelled, unless it is a replay (an earlier call's job
  under the item's own key), which the batch never cancels (not on the stop, its
  `timeout` or `signal`). After an item's error has
  stopped a batch, a later abort or budget stop is what is thrown.
- `invoke` and `runMany` items check `signal` before each submit (the setup job
  and the job), so an early abort submits nothing more.
- A cancel is sent again when it gets no answer or a 5xx, like a read.
- `gpuSetup` package sets sort their packages by code point, as Python does
  (they sorted by UTF-16 unit; the two differ only for characters above
  U+FFFF, so package set keys of real package names are unchanged).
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
- New exports `setupIdempotencyKey(setupBody, attempt)`, `canonicalJson`
  (strings, whole numbers up to 2^53, booleans, null, arrays and plain objects
  only), `SETUP_KEY_PREFIX`, `parseRetryAfter` and `isTransient`.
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
