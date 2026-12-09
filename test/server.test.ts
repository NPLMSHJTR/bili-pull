import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { isAllowed, startServer } from "../src/server.js";

async function withServer(): Promise<{ url: string; dir: string; close: () => Promise<void> }> {
  await mkdir("run", { recursive: true });
  const dir = await mkdtemp(join("run", "srv-"));
  await writeFile(join(dir, "clip.mp4"), Buffer.alloc(2048, 7));
  const server = await startServer({ port: 0, downloadDir: dir, intervalMs: 0 });
  return { url: server.url, dir, close: server.close };
}

test("health endpoint answers", async () => {
  const harness = await withServer();
  try {
    const response = await fetch(`${harness.url}api/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean };
    assert.equal(body.ok, true);
  } finally {
    await harness.close();
  }
});

test("the player page is served at the root", async () => {
  const harness = await withServer();
  try {
    const response = await fetch(harness.url);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /bili-pull player/);
    assert.match(html, /dash\.js/);
    assert.doesNotMatch(html, /BILI_SESSION=/, "the session id must not be templated into the page");
  } finally {
    await harness.close();
  }
});

test("the stream proxy refuses hosts outside the allowlist", async () => {
  const harness = await withServer();
  try {
    const target = Buffer.from("http://169.254.169.254/latest/meta-data/", "utf8").toString("base64url");
    const response = await fetch(`${harness.url}api/stream?u=${target}`);
    assert.equal(response.status, 403, "an arbitrary URL must not be proxied");
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /host not allowed/);
  } finally {
    await harness.close();
  }
});

test("the stream proxy rejects a malformed target", async () => {
  const harness = await withServer();
  try {
    const response = await fetch(`${harness.url}api/stream?u=${Buffer.from("noscheme").toString("base64url")}`);
    assert.equal(response.status, 400);
  } finally {
    await harness.close();
  }
});

test("isAllowed accepts Bilibili hosts and rejects lookalikes", () => {
  assert.equal(isAllowed("https://upos-sz-mirrorhw.bilivideo.com/x"), true);
  assert.equal(isAllowed("https://i0.hdslb.com/bfs/x.jpg"), true);
  assert.equal(isAllowed("https://api.bilibili.com/x"), true);
  assert.equal(isAllowed("https://bilivideo.com.evil.example/x"), false);
  assert.equal(isAllowed("https://notbilibili.com/x"), false);
  assert.equal(isAllowed("file:///etc/passwd"), false);
});

test("the file route refuses a path that escapes the directory", async () => {
  const harness = await withServer();
  try {
    const response = await fetch(`${harness.url}api/file?name=${encodeURIComponent("../secret.mp4")}`);
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /plain file name|escapes/);
  } finally {
    await harness.close();
  }
});

test("the file route serves a plain name with range support", async () => {
  const harness = await withServer();
  try {
    const full = await fetch(`${harness.url}api/file?name=clip.mp4`);
    assert.equal(full.status, 200);
    assert.equal((await full.arrayBuffer()).byteLength, 2048);

    const partial = await fetch(`${harness.url}api/file?name=clip.mp4`, {
      headers: { Range: "bytes=0-99" },
    });
    assert.equal(partial.status, 206);
    assert.equal((await partial.arrayBuffer()).byteLength, 100);
    assert.match(partial.headers.get("content-range") ?? "", /^bytes 0-99\/2048$/);
  } finally {
    await harness.close();
  }
});

test("unknown routes answer 404", async () => {
  const harness = await withServer();
  try {
    const response = await fetch(`${harness.url}api/does-not-exist`);
    assert.equal(response.status, 404);
  } finally {
    await harness.close();
  }
});
