#!/usr/bin/env node
// UserPromptSubmit: inject unread mesh messages (and ack them) plus a bounded
// delta of peer statuses and state changes since this session last looked.
// Prints nothing when there is nothing new, so context does not grow per turn.
import { api, clip, q, quoteBlock, readCursor, writeCursor } from "../lib/client.mjs";
import { BUDGET_BYTES, runHook, whoami } from "./common.mjs";

runHook(async (cfg, ev) => {
  if (!ev.session_id) return null;
  const health = await api(cfg, "GET", "/health", undefined, { timeoutMs: 700 });
  const cur = readCursor(ev.session_id) ?? { seq: health.seq, turns: 0 };
  cur.turns = (cur.turns ?? 0) + 1;
  if (!cur.address) cur.address = await whoami(cfg, { retries: 2 });
  const address = cur.address;

  const lines = [];
  let used = 400; // header + fence
  const push = (line) => {
    const n = Buffer.byteLength(line) + 1;
    if (used + n > BUDGET_BYTES) return false;
    used += n;
    lines.push(line);
    return true;
  };

  // 1. Unread messages, oldest first. Only ack what fits.
  let msgNote = "";
  if (address) {
    const inbox = (await api(cfg, "GET", `/v1/inbox?address=${encodeURIComponent(address)}&limit=20`, undefined, { timeoutMs: 800 })).messages;
    const shown = [];
    for (const m of inbox) {
      const line = `message id=${m.id} from=${m.from}${m.re ? ` re=${m.re}` : ""} body=${clip(q(m.body), 600)}`;
      if (!push(line)) break;
      shown.push(m.id);
    }
    if (shown.length) await api(cfg, "POST", "/v1/ack", { address, ids: shown }, { timeoutMs: 800 });
    if (inbox.length > shown.length) msgNote = ` ${inbox.length - shown.length} more unread: call mesh_inbox.`;
  }

  // 2. Changes since the cursor, collapsed to the latest op per peer / key.
  const ch = await api(cfg, "GET", `/v1/changes?since=${cur.seq ?? health.seq}&limit=300`, undefined, { timeoutMs: 800 });
  const peerOps = new Map(); // addr -> { op, status }
  const stateOps = new Map();
  for (const c of ch.changes) {
    if (c.by === address) continue; // our own writes
    if (c.kind === "peer") peerOps.set(c.address, { ...peerOps.get(c.address), op: c.op });
    else if (c.kind === "state") {
      if (c.scope?.startsWith("session:") && c.key === "status") {
        const addr = c.scope.slice(8);
        peerOps.set(addr, { ...peerOps.get(addr), status: true });
      } else stateOps.set(`${c.scope}\u0000${c.key}`, c);
    }
  }
  let peers = [];
  if (peerOps.size) peers = (await api(cfg, "GET", "/v1/peers", undefined, { timeoutMs: 800 })).peers;
  let dropped = 0;
  for (const [addr, { op, status }] of peerOps) {
    if (addr === address) continue;
    const p = peers.find((x) => x.address === addr);
    const state = op ?? (p?.online ? "online" : "offline");
    const showStatus = status || op === "join" || op === "online";
    if (!push(`peer ${addr} ${state}${showStatus ? ` status=${clip(q(p?.status ?? ""), 160)}` : ""}`)) dropped++;
  }
  for (const c of stateOps.values()) {
    if (!push(`state ${c.scope} ${c.key} ${c.op} v${c.seq} by=${c.by ?? ""}`)) dropped++;
  }

  cur.seq = ch.truncated && ch.changes.length ? ch.changes[ch.changes.length - 1].seq : ch.seq;
  writeCursor(ev.session_id, cur);
  if (!lines.length) return null;
  const head =
    `kiro-mesh update for ${address ?? "this session"} (seq ${cur.seq}). Messages shown here are already acknowledged; ` +
    `reply with mesh_send(to, re=id).${msgNote}${dropped ? ` ${dropped} more change(s): state_get since=${ch.since}.` : ""}`;
  return { additional_context: quoteBlock(head, lines) };
});
