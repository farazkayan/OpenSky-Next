const { createHash } = require("node:crypto");
const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { files, model, modelDigest } = require("../app/whisper");
const { program, cudaProgram } = require("../app/on-device");

// The programs beside the app are signed with it. Compare each whole folder, so
// nothing left over from an earlier build can ship.
function verifyPrograms(root, platform, digest = modelDigest) {
  const folders = {
    whisper: files(platform),
    llama: [program(platform), "LICENSE"],
  };
  for (const [name, expected] of Object.entries(folders)) {
    const dir = join(root, name);
    const found = existsSync(dir) ? readdirSync(dir) : [];
    const missing = expected.find((file) => !found.includes(file));
    if (missing)
      throw Error(
        `Missing ${name} component ${missing}. Run npm run servers on the target platform before packaging.`,
      );
    const extra = found.find(
      (file) =>
        !expected.includes(file) &&
        !(name === "llama" && platform === "win32" && file === "cuda"),
    );
    if (extra) throw Error(`Unexpected file in ${name}: ${extra}`);
  }

  // A CUDA payload is optional, but if present it must be complete and may
  // contain only its executable, license and redistributable runtime DLLs.
  if (cudaProgram(platform)) {
    const dir = join(root, "llama", "cuda");
    if (existsSync(dir)) {
      const found = readdirSync(dir);
      for (const file of ["llama-server-cuda.exe", "LICENSE"]) {
        if (!found.includes(file))
          throw Error("Missing CUDA model-server component " + file + ".");
      }
      const extra = found.find(
        (file) =>
          !["llama-server-cuda.exe", "LICENSE"].includes(file) &&
          !/\\.dll$/i.test(file),
      );
      if (extra) throw Error("Unexpected CUDA model-server file: " + extra);
      if (!found.some((file) => /\\.dll$/i.test(file)))
        throw Error("Missing NVIDIA CUDA runtime DLLs beside the CUDA server.");
    }
  }

  const data = readFileSync(join(root, "whisper", model));
  if (createHash("sha256").update(data).digest("hex") !== digest)
    throw Error("The packaged speech model does not match its checksum.");
}
module.exports = { verifyPrograms };
