import type { RequestHandler } from "express";
import { createHash } from "node:crypto";

type Bucket = { count: number; resetAt: number };

const incrementWindow = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`;

async function sharedBucket(url: string, token: string, key: string, windowMs: number): Promise<Bucket> {
  if (!token || new URL(url).protocol !== "https:") throw new Error("Invalid rate limit store configuration");
  const result = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", incrementWindow, 1, key, windowMs]),
    signal: AbortSignal.timeout(2000),
  });
  if (!result.ok) throw new Error("Rate limit store unavailable");
  const { result: values } = await result.json();
  if (!Array.isArray(values) || values.length !== 2 ||
      !Number.isSafeInteger(values[0]) || values[0] < 1 ||
      !Number.isSafeInteger(values[1]) || values[1] < 0) throw new Error("Invalid rate limit store response");
  return { count: values[0], resetAt: Date.now() + values[1] };
}

export function createRateLimit(options: {
  scope: string;
  windowMs: number;
  max: number;
  message: string;
}): RequestHandler {
  const buckets = new Map<string, Bucket>();
  let requestsUntilCleanup = 100;

  function localBucket(key: string, now: number): Bucket {
    if (--requestsUntilCleanup === 0) {
      requestsUntilCleanup = 100;
      for (const [storedKey, stored] of buckets) {
        if (stored.resetAt <= now) buckets.delete(storedKey);
      }
    }
    const existing = buckets.get(key);
    if (!existing && buckets.size >= 10_000) return { count: options.max + 1, resetAt: now + options.windowMs };
    const bucket = existing && existing.resetAt > now ? existing : { count: 0, resetAt: now + options.windowMs };
    bucket.count++;
    buckets.set(key, bucket);
    return bucket;
  }

  return async (request, response, next) => {
    // Local E2E runs only; never honored in production.
    if (process.env.DISABLE_RATE_LIMITS === "1" && process.env.NODE_ENV !== "production") {
      next();
      return;
    }

    const now = Date.now();
    const key = request.ip || request.socket.remoteAddress || "unknown";
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    let bucket: Bucket;
    if (url || token) {
      const ipHash = createHash("sha256").update(key).digest("hex");
      try {
        bucket = await sharedBucket(url ?? "", token ?? "", `miroadmap:limit:${options.scope}:${ipHash}`, options.windowMs);
      } catch {
        response.setHeader("Retry-After", "5");
        response.status(503).json({ error: "Temporarily unavailable. Please try again shortly." });
        return;
      }
    } else {
      bucket = localBucket(key, now);
    }

    response.setHeader("RateLimit-Limit", String(options.max));
    response.setHeader("RateLimit-Remaining", String(Math.max(0, options.max - bucket.count)));
    response.setHeader("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1_000)));

    if (bucket.count > options.max) {
      response.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000))));
      response.status(429).json({ error: options.message });
      return;
    }

    next();
  };
}

