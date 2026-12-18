import { anthropicKeySource, cleanKey, getAnthropicApiKey, getClaudeModel, isClaudeConfigured, maskKey, setAnthropicApiKey, testAnthropicKey } from "@/lib/claude";
import { getSetting } from "@/lib/db";
import { err, json, ready, sessionUser } from "@/lib/server";

export const dynamic = "force-dynamic";

// The Anthropic key reads documents and does the reasoning. ANTHROPIC_API_KEY in the environment takes precedence
// over a key saved here. Only the clinic admin or a doctor can see or change it.
async function allowed() {
  const u = await sessionUser();
  return !!u && (u.role === "ADMIN" || u.role === "DOCTOR");
}

export async function GET() {
  await ready();
  if (!(await allowed())) return err("Only the clinic admin or a doctor can see AI settings", 403);
  const key = getAnthropicApiKey();
  const saved = cleanKey(getSetting("anthropic_api_key"));
  const fromEnv = anthropicKeySource() === "env";
  return json({
    configured: isClaudeConfigured(),
    fromEnv,
    model: getClaudeModel(),
    maskedKey: key ? maskKey(key) : null,
    // A key saved here that the server's ANTHROPIC_API_KEY overrides, so it isn't used.
    ignoredSavedKey: fromEnv && saved && saved !== key ? maskKey(saved) : null,
  });
}

export async function POST(req: Request) {
  await ready();
  if (!(await allowed())) return err("Only the clinic admin or a doctor can change AI settings", 403);
  const body = (await req.json().catch(() => ({}))) as { apiKey?: string; test?: boolean };
  // { test: true }: check the key in use now against Anthropic.
  if (body.test) {
    const key = getAnthropicApiKey();
    if (!key) return err("No Anthropic key is set");
    const r = await testAnthropicKey(key);
    return r.ok ? json({ ok: true, model: getClaudeModel() }) : err(r.reason);
  }
  const key = cleanKey(typeof body.apiKey === "string" ? body.apiKey : "");
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) return err("That doesn't look like an Anthropic API key (it starts with sk-ant-)");
  if (anthropicKeySource() === "env") return err("The server's ANTHROPIC_API_KEY is set, and it is used instead of a key saved here. Change that variable where the app is hosted and redeploy.");
  // A key Anthropic refuses is not saved; if Anthropic can't be reached, it is saved with a warning.
  const r = await testAnthropicKey(key);
  if (!r.ok && r.definite) return err(`Not saved. ${r.reason}`);
  setAnthropicApiKey(key);
  return json({ ok: true, configured: true, model: getClaudeModel(), warning: r.ok ? null : `${r.reason} It was saved anyway; use Test key later.` });
}
