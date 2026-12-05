import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import { createRateLimit } from "./rate-limit.ts";

test("independent limiters share a bucket and reject requests when the store is down", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const [command, , keys, key, milliseconds] = JSON.parse(String(init.body));
    assert.equal(command, "EVAL");
    assert.equal(keys, 1);
    assert.match(key, /^miroadmap:limit:test:[a-f0-9]{64}$/);
    assert.equal(milliseconds, 60_000);
    if (++count === 3) return new Response(null, { status: 503 });
    return Response.json({ result: [count, 60_000] });
  });
  let count = 0;
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "DISABLE_RATE_LIMITS"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  delete process.env.DISABLE_RATE_LIMITS;
  for (const expected of [200, 429, 503]) {
    let status = 0;
    const response = { setHeader() {}, status(code: number) { status = code; return this; }, json() {} };
    const limiter = createRateLimit({ scope: "test", max: 1, windowMs: 60_000, message: "Limited" });
    await limiter({ ip: "127.0.0.1" } as Request, response as unknown as Response, () => { status = 200; });
    assert.equal(status, expected);
  }
});
