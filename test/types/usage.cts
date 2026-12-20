// Typed usage of the CommonJS entry (dist/cjs/index.d.cts).
import pogoro = require("pogoro");
import runtimes = require("pogoro/runtimes");

const sq = pogoro.remote((x: number) => x * x);
async function main(): Promise<number> {
  const r = await pogoro.invoke("echo 1");
  const v = r.json<{ ok: boolean }>();
  // @ts-expect-error a number is not a string
  await sq("3");
  const input: pogoro.JobInput = await pogoro.withInputManifest({ artifact: "a", path: "/work/in/x" }, "hi");
  await pogoro.getDefaultClient().run("cat /work/in/x", { inputs: [input] });
  await pogoro.getDefaultClient().uploadParts("a1", new Uint8Array(1));
  return (await sq(3)) + (v.ok ? 1 : 0) + runtimes.GPU_CLASSES.length;
}
export = main;
