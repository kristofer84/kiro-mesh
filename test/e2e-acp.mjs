#!/usr/bin/env node
// Empirical end to end: two real `kiro-cli acp --agent-engine=v3` sessions with
// the installed kiro-mesh power exchange a message (ask/reply via re) and a
// state change, and the UserPromptSubmit hook delivers both into context.
// Needs: installed hub (install.sh), kiro-cli logged in. Uses the live hub.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { api, loadConfig } from "../power/lib/client.mjs";

const cfg = loadConfig();
const tag = Date.now().toString(36).slice(-4);
const dirs = { alice: `/tmp/kmtest-alice-${tag}`, bob: `/tmp/kmtest-bob-${tag}` };
const addr = { alice: `${cfg.host}:kmtest-alice-${tag}`, bob: `${cfg.host}:kmtest-bob-${tag}` };
const scope = `project:kmtest-shared-${tag}`;
const step = (s) => console.log(`\n== ${s}`);

function start(dir) {
  mkdirSync(dir, { recursive: true });
  // Not inside tmux for the test: keep the sessions away from real panes.
  const env = { PWD: dir, TMUX: "", TMUX_PANE: "" };
  return new AcpClient({ cwd: dir, env });
}

async function waitPeer(address, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = (await api(cfg, "GET", "/v1/peers")).peers.find((x) => x.address === address);
    if (p?.online) return p;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${address} never came online`);
}

const say = (who, r) => console.log(`[${who}] stop=${r.stopReason} tools=${JSON.stringify(r.toolCalls).slice(0, 300)}\n[${who}] ${r.text.replace(/\n+/g, " ").slice(0, 500)}`);

const alice = start(dirs.alice);
const bob = start(dirs.bob);
try {
  step("initialize + session/new (hooks capability on)");
  await Promise.all([alice.init(), bob.init()]);
  await Promise.all([alice.newSession(dirs.alice, [], { mode: "vibe" }), bob.newSession(dirs.bob, [], { mode: "vibe" })]);
  const [pa, pb] = await Promise.all([waitPeer(addr.alice), waitPeer(addr.bob)]);
  console.log("registered:", pa.address, "kas_pid", pa.kas_pid, "|", pb.address, "kas_pid", pb.kas_pid);
  const seq0 = (await api(cfg, "GET", "/health")).seq;

  step("bob: set status via mesh_status");
  say("bob", await bob.prompt(`Use the kiro-mesh MCP tool mesh_status to set your status to "bob ${tag}: ready for questions". If the tool is not loaded, load it first via load_resource. Reply with the tool result only.`));
  const bobPeer = (await api(cfg, "GET", "/v1/peers")).peers.find((x) => x.address === addr.bob);
  console.log("hub sees bob status:", JSON.stringify(bobPeer.status));
  assert.match(String(bobPeer.status), new RegExp(tag));

  step("alice: send question + write shared state");
  say(
    "alice",
    await alice.prompt(
      `Use the kiro-mesh tools (load via load_resource if needed). 1) mesh_send to "${addr.bob}" with body "Question from alice: what is 6 times 7? Reply with mesh_send and set re to this message id." 2) state_set scope "${scope}" key "e2e/decision" value "use sqlite". Do not wait for a reply. Report both tool results briefly.`,
    ),
  );
  const pending = (await api(cfg, "GET", `/v1/inbox?address=${encodeURIComponent(addr.bob)}`)).messages;
  console.log("bob pending at hub:", pending.map((m) => `${m.id.slice(0, 8)} from=${m.from}`).join(", "));
  assert.equal(pending.length, 1);
  const qid = pending[0].id;
  const st = await api(cfg, "GET", `/v1/state?scope=${encodeURIComponent(scope)}&key=e2e/decision`);
  console.log("state:", st.scope, st.key, JSON.stringify(st.value), "v" + st.version, "by", st.updated_by);
  assert.equal(st.updated_by, addr.alice);

  step("bob: next prompt; the UserPromptSubmit hook should inject the message and the state change");
  const rb = await bob.prompt(
    `Before using any tool: quote verbatim every line inside <kiro-mesh-data> blocks that appeared in your context with this prompt (or say NONE). Then answer any kiro-mesh question addressed to you using mesh_send with re set to that message's id (load the tool via load_resource if needed).`,
  );
  say("bob", rb);
  assert.match(rb.text, new RegExp(qid.slice(0, 8)), "bob quoted the injected message id");
  assert.match(rb.text, /e2e\/decision/, "bob saw the state change in the digest");
  assert.equal((await api(cfg, "GET", `/v1/inbox?address=${encodeURIComponent(addr.bob)}`)).messages.length, 0, "hook acked it");

  const reply = (await api(cfg, "GET", `/v1/inbox?address=${encodeURIComponent(addr.alice)}`)).messages.find((m) => m.re === qid);
  console.log("reply at hub for alice:", reply ? `${reply.from} re=${reply.re.slice(0, 8)} body=${JSON.stringify(reply.body)}` : "NONE");
  assert.ok(reply, "bob replied with re = question id");
  assert.match(reply.body, /42/);

  step("alice: next prompt; hook should deliver bob's reply");
  const ra = await alice.prompt(`What did ${addr.bob} answer? Use only what kiro-mesh put in your context or mesh_inbox. One line.`);
  say("alice", ra);
  assert.match(ra.text, /42/);

  step("hub change log since start of test");
  const ch = await api(cfg, "GET", `/v1/changes?since=${seq0}&limit=100`);
  for (const c of ch.changes.filter((c) => (c.address ?? c.scope ?? "").includes(tag))) console.log(`#${c.seq} ${c.kind} ${c.op} ${c.scope ? `${c.scope} ${c.key}` : c.address} by=${c.by}`);
  const cursors = readdirSync(join(homedir(), ".local/share/kiro-mesh/cursors")).filter((f) => f.includes(alice.sessionId) || f.includes(bob.sessionId));
  for (const f of cursors) console.log("cursor", f, readFileSync(join(homedir(), ".local/share/kiro-mesh/cursors", f), "utf8"));
  console.log("\nE2E PASS");
} catch (err) {
  console.log("\nE2E FAIL:", err.message);
  console.log(alice.stderr.slice(-400), bob.stderr.slice(-400));
  process.exitCode = 1;
} finally {
  alice.close();
  bob.close();
}
