#!/usr/bin/env node
// Stop: optional, once-per-session nudge to record durable learnings.
// Off unless config.json has "hooks": { "stop_nudge": true }. Never nudges a
// continuation turn, so it cannot loop.
import { readCursor, writeCursor } from "../lib/client.mjs";
import { runHook } from "./common.mjs";

runHook(async (cfg, ev) => {
  if (!cfg.hooks?.stop_nudge || ev.continuation_active || !ev.session_id) return null;
  const cur = readCursor(ev.session_id);
  const minTurns = Number(cfg.hooks?.stop_nudge_after_turns ?? 5);
  if (!cur || cur.nudged || (cur.turns ?? 0) < minTurns) return null;
  cur.nudged = Date.now();
  writeCursor(ev.session_id, cur);
  return {
    decision: "continue",
    reason:
      "kiro-mesh: if this session learned something durable (a project fact, a decision, a gotcha), record it briefly with state_set in the project scope; if it is a user preference, use state_propose. If there is nothing worth keeping, reply with one word: none.",
  };
});
