#!/usr/bin/env node
// SessionStart: learn this session's mesh address, start its change cursor,
// and inject a short digest of human-approved global preferences.
import { api, clip, q, quoteBlock, readCursor, writeCursor } from "../lib/client.mjs";
import { BUDGET_BYTES, runHook, whoami } from "./common.mjs";

runHook(async (cfg, ev) => {
  const health = await api(cfg, "GET", "/health", undefined, { timeoutMs: 700 });
  // The MCP server may still be connecting; give it a moment.
  const address = await whoami(cfg, { retries: 8, delayMs: 250 });
  // Kiro can run SessionStart concurrently with (even after) the first
  // UserPromptSubmit, so never clobber a cursor that hook already wrote.
  if (ev.session_id) {
    const existing = readCursor(ev.session_id);
    if (!existing) writeCursor(ev.session_id, { seq: health.seq, address, turns: 0, started: Date.now() });
    else if (!existing.address && address) writeCursor(ev.session_id, { ...existing, address });
  }

  const globals = (await api(cfg, "GET", "/v1/state?scope=global&limit=100", undefined, { timeoutMs: 800 })).items;
  const peers = (await api(cfg, "GET", "/v1/peers", undefined, { timeoutMs: 800 })).peers;
  const online = peers.filter((p) => p.online && p.address !== address).length;
  const mine = peers.find((p) => p.address === address);

  const head =
    `kiro-mesh: you are ${address ?? "(not registered yet)"}; ${online} other session(s) online` +
    `${mine?.pending ? `; ${mine.pending} unread message(s) (mesh_inbox)` : ""}. ` +
    "Tools load via load_resource id plugin::kiro-mesh::tool::mesh::<tool> (mesh_peers, mesh_send, mesh_ask, mesh_inbox, mesh_status, state_get, state_set, state_append, state_search, state_propose). " +
    "Global preferences below are human-approved; to change one use state_propose.";
  if (!globals.length) return { additional_context: head };
  const lines = [];
  let used = Buffer.byteLength(head) + 300;
  for (const g of globals) {
    const line = `${g.key} = ${clip(q(g.value), 300)}`;
    if (used + Buffer.byteLength(line) + 1 > BUDGET_BYTES) {
      lines.push(`(+${globals.length - lines.length} more: state_get scope=global)`);
      break;
    }
    used += Buffer.byteLength(line) + 1;
    lines.push(line);
  }
  return { additional_context: quoteBlock(head, lines) };
});
