// Auto job size: pick the runtime, CPUs, memory and (for CUDA code) a GPU class
// from the job itself. The rules are the same in every Pogoro SDK and in the
// desktop app; test/shared/auto_cases.json (shared by every SDK) pins them. Auto only fills what
// the caller left unset.
import { detect as detectCudaLibs } from "./cuda_libs.js";

export const REASONS = Object.freeze({
  gpu: "the code uses CUDA, so a GPU class (GPU jobs have no network and need a verified account)",
  torch: "uses PyTorch, so the pytorch runtime",
  data_science: "uses NumPy, pandas or similar: 2 CPUs, 4 GiB",
  ml: "runs a model on the CPU: 4 CPUs, 8 GiB",
  parallel: "runs work in parallel: at least 4 CPUs",
  data: "memory raised to hold the input data twice, plus 1 GiB",
  cpu_capped: "CPUs capped at the coordinator's limit",
  ram_capped: "memory capped at the coordinator's limit",
  cuda_fallback: "the code uses CUDA but no GPU fits, so it runs on CPUs through the CUDA fallback",
});
export const PROBLEMS = Object.freeze({
  gpu_needs_network: "the code uses CUDA, but the job installs packages and GPU jobs have no network; kept on CPUs (use an image with the packages, and gpu: true)",
  gpu_unpriced: "the code uses CUDA, but the coordinator publishes no GPU price; kept on CPUs (pass gpu: true to ask for one anyway)",
  data_exceeds_max_ram: "the input data needs more memory than the largest size; picked the largest",
});

const set = (...xs) => new Set(xs);
const TORCH = set("torch", "torchvision", "torchaudio");
const ML = set("tensorflow", "jax", "jaxlib", "keras", "transformers");
const DS = set("numpy", "pandas", "scipy", "sklearn", "matplotlib", "polars", "seaborn", "statsmodels", "pyarrow");
const PARALLEL = set("multiprocessing", "joblib", "concurrent", "ray", "dask");
const GPU_MODS = set("cupy", "pycuda");
const PYTHON_TOOLS = set("pip", "pip3", "pytest", "jupyter", "uv", "poetry");
const NODE_TOOLS = set("node", "nodejs", "npm", "npx", "yarn", "pnpm");
const PYTHON_FILES = set("requirements.txt", "pyproject.toml", "setup.py", "pipfile");
const CUDA_MARKERS = [".cuda(", "torch.cuda", "'cuda", '"cuda', "nvidia-smi"];
const PARALLEL_MARKERS = ["n_jobs=-1", "worker_threads", "nproc", "xargs -p", "make -j"];
const DS_INSTALL = { sklearn: "scikit-learn" };
const WORD_SEPS = new Set(" \t\n\r;&|()<>'\"`");
const MIB = 1024 * 1024;

/**
 * The rule set. `files` are `{ path, size }`, `texts` maps a path to its source,
 * `bounds` and `gpuClasses` are GET /v1/job-size fields. Returns
 * `{ runtime, jobClass, cpu, ramMb, reasons, problems, install }`.
 */
export function infer(command, { files = [], texts = {}, packages = [], installs = false, dataBytes = 0, defaultRuntime = "node", bounds = {}, gpuClasses = [] } = {}) {
  const cmd = command.toLowerCase();
  const textItems = Object.entries(texts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lang = language(cmd, files, textItems);
  const mods = modules(cmd, textItems, packages);
  const scan = cmd + textItems.map(([, t]) => "\n" + t.toLowerCase()).join("");
  const has = (group) => [...mods].some((m) => group.has(m));
  const torch = has(TORCH), ml = has(ML), ds = has(DS);
  const parallel = has(PARALLEL) || PARALLEL_MARKERS.some((m) => scan.includes(m));
  let cuda = has(GPU_MODS) || CUDA_MARKERS.some((m) => scan.includes(m));
  for (const p of packages) {
    const lp = p.toLowerCase();
    if (pkgName(lp).startsWith("cupy") || lp.includes("[cuda")) cuda = true;
  }
  if (!cuda) {
    // A library that only runs with CUDA (cuda_libs.json): its import, package,
    // file (*.cu, TensorRT engines), command or call.
    const named = { ...(texts ?? {}) };
    for (const f of files) {
      const p = String(f.path ?? "");
      if (!Object.hasOwn(named, p)) named[p] = null;
    }
    cuda = detectCudaLibs(command, named, packages).some((lib) => lib.cuda);
  }
  installs = installs || packages.length > 0;

  const plan = { runtime: "", jobClass: "", cpu: 0, ramMb: 0, reasons: [], problems: [], install: [] };
  if (cuda) {
    if (installs) plan.problems.push("gpu_needs_network");
    else if (!gpuClasses?.length) plan.problems.push("gpu_unpriced");
    else {
      plan.jobClass = pickGpu(gpuClasses);
      plan.runtime = lang === "python" || torch ? "pytorch" : "cuda";
      plan.reasons.push("gpu");
      if (torch) plan.reasons.push("torch");
      return plan;
    }
  }
  if (torch) {
    plan.runtime = "pytorch";
    plan.reasons.push("torch");
  } else if (lang === "python" && ds && !installs) plan.runtime = "datascience";
  else if (lang === "python" || lang === "node") plan.runtime = lang;
  else plan.runtime = defaultRuntime || "python";
  if (ds) plan.install = [...mods].sort().filter((m) => DS.has(m)).map((m) => DS_INSTALL[m] ?? m);

  let cpu = 1, ram = 2048;
  if (ds) {
    [cpu, ram] = [2, 4096];
    plan.reasons.push("data_science");
  }
  if (torch || ml) {
    [cpu, ram] = [4, 8192];
    plan.reasons.push("ml");
  }
  if (parallel) {
    [cpu, ram] = [Math.max(cpu, 4), Math.max(ram, 4096)];
    plan.reasons.push("parallel");
  }
  let data = BigInt(Math.max(Number(dataBytes) || 0, 0));
  for (const f of files) data += BigInt(Math.max(Number(f.size) || 0, 0));
  let dataNeed = 0;
  if (data > 0n) {
    dataNeed = 1024 + Number((2n * data + BigInt(MIB) - 1n) / BigInt(MIB));
    if (dataNeed > ram) {
      ram = dataNeed;
      plan.reasons.push("data");
    }
  }
  const step = Number(bounds?.ram_step_mb) || 64;
  const maxCpu = Number(bounds?.max_cpu) || 0, minRam = Number(bounds?.min_ram_mb) || 0, maxRam = Number(bounds?.max_ram_mb) || 0;
  if (maxCpu > 0 && cpu > maxCpu) {
    cpu = maxCpu;
    plan.reasons.push("cpu_capped");
  }
  ram = roundUp(ram, step);
  if (minRam > 0 && ram < minRam) ram = roundUp(minRam, step);
  if (maxRam > 0 && ram > maxRam) {
    ram = Math.floor(maxRam / step) * step;
    plan.reasons.push("ram_capped");
    if (dataNeed > maxRam) plan.problems.push("data_exceeds_max_ram");
  }
  plan.cpu = cpu;
  plan.ramMb = ram;
  return plan;
}

function pickGpu(classes) {
  if (classes.some((c) => c.name === "gpu.s")) return "gpu.s";
  let best = classes[0];
  for (const c of classes) {
    const p = Number(c.price_per_tick_micros), bp = Number(best.price_per_tick_micros);
    if (p < bp || (p === bp && c.name < best.name)) best = c;
  }
  return best.name;
}

const roundUp = (v, step) => Math.ceil(v / step) * step;

function words(cmd) {
  const out = [];
  let cur = "";
  for (const ch of cmd) {
    if (WORD_SEPS.has(ch)) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const isPython = (w) => w.startsWith("python") && /^[0-9.]*$/.test(w.slice(6));
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

function language(cmd, files, texts) {
  for (const w of words(cmd)) {
    const base = baseName(w);
    if (isPython(base) || PYTHON_TOOLS.has(base) || base.endsWith(".py")) return "python";
    if (NODE_TOOLS.has(base) || base.endsWith(".js") || base.endsWith(".mjs") || base.endsWith(".cjs")) return "node";
  }
  let node = false;
  for (const p of [...files.map((f) => String(f.path ?? "")), ...texts.map(([p]) => p)]) {
    const base = baseName(p).toLowerCase();
    if (base.endsWith(".py") || PYTHON_FILES.has(base)) return "python";
    if (base === "package.json" || [".js", ".mjs", ".cjs", ".ts"].some((e) => base.endsWith(e))) node = true;
  }
  return node ? "node" : "";
}

function modules(cmd, texts, packages) {
  const out = new Set();
  scanImports(cmd.replaceAll("'", "\n").replaceAll('"', "\n"), out);
  for (const [path, text] of texts) {
    const lower = path.toLowerCase();
    if (lower.endsWith(".py")) scanImports(text.toLowerCase(), out);
    else if (baseName(lower) === "requirements.txt") {
      for (let line of text.toLowerCase().split("\n")) {
        line = line.trim();
        if (!line || line.startsWith("#") || line.startsWith("-")) continue;
        addPackage(line, out);
      }
    }
  }
  for (const p of packages) addPackage(p.toLowerCase(), out);
  return out;
}

function scanImports(text, out) {
  for (let stmt of text.split(/[\n;]/)) {
    stmt = stmt.trim();
    if (stmt.startsWith("import ")) {
      for (const part of stmt.slice(7).split(",")) {
        const name = topModule(part);
        if (name) out.add(name);
      }
    } else if (stmt.startsWith("from ")) {
      const name = topModule(stmt.slice(5));
      if (name) out.add(name);
    }
  }
}

function topModule(s) {
  s = s.trim();
  const i = s.search(/[ .\t]/);
  if (i >= 0) s = s.slice(0, i);
  return s && /^[a-z_][a-z0-9_]*$/.test(s) ? s : "";
}

function addPackage(spec, out) {
  const name = pkgName(spec);
  if (!name) return;
  out.add(name);
  if (name === "scikit-learn") out.add("sklearn");
}

function pkgName(spec) {
  const i = spec.search(/[<>=!~[; @]/);
  if (i >= 0) spec = spec.slice(0, i);
  return spec.trim().replaceAll("_", "-");
}

/**
 * The price of a size or GPU class over `timeoutS`, with the coordinator's published
 * rates and rounding. Micros of `currency` (1,000,000 = $1). `null` when the class has
 * no published price.
 */
export function estimate(info, { cpu = 0, ramMb = 0, jobClass = "", timeoutS = 3600 } = {}) {
  const tickS = Number(info.tick_seconds) || 30;
  let tick;
  if (jobClass) {
    const c = (info.gpu_classes ?? []).find((x) => x.name === jobClass);
    if (!c) return null;
    tick = BigInt(c.price_per_tick_micros);
  } else {
    if (cpu <= 0 || ramMb <= 0) return null;
    const num = (BigInt(cpu) * BigInt(info.cpu_price_per_hour_micros) * 1024n + BigInt(ramMb) * BigInt(info.ram_price_per_gb_hour_micros)) * BigInt(tickS);
    const den = 1024n * 3600n;
    tick = (num + den - 1n) / den;
  }
  const ticks = timeoutS > 0 ? BigInt(Math.ceil(timeoutS / tickS)) : 0n;
  return {
    tickMicros: Number(tick),
    hourlyMicros: Number((tick * 3600n) / BigInt(tickS)),
    maxMicros: Number(tick * ticks),
    timeoutS,
    tickSeconds: tickS,
    currency: info.currency ?? "USD",
  };
}

function gib(mb) {
  return mb % 1024 === 0 ? `${mb / 1024} GiB` : `${(mb / 1024).toFixed(2)} GiB`;
}
function duration(s) {
  if (s % 3600 === 0) return `${s / 3600} hour${s === 3600 ? "" : "s"}`;
  if (s % 60 === 0) return `${s / 60} minutes`;
  return `${s} seconds`;
}

/** One line for the pick and its price, then a line per reason or problem. */
export function describe(plan, formatUsd) {
  const size = plan.jobClass ? `GPU class ${plan.jobClass}` : `${plan.cpu} CPU${plan.cpu === 1 ? "" : "s"}, ${gib(plan.ramMb)} memory`;
  const where = plan.submit?.image ?? plan.runtime;
  let line = `pogoro auto: ${size}, ${where}`;
  if (plan.estimate == null) line += "; the coordinator publishes no price for this class, so none can be shown";
  else line += `; about ${formatUsd(plan.estimate.hourlyMicros)}/hour, up to ${formatUsd(plan.estimate.maxMicros)} if it runs the full ${duration(plan.estimate.timeoutS)}`;
  const notes = [...plan.reasons.map((r) => REASONS[r] ?? r), ...plan.problems.map((p) => PROBLEMS[p] ?? p)];
  return line + notes.map((n) => "\n  " + n).join("");
}
