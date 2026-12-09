import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { clearCookies, cookieFile, loadCookies, saveCookies } from "../src/auth.js";

async function withCookieFile(name: string): Promise<string> {
  await mkdir("run", { recursive: true });
  const path = join("run", name);
  process.env["BILI_COOKIE_FILE"] = path;
  return path;
}

test("cookies round-trip through the file", async () => {
  await withCookieFile("auth-a.json");
  try {
    const saved = await saveCookies({ SESSDATA: "abc", bili_jct: "def", DedeUserID: "42" });
    // saveCookies returns the resolved path, not the relative one it was given.
    assert.match(saved, /auth-a\.json$/);
    const header = await loadCookies();
    assert.equal(header, "SESSDATA=abc; bili_jct=def; DedeUserID=42");
  } finally {
    await clearCookies();
  }
});

test("the cookie file is written with owner-only permissions", async () => {
  const path = await withCookieFile("auth-b.json");
  try {
    await saveCookies({ SESSDATA: "x" });
    const mode = (await stat(path)).mode & 0o777;
    // Windows does not implement POSIX modes; only assert where it does.
    if (process.platform !== "win32") assert.equal(mode, 0o600);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
    assert.equal(raw["SESSDATA"], "x");
  } finally {
    await clearCookies();
  }
});

test("a missing file reads as undefined rather than throwing", async () => {
  await withCookieFile("auth-c.json");
  await clearCookies();
  assert.equal(await loadCookies(), undefined);
});

test("clearCookies reports whether it removed anything", async () => {
  await withCookieFile("auth-d.json");
  await saveCookies({ a: "1" });
  assert.equal(await clearCookies(), true);
  assert.equal(await clearCookies(), false);
});

test("a corrupted file is treated as absent", async () => {
  const path = await withCookieFile("auth-e.json");
  await mkdir("run", { recursive: true });
  await import("node:fs/promises").then((fs) => fs.writeFile(path, "{not json", "utf8"));
  assert.equal(await loadCookies(), undefined);
  await clearCookies();
});

test("cookieFile honours the environment override", async () => {
  await withCookieFile("auth-f.json");
  assert.match(cookieFile(), /auth-f\.json$/);
});
