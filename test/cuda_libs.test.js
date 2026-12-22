// CUDA libraries: the table, detection, refusals before submit and packages for GPU
// jobs (setup job, cache, prefix). The same cases as pogoro-sdk-python's
// tests/test_cuda_libs.py. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, PogoroError, RUNTIMES, cudaLibs, gpuSetup, inferAuto } from "../src/node.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url));
const PYTORCH = RUNTIMES.pytorch.image;
const ids = (...a) => Object.fromEntries(cudaLibs.detect(...a).map((l) => [l.id, l]));

// -- the table ---------------------------------------------------------------------
test("the shipped table is the pinned one", () => {
  assert.ok(read("../src/cuda_libs.json").equals(read("./shared/cuda_libs.json")),
    "copy tests/shared/cuda_libs.json from pogoro-sdk-python to test/shared/ and src/cuda_libs.json");
});

test("the setup job and prefix are the pinned ones", () => {
  const pin = JSON.parse(read("./shared/gpu_setup.json"));
  const copy = "gpu_setup changed: copy tests/shared/gpu_setup.json from pogoro-sdk-python and match it";
  assert.equal(gpuSetup.UNPACK_PREFIX, pin.unpack_prefix, copy);
  assert.deepEqual([gpuSetup.PARTS, gpuSetup.PKGS_DIR, gpuSetup.LAYOUT, gpuSetup.PART_BYTES, gpuSetup.TOTAL_BYTES, gpuSetup.ARTIFACT_PREFIX],
    [pin.parts, pin.pkgs_dir, pin.layout, pin.part_bytes, pin.total_bytes, pin.artifact_prefix], copy);
  const ex = pin.example;
  const libs = cudaLibs.detect("python video.py", ex.sources, ex.packages);
  assert.deepEqual(libs.map((l) => l.id), ex.detected);
  const ps = gpuSetup.packageSet(ex.image, ex.packages, libs, { knownImage: true });
  assert.deepEqual([ps.key, [...ps.packages], [...ps.indexUrls], ps.artifacts], [ex.key, ex.install, ex.index_urls, ex.artifacts]);
  assert.deepEqual(gpuSetup.setupJob(ps, "proj-1"), ex.setup_job, copy);
  const gpu = gpuSetup.addPackages({ image: ex.image, class: "gpu.s", command: ["sh", "-c", "python video.py"] }, ps, "proj-1", "job-setup");
  assert.deepEqual(gpu, ex.gpu_job, copy);
});

test("entries are well formed", () => {
  const libs = cudaLibs.table();
  const all = libs.map((l) => l.id);
  assert.equal(all.length, new Set(all).size);
  for (const l of libs) {
    assert.ok(["standin", "native", "none"].includes(l.cpu), l.id);
    assert.equal(Boolean(l.standin), l.cpu === "standin", l.id);
    assert.ok(l.indexUrl === "" || l.indexUrl.startsWith("https://"), l.id);
    assert.ok(["imports", "uses", "packages", "files", "commands", "markers"].some((k) => l.raw[k]?.length), l.id);
    for (const k of Object.keys(l.raw)) {
      assert.ok(["id", "title", "imports", "uses", "packages", "replace", "files", "commands", "markers", "cpu", "standin", "gpu"].includes(k), l.id);
    }
  }
  for (const want of ["cupy", "numba-cuda", "pycuda", "dali", "tensorrt", "onnxruntime-gpu", "xformers", "flash-attn",
    "bitsandbytes", "triton", "apex", "deepspeed", "vllm", "cudf", "cuml", "jax-cuda", "tensorflow-gpu",
    "torch-cuda-extension", "mmcv-ops", "faiss-gpu"]) {
    assert.ok(all.includes(want), want);
  }
});

// -- detection ---------------------------------------------------------------------
test("imports, packages, files, commands and calls", () => {
  const got = ids("python run.py", {
    "run.py": "import cupy as cp\nfrom numba import cuda\nfrom nvidia.dali import fn\nimport pycuda.autoinit\n",
    "k/add.cu": "__global__ void add() {}",
    "requirements.txt": "onnxruntime-gpu==1.20  # inference\n-r other.txt\n",
  }, ["jax[cuda12]"]);
  assert.deepEqual(new Set(Object.keys(got)), new Set(["cupy", "numba-cuda", "dali", "pycuda", "torch-cuda-extension", "onnxruntime-gpu", "jax-cuda"]));
  assert.deepEqual(got.cupy.found, ["import cupy"]);
  assert.deepEqual(got["torch-cuda-extension"].found, ["file add.cu"]);
  assert.deepEqual(got["onnxruntime-gpu"].found, ["package onnxruntime-gpu"]);
  assert.ok(Object.values(got).every((l) => l.cuda));
  assert.ok("tensorrt" in ids("trtexec --onnx=m.onnx --saveEngine=m.engine"));
  assert.ok("tensorrt" in ids("python run.py", ["models/m.engine"]));
  assert.ok("vllm" in ids(["vllm", "serve", "m"]));
});

test("a library that also runs on CPUs is not CUDA", () => {
  let got = ids("python a.py", { "a.py": "import tensorflow as tf\nimport onnxruntime\n" });
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.cuda])), { "onnxruntime-gpu": false, "tensorflow-gpu": false });
  got = ids("python a.py", { "a.py": "import onnxruntime as o\no.InferenceSession('m', providers=['CUDAExecutionProvider'])" });
  assert.ok(got["onnxruntime-gpu"].cuda);
  assert.deepEqual(ids("python a.py", { "a.py": "import numpy\nimport torch\n" }), {});
});

test("command-line Python and notebooks", () => {
  assert.ok("xformers" in ids("python -c 'import xformers.ops as x'"));
  const nb = JSON.stringify({ cells: [{ cell_type: "code", source: ["import flash_attn\n", "x = 1\n"] }, { cell_type: "markdown", source: "import tensorrt" }] });
  assert.deepEqual(Object.keys(ids("jupyter nbconvert --execute a.ipynb", { "a.ipynb": nb })), ["flash-attn"]);
});

test("reads paths with caps", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "pgr-cuda-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const paths = [];
  for (let i = 0; i < cudaLibs.MAX_TEXTS + 4; i++) {
    const p = join(tmp, `m${String(i).padStart(2, "0")}.py`);
    writeFileSync(p, i === cudaLibs.MAX_TEXTS + 2 ? "import cupy\n" : "x = 1\n");
    paths.push(p);
  }
  const big = join(tmp, "a_big.py");
  writeFileSync(big, "#".repeat(cudaLibs.MAX_TEXT_BYTES) + "\nimport pycuda\n");
  assert.deepEqual(cudaLibs.detect("python a.py", [big, ...paths]), []);
  assert.deepEqual(cudaLibs.detect("python a.py", paths.slice(-3)).map((l) => l.id), ["cupy"]);
});

test("GPU spellings", () => {
  for (const [spec, want] of [["cupy==13.3", "cupy-cuda12x==13.3"], ["cupy-cuda11x", "cupy-cuda12x"],
    ["onnxruntime>=1.18", "onnxruntime-gpu>=1.18"], ["jax", "jax[cuda12]"], ["jax[cuda12]==0.4.30", "jax[cuda12]==0.4.30"],
    ["tensorflow==2.17", "tensorflow[and-cuda]==2.17"], ["nvidia-dali", "nvidia-dali-cuda120"], ["faiss-cpu", "faiss-gpu-cu12"],
    ["numpy==2.1", "numpy==2.1"], ["torch", "torch"]]) {
    assert.equal(cudaLibs.gpuSpec(spec), want, spec);
  }
});

// -- packages for GPU jobs -----------------------------------------------------------
test("a runtime image gets missing libraries with their index", () => {
  const libs = cudaLibs.detect("python v.py", { "v.py": "import cupy\nimport triton\nfrom nvidia.dali import fn\n" });
  const ps = gpuSetup.packageSet(PYTORCH, ["opencv-python-headless"], libs, { knownImage: true });
  assert.deepEqual(ps.packages, ["opencv-python-headless", "cupy-cuda12x", "nvidia-dali-cuda120"]);
  assert.deepEqual(ps.indexUrls, ["https://pypi.nvidia.com"]);
  assert.ok(ps.hosts.includes("pypi.nvidia.com"));
  // Your own image is assumed to have what it imports.
  assert.equal(gpuSetup.packageSet("me/img:1", null, libs, { knownImage: false }), null);
  assert.equal(gpuSetup.packageSet(PYTORCH, null, cudaLibs.detect("python -c 'import triton'"), { knownImage: true }), null);
  // A library you list keeps your spelling, in its CUDA build.
  const ps2 = gpuSetup.packageSet(PYTORCH, ["cupy==13.3"], libs, { knownImage: true });
  assert.deepEqual(ps2.packages, ["cupy-cuda12x==13.3", "nvidia-dali-cuda120"]);
  assert.notEqual(ps.key, ps2.key);
  assert.equal(ps.key, gpuSetup.packageSet(PYTORCH, ["opencv-python-headless"], libs, { knownImage: true }).key);
});

test("setup job and GPU job", () => {
  const ps = gpuSetup.packageSet(PYTORCH, ["flash-attn"], cudaLibs.detect("x", null, ["flash-attn"]), { knownImage: true });
  const setup = gpuSetup.setupJob(ps, "p1");
  assert.deepEqual([setup.image, setup.network, setup.arch, setup.project_id], [PYTORCH, "egress-allowlist", "amd64", "p1"]);
  assert.ok(setup.egress_allow.includes("github.com"));
  assert.ok(setup.command[2].includes("--no-build-isolation"));
  assert.deepEqual(setup.outputs.map((o) => o.artifact), ps.artifacts);
  const body = gpuSetup.addPackages({ image: PYTORCH, class: "gpu.s", command: ["python", "it's.py"], inputs: [{ artifact: "data", path: "/work/in/d" }] }, ps, "p1", "j0");
  assert.deepEqual(body.after, ["j0"]);
  assert.deepEqual(body.inputs.map((i) => i.path), ["/work/in/d", ...gpuSetup.PARTS]);
  assert.ok(body.command[2].startsWith(gpuSetup.UNPACK_PREFIX));
  assert.ok(body.command[2].endsWith(`exec 'python' 'it'"'"'s.py'`));
  assert.throws(() => gpuSetup.addPackages({ ...body, project_id: "other" }, ps, "p1"), RangeError);
});

test("the prefix unpacks packages in a real shell", (t) => {
  const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
  if (!has("python3") || !has("tar") || !has("gzip")) return t.skip("needs python3, tar and gzip");
  // The job's image has GNU tar; bsdtar (macOS) takes an empty archive without an error,
  // so the check for missing parts below cannot fail there.
  if (!/GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "")) return t.skip("needs GNU tar (bsdtar takes an empty archive)");
  const tmp = mkdtempSync(join(tmpdir(), "pgr-pkgs-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // What the setup job packs: a prefix with a module and a CUDA library directory.
  const site = join(tmp, "src", "lib", "python3.99", "site-packages");
  mkdirSync(join(site, "pgrdemo"), { recursive: true });
  mkdirSync(join(site, "nvidia", "fakelib", "lib"), { recursive: true });
  writeFileSync(join(site, "pgrdemo", "__init__.py"), "VALUE = 42\n");
  mkdirSync(join(tmp, "bin"));
  mkdirSync(join(tmp, "drv"));
  writeFileSync(join(tmp, "drv", "libcuda.so.1"), "");
  const env = { ...process.env, PATH: `${join(tmp, "bin")}:${process.env.PATH}`, LD_LIBRARY_PATH: join(tmp, "drv") };
  delete env.PYTHONPATH;
  spawnSync("ln", ["-s", spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim(), join(tmp, "bin", "python")]);
  const pack = spawnSync("sh", ["-c", `tar -czf - -C '${join(tmp, "src")}' . > '${join(tmp, "all.tgz")}' && head -c 100 '${join(tmp, "all.tgz")}' > '${join(tmp, "part0")}' && tail -c +101 '${join(tmp, "all.tgz")}' > '${join(tmp, "part1")}'`]);
  assert.equal(pack.status, 0, String(pack.stderr));
  let prefix = gpuSetup.UNPACK_PREFIX.replaceAll(gpuSetup.PKGS_DIR, join(tmp, "unpacked"));
  gpuSetup.PARTS.forEach((p, i) => { prefix = prefix.replaceAll(p, join(tmp, `part${i}`)); });
  const run = prefix + "python -c 'import os, pgrdemo; print(pgrdemo.VALUE); print(os.environ[\"LD_LIBRARY_PATH\"])'";
  let out = spawnSync("sh", ["-c", run], { env, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const [value, ld] = out.stdout.trim().split("\n");
  assert.equal(value, "42");
  assert.equal(ld.split(":")[0], join(tmp, "drv")); // the driver's directory stays first
  assert.ok(ld.split(":")[1].endsWith("nvidia/fakelib/lib"), ld);
  // Missing parts stop the job before the command runs.
  out = spawnSync("sh", ["-c", prefix + "echo ran"], { env, encoding: "utf8" });
  assert.notEqual(out.status, 0);
  assert.ok(!out.stdout.includes("ran"));
  assert.match(out.stderr, /could not be unpacked/);
});

// -- run ------------------------------------------------------------------------------
const JOB_SIZE = { max_cpu: 16, min_ram_mb: 128, max_ram_mb: 65536, ram_step_mb: 64, cpu_price_per_hour_micros: 20000, ram_price_per_gb_hour_micros: 5000, tick_seconds: 30, currency: "USD" };
const GPU = [{ name: "gpu.s", price_per_tick_micros: 1667 }];
const REFUSE_GPU = (b) => (b.class ? [403, { code: "identity_required", message: "GPU classes need a verified account" }] : null);

async function fake(t) {
  const st = { posts: [], cancelled: [], ranges: [], artifacts: {}, status: {} };
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const path = req.url.split("?")[0];
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET") {
        if (path === "/v1/job-size") return send(200, { ...JOB_SIZE, ...(st.gpu ? { gpu_classes: GPU } : {}) });
        if (path === "/v1/projects") return send(200, { projects: [{ id: "proj-1", name: "default" }] });
        if (path === "/v1/artifacts") return send(200, { artifacts: Object.keys(st.artifacts).map((n) => ({ id: `a-${n}`, name: n, version: "v1", project_id: "proj-1" })) });
        if (path.startsWith("/v1/artifacts/") && path.endsWith("/get")) return send(200, { url: `${st.url}/blob/${path.split("/")[3].slice(2)}` });
        if (path.startsWith("/blob/")) {
          st.ranges.push(req.headers.range);
          const code = st.artifacts[path.slice(6)] ?? 404;
          res.writeHead(code);
          return res.end(code === 206 ? "x" : "");
        }
        if (path.startsWith("/v1/jobs/") && path.endsWith("/logs")) {
          const jid = path.split("/")[3];
          const after = Number(new URL(req.url, "http://x").searchParams.get("after_seq"));
          const text = jid === "j1" ? "pogoro: the packages take 900 MiB packed\n" : `out ${jid}\n`;
          return send(200, { chunks: after < 1 ? [{ seq: 1, text }] : [], next_seq: 1 });
        }
        if (path.startsWith("/v1/jobs/")) {
          const jid = path.split("/")[3];
          const status = st.status[jid] ?? "succeeded";
          return send(200, { id: jid, status, image: "i", exit_code: status === "succeeded" ? 0 : 1 });
        }
      }
      if (req.method === "POST" && path.endsWith("/cancel")) {
        st.cancelled.push(path.split("/")[3]);
        return send(202, {});
      }
      if (req.method === "POST" && path === "/v1/jobs") {
        const body = JSON.parse(raw);
        st.posts.push(body);
        const got = st.refuse?.(body);
        if (got) return send(got[0], { error: got[1] });
        return send(201, { id: `j${st.posts.length}`, status: "queued", image: body.image });
      }
      send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => srv.close(ok)));
  st.url = `http://127.0.0.1:${srv.address().port}`;
  st.c = new Client(st.url, "k", { sleep: async () => {}, maxRetries: 0 });
  return st;
}

const gpuRequired = (e) => e instanceof PogoroError && e.code === "gpu_required";

test("a CPU job with a GPU-only library is refused before submit", async (t) => {
  const f = await fake(t);
  for (const o of [{ emulateGpu: true }, { gpuEnabled: true }]) {
    await assert.rejects(f.c.run("python a.py", { sources: { "a.py": "import pycuda.autoinit\n" }, ...o }),
      (e) => gpuRequired(e) && e.message.includes("PyCUDA (import pycuda)") && e.message.includes("gpu: true") && e.details.libraries[0] === "pycuda");
  }
  await assert.rejects(f.c.run("trtexec --loadEngine=m.engine", { emulateGpu: true }), gpuRequired);
  await assert.rejects(f.c.run("python a.py", { resources: "auto", emulateGpu: true, onEstimate: () => true, packages: ["vllm"] }), gpuRequired);
  assert.deepEqual(f.posts, []);
  // A stand-in or a library that runs on CPUs is fine.
  await f.c.run("python a.py", { emulateGpu: true, sources: { "a.py": "import cupy\nimport tensorflow\n" } });
  assert.equal(f.posts.length, 1);
});

test("a refused GPU does not fall back to a crash", async (t) => {
  const f = await fake(t);
  f.gpu = true;
  f.refuse = REFUSE_GPU;
  await assert.rejects(f.c.run("python a.py", { gpuEnabled: true, sources: { "a.py": "import tensorrt\n" } }),
    (e) => gpuRequired(e) && e.message.includes("refused") && !e.message.includes("and 0 gpu_required"));
  // The setup job (TensorRT for the GPU job) is left to run (the SDK never cancels
  // one); no CPU job is sent.
  assert.deepEqual(f.posts.map((p) => p.class), [undefined, "gpu.s"]);
  assert.deepEqual(f.cancelled, []);
});

test("a GPU job with packages gets a setup job, then reuses it", async (t) => {
  const f = await fake(t);
  const opts = { gpu: true, runtime: "pytorch", packages: ["onnxruntime"], sources: { "v.py": "import cupy\nimport onnxruntime\n" } };
  let job = await f.c.run("python v.py", opts);
  const [setup, gpu] = f.posts;
  assert.equal(job.setupJob, "j1");
  assert.deepEqual([setup.image, setup.network, setup.project_id], [PYTORCH, "egress-allowlist", "proj-1"]);
  assert.ok(!("class" in setup));
  assert.ok(setup.command[2].includes("'onnxruntime-gpu' 'cupy-cuda12x'"));
  assert.equal(gpu.class, "gpu.s");
  assert.deepEqual(gpu.after, ["j1"]);
  assert.ok(!("network" in gpu));
  assert.deepEqual(gpu.inputs.map((i) => i.artifact), setup.outputs.map((o) => o.artifact));
  assert.ok(gpu.command[2].startsWith(gpuSetup.UNPACK_PREFIX));
  // Written before: no setup job, no wait.
  f.posts = [];
  f.artifacts = Object.fromEntries(setup.outputs.map((o) => [o.artifact, 206]));
  f.artifacts[setup.outputs[1].artifact] = 416; // the empty second part
  job = await f.c.run("python v.py", opts);
  const [gpu2] = f.posts;
  assert.equal(f.posts.length, 1);
  assert.equal(job.setupJob, undefined);
  assert.ok(!("after" in gpu2));
  assert.deepEqual(gpu2.inputs, gpu.inputs);
  assert.deepEqual(f.ranges, ["bytes=0-0", "bytes=0-0"]);
  // Listed but never written (its job failed): set up again.
  f.posts = [];
  f.artifacts[setup.outputs[0].artifact] = 404;
  f.status.j1 = "failed";
  await f.c.run("python v.py", { ...opts, sources: { "v.py": "import cupy\n" } });
  assert.equal(f.posts.length, 2);
});

test("a GPU job without packages is unchanged; the cuda runtime takes none", async (t) => {
  const f = await fake(t);
  await f.c.run("python t.py", { gpu: true, runtime: "pytorch" });
  assert.deepEqual(f.posts[0].command, ["sh", "-c", "python t.py"]);
  assert.ok(!("inputs" in f.posts[0]));
  await assert.rejects(f.c.run("./bench", { runtime: "cuda", packages: ["cupy"] }), RangeError);
  await assert.rejects(f.c.run("./bench", { gpu: true, packages: ["cupy"] }), /cuda runtime has no Python/);
});

test("gpuEnabled with packages tries the GPU", async (t) => {
  const f = await fake(t);
  f.gpu = true;
  let job = await f.c.run("python a.py", { gpuEnabled: true, packages: ["cupy"] });
  let [setup, gpu] = f.posts;
  assert.deepEqual([gpu.class, job.fallback, job.setupJob], ["gpu.s", undefined, "j1"]);
  assert.equal(setup.image, PYTORCH);
  // Refused: the job runs on CPUs, installing its packages itself; the setup job is left
  // to run (the SDK never cancels one).
  f.posts = [];
  f.refuse = REFUSE_GPU;
  job = await new Client(f.url, "k", { sleep: async () => {}, maxRetries: 0 }).run("python a.py", { gpuEnabled: true, packages: ["cupy"] });
  let cpu;
  [setup, gpu, cpu] = f.posts;
  assert.deepEqual(f.cancelled, []);
  assert.ok(setup.outputs && gpu.class === "gpu.s");
  assert.ok(cpu.command[2].includes("'cupy'"));
  assert.ok("PGR_ACCEL_SHIM" in cpu.env);
  assert.match(job.fallback, /refused/);
});

test("Auto picks a GPU for a CUDA library and installs it", async (t) => {
  const f = await fake(t);
  f.gpu = true;
  const job = await f.c.run("python v.py", { resources: "auto", gpuEnabled: true, onEstimate: () => true, sources: { "v.py": "from nvidia.dali import pipeline_def\n" } });
  const [setup, gpu] = f.posts;
  assert.deepEqual([gpu.class, gpu.image], ["gpu.s", PYTORCH]);
  assert.ok(setup.command[2].includes("nvidia-dali-cuda120"));
  assert.ok(setup.command[2].includes("https://pypi.nvidia.com"));
  assert.equal(job.setupJob, "j1");
});

test("invoke shows why the setup failed", async (t) => {
  const f = await fake(t);
  f.status = { j1: "failed", j2: "failed" };
  const r = await f.c.invoke("python v.py", { gpu: true, runtime: "pytorch", packages: ["tensorflow"], timeout: 5 });
  assert.equal(r.ok, false);
  assert.equal(r.job.setupJob, "j1");
  assert.ok(r.output.startsWith("pogoro: the setup job j1"), r.output);
  assert.ok(r.output.includes("900 MiB"));
  assert.ok(r.output.endsWith("out j2\n"));
});

test("Auto: table libraries pick a GPU", () => {
  for (const [cmd, texts] of [["python v.py", { "v.py": "import nvidia.dali.fn as fn" }], ["python s.py", { "s.py": "from xformers.ops import memory_efficient_attention" }]]) {
    const p = inferAuto(cmd, { texts, gpuClasses: GPU, bounds: JOB_SIZE });
    assert.deepEqual([p.jobClass, p.reasons], ["gpu.s", ["gpu"]], cmd);
  }
  assert.equal(inferAuto("python s.py", { texts: { "s.py": "import tensorflow" }, gpuClasses: GPU, bounds: JOB_SIZE }).jobClass, "");
});
