// Build the servers for the private model that runs on this computer.
// The CPU server is always included. Windows x64 builds also include an
// optional CUDA server when the NVIDIA CUDA Toolkit is installed.
const fs = require("node:fs");
const { join } = require("node:path");
const { compile, folder, os, platform } = require("./native-build");
const { program } = require("../app/on-device");

const source = {
  url: "https://github.com/ggml-org/llama.cpp",
  // v1.2.0
  commit: "7b923e60af99239b876f33c192b736623ab573cf",
};
const off = [
  "LLAMA_BUILD_IS_DEV",
  "LLAMA_BUILD_TESTS",
  "LLAMA_BUILD_EXAMPLES",
  "LLAMA_BUILD_APP",
  "LLAMA_BUILD_UI",
  "LLAMA_USE_PREBUILT_UI",
  "LLAMA_TOOLS_INSTALL",
  // It only ever talks to Opensky, and never downloads or starts anything.
  "LLAMA_OPENSSL",
  "LLAMA_SUBPROCESS",
];
const cudaAvailable =
  platform === "win32" &&
  archIsX64() &&
  !!(process.env.CUDAToolkit_ROOT || process.env.CUDA_PATH);

function archIsX64() {
  return process.arch === "x64";
}

if (!os) console.log("The local model runs on macOS and Windows only.");
else
  try {
    const output = folder("llama");
    fs.mkdirSync(join(output, "cuda"), { recursive: true });

    // The CPU build remains the compatibility path for every Windows PC.
    compile({
      name: "The local model server (CPU)",
      source,
      target: "llama-server",
      flags: [
        ...off.map((name) => "-D" + name + "=OFF"),
        "-DLLAMA_BUILD_TOOLS=ON",
        "-DLLAMA_BUILD_SERVER=ON",
        ...(platform === "win32" ? ["-DGGML_AVX2=ON"] : []),
      ],
      builds: { [program(platform)]: [] },
      output,
    });

    if (cudaAvailable) {
      // Keep CUDA in a separate directory: a machine without an NVIDIA driver
      // can fail to load this executable and safely fall back to the CPU one.
      compile({
        name: "The local model server (NVIDIA CUDA)",
        source,
        target: "llama-server",
        flags: [
          ...off.map((name) => "-D" + name + "=OFF"),
          "-DLLAMA_BUILD_TOOLS=ON",
          "-DLLAMA_BUILD_SERVER=ON",
          "-DGGML_CUDA=ON",
          // Avoid a direct dependency on the CUDA driver API. The NVIDIA
          // display driver still provides nvcuda.dll at runtime.
          "-DGGML_CUDA_NO_VMM=ON",
          // Statically link the CUDA runtime; cuBLAS remains a redistributable
          // DLL and is collected from the installed Toolkit after building.
          "-DGGML_STATIC=ON",
          "-DCUDAToolkit_ROOT=" +
            (process.env.CUDAToolkit_ROOT || process.env.CUDA_PATH),
          "-DGGML_AVX2=ON",
        ],
        builds: { "llama-server-cuda.exe": [] },
        output: join(output, "cuda"),
        cudaRuntime: "llama-server-cuda.exe",
      });
    } else if (platform === "win32" && archIsX64()) {
      console.log(
        "NVIDIA CUDA Toolkit not found. Building the CPU server only; " +
          "set CUDA_PATH or CUDAToolkit_ROOT to add the CUDA server.",
      );
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
