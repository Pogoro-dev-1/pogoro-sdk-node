// Ready-made runtimes, so a job needs no container image name. The same table,
// with the same ids, is in the Python and Rust SDKs.
//
// Packages are installed when the job starts, from the public registry, so a job
// with `packages` gets network access limited to that registry's hosts. GPU jobs
// run with no network at all, so `buildJob` refuses packages for them;
// `Client.run` installs them first with a setup job (see gpu_setup.js).
import { ACCEL_SHIM_B64 } from "./data.js";

/** The hosts a pip install reaches. */
export const PYPI_HOSTS = Object.freeze(["pypi.org", "files.pythonhosted.org"]);
const NPM_HOSTS = ["registry.npmjs.org"];
const INSTALLER_HOSTS = { pip: PYPI_HOSTS, npm: NPM_HOSTS };

/** The coordinator's GPU classes. A GPU job runs with network "none" only. */
export const GPU_CLASSES = Object.freeze(["gpu.s", "gpu.m", "gpu.l"]);

/**
 * Whether a job's class (`job.class`, as the server answers it) is a GPU class: the
 * coordinator's GPU classes can grow beyond GPU_CLASSES, but every one starts with "gpu."
 * A helper for reading jobs only: the SDK builds and checks request bodies with
 * GPU_CLASSES, as 0.4.1 does.
 */
export function isGpuClass(jobClass) {
  return typeof jobClass === "string" && jobClass.startsWith("gpu.");
}

/**
 * Where the CUDA fallback is written in the job. The shell prefix below writes it
 * there before the command, puts it first on PYTHONPATH as sitecustomize.py (so every
 * Python the job starts loads it) and never stops the job: without it the program runs
 * as it would have. Byte for byte the same as in the Python and Rust SDKs.
 */
export const ACCEL_DIR = "/tmp/pgr-accel";
const ACCEL_PREFIX =
  "{ mkdir -p " + ACCEL_DIR + " && printf '%s' \"$PGR_ACCEL_SHIM\" | base64 -d | gunzip > " +
  ACCEL_DIR + "/sitecustomize.py && export PYTHONPATH=\"" + ACCEL_DIR +
  "${PYTHONPATH:+:$PYTHONPATH}\"; } || echo 'pogoro: the CUDA fallback could not be installed' >&2; " +
  "unset PGR_ACCEL_SHIM; ";

/**
 * The CUDA fallback as the job receives it: pogoro-sdk-python's pogoro/accel.py,
 * gzipped and base64-encoded (src/accel_shim.b64, made by that repo's
 * scripts/accel-shim.py, and carried in src/data.js so every runtime has it).
 */
export function accelShim() {
  return ACCEL_SHIM_B64;
}

/** The job environment that turns the CUDA fallback on. */
export function accelEnv() {
  return { PGR_ACCEL: "auto", PGR_ACCEL_SHIM: accelShim() };
}

const rt = (id, title, image, installer = "", jobClass = "", packages = []) =>
  Object.freeze({
    id, title, image, installer,
    hosts: Object.freeze([...(INSTALLER_HOSTS[installer] ?? [])]),
    packages: Object.freeze([...packages]),
    jobClass,
    gpu: GPU_CLASSES.includes(jobClass),
  });

// Every image is pinned to a version. The coordinator scans each image when a job
// uses it and refuses one with a critical vulnerability, with its reason.
const TABLE = [
  rt("python", "Python 3.13", "python:3.13-slim", "pip"),
  rt("python-3.12", "Python 3.12", "python:3.12-slim", "pip"),
  rt("python-3.13", "Python 3.13", "python:3.13-slim", "pip"),
  rt("datascience", "Python 3.13 with NumPy, pandas, SciPy, scikit-learn and Matplotlib", "python:3.13-slim", "pip", "",
    ["numpy", "pandas", "scipy", "scikit-learn", "matplotlib"]),
  rt("node", "Node.js 22", "node:22-slim", "npm"),
  rt("ubuntu", "Ubuntu 24.04", "ubuntu:24.04"),
  rt("cuda", "CUDA 12.6 runtime on Ubuntu 24.04 (GPU)", "nvidia/cuda:12.6.3-runtime-ubuntu24.04", "", "gpu.s"),
  rt("pytorch", "PyTorch 2.14 with CUDA 12.6 and NumPy (GPU)", "pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime", "", "gpu.s"),
  // The same image on CPUs, so GPU code finds the same torch; with emulateGpu its
  // CUDA calls run on the CPU. Unlike a GPU job, it can install packages.
  rt("pytorch-cpu", "PyTorch 2.14 and NumPy on CPUs (CUDA code runs through the CPU fallback)",
    "pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime", "pip"),
];

/** Runtimes by id. */
export const RUNTIMES = Object.freeze(Object.fromEntries(TABLE.map((r) => [r.id, r])));

export function runtimeIds() {
  return TABLE.map((r) => r.id);
}

export function getRuntime(id) {
  const r = Object.hasOwn(RUNTIMES, id) ? RUNTIMES[id] : undefined;
  if (!r) throw new RangeError(`unknown runtime ${JSON.stringify(id)}; choose one of ${runtimeIds().join(", ")}, or pass image for your own image`);
  return r;
}

/** POSIX single-quote quoting; every SDK quotes the same way. */
export function shellQuote(s) {
  return "'" + String(s).replaceAll("'", `'"'"'`) + "'";
}

function gpuClass(gpu) {
  if (gpu === undefined || gpu === null || gpu === false) return "";
  if (gpu === true) return "gpu.s";
  let g = String(gpu).trim().toLowerCase();
  if (!g.startsWith("gpu.")) g = "gpu." + g;
  if (!GPU_CLASSES.includes(g)) throw new RangeError(`gpu must be true or one of s, m, l (got ${JSON.stringify(gpu)})`);
  return g;
}

function checkPackage(p) {
  if (typeof p !== "string" || !p.trim()) throw new TypeError("each package must be a non-empty string");
  p = p.trim();
  // A leading dash would be read as an installer option (such as --index-url), which
  // could send the install to another registry. Spaces would split one entry in two.
  if (p.startsWith("-") || /[\s\0]/.test(p)) {
    throw new RangeError(`${JSON.stringify(p)} is not a package name; pass one package (with an optional version) per entry`);
  }
  return p;
}

function argvOf(command) {
  if (typeof command === "string") {
    if (!command.trim()) throw new RangeError("command is empty");
    return { argv: ["sh", "-c", command], line: command };
  }
  if (!Array.isArray(command) || command.length === 0) throw new RangeError("command is empty");
  for (const a of command) if (typeof a !== "string") throw new TypeError("command must be a string or an array of strings");
  return { argv: [...command], line: null };
}

function installLine(installer, packages) {
  const quoted = packages.map(shellQuote).join(" ");
  // Output goes to stderr so it shows in the logs without mixing into the program's stdout.
  if (installer === "pip") {
    return "python -m pip install --quiet --disable-pip-version-check --no-input --root-user-action=ignore -- " + quoted + " 1>&2";
  }
  if (installer === "npm") {
    // Installed under / so every script path finds /node_modules (CommonJS and ESM).
    return "npm install --prefix / --no-save --no-audit --no-fund --no-update-notifier --loglevel=error -- " + quoted + " 1>&2";
  }
  throw new RangeError("this runtime cannot install packages");
}

/**
 * Turn a friendly request into `{ image, command, options }` for POST /v1/jobs.
 * `options` are the other SubmitJobRequest fields with wire names (`class`).
 * `emulateGpu: true` runs on CPUs with the CUDA fallback, so code written for a GPU
 * runs there; it is for PyTorch code, so with no runtime or image it picks
 * `pytorch-cpu`, whatever `defaultRuntime` says. Nothing is sent.
 */
export function buildJob(command, { runtime, image, packages, gpu, installer, defaultRuntime = "node", options = {}, emulateGpu = false } = {}) {
  const opts = { ...options };
  if (runtime != null && image != null) throw new RangeError("pass runtime or image, not both");
  const pkgs = (packages ?? []).map(checkPackage);
  const gclass = gpuClass(gpu);
  const fallback = Boolean(emulateGpu);
  if (fallback) {
    if (gclass || GPU_CLASSES.includes(opts.class)) throw new RangeError("emulateGpu runs on CPUs; leave out gpu and the GPU jobClass");
    if (runtime != null && Object.hasOwn(RUNTIMES, runtime) && RUNTIMES[runtime].gpu) {
      if (runtime !== "pytorch") throw new RangeError(`the ${runtime} runtime needs a GPU; with emulateGpu use pytorch-cpu or your own image`);
      runtime = "pytorch-cpu";
    }
    if (runtime == null && image == null && installer == null) runtime = "pytorch-cpu";
  }
  const explicitClass = opts.class;
  if (gclass && explicitClass && explicitClass !== gclass) {
    throw new RangeError(`gpu asks for ${gclass} but jobClass is ${JSON.stringify(explicitClass)}; pass one of them`);
  }
  const sized = opts.cpu != null || opts.ram_mb != null;
  if (gclass && sized) throw new RangeError("a GPU job takes its size from its class; leave out cpu and ram_mb");

  let r = null;
  if (image == null) {
    if (runtime == null) runtime = gclass ? (defaultRuntime.startsWith("python") ? "pytorch" : "cuda") : defaultRuntime;
    r = getRuntime(runtime);
    image = r.image;
  } else if (typeof image !== "string" || !image.trim()) {
    throw new RangeError("image must be a non-empty string");
  }
  if (installer != null) {
    if (!Object.hasOwn(INSTALLER_HOSTS, installer)) throw new RangeError("installer must be pip or npm");
    if (r) throw new RangeError("installer goes with image; a runtime already knows its installer");
    r = { id: "custom", installer, hosts: INSTALLER_HOSTS[installer], packages: [], jobClass: "" };
  }

  if (gclass) opts.class = gclass;
  else if (r?.jobClass && !explicitClass && !sized) opts.class = r.jobClass;
  const isGpu = GPU_CLASSES.includes(opts.class);

  let { argv, line } = argvOf(command);
  const base = r ? [...r.packages] : [];
  const all = [...base, ...pkgs.filter((p) => !base.includes(p))];
  if (all.length) {
    if (!r) throw new RangeError("packages needs a runtime (python, node, ...); with your own image, pass installer 'pip' or 'npm', or install the packages in the image");
    if (isGpu) throw new RangeError("GPU jobs run with no network, so packages cannot be installed when they start; use runtime 'pytorch' (torch and numpy included) or an image with your packages");
    if (!r.installer) throw new RangeError(`the ${r.id} runtime cannot install packages; use your own image`);
    if (opts.network != null && opts.network !== "egress-allowlist") {
      throw new RangeError(`packages are installed from ${r.hosts.join(", ")}, which needs network 'egress-allowlist' (got ${JSON.stringify(opts.network)})`);
    }
    opts.network = "egress-allowlist";
    const allow = [...(opts.egress_allow ?? [])];
    for (const h of r.hosts) if (!allow.includes(h)) allow.push(h);
    opts.egress_allow = allow;
  }
  if (all.length || fallback) {
    let rest = line !== null ? line : "exec " + argv.map(shellQuote).join(" ");
    if (all.length) rest = installLine(r.installer, all) + " && " + rest;
    if (fallback) {
      rest = ACCEL_PREFIX + rest;
      opts.env = { ...(opts.env ?? {}), ...accelEnv() };
    }
    argv = ["sh", "-c", rest];
  }
  if (isGpu && opts.network != null && opts.network !== "none") throw new RangeError("GPU jobs run with network 'none' only");
  return { image, command: argv, options: opts };
}
