// MCP server end to end against an ephemeral hub: two servers = two sessions.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ADMIN, ROOT, TOKEN, client, startHub } from "./helpers.mjs";

let hub;

function startMcp(name, cwd) {
  mkdirSync(cwd, { recursive: true });
  const p = spawn(process.execPath, ["--no-warnings", join(ROOT, "power/kiro-mesh-mcp.mjs")], {
    cwd,
    env: { ...process.env, PWD: cwd, KIRO_MESH_CONFIG: join(hub.tmp, "none.json"), KIRO_MESH_URL: hub.base, KIRO_MESH_TOKEN: TOKEN, KIRO_MESH_HOST: "h", KIRO_MESH_NAME: name ?? "", TMUX_PANE: "%42" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let id = 0;
  const pending = new Map();
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text, isError: !!r.result.isError };
  };
  return { p, rpc, call, close: () => p.kill("SIGTERM") };
}

before(async () => {
  hub = await startHub();
});
after(async () => hub?.stop());

test("protocol: server/discover falls back, initialize, tools/list", async () => {
  const m = startMcp("proto", join(hub.tmp, "proto"));
  try {
    const d = await m.rpc("server/discover", {});
    assert.equal(d.error.code, -32601);
    const init = await m.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.equal(init.result.serverInfo.name, "kiro-mesh");
    const tools = (await m.rpc("tools/list", {})).result.tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["mesh_ask", "mesh_inbox", "mesh_peers", "mesh_send", "mesh_status", "state_append", "state_get", "state_propose", "state_search", "state_set"]);
  } finally {
    m.close();
  }
});

test("two sessions: register, peers, send/inbox, ask/reply, status, state, propose", async () => {
  const a = startMcp("", join(hub.tmp, "alpha-proj")); // default name = cwd basename
  const b = startMcp("bravo", join(hub.tmp, "elsewhere"));
  try {
    const peers = await a.call("mesh_peers");
    assert.match(peers.text, /You are h:alpha-proj/);
    await b.call("mesh_peers");
    assert.match((await a.call("mesh_peers")).text, /h:bravo online/);
    const rows = (await client(hub.base)("GET", "/v1/peers")).data.peers;
    assert.equal(rows.find((r) => r.address === "h:bravo").pane, "%42");

    const sent = await a.call("mesh_send", { to: "h:bravo", body: "hello from alpha" });
    assert.match(sent.text, /delivered live/);
    const inbox = await b.call("mesh_inbox");
    assert.match(inbox.text, /from=h:alpha-proj/);
    assert.match(inbox.text, /"hello from alpha"/);
    assert.equal((await b.call("mesh_inbox")).text, "inbox empty", "acked");

    const bad = await a.call("mesh_send", { to: "h:ghost", body: "x" });
    assert.ok(bad.isError);
    assert.match(bad.text, /unknown address/);
    assert.match((await a.call("mesh_send", { to: "h:alpha-proj", body: "x" })).text, /yourself/);

    // ask: b answers when it sees the question
    const ask = a.call("mesh_ask", { to: "h:bravo", body: "what is your build status?", timeout_s: 10 });
    let qid;
    for (let i = 0; i < 50 && !qid; i++) {
      const t = (await b.call("mesh_inbox", { peek: true })).text;
      qid = t.match(/id=([0-9a-f-]{36})/)?.[1];
      if (!qid) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(qid);
    await b.call("mesh_inbox");
    await b.call("mesh_send", { to: "h:alpha-proj", body: "green", re: qid });
    const answer = await ask;
    assert.match(answer.text, new RegExp(`re=${qid}`));
    assert.match(answer.text, /"green"/);

    // status shows in peers
    assert.match((await b.call("mesh_status", { status: "running tests" })).text, /status set/);
    assert.match((await a.call("mesh_peers")).text, /h:bravo online pending=0 cwd=.* status="running tests"/);

    // shared project state
    const set = await a.call("state_set", { scope: "project:shared", key: "decisions/api", value: { style: "rest" } });
    assert.match(set.text, /ok project:shared decisions\/api v\d+/);
    const got = await b.call("state_get", { scope: "project:shared", key: "decisions/api" });
    assert.match(got.text, /by=h:alpha-proj value=\{"style":"rest"\}/);
    assert.match((await b.call("state_search", { q: "rest" })).text, /decisions\/api/);
    assert.match((await a.call("state_append", { key: "notes", value: "n1" })).text, /ok project:alpha-proj notes/);

    // global is propose-only
    assert.ok((await a.call("state_set", { scope: "global", key: "k", value: "v" })).isError);
    const prop = await a.call("state_propose", { key: "answers/style", value: "terse", reason: "observed" });
    const pid = prop.text.match(/proposal (p-[0-9a-f]+)/)[1];
    assert.equal((await client(hub.base, ADMIN)("POST", "/v1/state/approve", { id: pid })).status, 200);
    assert.match((await b.call("state_get", { scope: "global" })).text, /answers\/style .*value="terse"/);

    // changes since
    assert.match((await b.call("state_get", { since: 0 })).text, /state create project:shared decisions\/api by=h:alpha-proj/);
  } finally {
    a.close();
    b.close();
  }
});

test("name collision picks a suffix; rename via mesh_status", async () => {
  const a = startMcp("twin", join(hub.tmp, "t1"));
  const b = startMcp("twin", join(hub.tmp, "t2"));
  try {
    const who = async (m) => (await m.call("mesh_peers")).text.match(/You are (h:[^.\s]+)\./)[1];
    const names = [await who(a), await who(b)].sort();
    assert.deepEqual(names, ["h:twin", "h:twin-2"]);
    assert.match((await b.call("mesh_status", { status: "renamed", name: "solo" })).text, /you are h:solo/);
  } finally {
    a.close();
    b.close();
  }
});

test("hub down: tools return an error, server stays up", async () => {
  const m = spawn(process.execPath, ["--no-warnings", join(ROOT, "power/kiro-mesh-mcp.mjs")], {
    env: { ...process.env, KIRO_MESH_CONFIG: "/nonexistent", KIRO_MESH_URL: "http://127.0.0.1:9", KIRO_MESH_TOKEN: "x", KIRO_MESH_NAME: "down" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: m.stdout });
  const next = () => new Promise((r) => lines.once("line", (l) => r(JSON.parse(l))));
  m.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mesh_peers", arguments: {} } }) + "\n");
  const r = await next();
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /not connected/);
  m.kill();
});
