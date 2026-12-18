// Shared plumbing for kiro-mesh hook handlers.
//
// Contract (Agent Plugins 1.1, verified on kiro-cli 3.12.1):
//   stdin  one JSON object: { hook_event_name, session_id, cwd, prompt? , continuation_active? }
//   stdout one JSON object matching the event's output schema, or nothing
// Any failure must stay silent and exit 0: a hub that is down prints nothing.
import { ancestorPids, api, loadConfig } from "../lib/client.mjs";

export const BUDGET_BYTES = Number(process.env["KIRO_MESH_DIGEST_BYTES"] ?? 1500);

export async function readEvent(timeoutMs = 1000) {
  let raw = "";
  await Promise.race([
    (async () => {
      for await (const c of process.stdin) raw += c;
    })(),
    new Promise((r) => setTimeout(r, timeoutMs).unref()),
  ]);
  try {
    const ev = JSON.parse(raw);
    return ev && typeof ev === "object" ? ev : {};
  } catch {
    return {};
  }
}

export function emit(obj) {
  if (obj) process.stdout.write(JSON.stringify(obj));
}

/** Run a hook body; never throw, never exceed hardMs, always exit 0. */
export function runHook(body, hardMs = 4000) {
  const killer = setTimeout(() => process.exit(0), hardMs);
  killer.unref();
  (async () => {
    try {
      const cfg = loadConfig();
      if (!cfg.token) return;
      const ev = await readEvent();
      const out = await body(cfg, ev);
      emit(out);
    } catch (err) {
      if (process.env["KIRO_MESH_HOOK_DEBUG"]) process.stderr.write(`kiro-mesh hook: ${err.stack ?? err}\n`);
    }
  })().finally(() => process.exit(0));
}

/** Find this session's mesh address: the live agent whose kas_pid is one of our ancestors. */
export async function whoami(cfg, { retries = 0, delayMs = 250 } = {}) {
  const pids = ancestorPids().join(",");
  for (let i = 0; ; i++) {
    try {
      const r = await api(cfg, "GET", `/v1/whoami?pids=${pids}`, undefined, { timeoutMs: 800 });
      return r.address;
    } catch (err) {
      if (err.status !== 404 || i >= retries) return null;
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
}
