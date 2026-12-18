#!/usr/bin/env node
/**
 * kiro-mesh-wake: types a one-line prompt into an idle kiro-cli tmux pane when
 * a mesh message is waiting for that session. Opt-in: config wake.enabled.
 *
 * Mapping: the MCP server registers $TMUX_PANE and its parent pid (the Kiro
 * agent server). We only touch a pane whose process tree contains that pid.
 *
 * A pane is idle only when ALL hold (conservative; any doubt = skip):
 *   1. no Kiro turn marker for the agent pid or its ancestors up to the pane
 *      process (<turn_marker_dir>/<pid>-*.json is written by the interactive chat process
 *      for the whole of a turn on kiro-cli 3.12.1)
 *   2. the input line shows the empty-input placeholder (idle_prompt_re), so
 *      no draft is typed and no dialog (trust, approval, menu) is open
 *   3. the screen has not changed for quiet_s
 *   4. tmux is not in copy/choose mode, and no attached client viewing the
 *      pane has had keyboard activity for user_idle_s
 *   5. at most one wake per pane per min_interval_s, and one per new message
 * After typing, the input line is re-read; Enter is sent only if it shows
 * exactly our text, otherwise our characters are removed again.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ancestorPids, api, loadConfig } from "./power/lib/client.mjs";

const run = promisify(execFile);
const cfg = loadConfig();
const W = {
  enabled: false,
  poll_s: 3,
  quiet_s: 8,
  user_idle_s: 45,
  min_interval_s: 120,
  text: "Check kiro-mesh inbox",
  idle_prompt_re: "^›\\s+ask a question or describe a task",
  turn_marker_dir: process.env["KIRO_TURN_MARKER_DIR"] || join(homedir(), ".local/share/kiro-cli/run/turn-markers"),
  dry_run: false,
  ...(cfg.wake ?? {}),
};
const ONCE = process.argv.includes("--once");
const DRY = W.dry_run || process.argv.includes("--dry-run");
const log = (message, extra = {}, level = "info") => console.log(JSON.stringify({ message, level, service: "kiro-mesh-wake", ...extra }));

if (!W.enabled && !process.argv.includes("--force")) {
  log("wake.enabled is false in config.json; exiting");
  process.exit(0);
}
const IDLE_RE = new RegExp(W.idle_prompt_re);

async function tmux(...args) {
  const { stdout } = await run("tmux", args, { timeout: 3000 });
  return stdout;
}

/** pane -> { hash, since } screen stability tracking */
const screens = new Map();
/** address -> newest_pending_at already woken for */
const wokenFor = new Map();
/** pane -> last wake time */
const lastWake = new Map();

/** Kiro writes the marker under the interactive chat process pid, which is an ancestor of the agent-server pid. */
function turnActive(pids) {
  try {
    const files = readdirSync(W.turn_marker_dir);
    return pids.some((pid) => files.some((f) => f.startsWith(`${pid}-`)));
  } catch {
    return true; // cannot tell: assume busy
  }
}

function inputLine(screen) {
  const lines = screen.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  return lines.at(-1) ?? "";
}

async function paneInfo(pane) {
  const out = await tmux("display-message", "-p", "-t", pane, "#{pane_pid}\t#{pane_in_mode}\t#{pane_dead}\t#{session_name}\t#{window_active}\t#{pane_active}");
  const [pid, inMode, dead, session, winActive, paneActive] = out.trim().split("\t");
  return { pid: Number(pid), inMode: inMode === "1", dead: dead === "1", session, visible: winActive === "1" && paneActive === "1" };
}

async function userRecentlyActive(session) {
  const out = await tmux("list-clients", "-F", "#{client_session}\t#{client_activity}").catch(() => "");
  const nowS = Date.now() / 1000;
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .some((l) => {
      const [s, act] = l.split("\t");
      return s === session && nowS - Number(act) < W.user_idle_s;
    });
}

/** Returns a reason string when not idle, or null when safe to wake. */
async function notIdleReason(peer) {
  const { pane, kas_pid: kas } = peer;
  if (!pane || !kas) return "no pane/pid registered";
  let info;
  try {
    info = await paneInfo(pane);
  } catch {
    return "pane gone";
  }
  if (info.dead) return "pane dead";
  const chain = ancestorPids(kas, 12);
  if (!chain.includes(info.pid) && kas !== info.pid) return "pane does not own this session";
  if (info.inMode) return "pane in tmux mode";
  // agent server and its ancestors, up to and including the pane's process
  const own = [kas, ...chain.slice(0, chain.indexOf(info.pid) + 1)];
  if (turnActive(own)) return "turn in progress";
  const screen = await tmux("capture-pane", "-p", "-t", pane);
  const line = inputLine(screen);
  if (!IDLE_RE.test(line)) return `input not empty or dialog open: ${JSON.stringify(line.slice(0, 60))}`;
  const hash = createHash("sha1").update(screen).digest("hex");
  const prev = screens.get(pane);
  if (!prev || prev.hash !== hash) {
    screens.set(pane, { hash, since: Date.now() });
    return "screen changed recently";
  }
  if (Date.now() - prev.since < W.quiet_s * 1000) return "screen changed recently";
  if (info.visible && (await userRecentlyActive(info.session))) return "user active in this pane";
  const lw = lastWake.get(pane) ?? 0;
  if (Date.now() - lw < W.min_interval_s * 1000) return "rate limited";
  return null;
}

async function wake(peer) {
  const { pane } = peer;
  if (DRY) {
    log("would wake", { address: peer.address, pane });
    return true;
  }
  lastWake.set(pane, Date.now());
  await tmux("send-keys", "-t", pane, "-l", W.text);
  await new Promise((r) => setTimeout(r, 300));
  const line = inputLine(await tmux("capture-pane", "-p", "-t", pane));
  if (line.replace(/^›\s*/, "").trimEnd() !== W.text) {
    // Something else changed the input (user typed, dialog opened). Undo ours if it is at the end.
    if (line.endsWith(W.text)) await tmux("send-keys", "-t", pane, ...Array(W.text.length).fill("BSpace"));
    log("aborted wake: input line not as expected", { address: peer.address, pane, line: line.slice(0, 80) }, "warn");
    return false;
  }
  await tmux("send-keys", "-t", pane, "Enter");
  log("woke session", { address: peer.address, pane });
  return true;
}

async function tick() {
  let peers;
  try {
    peers = (await api(cfg, "GET", "/v1/peers", undefined, { timeoutMs: 2000 })).peers;
  } catch (err) {
    return log("hub unreachable", { error: err.message }, "warn");
  }
  for (const p of peers) {
    if (!p.online || !p.pane || !p.pending) continue;
    if ((wokenFor.get(p.address) ?? 0) >= p.newest_pending_at) continue;
    const reason = await notIdleReason(p).catch((e) => `check failed: ${e.message}`);
    if (reason) {
      if (ONCE) log("not waking", { address: p.address, pane: p.pane, reason });
      continue;
    }
    if (await wake(p).catch((e) => (log("wake failed", { error: e.message }, "warn"), false))) {
      wokenFor.set(p.address, p.newest_pending_at);
    }
  }
}

log(`kiro-mesh-wake started (poll ${W.poll_s}s, quiet ${W.quiet_s}s${DRY ? ", dry run" : ""})`);
if (ONCE) {
  // Two passes so screen stability can be judged.
  await tick();
  await new Promise((r) => setTimeout(r, (W.quiet_s + 1) * 1000));
  await tick();
} else {
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, W.poll_s * 1000));
  }
}
