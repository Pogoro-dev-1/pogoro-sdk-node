// Types for pogoro (Node SDK), from the Pogoro API's JSON schemas.
// The same types serve `import` and `require` (dist/cjs/index.d.cts is a copy).

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "lost" | "preempted" | (string & {});

export interface Job {
  id: string;
  status: JobStatus;
  image?: string;
  image_digest: string | null;
  command: string[];
  class?: string;
  cpu: number;
  ram_mb: number;
  arch: string | null;
  network: string;
  timeout_s: number;
  attempt: number;
  emulated: boolean;
  exit_code: number | null;
  /**
   * Why the job failed, e.g. `input_digest_mismatch` (an input's bytes differed from its
   * manifest `size`/`sha256`; never billed) or `egress_gateway_unavailable: <reason>` (an
   * allowlisted job's egress tunnel did not come up; it never ran and is not billed).
   */
  failure_reason: string | null;
  estimated_cost_micros: number;
  running_cost_micros: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Set by the SDK, not the coordinator: why a gpuEnabled job runs on CPUs through the CUDA fallback instead of a GPU. Absent when it did not fall back. */
  fallback?: string;
  /** Set by the SDK: true when the coordinator answered a repeated idempotency key with the job it had already made (no new job was started). */
  replayed?: boolean;
  /** Set by the SDK: the job that installs this GPU job's packages, which this one waits for. Absent when there is none. */
  setupJob?: string;
  /** Split jobs: whether the job can run as parts (Pogoro decides, only when no single machine can run it). */
  splittable?: boolean;
  max_parts?: number | null;
  min_part_ram_mb?: number | null;
  split_note?: string;
  /** Once a split job has been planned, its parts in index order. */
  parts?: JobPart[];
  /**
   * Set by the SDK for a job whose `uploads` go through a relay (not enumerable): the
   * send, which starts after the submit. It never rejects; see TransferResult.
   */
  transfer?: Promise<TransferResult>;
  [k: string]: unknown;
}

/** A local file (`file`) or bytes (`data`) a job reads, at `path` (under /work). */
export type Upload =
  | { path: string; file: string; data?: undefined; name?: string }
  | { path: string; data: string | Uint8Array | ArrayBuffer; file?: undefined; name?: string };

/**
 * How a relayed send ended. `relay`: every input reached the host (`bytes` sent this
 * time, through `relay`). `store`: no relay could carry them and the host takes the
 * durable store copy. `done`: the job took no more inputs (they had arrived, it fell back
 * to the store, or it ended). `none`: it failed (`error`; code `input_digest_mismatch`
 * when a file changed after it was hashed, `inputs_unavailable` when a direct send found
 * no relay, `transfer_stopped` when the wait for the job ended first).
 */
export interface TransferResult {
  path: "relay" | "store" | "done" | "none";
  relay?: string;
  bytes?: number;
  error?: PogoroError;
}

/** Thrown inside relayed transfer; surfaced as PogoroError with the same code. */
export class RelayError extends Error {
  code: string;
  reason?: string;
  status?: number;
}
/** Verify GET /v1/relays's answer (signature, shape, validity); `pinned` are raw 32-byte ed25519 keys. */
export function verifyRelayList(resp: { signed: string; public_keys?: string[] }, pinned?: Uint8Array[], now?: number): {
  serial: number; issuedAt: number; expiresAt: number;
  relays: { name: string; quicPort: number; tlsPort: number; keyPin: string; region: string }[];
};
/** "PGR_RELAY_TICKET_PUBLIC_KEYS": pins the coordinator's relay key(s). */
export const RELAY_PUBLIC_KEYS_ENV: "PGR_RELAY_TICKET_PUBLIC_KEYS";
/** The artifact name an upload gets in the store: "upload-", its name made safe, "-" and 16 hex of its SHA-256 (as pgr's). */
export function uploadName(base: string, sha256: string): string;

/** One part of a job that runs as parts. */
export interface JobPart {
  index: number;
  status: JobStatus;
  cpu: number;
  ram_mb: number;
  exit_code: number | null;
  started_at?: string | null;
  finished_at?: string | null;
  [k: string]: unknown;
}

export type RuntimeId = "python" | "python-3.12" | "python-3.13" | "datascience" | "node" | "ubuntu" | "cuda" | "pytorch" | "pytorch-cpu";

export interface Runtime {
  id: RuntimeId;
  title: string;
  image: string;
  installer: "pip" | "npm" | "";
  hosts: readonly string[];
  packages: readonly string[];
  jobClass: string;
  gpu: boolean;
}

export const RUNTIMES: Readonly<Record<RuntimeId, Runtime>>;
export const GPU_CLASSES: readonly ["gpu.s", "gpu.m", "gpu.l"];
/** Whether a job's class (as the server answers it) is a GPU class: every one starts with "gpu.", and the server's classes can grow beyond GPU_CLASSES. Request bodies are still built with GPU_CLASSES. */
export function isGpuClass(jobClass: unknown): boolean;
export function runtimeIds(): RuntimeId[];
export function getRuntime(id: string): Runtime;
export function shellQuote(s: string): string;
/** Where a CUDA-fallback job writes the fallback (as sitecustomize.py). */
export const ACCEL_DIR: "/tmp/pgr-accel";
/** The hosts a pip install reaches. */
export const PYPI_HOSTS: readonly string[];
/** The CUDA fallback as a job receives it: gzipped and base64-encoded. */
export function accelShim(): string;
/** The job environment that turns the CUDA fallback on (PGR_ACCEL, PGR_ACCEL_SHIM). */
export function accelEnv(): Record<string, string>;
export function buildJob(command: string | string[], opts?: {
  runtime?: RuntimeId; image?: string; packages?: string[]; gpu?: boolean | "s" | "m" | "l" | "gpu.s" | "gpu.m" | "gpu.l";
  installer?: "pip" | "npm"; defaultRuntime?: RuntimeId; options?: Record<string, unknown>;
  /** CPUs with the CUDA fallback (pytorch-cpu unless a runtime or image is named). */
  emulateGpu?: boolean;
}): { image: string; command: string[]; options: Record<string, unknown> };

/**
 * One input of a job: an artifact (by name or id) placed at `path`. `size` (bytes) and
 * `sha256` (64 lowercase hex characters, no prefix) are its manifest entry, sent together
 * or not at all: with Pogoro's input manifest on, the host checks the bytes against them
 * before the job's process starts and fails the job `input_digest_mismatch` on a
 * difference. See `withInputManifest`.
 */
export interface JobInput {
  artifact: string;
  path: string;
  size?: number;
  sha256?: string;
}

/** Whether `path` passes Pogoro's input path rules, so it may carry a manifest entry. */
export function inputPathAllowed(path: string): boolean;
/** `input` with `size` and `sha256` for `data`, or `input` unchanged when its path fails the rules or it is over 16 GiB. */
export function withInputManifest<T extends { path: string }>(input: T, data: string | Uint8Array | ArrayBuffer, sha256?: string): Promise<T & { size?: number; sha256?: string }>;

export interface SubmitOptions {
  /** A ready-made runtime instead of an image (default "node"). */
  runtime?: RuntimeId;
  /** Your own image. */
  image?: string;
  /**
   * Installed from npm or PyPI when the job starts; the job may then reach that registry only.
   * A GPU job (no network) gets them from a setup job it waits for, in their CUDA 12 builds.
   */
  packages?: string[];
  /** true is gpu.s; "m" and "l" ask for bigger GPUs. GPU jobs have no network. */
  gpu?: boolean | "s" | "m" | "l" | "gpu.s" | "gpu.m" | "gpu.l";
  /** With `image`: how `packages` are installed. */
  installer?: "pip" | "npm";
  jobClass?: string;
  env?: Record<string, string>;
  cpu?: number;
  ram_mb?: number;
  arch?: string;
  network?: string;
  timeout_s?: number;
  egress_allow?: string[];
  secrets?: string[];
  after?: (string | { id: string })[];
  /** "auto": pick the runtime, cpu, ram_mb and (for CUDA code) a GPU class from the job, filling only what you left unset. */
  resources?: "auto";
  /** With resources "auto": gets the pick and its price before anything is sent; return false to send nothing. Default: console.error. */
  onEstimate?: (plan: AutoPlan) => unknown;
  /** Source files the SDK scans for CUDA libraries (and Auto for its pick), by path. Nothing is uploaded. */
  sources?: Record<string, string>;
  /** Artifacts the job receives as files. */
  inputs?: JobInput[];
  /** With resources "auto": bytes of input data the job reads, to size memory. */
  dataBytes?: number;
  /**
   * GPU mode, for code written for an NVIDIA GPU: a GPU when Pogoro can give one, else
   * CPUs with the GPU code still working (4 CPUs, 8 GiB unless sized; `job.fallback`
   * says why). Default: the client's `gpuEnabled`; false turns it off for this call.
   * With `gpu` or a GPU jobClass named, a plain GPU job.
   */
  gpuEnabled?: boolean;
  /** Always CPUs, with the GPU code still working (for tests and CI). Not with `gpu` or a GPU jobClass. */
  emulateGpu?: boolean;
  /** @deprecated Ignored: Pogoro decides on its own whether a job runs as parts, only when no single machine can run it. */
  parts?: number;
  /** @deprecated Ignored, as `parts`. */
  min_part_ram_mb?: number;
  /** 1 to 128 of A-Z a-z 0-9 _ . : - (not starting with `pgr-setup:` or ending with `:cpu`); the same key and job within 24 hours return the job already made. Default: a random key. */
  idempotencyKey?: string;
  /** Checked before each submit (a setup job, the job): once it aborts, nothing more is submitted. */
  signal?: AbortSignal;
  /** Local files or bytes the job reads, each at its `path`. How they get there: `transport`. */
  uploads?: Upload[];
  /**
   * How `uploads` reach the host. "store" (default): uploaded first as artifacts named by
   * their content. "relay": streamed after the submit through a Pogoro relay to the host,
   * end-to-end encrypted with a key made for this job; neither side learns the other's
   * address (Node.js only). "auto": relay when the server offers it, else the store.
   */
  transport?: "store" | "relay" | "auto";
  /** With transport relay or auto: "durable" (default) also uploads a store copy the host can fall back to; "direct" sends only through the relay. */
  inputsMode?: "durable" | "direct";
  /** Notes on the relayed send (which relay, a fallback and why). */
  onTransferNote?: (note: string) => void;
  [k: string]: unknown;
}

export interface AutoEstimate { tickMicros: number; hourlyMicros: number; maxMicros: number; timeoutS: number; tickSeconds: number; currency: string }
export interface AutoPlan {
  runtime: string;
  /** A GPU class, or "" for a CPU size. */
  jobClass: string;
  cpu: number;
  ramMb: number;
  /** Stable codes: gpu, torch, data_science, ml, parallel, data, cpu_capped, ram_capped, cuda_fallback. */
  reasons: string[];
  /** Stable codes: gpu_needs_network, gpu_unpriced, data_exceeds_max_ram. */
  problems: string[];
  install: string[];
  /** null when the chosen class has no public price. */
  estimate?: AutoEstimate | null;
  /** `packages`: what a GPU job's setup job installs (empty for a CPU job, which installs them itself). */
  submit?: { runtime?: string; image: string; body: Record<string, unknown>; packages: string[] };
  describe?: () => string;
}
export interface JobSizeInfo {
  max_cpu: number; min_ram_mb: number; max_ram_mb: number; ram_step_mb: number; max_parts: number;
  cpu_price_per_hour_micros: number; ram_price_per_gb_hour_micros: number; tick_seconds: number; currency: string;
  gpu_classes?: { name: string; price_per_tick_micros: number; min_gpu_count: number; min_vram_mb: number }[];
}
export function inferAuto(command: string, opts?: { files?: { path: string; size: number }[]; texts?: Record<string, string>; packages?: string[]; installs?: boolean; dataBytes?: number; defaultRuntime?: string; bounds?: Partial<JobSizeInfo>; gpuClasses?: JobSizeInfo["gpu_classes"] }): AutoPlan;
export function estimateAuto(info: JobSizeInfo, opts?: { cpu?: number; ramMb?: number; jobClass?: string; timeoutS?: number }): AutoEstimate | null;
/** The plan's summary: one line for the pick and its price, then a line per reason or problem. */
export function describeAuto(plan: AutoPlan, formatUsd: (micros: number) => string): string;
/**
 * Apply the Auto rules to a job and price the result (what `Client.plan` does). `prepare` is
 * `Client.prepare`; `gpuMode` is what `gpuMode()` returns.
 */
export function autoPlan(
  info: JobSizeInfo,
  command: string | string[],
  options: SubmitOptions & { dataBytes?: number; defaultRuntime?: string; gpuMode?: "gpu" | "cpu" | "auto" },
  prepare: (command: string | string[], options: SubmitOptions) => { image: string; command: string[]; options: Record<string, unknown> },
): AutoPlan;

export interface InvokeOptions extends SubmitOptions {
  /** Seconds to wait (default 600); the job is cancelled after. */
  timeout?: number;
  /** Cancel the job once it costs more than this many US dollars (checked at each poll). */
  maxCostUsd?: number;
  /** Keep only the last this many bytes of output (default 1 MiB). */
  maxOutputBytes?: number;
  onLog?: (text: string) => void;
  /** Aborting cancels the job. */
  signal?: AbortSignal;
}

export interface RunManyItem extends InvokeOptions {
  command: string | string[];
}
export interface RunManyOptions extends Omit<InvokeOptions, "maxCostUsd" | "timeout"> {
  /** How many jobs run at the same time (default 4). */
  parallel?: number;
  /** Seconds to wait for each job (default 3600). */
  timeout?: number;
  /** Total for all the jobs, in US dollars: past it nothing more starts, the running jobs are cancelled and BudgetExceeded is thrown. */
  maxCostUsd?: number;
  /** Put an error in its item's place instead of stopping the rest. Without it an error starts no more jobs and is thrown once the running ones end (they are not cancelled). */
  keepGoing?: boolean;
  /** Called as each job ends. */
  onDone?: (index: number, result: Result) => void;
  /** Called each time a job starts or ends, with the counts so far. */
  onProgress?: (progress: RunProgress) => void;
  /** Aborting cancels the jobs that started, starts no more, and throws its reason. */
  signal?: AbortSignal;
}

/** What `onProgress` gets. */
export interface RunProgress {
  /** Items given. */
  total: number;
  /** Items that ended, failed ones included. */
  done: number;
  /** Of those, the ones whose job did not succeed or that ended in an error. */
  failed: number;
  /** Jobs submitted and not ended yet. */
  running: number;
  /** What the ended jobs cost together, in US dollars. */
  costUsd: number;
}

/** An item's error, with keepGoing: its place in the commands given. */
export type RunError = Error & { index: number };

export interface RunFileOptions extends SubmitOptions {
  /** Arguments after the file on the command line. */
  args?: (string | number)[];
  /** The esbuild module to bundle with (default: found on its own), or false to send the file as it is. */
  esbuild?: { build: (options: Record<string, unknown>) => Promise<{ outputFiles: { path: string; text: string }[] }> } | false;
}

export interface KeyUsage {
  id?: string;
  monthly_spend_limit_micros?: number;
  daily_job_limit?: number;
  concurrent_job_limit?: number;
  expires_at?: string | null;
  usage?: { spend_this_month_micros?: number; jobs_today?: number; jobs_running?: number; day_resets_at?: string; month_resets_at?: string };
  [k: string]: unknown;
}
export interface ApiKey { id: string; name: string; [k: string]: unknown }
export interface KeyLimits {
  /** 0 removes the limit (updateKey). */
  monthlySpendLimitUsd?: number;
  dailyJobLimit?: number;
  concurrentJobLimit?: number;
  /** "" removes the end date (updateKey). */
  expiresAt?: string;
}

export interface LogChunk { seq: number; text: string; [k: string]: unknown }
export interface LogsResponse { chunks: LogChunk[]; next_seq: number; status: JobStatus }

export interface Artifact {
  id: string;
  project_id: string;
  name: string;
  version: string;
  digest: string;
  size_bytes: number;
  expires_at: string | null;
  created_at: string;
}

export interface MarketplaceTool {
  id: string;
  name: string;
  publisher_id: string;
  namespace: string;
  status: string;
  install_count: number;
  created_at: string;
  category?: string;
  description?: string;
  display_name?: string;
  latest_version?: string;
  publisher_tier?: string;
}
export interface MarketplaceToolListResponse { tools: MarketplaceTool[]; next_cursor?: string }
export interface MarketplaceToolDetail { tool: MarketplaceTool; versions: Record<string, unknown>[]; rating?: { review_count: number; min_reviews: number; average?: number | null } }
export interface MarketplaceDownloadResponse {
  url: string; sha256: string; size: number; expires_at: string; key_id?: string; signature?: string;
}

export interface ClientOptions {
  baseUrl?: string;
  token?: string;
  /** Allow plain http to a host other than this machine. */
  allowInsecure?: boolean;
  /** Environment to read PGR_* from (default process.env). */
  env?: Record<string, string | undefined>;
  /** Home directory holding the CLI's saved sign-in (default os.homedir()). */
  home?: string;
  /** Per-request timeout in seconds (default 30). */
  timeout?: number;
  maxRetries?: number;
  retryBase?: number;
  retryMax?: number;
  /** GPU mode for every job this client runs (see SubmitOptions.gpuEnabled). Default: PGR_GPU_ENABLED is 1, true, yes or on. */
  gpuEnabled?: boolean;
  /** Relayed transfer: the coordinator's relay key(s), comma-separated base64, to verify the relay list with. Default: PGR_RELAY_TICKET_PUBLIC_KEYS, else the keys GET /v1/relays names. */
  relayPublicKeys?: string;
  /** Relayed transfer: resolve a relay's listed name to addresses (default: DNS). Only listed names are ever passed. */
  relayLookup?: (name: string) => Promise<string[]>;
  /** Sleep for `seconds`, ending early when `signal` aborts; injectable for tests. */
  sleep?: (seconds: number, signal?: AbortSignal) => unknown | Promise<unknown>;
  fetch?: typeof globalThis.fetch;
  /** Presigned storage transfers: seconds with no progress before one is given up (default 60). A transfer that keeps moving has no cap. */
  transferTimeout?: number;
  /**
   * In a web page (window and document exist) the constructor throws unless this is true: an API key in a
   * page can be read by anyone who opens it. Web workers and edge runtimes are not affected.
   */
  dangerouslyAllowBrowser?: boolean;
}

export const VERSION: string;
export const PRODUCTION_COORDINATOR: "https://pogoro.net";
export const TERMINAL_STATUSES: Set<string>;
/** 429 codes that are a limit, not load: never retried. */
export const NO_RETRY_CODES: Set<string>;

export class PogoroError extends Error {
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>);
  status: number;
  code: string;
  details: Record<string, unknown>;
}
/** 429 key_limit_reached: the API key reached its monthly spend, jobs per day or jobs at once limit. Never retried. */
export class KeyLimitExceeded extends PogoroError {
  /** monthly_spend, daily_jobs, concurrent_jobs, ... */
  limit: string;
}

/** 422 idempotency_key_reused: the key was used in the last 24 hours for a different job. Nothing was submitted. */
export class IdempotencyKeyReused extends PogoroError {}

export class WaitTimeout extends PogoroError {
  constructor(jobId: string, lastStatus: string);
  jobId: string;
  lastStatus: string;
}
export class JobFailed extends PogoroError {
  constructor(result: Result);
  result: Result;
}
export class BudgetExceeded extends PogoroError {
  constructor(job: Job, limitMicros: number);
  job: Job;
}
export class RemoteError extends PogoroError {
  remoteType: string;
  remoteStack: string;
}

export class Result {
  constructor(job: Job, output?: string, truncated?: boolean);
  job: Job;
  output: string;
  truncated: boolean;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly costMicros: number;
  readonly costUsd: number;
  /** From runMany and runEach: the item's place in the commands given. */
  index?: number;
  /** For a job whose uploads went through a relay: how the send ended. */
  transfer?: TransferResult;
  raiseForStatus(): this;
  /**
   * The output parsed as JSON (the whole output, else its last line that is not empty).
   * Throws JobFailed unless the job succeeded, and PogoroError `output_not_json` when it does not parse.
   * `T` is not checked at run time.
   */
  json<T = unknown>(): T;
}

export function costMicros(job: Partial<Job>): number;
export function formatUsd(micros: number): string;
export function getenv(name: string, env?: Record<string, string | undefined>): string;
export function configPath(home?: string): string;
export function resolveLogin(baseUrl?: string, token?: string, opts?: { env?: Record<string, string | undefined>; home?: string }): [string, string];
export function checkServerUrl(url: string, opts?: { allowInsecure?: boolean }): string;

/** `org` and `org_id` are the wire names of your account's name and id. */
export interface Whoami { kind: string; account: string; org: string; org_id: string; scopes: string[]; [k: string]: unknown }
export interface Spend { total_micros: number; total_usd: number; jobs: { id: string; status: string; cost_micros: number }[] }

export class Client {
  constructor(baseUrl?: string, token?: string, opts?: ClientOptions);
  constructor(opts: ClientOptions);
  readonly baseUrl: string;
  /** Per-request timeout in seconds. */
  timeout: number;
  maxRetries: number;
  /** Seconds before the first retry; doubles each try, up to retryMax. */
  retryBase: number;
  /** The longest wait between tries, in seconds, a server's Retry-After included. */
  retryMax: number;
  sleep: (seconds: number, signal?: AbortSignal) => unknown | Promise<unknown>;
  fetch: typeof globalThis.fetch;
  /** Plain http allowed to hosts other than this machine (ClientOptions.allowInsecure). */
  allowInsecure: boolean;
  /** Seconds with no progress before a presigned storage transfer is given up. */
  transferTimeout: number;
  /** GPU mode for every job this client runs (ClientOptions.gpuEnabled, else PGR_GPU_ENABLED). */
  gpuEnabled: boolean;
  /** ClientOptions.relayPublicKeys, else PGR_RELAY_TICKET_PUBLIC_KEYS ("" when unset). */
  relayPublicKeys: string;
  relayLookup: ((name: string) => Promise<string[]>) | null;
  request<T = unknown>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T>;
  run(command: string | string[], options?: SubmitOptions): Promise<Job>;
  /** The old form: an image and its command. */
  run(image: string, command: string[], options?: SubmitOptions): Promise<Job>;
  /** Send a POST /v1/jobs body as is (from `prepare` or `plan(...).submit.body`), with an idempotency key. */
  submit(body: Record<string, unknown>, opts?: Pick<SubmitOptions, "idempotencyKey" | "uploads" | "transport" | "inputsMode" | "onTransferNote">): Promise<Job>;
  prepare(command: string | string[], options?: SubmitOptions): { image: string; command: string[]; options: Record<string, unknown> };
  /** GET /v1/job-size: public size bounds and prices, with GPU class prices while GPU jobs are accepted. */
  jobSize(): Promise<JobSizeInfo>;
  /** The Auto pick and its price, without sending the job. */
  plan(command: string | string[], options?: SubmitOptions & { jobSize?: JobSizeInfo }): Promise<AutoPlan>;
  invoke(command: string | string[], options?: InvokeOptions): Promise<Result>;
  /** Many jobs, `parallel` at a time; Results (or, with keepGoing, errors) in the order given. */
  runMany(commands: Iterable<string | string[] | RunManyItem>, opts?: RunManyOptions & { keepGoing?: false }): Promise<Result[]>;
  runMany(commands: Iterable<string | string[] | RunManyItem>, opts: RunManyOptions): Promise<(Result | RunError)[]>;
  /**
   * runMany as an async iterator: each Result as its job ends, in the order they finish.
   * Leaving the loop early cancels the jobs still running.
   */
  runEach(commands: Iterable<string | string[] | RunManyItem>, opts?: RunManyOptions & { keepGoing?: false }): AsyncGenerator<Result & { index: number }, void, undefined>;
  runEach(commands: Iterable<string | string[] | RunManyItem>, opts: RunManyOptions): AsyncGenerator<(Result & { index: number }) | RunError, void, undefined>;
  /** Bundle a local .js or .ts file with its local imports (esbuild), upload it and run it with Node. */
  runFile(file: string, opts?: RunFileOptions): Promise<Job>;
  /** runFile, then wait and return the Result. */
  invokeFile(file: string, opts?: RunFileOptions & Omit<InvokeOptions, keyof SubmitOptions>): Promise<Result>;
  follow(jobId: string, opts?: Omit<InvokeOptions, keyof SubmitOptions> & { cancelOnExit?: boolean }): Promise<Result>;
  cancelQuietly(jobId: string): Promise<void>;
  /**
   * `signal` ends the read, and its retries, when it aborts. A 2xx answer that is not a job
   * (an object with a string `id`) throws PogoroError code `invalid_response`.
   */
  get(jobId: string, opts?: { signal?: AbortSignal }): Promise<Job>;
  /** A cancel can be repeated, so one with no answer (or a 5xx) is sent again, like a read. */
  cancel(jobId: string): Promise<void>;
  /** A 2xx answer with no `jobs` array of jobs throws PogoroError code `invalid_response`. */
  list(opts?: { limit?: number }): Promise<Job[]>;
  wait(jobId: string, opts?: { timeout?: number; poll?: number; backoff?: number; maxPoll?: number; maxCostMicros?: number;
    onPoll?: (job: Job) => unknown; signal?: AbortSignal }): Promise<Job>;
  /**
   * A split job's parts come merged, each line prefixed "[part N] "; `part` reads one part.
   * A 2xx page with no `chunks` array of `{ text }` chunks throws PogoroError code `invalid_response`.
   */
  logs(jobId: string, opts?: { afterSeq?: number; limit?: number; part?: number; signal?: AbortSignal }): AsyncGenerator<LogChunk>;
  output(jobId: string): Promise<string>;
  whoami(): Promise<Whoami>;
  /** This API key's limits and usage; {} for a person's sign-in. */
  keyUsage(): Promise<KeyUsage>;
  listKeys(): Promise<ApiKey[]>;
  /** The answer carries the secret once, in `token`. Scopes default to DEFAULT_KEY_SCOPES. */
  createKey(name: string, opts?: KeyLimits & { scopes?: string[] }): Promise<ApiKey>;
  updateKey(keyId: string, opts?: KeyLimits & { name?: string }): Promise<ApiKey>;
  deleteKey(keyId: string): Promise<void>;
  billing(): Promise<Record<string, unknown>>;
  spend(opts?: { limit?: number }): Promise<Spend>;
  defaultProjectId(): Promise<string>;
  /** Goes in parts when the coordinator advertises `multipart_above_bytes` and `data` is larger. */
  uploadArtifact(projectId: string, name: string, data: string | Uint8Array | ArrayBuffer, opts?: { version?: string }): Promise<string>;
  /** Upload to a not yet completed artifact in parts (POST /v1/artifacts/{id}/multipart); aborts the upload on any failure. */
  uploadParts(artifactId: string, data: string | Uint8Array | ArrayBuffer): Promise<void>;
  findArtifact(projectId: string, name: string, opts?: { version?: string }): Promise<string | null>;
  /** Every artifact the key can see. */
  listArtifacts(): Promise<Artifact[]>;
  getArtifact(artifactId: string): Promise<Artifact>;
  /** With `verify`, the bytes are checked against the artifact's recorded size and SHA-256 (code `artifact_mismatch`). */
  downloadArtifact(artifactId: string, opts?: { verify?: boolean }): Promise<Uint8Array>;
  /** Stream an artifact to a local file (Node, Bun, Deno); checks its size and SHA-256 unless `verify: false`. */
  saveArtifact(artifactId: string, file: string, opts?: { verify?: boolean }): Promise<{ path: string; size: number; sha256: string }>;
  searchTools(opts?: { q?: string; category?: string; cursor?: string; limit?: number }): Promise<MarketplaceToolListResponse>;
  allTools(opts?: { q?: string; category?: string; limit?: number }): AsyncGenerator<MarketplaceTool>;
  getTool(idOrName: string): Promise<MarketplaceToolDetail>;
  toolDownload(idOrName: string, version: string, opts?: { platform?: string }): Promise<MarketplaceDownloadResponse>;
}

export function getDefaultClient(): Client;
export function setDefaultClient(client: Client | null): void;
export function run(command: string | string[], options?: SubmitOptions): Promise<Job>;
export function invoke(command: string | string[], options?: InvokeOptions): Promise<Result>;
export function runMany(commands: Iterable<string | string[] | RunManyItem>, options?: RunManyOptions & { keepGoing?: false }): Promise<Result[]>;
export function runMany(commands: Iterable<string | string[] | RunManyItem>, options: RunManyOptions): Promise<(Result | RunError)[]>;
export function runEach(commands: Iterable<string | string[] | RunManyItem>, options?: RunManyOptions & { keepGoing?: false }): AsyncGenerator<Result & { index: number }, void, undefined>;
export function runEach(commands: Iterable<string | string[] | RunManyItem>, options: RunManyOptions): AsyncGenerator<(Result & { index: number }) | RunError, void, undefined>;
export function runFile(file: string, options?: RunFileOptions): Promise<Job>;
export function invokeFile(file: string, options?: RunFileOptions & Omit<InvokeOptions, keyof SubmitOptions>): Promise<Result>;
/**
 * How a job uses GPU mode: undefined (a plain job), "gpu" (a GPU was named), "cpu"
 * (the CUDA fallback) or "auto" (a GPU when one fits, else the fallback).
 */
export function gpuMode(defaultEnabled: boolean, gpuEnabled: boolean | undefined | null, emulateGpu: boolean,
  gpu: SubmitOptions["gpu"] | undefined | null, options?: { jobClass?: string; class?: string }): "gpu" | "cpu" | "auto" | undefined;

/** A function that runs `F` as a job: the same arguments, and a promise of what `F` returns. */
export interface RemoteFunction<F extends (...args: any[]) => any> {
  (...args: Parameters<F>): Promise<Awaited<ReturnType<F>>>;
  /** Run it here instead. */
  local: F;
}
export function remote<F extends (...args: any[]) => any>(fn: F, options?: InvokeOptions & { client?: Client }): RemoteFunction<F>;

export declare const DEFAULT_KEY_SCOPES: readonly string[];

/** A fresh random idempotency key (32 hex characters). */
export function newIdempotencyKey(): string;
/**
 * `key` if it is 1 to 128 of A-Z a-z 0-9 _ . : -, does not start with `pgr-setup:` (the SDK's
 * own) and does not end with `:cpu` (the server's CPU fallback keys), else RangeError.
 */
export function checkIdempotencyKey(key: string): string;
/**
 * @deprecated Unused since 0.4.1: the CPU fallback after a refused GPU submit is sent under the GPU submit's own key.
 * Returns what 0.4.0 used: `key:cpu` (a SHA-256 of a long key, plus ":cpu").
 */
export function fallbackIdempotencyKey(key: string): string;
/** The prefix of the SDK's keys for GPU package setup jobs; a caller's key may not start with it. */
export const SETUP_KEY_PREFIX: "pgr-setup:";
/**
 * The key of a GPU package setup job: `pgr-setup:` and the SHA-256 (hex) of the canonical JSON of its body
 * (`gpuSetup.setupJob(...)`), plus `:N` for `attempt` N > 1. The same for every call with the same packages and project.
 */
export function setupIdempotencyKey(setupBody: Record<string, unknown>, attempt?: number): string;
/** Sorted keys (by code point), no whitespace: the JSON a setup job's key is made from, and the bytes sent for it. */
export function canonicalJson(value: unknown): string;
/** A Retry-After header in seconds; null when absent, negative, not finite or not a number of seconds. */
export function parseRetryAfter(value: string | null | undefined): number | null;
/** Whether an error may pass on its own (no answer, a timeout, an unreadable answer, 429, a 5xx); waits keep polling through these. */
export function isTransient(error: unknown): boolean;
export const IDEMPOTENCY_HEADER: "Idempotency-Key";
export const REPLAYED_HEADER: "Idempotent-Replayed";
/** Whether the command or a source text names PGR_PART_INDEX or PGR_PART_COUNT. */
export function readsParts(command: string | string[], sources?: Record<string, string>): boolean;
/** `body` with `splittable` set for a CPU job whose program reads its part. */
export function markParts<T extends Record<string, unknown>>(body: T, partAware: boolean): T & { splittable?: true };
/** Why the old split options are ignored. */
export const SPLIT_CHOICE_GONE: string;
/** @deprecated The submit fields the old `parts` option sent; `run` no longer sends them. */
export function splitFields(parts: number, ramMb?: number, minPartRamMb?: number): { splittable: true; max_parts: number; min_part_ram_mb: number };

/** Inside a job: `[index, count]` of this part from PGR_PART_INDEX and PGR_PART_COUNT; [0, 1] when not split. */
export function part(env?: Record<string, string | undefined>): [number, number];
/** Inside a job: this part's consecutive slice of `items` (sizes differ by at most one, the larger first). */
export function myShare<T>(items: Iterable<T>, opts?: { index?: number; count?: number }): T[];
/** `[start, end)` of part `index` of `count` over `total` items. */
export function shareBounds(total: number, index: number, count: number): [number, number];

export interface CudaLibrary {
  id: string;
  title: string;
  /** How it runs without a GPU: "standin" (the CUDA fallback's stand-in), "native" (runs on CPUs itself), "none" (needs a real GPU). */
  cpu: "standin" | "native" | "none";
  standin: string;
  /** What a GPU job installs for it (CUDA 12). */
  gpuPackages: readonly string[];
  indexUrl: string;
  hosts: readonly string[];
  env: Readonly<Record<string, string>>;
  buildIsolation: boolean;
  note: string;
  /** What in the job named it: "import cupy", "package cupy-cuda12x", "file k.cu", ... */
  found: readonly string[];
  /** True when what named it means CUDA, not just a library that also runs on CPUs. */
  cuda: boolean;
  needsGpu: boolean;
  raw: Record<string, unknown>;
}
export namespace cudaLibs {
  const MAX_TEXTS: number;
  const MAX_TEXT_BYTES: number;
  /** Every library in the table. */
  function table(): CudaLibrary[];
  /** The table's libraries a job uses: `files` is { path: source } or paths to read here. */
  function detect(command?: string | string[] | null, files?: Record<string, string | null> | Map<string, string | null> | Iterable<string> | null,
    packages?: Iterable<string> | null): CudaLibrary[];
  /** A package spec in its CUDA 12 spelling ("cupy==13.3" gives "cupy-cuda12x==13.3"). */
  function gpuSpec(spec: string): string;
  function needsGpu(libs: Iterable<CudaLibrary>): CudaLibrary[];
  function imagePackages(image: string): string[];
  function splitSpec(spec: string): [string, string[], string];
  function matches(spec: string, pattern: string): boolean;
}

export namespace gpuSetup {
  const PKGS_DIR: string;
  const PARTS: readonly string[];
  const PART_BYTES: number;
  const TOTAL_BYTES: number;
  const ARTIFACT_PREFIX: string;
  const LAYOUT: number;
  const UNPACK_PREFIX: string;
  class PackageSet {
    readonly image: string;
    readonly arch: string;
    readonly packages: readonly string[];
    readonly indexUrls: readonly string[];
    readonly hosts: readonly string[];
    readonly buildIsolation: boolean;
    readonly env: Readonly<Record<string, string>>;
    readonly key: string;
    readonly artifacts: [string, string];
  }
  function packageSet(image: string, packages: string[] | null | undefined, libs: CudaLibrary[], opts: { knownImage: boolean; arch?: string }): PackageSet | null;
  function setupCommand(ps: PackageSet): string;
  function setupJob(ps: PackageSet, projectId: string): Record<string, unknown>;
  function addPackages(body: Record<string, unknown>, ps: PackageSet, projectId: string, after?: string | null): Record<string, unknown>;
}
