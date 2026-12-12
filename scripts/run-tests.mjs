import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const files = readdirSync("dist/test")
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => join("dist/test", name));

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
