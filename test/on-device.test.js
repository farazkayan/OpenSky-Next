const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ModelServer, modelPrograms } = require("../app/on-device");

test("Windows prefers the optional CUDA server and retains the CPU fallback", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-model-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, "llama-server.exe"), "");
  assert.deepEqual(modelPrograms(dir, "win32"), ["llama-server.exe"]);

  fs.mkdirSync(path.join(dir, "cuda"));
  fs.writeFileSync(path.join(dir, "cuda", "llama-server-cuda.exe"), "");
  assert.deepEqual(modelPrograms(dir, "win32"), [
    "cuda/llama-server-cuda.exe",
    "llama-server.exe",
  ]);
});

test("non-Windows platforms keep their existing server", () => {
  assert.deepEqual(modelPrograms("/not-a-real-model-folder", "darwin"), [
    "llama-server",
  ]);
  assert.deepEqual(modelPrograms("/not-a-real-model-folder", "linux"), [
    "llama-server",
  ]);
});

test("the model server asks llama.cpp to fit GPU layers to available VRAM", () => {
  const server = new ModelServer("/models", "/models", { platform: "win32" });
  const args = server.args(1234, "/private-path");

  assert.ok(args.includes("--gpu-layers"));
  assert.ok(args.includes("auto"));
  assert.ok(args.includes("--fit"));
  assert.ok(args.includes("on"));
  assert.ok(args.includes("--mmproj"));
});

test("a CUDA startup failure falls back to the CPU server", async () => {
  const server = new ModelServer("/models", "/models", { platform: "win32" });
  server.programs = ["cuda/llama-server-cuda.exe", "llama-server.exe"];
  const attempted = [];
  server.open = async (candidate) => {
    attempted.push(candidate);
    if (candidate.startsWith("cuda/"))
      throw Error("CUDA runtime could not be loaded");
    return "http://127.0.0.1:1234/private";
  };

  assert.equal(
    await server.launch(),
    "http://127.0.0.1:1234/private",
  );
  assert.deepEqual(attempted, [
    "cuda/llama-server-cuda.exe",
    "llama-server.exe",
  ]);
  server.close();
});
