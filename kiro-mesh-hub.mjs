#!/usr/bin/env node
/**
 * kiro-mesh hub: messaging + shared state for kiro-cli sessions on ONE host.
 *
 * Loopback only (127.0.0.1:8780 by default); a non-loopback bind is refused.
 * Node built-ins only: node:http, node:sqlite, SSE. Bearer token auth.
 *
 * Tables
 *   agents    one row per address `<host>:<name>`; a live SSE stream = online
 *   messages  durable inbox; deleted only when the target acks
 *   state     (scope, key) -> JSON value, version, TTL
 *   events    monotonically increasing seq for every state/peer change, so a
 *             client can ask "changes since N"
 *
 * Scopes
 *   global            human-approved preferences; agents cannot write it
 *   project:<name>    free for agents
 *   session:<addr>    writable only by <addr>; TTL (default 24 h); `status`
 *   pending           proposals for global; written by /v1/state/propose,
 *                     applied only by an admin-token call (the CLI)
 */

import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const VERSION = "0.1.0";
const CONFIG_DIR = process.env["KIRO_MESH_CONFIG_DIR"] || join(homedir(), ".config/kiro-mesh");
const CONFIG_PATH = process.env["KIRO_MESH_CONFIG"] || join(CONFIG_DIR, "config.json");

function readJsonFile(p) {
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    console.error(`[kiro-mesh-hub] cannot read ${p}: ${err.message}`);
    process.exit(1);
  }
}
function readText(p) {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
}

const CONFIG = readJsonFile(CONFIG_PATH);
const PORT = Number(process.env["KIRO_MESH_PORT"] ?? CONFIG.hub?.port ?? 8780);
const BIND = process.env["KIRO_MESH_BIND"] ?? CONFIG.hub?.bind ?? "127.0.0.1";
const DB_PATH =
  process.env["KIRO_MESH_DB"] ?? CONFIG.hub?.db ?? join(homedir(), ".local/share/kiro-mesh/mesh.db");
const TOKEN = process.env["KIRO_MESH_TOKEN"] ?? CONFIG.token ?? "";
const ADMIN_TOKEN =
  process.env["KIRO_MESH_ADMIN_TOKEN"] ?? readText(CONFIG.admin_token_file ?? join(CONFIG_DIR, "admin.token"));
const MAX_BODY_BYTES = 256 * 1024;
const MAX_MESSAGE_BYTES = Number(CONFIG.limits?.message_bytes ?? 32 * 1024);
const MAX_VALUE_BYTES = Number(process.env["KIRO_MESH_MAX_VALUE_BYTES"] ?? CONFIG.limits?.value_bytes ?? 4096);
const SESSION_TTL_S = Number(CONFIG.limits?.session_ttl_s ?? 86400);
const MAX_TTL_S = 30 * 86400;
const HEARTBEAT_MS = 15_000;
const SWEEP_MS = Number(process.env["KIRO_MESH_SWEEP_MS"] ?? 30_000);
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

if (!LOOPBACK.has(BIND)) {
  console.error(`[kiro-mesh-hub] refusing to bind ${BIND}: kiro-mesh is loopback-only`);
  process.exit(1);
}
if (!TOKEN) {
  console.error(`[kiro-mesh-hub] no token: set KIRO_MESH_TOKEN or "token" in ${CONFIG_PATH}`);
  process.exit(1);
}
if (ADMIN_TOKEN && ADMIN_TOKEN === TOKEN) {
  console.error("[kiro-mesh-hub] admin token must differ from the agent token");
  process.exit(1);
}

const now = () => Date.now();
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const PROJECT_RE = /^project:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_NAMES = new Set(["broadcast", "cli", "human", "hub", "wake"]);
// Cheap screen for credentials pasted into shared state. Not a guarantee;
// the tool descriptions also tell agents never to store secrets.
const SECRET_RES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS agents (
    address TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    name TEXT NOT NULL,
    cwd TEXT,
    pane TEXT,
    pid INTEGER,
    kas_pid INTEGER,
    online INTEGER NOT NULL DEFAULT 0,
    connection_id TEXT,
    session_id TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    body TEXT NOT NULL,
    re TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_to ON messages(to_addr, created_at);
  CREATE TABLE IF NOT EXISTS state (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    PRIMARY KEY (scope, key)
  );
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    scope TEXT,
    key TEXT,
    address TEXT,
    op TEXT NOT NULL,
    by TEXT,
    at INTEGER NOT NULL
  );
`);
db.prepare("DELETE FROM agents WHERE online = 0 AND last_seen < ?").run(now() - 30 * 86400_000);
// No stream survives a hub restart.
db.prepare("UPDATE agents SET online = 0, connection_id = NULL").run();

const q = {
  getAgent: db.prepare("SELECT * FROM agents WHERE address = ?"),
  listAgents: db.prepare("SELECT * FROM agents ORDER BY online DESC, address"),
  upsertAgent: db.prepare(`
    INSERT INTO agents(address, host, name, cwd, pane, pid, kas_pid, online, connection_id, session_id, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET cwd = excluded.cwd, pane = excluded.pane, pid = excluded.pid,
      kas_pid = excluded.kas_pid, online = 1, connection_id = excluded.connection_id,
      session_id = excluded.session_id, last_seen = excluded.last_seen`),
  markOffline: db.prepare(
    "UPDATE agents SET online = 0, connection_id = NULL, last_seen = ? WHERE address = ? AND connection_id = ?",
  ),
  insertMessage: db.prepare(
    "INSERT INTO messages(id, from_addr, to_addr, body, re, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ),
  getMessageById: db.prepare("SELECT * FROM messages WHERE id = ?"),
  pendingMessages: db.prepare("SELECT * FROM messages WHERE to_addr = ? ORDER BY created_at, rowid LIMIT ?"),
  pendingCounts: db.prepare(
    "SELECT to_addr, COUNT(*) AS n, MAX(created_at) AS newest FROM messages GROUP BY to_addr",
  ),
  deleteMessage: db.prepare("DELETE FROM messages WHERE id = ? AND to_addr = ?"),
  getState: db.prepare("SELECT * FROM state WHERE scope = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)"),
  listScope: db.prepare(
    "SELECT * FROM state WHERE scope = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key LIMIT ?",
  ),
  search: db.prepare(`
    SELECT * FROM state WHERE (expires_at IS NULL OR expires_at > ?)
      AND (? IS NULL OR scope = ? OR scope LIKE ?)
      AND scope != 'pending'
      AND (key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\')
    ORDER BY updated_at DESC LIMIT ?`),
  putState: db.prepare(`
    INSERT INTO state(scope, key, value, version, updated_by, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, version = excluded.version,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at, expires_at = excluded.expires_at`),
  delState: db.prepare("DELETE FROM state WHERE scope = ? AND key = ?"),
  expired: db.prepare("SELECT scope, key FROM state WHERE expires_at IS NOT NULL AND expires_at <= ?"),
  insertEvent: db.prepare("INSERT INTO events(kind, scope, key, address, op, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
  eventsSince: db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?"),
  maxSeq: db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events"),
  minSeq: db.prepare("SELECT COALESCE(MIN(seq), 0) AS seq FROM events"),
  pruneEvents: db.prepare("DELETE FROM events WHERE at < ? AND seq < (SELECT COALESCE(MAX(seq), 0) - 1000 FROM events)"),
};

/** address -> { res, connectionId, sessionId } */
const streams = new Map();

function sendEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}
function broadcast(event, data) {
  for (const s of streams.values()) sendEvent(s.res, event, data);
}

/** Record a change and push it to every live stream. Returns the new seq. */
function emit(kind, { scope = null, key = null, address = null, op, by = null }) {
  const at = now();
  const { lastInsertRowid } = q.insertEvent.run(kind, scope, key, address, op, by, at);
  const seq = Number(lastInsertRowid);
  broadcast(kind, { seq, kind, scope, key, address, op, by, at });
  return seq;
}

function safeEq(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function suppliedToken(req) {
  const h = String(req.headers["authorization"] ?? "");
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}
const tokenOk = (req) => {
  const t = suppliedToken(req);
  return safeEq(t, TOKEN) || (ADMIN_TOKEN !== "" && safeEq(t, ADMIN_TOKEN));
};
const adminOk = (req) => ADMIN_TOKEN !== "" && safeEq(suppliedToken(req), ADMIN_TOKEN);

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) fail(413, "body too large");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    fail(400, "invalid JSON body");
  }
}

function messageFromRow(r) {
  return { id: r.id, from: r.from_addr, to: r.to_addr, body: r.body, re: r.re ?? null, created_at: r.created_at };
}
function stateFromRow(r) {
  let value;
  try {
    value = JSON.parse(r.value);
  } catch {
    value = r.value;
  }
  return {
    scope: r.scope,
    key: r.key,
    value,
    version: r.version,
    updated_by: r.updated_by,
    updated_at: r.updated_at,
    expires_at: r.expires_at ?? null,
  };
}

/** Caller identity for agent writes: an address with a matching live connection. */
function requireConnection(address, connectionId) {
  const s = typeof address === "string" ? streams.get(address) : undefined;
  if (!s || s.connectionId !== connectionId) fail(403, "not a live session: open /v1/stream first");
  return address;
}
/** Sender may be a live agent or the reserved `<host>:cli` address (human CLI, admin token). */
function resolveSender(req, body) {
  const from = String(body.from ?? "");
  if (/:cli$/.test(from) && HOST_RE.test(from.slice(0, -4))) {
    if (!adminOk(req)) fail(403, "the cli address needs the admin token");
    return from;
  }
  return requireConnection(from, body.connection_id);
}

function sweep() {
  const t = now();
  for (const { scope, key } of q.expired.all(t)) {
    q.delState.run(scope, key);
    emit("state", { scope, key, op: "expire", by: "hub" });
  }
  q.pruneEvents.run(t - 7 * 86400_000);
}

// ---------------------------------------------------------------- stream
function handleStream(req, res, url) {
  const host = url.searchParams.get("host") ?? "";
  const name = url.searchParams.get("name") ?? "";
  if (!HOST_RE.test(host)) return json(res, 400, { error: "invalid host" });
  if (!NAME_RE.test(name) || RESERVED_NAMES.has(name)) return json(res, 400, { error: "invalid or reserved name" });
  const address = `${host}:${name}`;
  const sessionId = url.searchParams.get("session") || randomUUID();
  const prev = streams.get(address);
  if (prev && prev.sessionId !== sessionId) {
    return json(res, 409, { error: `address ${address} is held by another live session`, address });
  }
  if (prev) {
    // Same session reconnecting (e.g. half-dead socket): take over.
    sendEvent(prev.res, "replaced", { reason: "same session reconnected" });
    try {
      prev.res.end();
    } catch {
      /* gone */
    }
  }
  const connectionId = randomUUID();
  const int = (k) => {
    const v = Number(url.searchParams.get(k));
    return Number.isInteger(v) && v > 0 ? v : null;
  };
  const pane = url.searchParams.get("pane");
  const wasKnown = q.getAgent.get(address);
  q.upsertAgent.run(
    address,
    host,
    name,
    url.searchParams.get("cwd") || null,
    pane && /^%\d+$/.test(pane) ? pane : null,
    int("pid"),
    int("kas_pid"),
    connectionId,
    sessionId,
    now(),
    now(),
  );
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  streams.set(address, { res, connectionId, sessionId });
  const seq = emit("peer", { address, op: wasKnown ? "online" : "join", by: address });
  sendEvent(res, "hello", { address, connection_id: connectionId, session: sessionId, seq, hub: VERSION });
  for (const row of q.pendingMessages.all(address, 200)) sendEvent(res, "message", messageFromRow(row));

  const hb = setInterval(() => {
    if (!res.writableEnded) res.write(`: hb ${now()}\n\n`);
  }, HEARTBEAT_MS);
  const close = () => {
    clearInterval(hb);
    const cur = streams.get(address);
    if (cur && cur.connectionId === connectionId) {
      streams.delete(address);
      q.markOffline.run(now(), address, connectionId);
      emit("peer", { address, op: "offline", by: address });
    }
  };
  req.on("close", close);
  res.on("close", close);
}

// ---------------------------------------------------------------- state
function checkScopeKey(scope, key) {
  if (typeof scope !== "string" || typeof key !== "string") fail(400, "scope and key are required strings");
  if (!KEY_RE.test(key)) fail(400, "invalid key (A-Z a-z 0-9 . _ : / -, max 128)");
  if (scope === "global" || scope === "pending") return;
  if (PROJECT_RE.test(scope)) return;
  if (scope.startsWith("session:") && NAME_RE.test(scope.slice(scope.lastIndexOf(":") + 1))) return;
  fail(400, "invalid scope: use global, project:<name> or session:<host>:<name>");
}

function encodeValue(value) {
  if (value === undefined) fail(400, "value is required");
  const text = JSON.stringify(value);
  const size = Buffer.byteLength(text);
  if (size > MAX_VALUE_BYTES) fail(413, `value is ${size} bytes; the cap is ${MAX_VALUE_BYTES}`);
  for (const re of SECRET_RES) {
    if (re.test(text)) fail(422, "value looks like a credential; shared state must never hold secrets");
  }
  return text;
}

function ttlToExpiry(scope, ttlS) {
  let ttl = ttlS === undefined || ttlS === null ? null : Number(ttlS);
  if (ttl !== null && (!Number.isFinite(ttl) || ttl <= 0)) fail(400, "ttl_s must be a positive number");
  if (scope.startsWith("session:")) ttl = Math.min(ttl ?? SESSION_TTL_S, SESSION_TTL_S);
  if (ttl !== null) ttl = Math.min(ttl, MAX_TTL_S);
  return ttl === null ? null : now() + ttl * 1000;
}

/** Agent write authorization for scope. Admin may write anything. */
function authorizeWrite(req, scope, by) {
  if (adminOk(req)) return;
  if (scope === "global") fail(403, "global is human-approved: use state_propose");
  if (scope === "pending") fail(403, "pending is written only via state_propose");
  if (scope.startsWith("session:") && scope !== `session:${by}`) {
    fail(403, `agents may only write their own session scope (session:${by})`);
  }
}

function writeState({ scope, key, value, ttl_s, by, if_version }) {
  const existing = q.getState.get(scope, key, now());
  if (if_version !== undefined && if_version !== null && (existing?.version ?? 0) !== Number(if_version)) {
    fail(409, `version conflict: current version is ${existing?.version ?? 0}`);
  }
  if (value === null) {
    if (!existing) return { scope, key, deleted: false, version: 0 };
    q.delState.run(scope, key);
    const seq = emit("state", { scope, key, op: "delete", by });
    return { scope, key, deleted: true, version: seq };
  }
  const text = encodeValue(value);
  const expiresAt = ttlToExpiry(scope, ttl_s);
  // version is the global seq at the time of this write: monotonic per key and
  // comparable with "changes since N".
  db.exec("BEGIN IMMEDIATE");
  try {
    const at = now();
    const { lastInsertRowid } = q.insertEvent.run("state", scope, key, null, existing ? "update" : "create", by, at);
    const seq = Number(lastInsertRowid);
    q.putState.run(scope, key, text, seq, by, at, expiresAt);
    db.exec("COMMIT");
    broadcast("state", { seq, kind: "state", scope, key, address: null, op: existing ? "update" : "create", by, at });
    return stateFromRow({ scope, key, value: text, version: seq, updated_by: by, updated_at: at, expires_at: expiresAt });
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function agentBy(req, body) {
  if (adminOk(req) && typeof body.by === "string" && /:cli$/.test(body.by)) return body.by;
  return requireConnection(body.from, body.connection_id);
}

// ---------------------------------------------------------------- routes
async function route(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (m === "GET" && p === "/health") {
    return json(res, 200, { ok: true, service: "kiro-mesh-hub", version: VERSION, seq: q.maxSeq.get().seq, online: streams.size });
  }
  if (!tokenOk(req)) return json(res, 401, { error: "unauthorized" });

  if (m === "GET" && p === "/v1/stream") return handleStream(req, res, url);

  if (m === "GET" && p === "/v1/peers") {
    const counts = new Map(q.pendingCounts.all().map((r) => [r.to_addr, r]));
    const t = now();
    const peers = q.listAgents.all().map((a) => {
      const st = q.getState.get(`session:${a.address}`, "status", t);
      return {
        address: a.address,
        online: !!a.online && streams.has(a.address),
        cwd: a.cwd,
        pane: a.pane,
        pid: a.pid,
        kas_pid: a.kas_pid,
        status: st ? stateFromRow(st).value : null,
        status_at: st?.updated_at ?? null,
        pending: counts.get(a.address)?.n ?? 0,
        newest_pending_at: counts.get(a.address)?.newest ?? null,
        last_seen: a.last_seen,
      };
    });
    return json(res, 200, { peers, seq: q.maxSeq.get().seq });
  }

  // Which live agent owns one of these process ids (hook -> address lookup).
  if (m === "GET" && p === "/v1/whoami") {
    const pids = (url.searchParams.get("pids") ?? "").split(",").map(Number).filter((n) => n > 1);
    const live = q.listAgents.all().filter((a) => a.online && streams.has(a.address));
    for (const pid of pids) {
      const hit = live.filter((a) => a.kas_pid === pid || a.pid === pid).sort((x, y) => y.last_seen - x.last_seen);
      if (hit.length) return json(res, 200, { address: hit[0].address, matched_pid: pid, ambiguous: hit.length > 1 });
    }
    return json(res, 404, { error: "no live session for these pids" });
  }

  if (m === "POST" && p === "/v1/send") {
    const body = await readJson(req);
    const from = resolveSender(req, body);
    const to = String(body.to ?? "");
    if (to === from) fail(400, "cannot send to yourself");
    if (!q.getAgent.get(to)) fail(404, `unknown address ${to}; see mesh_peers`);
    if (typeof body.body !== "string" || body.body.length === 0) fail(400, "body must be a non-empty string");
    if (Buffer.byteLength(body.body) > MAX_MESSAGE_BYTES) fail(413, `message larger than ${MAX_MESSAGE_BYTES} bytes`);
    const re = body.re == null ? null : String(body.re).slice(0, 128);
    const id = randomUUID();
    const createdAt = now();
    q.insertMessage.run(id, from, to, body.body, re, createdAt);
    const msg = { id, from, to, body: body.body, re, created_at: createdAt };
    const s = streams.get(to);
    const delivered = s ? sendEvent(s.res, "message", msg) : false;
    return json(res, 200, { id, delivered, queued: true, to });
  }

  if (m === "GET" && p === "/v1/inbox") {
    const address = url.searchParams.get("address") ?? "";
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
    return json(res, 200, { messages: q.pendingMessages.all(address, limit).map(messageFromRow) });
  }

  if (m === "POST" && p === "/v1/ack") {
    const body = await readJson(req);
    const address = String(body.address ?? "");
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    let acked = 0;
    for (const id of ids) acked += Number(q.deleteMessage.run(id, address).changes);
    return json(res, 200, { acked });
  }

  if (m === "GET" && p === "/v1/state") {
    const scope = url.searchParams.get("scope") ?? "";
    const key = url.searchParams.get("key");
    // Agents may read `pending` (to see their proposals); only the admin token decides.
    if (key) {
      const row = q.getState.get(scope, key, now());
      return row ? json(res, 200, stateFromRow(row)) : json(res, 404, { error: "not found", scope, key });
    }
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500);
    return json(res, 200, { items: q.listScope.all(scope, now(), limit).map(stateFromRow) });
  }

  if (m === "GET" && p === "/v1/state/search") {
    const text = url.searchParams.get("q") ?? "";
    const scope = url.searchParams.get("scope") || null;
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const prefix = scope && scope.endsWith("*") ? `${scope.slice(0, -1)}%` : scope;
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 100);
    const rows = q.search.all(now(), scope, scope, prefix, like, like, limit);
    return json(res, 200, { items: rows.map(stateFromRow) });
  }

  if (m === "POST" && p === "/v1/state/set") {
    const body = await readJson(req);
    const by = agentBy(req, body);
    checkScopeKey(body.scope, body.key);
    authorizeWrite(req, body.scope, by);
    return json(res, 200, writeState({ ...body, by }));
  }

  if (m === "POST" && p === "/v1/state/append") {
    const body = await readJson(req);
    const by = agentBy(req, body);
    checkScopeKey(body.scope, body.key);
    authorizeWrite(req, body.scope, by);
    if (body.value === undefined || body.value === null) fail(400, "value is required");
    const cur = q.getState.get(body.scope, body.key, now());
    let next;
    if (!cur) next = [body.value];
    else {
      const v = stateFromRow(cur).value;
      if (Array.isArray(v)) next = [...v, body.value];
      else if (typeof v === "string" && typeof body.value === "string") next = `${v}\n${body.value}`;
      else fail(409, "append needs an existing array or string value");
    }
    return json(
      res,
      200,
      writeState({ scope: body.scope, key: body.key, value: next, ttl_s: body.ttl_s, by, if_version: cur?.version ?? 0 }),
    );
  }

  if (m === "POST" && p === "/v1/state/propose") {
    const body = await readJson(req);
    const by = agentBy(req, body);
    checkScopeKey("global", body.key);
    const op = body.value === null ? "delete" : "set";
    if (op === "set") encodeValue(body.value);
    const reason = String(body.reason ?? "").slice(0, 500);
    const id = `p-${randomUUID().slice(0, 8)}`;
    const proposal = { target_scope: "global", key: body.key, op, value: body.value ?? null, reason, proposed_by: by };
    const text = JSON.stringify(proposal);
    if (Buffer.byteLength(text) > MAX_VALUE_BYTES + 1024) fail(413, "proposal too large");
    const at = now();
    const seq = emit("state", { scope: "pending", key: id, op: "create", by });
    q.putState.run("pending", id, text, seq, by, at, at + MAX_TTL_S * 1000);
    return json(res, 200, { id, status: "pending", note: "a human must approve this with: kiro-mesh state approve " + id });
  }

  if (m === "GET" && p === "/v1/state/pending") {
    return json(res, 200, { items: q.listScope.all("pending", now(), 500).map(stateFromRow) });
  }

  const decide = p.match(/^\/v1\/state\/(approve|reject)$/);
  if (m === "POST" && decide) {
    if (!adminOk(req)) return json(res, 403, { error: "admin token required (human CLI only)" });
    const body = await readJson(req);
    const id = String(body.id ?? "");
    const row = q.getState.get("pending", id, now());
    if (!row) fail(404, `no pending proposal ${id}`);
    const prop = stateFromRow(row).value;
    const by = String(body.by ?? "human");
    let applied = null;
    if (decide[1] === "approve") {
      applied = writeState({ scope: "global", key: prop.key, value: prop.op === "delete" ? null : prop.value, by: `${by} (approved ${id} from ${prop.proposed_by})` });
    }
    q.delState.run("pending", id);
    emit("state", { scope: "pending", key: id, op: decide[1] === "approve" ? "approved" : "rejected", by });
    return json(res, 200, { id, decision: decide[1], applied });
  }

  if (m === "GET" && p === "/v1/changes") {
    const since = Math.max(Number(url.searchParams.get("since") ?? 0) || 0, 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 1000);
    const changes = q.eventsSince.all(since, limit);
    const oldest = q.minSeq.get().seq;
    return json(res, 200, {
      since,
      seq: q.maxSeq.get().seq,
      truncated: changes.length === limit,
      gap: since > 0 && oldest > since + 1,
      changes,
    });
  }

  return json(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  route(req, res, url).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(`[kiro-mesh-hub] ${req.method} ${url.pathname}: ${err.stack ?? err}`);
    if (!res.headersSent) json(res, status, { error: err.message });
    else res.end();
  });
});
server.requestTimeout = 0;
server.headersTimeout = 30_000;

const sweeper = setInterval(sweep, SWEEP_MS);
sweeper.unref();

server.listen(PORT, BIND, () => {
  const a = server.address();
  console.log(JSON.stringify({ message: `kiro-mesh-hub ${VERSION} listening on ${a.address}:${a.port}`, level: "info", db: DB_PATH }));
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const s of streams.values()) {
      try {
        s.res.end();
      } catch {
        /* ignore */
      }
    }
    server.close();
    db.close();
    process.exit(0);
  });
}
