import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const bootstrap = Bun.spawnSync([process.execPath, join(root, "exact.mjs"), "--help"], {
  cwd: root,
  stdout: "ignore",
  stderr: "inherit",
});
if (bootstrap.exitCode !== 0) {
  process.exitCode = bootstrap.exitCode || 1;
} else if (!existsSync(join(root, ".exact", "checkout", "packages/barcode-detection/package.json"))) {
  throw new Error("Set EXACT to the Expo Exact checkout.");
} else {
  process.exitCode = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  }).exitCode;
}
