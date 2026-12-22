// Packages for GPU jobs.
//
// A GPU job runs with no network, so it cannot install packages when it starts.
// `Client.run` installs them first in a setup job: a CPU job on the same image,
// with network limited to the package registries, that installs the packages
// (for CUDA 12, with the spellings in cuda_libs.json) into a directory and writes
// it, packed, as two artifacts. The GPU job waits for it (`after`), takes the
// artifacts as inputs, and a shell prefix unpacks them and puts them on
// PYTHONPATH, PATH and LD_LIBRARY_PATH before the command runs.
//
// The artifacts are named from a hash of the image, architecture and packages,
// so the next GPU job with the same packages reuses them and needs no setup job.
//
// The prefix and the setup command are the same in every Pogoro SDK and the CLI
// (pinned in test/shared/gpu_setup.json).
import { utf8Length } from "./platform.js";
import { sha256Hex } from "./sha256.js";
import { gpuSpec, imagePackages, matches, splitSpec } from "./cuda_libs.js";
import { PYPI_HOSTS, shellQuote } from "./runtimes.js";

/** Where the packages are installed in the setup job and unpacked in the GPU job. */
export const PKGS_DIR = "/tmp/pgr-pkgs";
/** The GPU job's inputs: the packed directory in at most two parts. */
export const PARTS = Object.freeze(["/work/pgr-pkgs/part0", "/work/pgr-pkgs/part1"]);
/** A job file holds at most 256 MiB, and a job takes in at most 512 MiB. */
export const PART_BYTES = 256 * 1024 * 1024;
export const TOTAL_BYTES = 512 * 1024 * 1024;
export const ARTIFACT_PREFIX = "pgr-pkgs-";
/** Bumped when the layout of the packed directory changes, so old artifacts are not reused. */
export const LAYOUT = 1;
const SETUP_CPU = 2, SETUP_RAM_MB = 4096, SETUP_TIMEOUT_S = 3600;
const DEFAULT_ARCH = "amd64";
// The longest command argument a job takes.
const MAX_ARG_BYTES = 4096;

// The setup job: install, pack, refuse a pack over the limit, split in two.
const PACK = [
  "import os, sys, tarfile",
  `src, out = '${PKGS_DIR}', '/work/out'`,
  "os.makedirs(src, exist_ok=True)",
  "os.makedirs(out, exist_ok=True)",
  "tmp = '/tmp/pgr-pkgs.tgz'",
  "with tarfile.open(tmp, 'w:gz', compresslevel=6) as t:",
  "    t.add(src, arcname='.')",
  "n = os.path.getsize(tmp)",
  `if n > ${TOTAL_BYTES}:`,
  `    sys.exit('pogoro: the packages take %d MiB packed, over the ${TOTAL_BYTES / 1024 / 1024} MiB a job can take in; '`,
  "             'build an image with them and run it with image=' % (n >> 20))",
  "with open(tmp, 'rb') as f:",
  "    for i in range(2):",
  "        part = os.path.join(out, 'part%d' % i)",
  "        with open(part + '.tmp', 'wb') as w:",
  `            left = ${PART_BYTES}`,
  "            while left:",
  "                b = f.read(min(left, 1 << 20))",
  "                if not b:",
  "                    break",
  "                w.write(b)",
  "                left -= len(b)",
  "        os.replace(part + '.tmp', part)",
  "print('pogoro: packages ready, %d MiB packed' % (n >> 20), file=sys.stderr)",
  "",
].join("\n");

/**
 * The GPU job's prefix: unpack the packages, then point Python, the shell and the
 * loader at them. LD_LIBRARY_PATH keeps what the host set first (the GPU driver's
 * libraries), then the CUDA libraries pip installed (nvidia/x/lib, tensorrt_libs);
 * if no directory on it has libcuda.so.1, the first standard place that has it is
 * put first.
 */
export const UNPACK_PREFIX =
  "{ mkdir -p " + PKGS_DIR + " && cat " + PARTS.join(" ") + " | tar -xzf - -C " + PKGS_DIR + " && rm -f " +
  PARTS.join(" ") + "; } || { echo 'pogoro: the packages for this GPU job could not be unpacked' >&2; exit 1; }; " +
  "for d in " + PKGS_DIR + "/lib/python3*/site-packages " + PKGS_DIR + "/lib/python3*/dist-packages " +
  PKGS_DIR + "/local/lib/python3*/dist-packages; do [ -d \"$d\" ] || continue; " +
  "PYTHONPATH=\"$d${PYTHONPATH:+:$PYTHONPATH}\"; " +
  "for l in \"$d\"/nvidia/*/lib \"$d\"/tensorrt_libs; do " +
  "[ -d \"$l\" ] && LD_LIBRARY_PATH=\"${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}$l\"; done; done; " +
  "[ -d " + PKGS_DIR + "/bin ] && PATH=\"" + PKGS_DIR + "/bin:$PATH\"; " +
  "c=; for l in $(printf '%s' \"$LD_LIBRARY_PATH\" | tr ':' ' '); do [ -e \"$l/libcuda.so.1\" ] && c=1; done; " +
  "[ -n \"$c\" ] || for l in /usr/lib/wsl/lib /usr/local/nvidia/lib64 /usr/local/nvidia/lib; do " +
  "if [ -e \"$l/libcuda.so.1\" ]; then LD_LIBRARY_PATH=\"$l${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}\"; break; fi; done; " +
  "export PYTHONPATH PATH LD_LIBRARY_PATH; ";

// Code point order (as Python and Rust sort strings), not UTF-16 unit order: they differ
// only between a character above U+FFFF and one from U+E000 to U+FFFF.
const byCodePoint = (a, b) => {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
};

// JSON the way Python's json.dumps writes it (", " and ": ", ASCII only), so the
// key is the same in every SDK.
function pyJson(v) {
  if (Array.isArray(v)) return "[" + v.map(pyJson).join(", ") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort(byCodePoint).map((k) => pyJson(k) + ": " + pyJson(v[k])).join(", ") + "}";
  }
  if (typeof v === "string") {
    return JSON.stringify(v).replace(/[^\0-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  return JSON.stringify(v);
}

/** The packages a GPU job needs installed, and where they come from. */
export class PackageSet {
  constructor({ image, arch = DEFAULT_ARCH, packages, indexUrls = [], hosts = [], buildIsolation = true, env = {} }) {
    this.image = image;
    this.arch = arch;
    this.packages = Object.freeze([...packages]);
    this.indexUrls = Object.freeze([...indexUrls]);
    this.hosts = Object.freeze([...hosts]);
    this.buildIsolation = buildIsolation;
    this.env = Object.freeze({ ...env });
    Object.freeze(this);
  }

  /** 24 hex characters from the image, architecture, packages and where they come from. */
  get key() {
    const raw = pyJson({
      layout: LAYOUT, image: this.image, arch: this.arch, packages: [...this.packages].sort(byCodePoint),
      index_urls: [...this.indexUrls].sort(byCodePoint), build_isolation: this.buildIsolation,
    });
    return sha256Hex(raw).slice(0, 24);
  }

  /** The two artifacts the setup job writes and the GPU job reads. */
  get artifacts() {
    const k = this.key;
    return [`${ARTIFACT_PREFIX}${k}-0`, `${ARTIFACT_PREFIX}${k}-1`];
  }
}

/**
 * What a GPU job on `image` needs installed: `packages` in their CUDA 12 spelling,
 * plus, on a runtime image (`knownImage`), the GPU packages of the detected
 * libraries the image does not have. null when there is nothing.
 */
export function packageSet(image, packages, libs, { knownImage, arch } = {}) {
  const given = [...(packages ?? [])];
  const user = given.map(gpuSpec);
  const have = new Set(knownImage ? imagePackages(image) : []);
  const pkgs = [...user];
  const used = [];
  for (const lib of libs) {
    const raw = lib.raw;
    const patterns = [...(raw.packages ?? []), ...(raw.replace ?? []), ...(raw.uses ?? [])];
    let listed = given.filter((p) => patterns.some((pat) => matches(p, pat)));
    if (!listed.length) listed = user.filter((p) => lib.gpuPackages.some((g) => matches(p, g)));
    if (listed.length) {
      used.push(lib);
      continue;
    }
    if (!knownImage || have.has(lib.id) || !lib.gpuPackages.length) continue;
    if (lib.gpuPackages.every((g) => have.has(splitSpec(g)[0].toLowerCase()))) continue;
    used.push(lib);
    const add = lib.gpuPackages.filter((g) => !pkgs.includes(g));
    pkgs.push(...add);
  }
  if (!pkgs.length) return null;
  const urls = [], hosts = [...PYPI_HOSTS], env = {};
  let isolation = true;
  for (const lib of used) {
    if (lib.indexUrl && !urls.includes(lib.indexUrl)) urls.push(lib.indexUrl);
    const extra = lib.indexUrl ? [hostname(lib.indexUrl)] : [];
    for (const h of [...lib.hosts, ...extra]) if (h && !hosts.includes(h)) hosts.push(h);
    Object.assign(env, lib.env);
    isolation = isolation && lib.buildIsolation;
  }
  const sortedEnv = Object.fromEntries(Object.entries(env).sort(([a], [b]) => byCodePoint(a, b)));
  return new PackageSet({ image, arch: arch || DEFAULT_ARCH, packages: pkgs, indexUrls: urls, hosts, buildIsolation: isolation, env: sortedEnv });
}

function hostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** The setup job's shell line. */
export function setupCommand(ps) {
  let line = "python -m pip install --quiet --disable-pip-version-check --no-input --root-user-action=ignore --prefix " + shellQuote(PKGS_DIR);
  for (const url of ps.indexUrls) line += " --extra-index-url " + shellQuote(url);
  if (!ps.buildIsolation) line += " --no-build-isolation";
  line += " -- " + ps.packages.map(shellQuote).join(" ") + " 1>&2";
  return "set -e; " + line + "; python -c " + shellQuote(PACK);
}

/** The POST /v1/jobs body of the setup job. */
export function setupJob(ps, projectId) {
  const line = setupCommand(ps);
  if (utf8Length(line) > MAX_ARG_BYTES) {
    throw new RangeError(`${ps.packages.length} packages are too many to install for one GPU job; build an image with them and run it with image`);
  }
  const [a0, a1] = ps.artifacts;
  return {
    image: ps.image, command: ["sh", "-c", line], cpu: SETUP_CPU, ram_mb: SETUP_RAM_MB, timeout_s: SETUP_TIMEOUT_S,
    arch: ps.arch, network: "egress-allowlist", egress_allow: [...ps.hosts], project_id: projectId,
    outputs: [{ path: "/work/out/part0", artifact: a0 }, { path: "/work/out/part1", artifact: a1 }],
  };
}

/**
 * The GPU job's body with the packages as inputs, unpacked before its command
 * runs, and (when a setup job builds them) waiting for it.
 */
export function addPackages(body, ps, projectId, after = null) {
  const out = { ...body };
  if (out.project_id != null && out.project_id !== projectId) throw new RangeError("the job's project_id and the packages' project differ");
  out.project_id = projectId;
  out.inputs = [...(out.inputs ?? []), ...ps.artifacts.map((artifact, i) => ({ artifact, path: PARTS[i] }))];
  if (after) out.after = [...(out.after ?? []), after];
  const argv = [...out.command];
  const line = argv.length === 3 && argv[0] === "sh" && argv[1] === "-c" ? argv[2] : "exec " + argv.map(shellQuote).join(" ");
  out.command = ["sh", "-c", UNPACK_PREFIX + line];
  if (Object.keys(ps.env).length) out.env = { ...ps.env, ...(out.env ?? {}) };
  return out;
}
