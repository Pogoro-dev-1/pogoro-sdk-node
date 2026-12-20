// CUDA-native libraries: find the ones a job uses, and how each one runs.
//
//   import { cudaLibs } from "pogoro";
//   for (const lib of cudaLibs.detect("python train.py", { "train.py": source }, ["cupy"])) {
//     console.log(lib.id, lib.cpu, lib.found);
//   }
//
// The table is data, in cuda_libs.json beside this file (a copy of
// pogoro-sdk-python's tests/shared/cuda_libs.json, pinned by the tests). Each
// library says how it runs without a GPU (`cpu`):
//
// * "standin": the CUDA fallback gives it a CPU stand-in,
// * "native": the library runs on CPUs by itself,
// * "none": it needs a real GPU,
//
// and what a GPU job installs for it (`gpuPackages`, `indexUrl`): GPU jobs have
// no network, so `Client.run` installs them in a setup job first. The rules are
// the same as in the Python SDK.
import { CUDA_LIBS_JSON } from "./data.js";
import { builtin } from "./platform.js";

/** How much of the job's files detection reads: at most 16 source files, and the first 64 KiB of each. */
export const MAX_TEXTS = 16;
export const MAX_TEXT_BYTES = 64 << 10;

const SOURCE_EXT = [".py", ".pyx", ".pyi", ".ipynb", ".sh", ".bash", ".cfg", ".toml", ".yaml", ".yml", ".json", ".txt",
  ".cu", ".cuh", ".cpp", ".cc", ".h"];
const WORD_SEPS = new Set(" \t\n\r;&|()<>'\"`");
const IDENT = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;

let TABLE = null;

function load() {
  TABLE ??= JSON.parse(CUDA_LIBS_JSON);
  return TABLE;
}

function lib(entry, found = [], cuda = false) {
  const gpu = entry.gpu ?? {};
  return Object.freeze({
    id: entry.id,
    title: entry.title,
    cpu: entry.cpu,
    standin: entry.standin ?? "",
    gpuPackages: Object.freeze([...(gpu.packages ?? [])]),
    indexUrl: gpu.index_url ?? "",
    hosts: Object.freeze([...(gpu.hosts ?? [])]),
    env: Object.freeze({ ...(gpu.env ?? {}) }),
    buildIsolation: gpu.build_isolation ?? true,
    note: gpu.note ?? "",
    // What named it: "import cupy", "package cupy-cuda12x", "file k.cu", ...
    found: Object.freeze([...found]),
    // True when what named it means CUDA (a CUDA-only import, package, file,
    // command or call), not just a library that also runs on CPUs.
    cuda,
    // True for a library that needs a real GPU (cpu "none").
    needsGpu: entry.cpu === "none",
    raw: entry,
  });
}

/** Every library in the table, in order. */
export function table() {
  return load().libraries.map((e) => lib(e));
}

/** What a runtime image already has, by table id or package name ([] for an image the table does not know). */
export function imagePackages(image) {
  return [...(load().images?.[image] ?? [])];
}

// -- reading the job -------------------------------------------------------------

const norm = (name) => name.trim().toLowerCase().replaceAll("_", "-").replaceAll(".", "-");
const baseName = (p) => {
  const s = String(p).replaceAll("\\", "/");
  return s.slice(s.lastIndexOf("/") + 1);
};

/** [name, extras, rest] of a requirement such as "jax[cuda12]>=0.4". */
export function splitSpec(spec) {
  const s = spec.trim();
  let cut = s.search(/[<>=!~[; @]/);
  if (cut < 0) cut = s.length;
  const name = s.slice(0, cut);
  let rest = s.slice(cut);
  let extras = [];
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end > 0) {
      extras = rest.slice(1, end).split(",").filter((x) => x.trim()).map(norm);
      rest = rest.slice(end + 1);
    }
  }
  return [name.trim(), extras, rest];
}

const globCache = new Map();
/** Shell-style pattern match (`*`, `?`, `[seq]`, `[!seq]`), case-sensitive, as Python's fnmatchcase. */
function fnmatch(name, pattern) {
  let re = globCache.get(pattern);
  if (!re) {
    let out = "";
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === "*") out += "[\\s\\S]*";
      else if (c === "?") out += "[\\s\\S]";
      else if (c === "[") {
        let j = i + 1;
        if (pattern[j] === "!") j++;
        if (pattern[j] === "]") j++;
        while (j < pattern.length && pattern[j] !== "]") j++;
        if (j >= pattern.length) out += "\\[";
        else {
          let body = pattern.slice(i + 1, j).replaceAll("\\", "\\\\");
          if (body.startsWith("!")) body = "^" + body.slice(1);
          else if (body.startsWith("^")) body = "\\" + body;
          out += "[" + body + "]";
          i = j;
        }
      } else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
    re = new RegExp("^" + out + "$", "u");
    globCache.set(pattern, re);
  }
  return re.test(name);
}

/** Whether package spec `spec` matches `pattern` (a name with `*`, and optional extras such as "jax[cuda*]"). */
export function matches(spec, pattern) {
  const [name, extras] = splitSpec(spec);
  const [pname, pextras] = splitSpec(pattern);
  if (!fnmatch(norm(name), norm(pname))) return false;
  return pextras.every((p) => extras.some((e) => fnmatch(e, p)));
}

const dotted = (name) => Boolean(name) && name.split(".").every((p) => IDENT.test(p));

/** Dotted module names a Python source imports (`from a.b import c` gives a.b and a.b.c). */
function imports(text) {
  const out = [];
  for (let stmt of text.replaceAll(";", "\n").split("\n")) {
    stmt = stmt.trim();
    if (stmt.startsWith("import ")) {
      for (const part of stmt.slice(7).split(",")) {
        const name = part.trim().split(" ")[0];
        if (dotted(name)) out.push(name);
      }
    } else if (stmt.startsWith("from ")) {
      const words = stmt.slice(5).replaceAll("(", " ").replaceAll(")", " ").split(/\s+/).filter(Boolean);
      if (words.length >= 3 && words[1] === "import" && dotted(words[0])) {
        out.push(words[0]);
        for (const part of words.slice(2).join(" ").split(",")) {
          const sub = part.trim().split(" ")[0];
          if (sub && sub !== "*" && IDENT.test(sub)) out.push(words[0] + "." + sub);
        }
      }
    }
  }
  return out;
}

function words(line) {
  const out = [];
  let cur = "";
  for (const ch of line) {
    if (WORD_SEPS.has(ch)) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function requirements(text) {
  const out = [];
  for (let line of text.split("\n")) {
    line = line.split(" #")[0].trim();
    if (line && !line.startsWith("#") && !line.startsWith("-")) out.push(line);
  }
  return out;
}

// Paths are read with node:fs where the runtime has it; elsewhere they are skipped.
function readHead(path) {
  const fs = builtin("fs");
  if (!fs) throw new Error("no file system");
  const fd = fs.openSync(path, "r");
  try {
    const buf = new Uint8Array(MAX_TEXT_BYTES);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return new TextDecoder().decode(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** [every path, Map path -> text] with at most MAX_TEXTS texts of MAX_TEXT_BYTES each. */
function readFiles(files) {
  const texts = new Map();
  if (files == null) return [[], texts];
  if (typeof files === "string") throw new TypeError("files must be { path: source } or an array of paths");
  if (files instanceof Map || !(Symbol.iterator in Object(files))) {
    const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
    const map = new Map(entries.map(([p, t]) => [String(p), t]));
    const paths = [...map.keys()].sort(byCodePoint);
    for (const p of paths) {
      const text = map.get(p);
      if (typeof text === "string" && texts.size < MAX_TEXTS) texts.set(p, text.slice(0, MAX_TEXT_BYTES));
    }
    return [paths, texts];
  }
  const paths = Array.from(files, String).sort(byCodePoint);
  for (const p of paths) {
    if (texts.size >= MAX_TEXTS) break;
    const base = baseName(p).toLowerCase();
    if (!(SOURCE_EXT.some((e) => base.endsWith(e)) || base.startsWith("requirements"))) continue;
    try {
      texts.set(p, readHead(p));
    } catch {
      // unreadable: skipped
    }
  }
  return [paths, texts];
}

function notebookCode(text) {
  let nb;
  try {
    nb = JSON.parse(text);
  } catch {
    nb = undefined;
  }
  if (!nb || typeof nb !== "object" || Array.isArray(nb)) return text.replaceAll("\\n", "\n").replaceAll('"', "\n");
  const out = [];
  for (const cell of Array.isArray(nb.cells) ? nb.cells : []) {
    if (cell && typeof cell === "object" && cell.cell_type === "code") {
      const src = cell.source ?? "";
      out.push(Array.isArray(src) ? src.map(String).join("") : String(src));
    }
  }
  return out.join("\n");
}

/**
 * The table's libraries a job uses, in table order.
 *
 * `command` is the job's command (a shell line or an array). `files` is either
 * `{ path: source }` (as `sources` in `run`) or an array of paths to read here;
 * at most MAX_TEXTS files and MAX_TEXT_BYTES of each are read. Python files are
 * read for imports and calls, requirements*.txt for packages, and every path is
 * matched against file patterns such as *.cu. `packages` are package specs
 * (`packages` in `run`).
 */
export function detect(command = "", files = null, packages = null) {
  const line = command == null ? "" : typeof command === "string" ? command : Array.from(command, String).join(" ");
  const [paths, texts] = readFiles(files);
  const mods = imports(line.replaceAll("'", "\n").replaceAll('"', "\n"));
  const pkgs = Array.from(packages ?? [], String);
  const scan = [line];
  for (const p of [...texts.keys()].sort(byCodePoint)) {
    let text = texts.get(p);
    const base = baseName(p).toLowerCase();
    if (base.startsWith("requirements") && base.endsWith(".txt")) {
      pkgs.push(...requirements(text));
      continue;
    }
    if (base.endsWith(".ipynb")) text = notebookCode(text);
    if ([".py", ".pyx", ".ipynb"].some((e) => base.endsWith(e))) mods.push(...imports(text));
    scan.push(text);
  }
  const cmdWords = new Set(words(line).map(baseName));
  const bases = paths.map(baseName);
  const under = (m) => (x) => x === m || x.startsWith(m + ".");
  const out = [];
  for (const entry of load().libraries) {
    const found = [];
    let cuda = false;
    for (const m of entry.imports ?? []) {
      if (mods.some(under(m))) {
        found.push("import " + m);
        cuda = true;
      }
    }
    for (const pattern of entry.packages ?? []) {
      const hit = pkgs.find((s) => matches(s, pattern));
      if (hit !== undefined) {
        found.push("package " + splitSpec(hit)[0]);
        cuda = true;
      }
    }
    for (const pattern of entry.files ?? []) {
      const hit = bases.find((b) => fnmatch(b.toLowerCase(), pattern));
      if (hit !== undefined) {
        found.push("file " + hit);
        cuda = true;
      }
    }
    for (const word of entry.commands ?? []) {
      if (cmdWords.has(word)) {
        found.push("command " + word);
        cuda = true;
      }
    }
    for (const marker of entry.markers ?? []) {
      if (scan.some((t) => t.includes(marker))) {
        found.push("uses " + marker);
        cuda = true;
      }
    }
    for (const m of entry.uses ?? []) {
      if (mods.some(under(m))) found.push("import " + m);
      else if (pkgs.some((s) => matches(s, m))) found.push("package " + m);
    }
    if (found.length) out.push(lib(entry, [...new Set(found)], cuda));
  }
  return out;
}

/**
 * A package spec as a GPU job installs it: a CPU-only spelling becomes the
 * library's CUDA 12 one with the same version ("cupy==13.3" gives
 * "cupy-cuda12x==13.3", "onnxruntime" gives "onnxruntime-gpu"); others are kept.
 */
export function gpuSpec(spec) {
  for (const entry of load().libraries) {
    const gpu = entry.gpu?.packages ?? [];
    if (!gpu.length) continue;
    if ((entry.replace ?? []).some((p) => matches(spec, p))) {
      const main = gpu[0];
      const [name, extras, rest] = splitSpec(spec);
      if (norm(name) === norm(splitSpec(main)[0]) && extras.length) return spec; // the CUDA spelling already, with its own extras
      return main + rest;
    }
  }
  return spec;
}

/** The libraries that need a real GPU (cpu "none"). */
export function needsGpu(libs) {
  return Array.from(libs).filter((l) => l.needsGpu);
}
