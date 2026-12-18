#!/usr/bin/env node
/**
 * kiro-mesh CLI (human side).
 *
 *   kiro-mesh health
 *   kiro-mesh peers
 *   kiro-mesh send <address> <text...>          (from <host>:cli)
 *   kiro-mesh changes [since]
 *   kiro-mesh state get <scope> [key]
 *   kiro-mesh state search <text> [scope]
 *   kiro-mesh state set global <key> <json-or-text>   (human writes global directly)
 *   kiro-mesh state pending
 *   kiro-mesh state approve <id> | reject <id>
 *
 * approve/reject/set-global/send use the admin token (~/.config/kiro-mesh/admin.token),
 * which the MCP server and hooks never read, and require an interactive
 * terminal confirmation so an agent running this CLI non-interactively cannot
 * approve its own proposal. This is a same-user boundary, not a hard one.
 */
import { createInterface } from "node:readline/promises";
import { api, loadConfig, readAdminToken } from "./power/lib/client.mjs";

const cfg = loadConfig();
const [cmd, ...rest] = process.argv.slice(2);
const out = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

function admin() {
  const t = readAdminToken(cfg);
  if (!t) throw new Error("no admin token (~/.config/kiro-mesh/admin.token); rerun install.sh");
  return t;
}

async function confirm(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("refusing: this command needs an interactive terminal (human approval)");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === "y" || a === "yes";
}

function parseValue(s) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

const fmtTime = (ms) => (ms ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : "-");

async function main() {
  switch (cmd) {
    case "health":
      return out(await api(cfg, "GET", "/health"));
    case "peers": {
      const r = await api(cfg, "GET", "/v1/peers");
      for (const p of r.peers) {
        console.log(`${p.online ? "●" : "○"} ${p.address.padEnd(36)} pending=${p.pending} pane=${p.pane ?? "-"} status=${p.status ?? ""}`);
      }
      return;
    }
    case "send": {
      const [to, ...words] = rest;
      if (!to || !words.length) throw new Error("usage: kiro-mesh send <address> <text>");
      return out(await api(cfg, "POST", "/v1/send", { from: `${cfg.host}:cli`, to, body: words.join(" ") }, { token: admin() }));
    }
    case "changes": {
      const r = await api(cfg, "GET", `/v1/changes?since=${Number(rest[0] ?? 0)}&limit=200`);
      for (const c of r.changes) console.log(`#${c.seq} ${fmtTime(c.at)} ${c.kind} ${c.op} ${c.scope ? `${c.scope} ${c.key}` : c.address} by=${c.by ?? ""}`);
      return console.log(`seq ${r.seq}${r.truncated ? " (truncated)" : ""}`);
    }
    case "state":
      return state(rest);
    default:
      console.log("usage: kiro-mesh health|peers|send|changes|state (see header of kiro-mesh.mjs)");
      process.exitCode = cmd ? 2 : 0;
  }
}

async function state([sub, ...args]) {
  switch (sub) {
    case "get": {
      const [scope, key] = args;
      if (!scope) throw new Error("usage: kiro-mesh state get <scope> [key]");
      const path = `/v1/state?scope=${encodeURIComponent(scope)}${key ? `&key=${encodeURIComponent(key)}` : ""}`;
      return out(await api(cfg, "GET", path));
    }
    case "search": {
      const [text, scope] = args;
      return out(await api(cfg, "GET", `/v1/state/search?q=${encodeURIComponent(text ?? "")}${scope ? `&scope=${encodeURIComponent(scope)}` : ""}`));
    }
    case "set": {
      const [scope, key, ...v] = args;
      if (!scope || !key || !v.length) throw new Error("usage: kiro-mesh state set <scope> <key> <value>");
      const value = parseValue(v.join(" "));
      if (scope === "global" && !(await confirm(`Set global ${key} = ${JSON.stringify(value)}?`))) return console.log("cancelled");
      return out(await api(cfg, "POST", "/v1/state/set", { by: `${cfg.host}:cli`, scope, key, value }, { token: admin() }));
    }
    case "pending": {
      const r = await api(cfg, "GET", "/v1/state/pending");
      if (!r.items.length) return console.log("no pending proposals");
      for (const it of r.items) {
        const p = it.value;
        console.log(`${it.key}  ${fmtTime(it.updated_at)}  from ${p.proposed_by}\n  ${p.op} global ${p.key} = ${JSON.stringify(p.value)}\n  reason: ${p.reason}`);
      }
      return;
    }
    case "approve":
    case "reject": {
      const [id] = args;
      if (!id) throw new Error(`usage: kiro-mesh state ${sub} <id>`);
      const r0 = await api(cfg, "GET", `/v1/state?scope=pending&key=${encodeURIComponent(id)}`);
      const p = r0.value;
      console.log(`${id} from ${p.proposed_by}: ${p.op} global ${p.key} = ${JSON.stringify(p.value)}\nreason: ${p.reason}`);
      if (!(await confirm(`${sub} ${id}?`))) return console.log("cancelled");
      return out(await api(cfg, "POST", `/v1/state/${sub}`, { id, by: `human@${cfg.host}` }, { token: admin() }));
    }
    default:
      throw new Error("usage: kiro-mesh state get|search|set|pending|approve <id>|reject <id>");
  }
}

main().catch((err) => {
  console.error(`kiro-mesh: ${err.message}`);
  process.exitCode = 1;
});
