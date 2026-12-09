import assert from "node:assert/strict";
import test from "node:test";

import { HttpClient } from "../src/http.js";
import { BiliError, StatusError, TransportError } from "../src/errors.js";
import { RateGate } from "../src/http.js";
import { toSrt } from "../src/subtitle.js";

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function stubFetch(handler: Handler): { calls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const stub = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    return handler(url, init ?? {});
  };
  globalThis.fetch = stub as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function client(): HttpClient {
  return new HttpClient({ minIntervalMs: 0, random: () => 0, attempts: 3 });
}

test("retries a 503 and succeeds on the second attempt", async () => {
  let calls = 0;
  const stub = stubFetch(() => {
    calls += 1;
    return calls === 1 ? new Response("busy", { status: 503 }) : json({ code: 0, data: { ok: true } });
  });
  const retries: number[] = [];
  const http = new HttpClient({
    minIntervalMs: 0,
    random: () => 0,
    attempts: 3,
    onRetry: (info) => retries.push(info.attempt),
  });
  try {
    const data = await http.getJson<{ ok: boolean }>("https://example.test/a");
    assert.deepEqual(data, { ok: true });
    assert.deepEqual(retries, [1]);
  } finally {
    stub.restore();
  }
});

test("does not retry a 404", async () => {
  const stub = stubFetch(() => new Response("gone", { status: 404 }));
  try {
    await assert.rejects(client().getJson("https://example.test/b"), (error: unknown) => {
      assert.ok(error instanceof StatusError);
      assert.equal(error.status, 404);
      return true;
    });
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("retries a risk-control body code, then accepts a good answer", async () => {
  let calls = 0;
  const stub = stubFetch(() => {
    calls += 1;
    return calls === 1 ? json({ code: -412, message: "blocked" }) : json({ code: 0, data: 1 });
  });
  try {
    const data = await client().getJson<number>("https://example.test/c");
    assert.equal(data, 1);
    assert.equal(stub.calls.length, 2);
  } finally {
    stub.restore();
  }
});

test("does not retry a permanent body code", async () => {
  const stub = stubFetch(() => json({ code: -404, message: "not found" }));
  try {
    await assert.rejects(client().getJson("https://example.test/d"), (error: unknown) => {
      assert.ok(error instanceof BiliError);
      assert.equal(error.code, -404);
      assert.equal(error.retryable, false);
      assert.match(error.hint ?? "", /no such video/);
      return true;
    });
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

test("gives up after the configured attempts", async () => {
  const stub = stubFetch(() => new Response("busy", { status: 500 }));
  try {
    await assert.rejects(client().getJson("https://example.test/e"));
    assert.equal(stub.calls.length, 3);
  } finally {
    stub.restore();
  }
});

test("turns a non-JSON body into a transport error", async () => {
  const stub = stubFetch(() => new Response("<html>", { status: 200 }));
  try {
    await assert.rejects(client().getJson("https://example.test/f"), (error: unknown) => {
      assert.ok(error instanceof TransportError);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test("the rate gate spaces sequential acquisitions", async () => {
  const gate = new RateGate(60);
  const started = Date.now();
  await gate.acquire();
  await gate.acquire();
  await gate.acquire();
  const elapsed = Date.now() - started;
  // Two gaps of 60 ms must have happened; allow scheduling slack below.
  assert.ok(elapsed >= 100, `expected >= 100 ms, saw ${String(elapsed)}`);
});

test("the rate gate honours an aborted wait", async () => {
  const gate = new RateGate(5000);
  await gate.acquire();
  const controller = new AbortController();
  const pending = gate.acquire(controller.signal);
  controller.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
});

test("toSrt formats times and skips empty cues", () => {
  const srt = toSrt([
    { from: 0, to: 1.5, content: "first" },
    { from: 1.5, to: 2, content: "   " },
    { from: 3600.25, to: 3601, content: "late" },
  ]);
  assert.equal(
    srt,
    "1\n00:00:00,000 --> 00:00:01,500\nfirst\n\n2\n01:00:00,250 --> 01:00:01,000\nlate\n",
  );
});
