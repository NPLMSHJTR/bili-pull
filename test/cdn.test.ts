import assert from "node:assert/strict";
import test from "node:test";

import { applyCdn, parseCdnPlan, replaceHost, resolveCdn } from "../src/cdn.js";
import type { DashStream } from "../src/types.js";

const STREAM: DashStream = {
  id: 80,
  bandwidth: 3000,
  baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/v/abc.m4s?e=1&deadline=2",
  backupUrl: ["https://upos-hz-mirrorakam.akamaized.net/v/def.m4s?e=1"],
};

test("replaceHost keeps path, query and signature intact", () => {
  const replaced = replaceHost(STREAM.baseUrl ?? "", "upos-sz-mirrorhw.bilivideo.com");
  const before = new URL(STREAM.baseUrl ?? "");
  const after = new URL(replaced);
  assert.equal(after.hostname, "upos-sz-mirrorhw.bilivideo.com");
  assert.equal(after.pathname, before.pathname);
  assert.equal(after.search, before.search);
});

test("replaceHost leaves an unparseable URL alone", () => {
  assert.equal(replaceHost("not a url", "host.example"), "not a url");
});

test("applyCdn rewrites the primary and fans out the backups", () => {
  const plan = parseCdnPlan("hw,kodo,cos");
  const rewritten = applyCdn(STREAM, plan);
  assert.equal(new URL(rewritten.baseUrl ?? "").hostname, "upos-sz-mirrorhw.bilivideo.com");
  assert.deepEqual(
    (rewritten.backupUrl ?? []).map((url) => new URL(url).hostname),
    [
      "upos-sz-mirrorkodo.bilivideo.com",
      "upos-sz-mirrorcos.bilivideo.com",
    ],
  );
  // Each mirror keeps its own query string: the signature lives there, and a
  // rewritten query would make the URL useless.
  assert.equal(new URL(rewritten.baseUrl ?? "").search, "?e=1&deadline=2");
  for (const url of rewritten.backupUrl ?? []) {
    assert.equal(new URL(url).search, "?e=1");
  }
});

test("applyCdn keeps snake_case fields in sync", () => {
  const snake: DashStream = { id: 80, bandwidth: 1, base_url: "https://a.bilivideo.com/x", backup_url: [] };
  const rewritten = applyCdn(snake, parseCdnPlan("hw"));
  assert.equal(rewritten.base_url, rewritten.baseUrl);
});

test("parseCdnPlan rejects unknown keys instead of silently ignoring them", () => {
  assert.throws(() => parseCdnPlan("nope"), /unknown CDN key "nope"/);
  assert.throws(() => parseCdnPlan("hw,nope"), /unknown CDN key "nope"/);
  assert.throws(() => parseCdnPlan(""), /at least one host key/);
});

test("parseCdnPlan defaults the backup list to the primary", () => {
  assert.deepEqual(parseCdnPlan("hw"), { main: resolveCdn("hw"), backups: [resolveCdn("hw")] });
});

test("resolveCdn is case insensitive", () => {
  assert.equal(resolveCdn("HW"), "upos-sz-mirrorhw.bilivideo.com");
});
