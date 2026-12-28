// Lets a test call a route handler as a signed-in user: outside a running Next server cookies() throws, so it's
// replaced with one that returns the user set here (null = signed out).
import { createRequire } from "node:module";

let current: string | null = null;
const nextHeaders = createRequire(import.meta.url)("next/headers") as { cookies: () => Promise<unknown> };
nextHeaders.cookies = async () => ({ get: (name: string) => (name === "cc_user" && current ? { name, value: current } : undefined) });

/** Runs `fn` as this user, then signs out again. */
export async function as<T>(userId: string | null, fn: () => Promise<T>): Promise<T> {
  current = userId;
  try {
    return await fn();
  } finally {
    current = null;
  }
}

export const post = (body: unknown) => new Request("http://localhost/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
