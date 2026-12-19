// The private model that runs on this computer. Opensky brings the program,
// and downloads the model once, when someone chooses it.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PackagedServer } = require("./whisper");
const { download } = require("./download");

const program = (platform) =>
  platform === "win32" ? "llama-server.exe" : "llama-server";
const cudaProgram = (platform) =>
  platform === "win32" ? "cuda/llama-server-cuda.exe" : null;
const modelPrograms = (dir, platform) => {
  const cpu = program(platform);
  const cuda = cudaProgram(platform);
  return cuda && fs.existsSync(path.join(dir, cuda)) ? [cuda, cpu] : [cpu];
};
const source =
  "https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/52d6c8ffea26cc873ac5ad116f8631268d7eb503/";
const model = {
  id: "qwen3-vl-2b",
  files: [
    {
      name: "Qwen3VL-2B-Instruct-Q4_K_M.gguf",
      size: 1107409952,
      digest:
        "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae",
    },
    {
      name: "mmproj-Qwen3VL-2B-Instruct-F16.gguf",
      size: 819394848,
      digest:
        "c3d5afbef5287953acd57b4043d2269456e5761a4eaccb3b71b062996970aea5",
    },
  ],
};
const total = model.files.reduce((sum, file) => sum + file.size, 0);
const needs = { memory: 8, storage: 3 };

class ModelServer extends PackagedServer {
  constructor(dir, models, options = {}) {
    const { platform = process.platform } = options;
    super(dir, {
      timeout: 120000,
      ...options,
      // Prefer the optional CUDA server on Windows, but always retain the CPU
      // server as a fallback for missing drivers or CUDA runtime failures.
      list: modelPrograms(dir, platform),
    });
    this.models = models;
  }
  available() {
    // The CPU server is the guaranteed compatibility executable. CUDA is an
    // optional enhancement and must not determine whether local mode is usable.
    return fs.existsSync(path.join(this.dir, program(this.platform)));
  }
  // The program runs from the models folder, so the paths stay relative. It
  // can't open one with characters outside the Windows code page.
  folder() {
    return this.models;
  }
  args(port, prefix) {
    return [
      ["--host", "127.0.0.1", "--port", String(port)],
      ["--api-prefix", prefix],
      ["--model", model.files[0].name, "--mmproj", model.files[1].name],
      ["--ctx-size", "8192", "--parallel", "1"],
      // Let llama.cpp choose as many GPU layers as fit in the available VRAM.
      // The same arguments are harmless for the CPU-only compatibility server.
      ["--gpu-layers", "auto", "--fit", "on"],
      ["--offline", "--no-webui", "--jinja"],
    ].flat();
  }
  async warm() {}
  async launch() {
    let failure;
    for (let index = 0; index < this.programs.length; index++) {
      const candidate = this.programs[index];
      // Preserve the existing three attempts for the CPU-only installation.
      // When CUDA is present, try it once before switching to the CPU server.
      const attempts = index === 0 && this.programs.length > 1 ? 1 : 3;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (this.closed) break;
        try {
          return await this.open(candidate);
        } catch (error) {
          failure = error;
          // A CUDA initialization failure should not make the private model
          // unavailable: try the CPU server too, including after a timeout.
          if (error.name === "TimeoutError") break;
        }
      }
    }
    throw failure ?? Error("Opensky is closing.");
  }
}

// One download at a time, and one answer to “where are we”.
class OnDevice {
  constructor({
    programs,
    folder,
    changed = () => {},
    request,
    memory = os.totalmem(),
    server,
  }) {
    Object.assign(this, { folder, changed, request, memory });
    this.server = server || new ModelServer(programs, folder);
    this.phase = "idle";
    this.done = this.have();
  }
  file(name) {
    return path.join(this.folder, name);
  }
  size(name) {
    try {
      return fs.statSync(this.file(name)).size;
    } catch {
      return 0;
    }
  }
  have() {
    return model.files.reduce(
      (sum, { name }) => sum + (this.size(name) || this.size(name + ".part")),
      0,
    );
  }
  // A finished download was checked before it got its final name.
  complete() {
    return model.files.every(({ name, size }) => this.size(name) === size);
  }
  free() {
    let dir = this.folder;
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir)
      dir = path.dirname(dir);
    try {
      const stat = fs.statfsSync(dir);
      return (stat.bavail * stat.bsize) / 1e9;
    } catch {
      return 0;
    }
  }
  state() {
    const ready = this.complete();
    return {
      supported: this.server.available(),
      // Sold as 8 GB, reported as slightly less or more.
      memory: Math.round(this.memory / 2 ** 30),
      storage: this.free(),
      needs,
      have: ready || !!this.job,
      state: ready ? "ready" : this.phase === "ready" ? "idle" : this.phase,
      done: ready ? total : this.done,
      total,
    };
  }
  report(phase) {
    this.phase = phase;
    this.changed(this.state());
  }
  download() {
    if (this.job || this.complete()) return;
    const controller = (this.controller = new AbortController());
    this.phase = "getting";
    let last = 0;
    this.job = (async () => {
      let before = 0;
      for (const item of model.files) {
        await download(
          { ...item, url: source + item.name },
          this.file(item.name),
          {
            signal: controller.signal,
            request: this.request,
            progress: (done, size) => {
              this.done = before + done;
              if (done === size) return this.report("checking");
              if (Date.now() - last < 250) return;
              last = Date.now();
              this.report("getting");
            },
          },
        );
        before += item.size;
      }
    })()
      .then(
        () => "ready",
        (error) => {
          this.done = this.have();
          return error.kind === "cancelled" ? "idle" : error.kind || "failed";
        },
      )
      .then((phase) => {
        this.job = null;
        this.report(phase);
      });
    return this.job;
  }
  cancel() {
    this.controller?.abort();
  }
  async start() {
    if (!this.server.available())
      throw Error("The local model isn’t part of this version of Opensky.");
    if (this.job)
      throw Error("The local model is still downloading. Try again soon.");
    if (!this.complete())
      throw Error("The local model isn’t here yet. Download it in Settings.");
    return this.server.start().catch(() => {
      throw Error("The local model couldn’t start.");
    });
  }
  close() {
    this.cancel();
    this.server.close();
  }
}
module.exports = {
  OnDevice,
  ModelServer,
  model,
  program,
  cudaProgram,
  modelPrograms,
  total,
};
