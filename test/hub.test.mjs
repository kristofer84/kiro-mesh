import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { ADMIN, ROOT, TOKEN, client, openAgent, startHub } from "./helpers.mjs";

let hub;
let api;
let adminApi;
before(async () => {
  hub = await startHub({ KIRO_MESH_SWEEP_MS: "200" });
  api = client(hub.base);
  adminApi = client(hub.base, ADMIN);
});
after(async () => hub?.stop());

test("health is open, everything else needs the token", async () => {
  assert.equal((await fetch(`${hub.base}/health`)).status, 200);
  assert.equal((await fetch(`${hub.base}/v1/peers`)).status, 401);
  assert.equal((await client(hub.base, "wrong")("GET", "/v1/peers")).status, 401);
});

test("hub binds loopback only", async () => {
  const nonLoop = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
  if (nonLoop) {
    await assert.rejects(fetch(`http://${nonLoop.address}:${hub.port}/health`, { signal: AbortSignal.timeout(1500) }));
  }
  // and refuses a non-loopback bind outright
  const p = spawn(process.execPath, ["--no-warnings", join(ROOT, "kiro-mesh-hub.mjs")], {
    env: { ...process.env, KIRO_MESH_CONFIG: "/nonexistent", KIRO_MESH_TOKEN: TOKEN, KIRO_MESH_BIND: "0.0.0.0", KIRO_MESH_PORT: "0", KIRO_MESH_DB: join(hub.tmp, "x.db") },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  p.stderr.on("data", (c) => (err += c));
  const code = await new Promise((r) => p.once("exit", r));
  assert.equal(code, 1);
  assert.match(err, /loopback-only/);
});

test("messaging: live delivery, unknown and self denied with reason", async () => {
  const a = await openAgent(hub.base, { name: "alpha" });
  const b = await openAgent(hub.base, { name: "beta" });
  try {
    const r = await api("POST", "/v1/send", { ...a.me, to: "h:beta", body: "hello beta" });
    assert.equal(r.status, 200);
    assert.equal(r.data.delivered, true);
    const got = await b.waitFor((e) => e.event === "message" && e.data.id === r.data.id);
    assert.equal(got.data.from, "h:alpha");
    assert.equal(got.data.body, "hello beta");

    const unknown = await api("POST", "/v1/send", { ...a.me, to: "h:nobody", body: "x" });
    assert.equal(unknown.status, 404);
    assert.match(unknown.data.error, /unknown address/);
    const self = await api("POST", "/v1/send", { ...a.me, to: "h:alpha", body: "x" });
    assert.equal(self.status, 400);
    assert.match(self.data.error, /yourself/);
    const forged = await api("POST", "/v1/send", { from: "h:alpha", connection_id: "bogus", to: "h:beta", body: "x" });
    assert.equal(forged.status, 403);
  } finally {
    a.close();
    b.close();
  }
});

test("durable until ack: offline queue and replay on reconnect", async () => {
  const a = await openAgent(hub.base, { name: "sender1" });
  let c = await openAgent(hub.base, { name: "gamma", session: "s-gamma" });
  c.close();
  await new Promise((r) => setTimeout(r, 100));
  const r = await api("POST", "/v1/send", { ...a.me, to: "h:gamma", body: "while offline" });
  assert.equal(r.data.delivered, false);
  c = await openAgent(hub.base, { name: "gamma", session: "s-gamma" });
  await c.waitFor((e) => e.event === "message" && e.data.id === r.data.id);
  // not acked: replayed again on the next connect
  c.close();
  await new Promise((r) => setTimeout(r, 100));
  c = await openAgent(hub.base, { name: "gamma", session: "s-gamma" });
  await c.waitFor((e) => e.event === "message" && e.data.id === r.data.id);
  const inbox = await api("GET", "/v1/inbox?address=h:gamma");
  assert.equal(inbox.data.messages.length, 1);
  assert.equal((await api("POST", "/v1/ack", { address: "h:gamma", ids: [r.data.id] })).data.acked, 1);
  assert.equal((await api("GET", "/v1/inbox?address=h:gamma")).data.messages.length, 0);
  c.close();
  a.close();
});

test("ask/reply correlates by re", async () => {
  const a = await openAgent(hub.base, { name: "asker" });
  const b = await openAgent(hub.base, { name: "answerer" });
  try {
    const q = await api("POST", "/v1/send", { ...a.me, to: "h:answerer", body: "what is 2+2?" });
    const got = await b.waitFor((e) => e.event === "message" && e.data.id === q.data.id);
    await api("POST", "/v1/send", { ...b.me, to: got.data.from, body: "4", re: got.data.id });
    const reply = await a.waitFor((e) => e.event === "message" && e.data.re === q.data.id);
    assert.equal(reply.data.body, "4");
    assert.equal(reply.data.from, "h:answerer");
  } finally {
    a.close();
    b.close();
  }
});

test("address collision: second live session gets 409; same session may reconnect", async () => {
  const a = await openAgent(hub.base, { name: "dup", session: "one" });
  const b = await openAgent(hub.base, { name: "dup", session: "two" });
  assert.equal(b.status, 409);
  const a2 = await openAgent(hub.base, { name: "dup", session: "one" });
  assert.equal(a2.status, 200);
  await a.waitFor((e) => e.event === "replaced");
  a.close();
  a2.close();
});

test("whoami maps ancestor pids to the live address", async () => {
  const a = await openAgent(hub.base, { name: "pidded", pid: 424242, kas_pid: 424241, pane: "%9" });
  try {
    const r = await api("GET", "/v1/whoami?pids=1234,424241,1");
    assert.equal(r.data.address, "h:pidded");
    const peers = (await api("GET", "/v1/peers")).data.peers;
    assert.equal(peers.find((p) => p.address === "h:pidded").pane, "%9");
    assert.equal((await api("GET", "/v1/whoami?pids=999999")).status, 404);
  } finally {
    a.close();
  }
});

test("state: versions are monotonic seq, changes since N, compare-and-set", async () => {
  const a = await openAgent(hub.base, { name: "writer" });
  const b = await openAgent(hub.base, { name: "watcher" });
  try {
    const start = (await fetch(`${hub.base}/health`).then((r) => r.json())).seq;
    const s1 = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "decisions/db", value: "sqlite" });
    assert.equal(s1.status, 200);
    const s2 = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "decisions/db", value: "postgres" });
    assert.ok(s2.data.version > s1.data.version);
    // watcher got an SSE state event carrying the seq
    const ev = await b.waitFor((e) => e.event === "state" && e.data.seq === s2.data.version);
    assert.equal(ev.data.op, "update");
    const ch = await api("GET", `/v1/changes?since=${start}`);
    const mine = ch.data.changes.filter((c) => c.scope === "project:demo");
    assert.deepEqual(mine.map((c) => c.op), ["create", "update"]);
    assert.ok(ch.data.changes.every((c, i, arr) => i === 0 || c.seq > arr[i - 1].seq));
    const stale = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "decisions/db", value: "x", if_version: s1.data.version });
    assert.equal(stale.status, 409);
    const got = await api("GET", "/v1/state?scope=project:demo&key=decisions/db");
    assert.equal(got.data.value, "postgres");
    assert.equal(got.data.updated_by, "h:writer");
    // append + search
    await api("POST", "/v1/state/append", { ...a.me, scope: "project:demo", key: "gotchas", value: "first" });
    const ap = await api("POST", "/v1/state/append", { ...a.me, scope: "project:demo", key: "gotchas", value: "second" });
    assert.equal(ap.status, 200);
    assert.deepEqual((await api("GET", "/v1/state?scope=project:demo&key=gotchas")).data.value, ["first", "second"]);
    const found = await api("GET", "/v1/state/search?q=postgres&scope=project:*");
    assert.equal(found.data.items[0].key, "decisions/db");
    // delete
    const del = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "gotchas", value: null });
    assert.equal(del.data.deleted, true);
    assert.equal((await api("GET", "/v1/state?scope=project:demo&key=gotchas")).status, 404);
  } finally {
    a.close();
    b.close();
  }
});

test("scope rules: global and pending not writable by agents; session scope is own only", async () => {
  const a = await openAgent(hub.base, { name: "rules" });
  try {
    assert.equal((await api("POST", "/v1/state/set", { ...a.me, scope: "global", key: "style", value: "terse" })).status, 403);
    assert.equal((await api("POST", "/v1/state/set", { ...a.me, scope: "pending", key: "x", value: 1 })).status, 403);
    assert.equal((await api("POST", "/v1/state/set", { ...a.me, scope: "session:h:other", key: "status", value: "x" })).status, 403);
    const own = await api("POST", "/v1/state/set", { ...a.me, scope: "session:h:rules", key: "status", value: "testing rules" });
    assert.equal(own.status, 200);
    assert.ok(own.data.expires_at > Date.now());
    const peers = (await api("GET", "/v1/peers")).data.peers;
    assert.equal(peers.find((p) => p.address === "h:rules").status, "testing rules");
    assert.equal((await api("POST", "/v1/state/set", { ...a.me, scope: "weird", key: "k", value: 1 })).status, 400);
  } finally {
    a.close();
  }
});

test("global changes go through pending and need the admin token", async () => {
  const a = await openAgent(hub.base, { name: "proposer" });
  try {
    const p = await api("POST", "/v1/state/propose", { ...a.me, key: "answers/style", value: "short, direct", reason: "user said so" });
    assert.equal(p.status, 200);
    assert.equal((await api("GET", "/v1/state?scope=global&key=answers/style")).status, 404, "not auto-applied");
    const pend = await api("GET", "/v1/state/pending");
    assert.ok(pend.data.items.some((i) => i.key === p.data.id));
    assert.equal((await api("POST", "/v1/state/approve", { id: p.data.id })).status, 403, "agent token cannot approve");
    const ok = await adminApi("POST", "/v1/state/approve", { id: p.data.id, by: "human@test" });
    assert.equal(ok.status, 200);
    const g = await api("GET", "/v1/state?scope=global&key=answers/style");
    assert.equal(g.data.value, "short, direct");
    assert.match(g.data.updated_by, /approved/);
    assert.equal((await api("GET", `/v1/state?scope=pending&key=${p.data.id}`)).status, 404);
    const p2 = await api("POST", "/v1/state/propose", { ...a.me, key: "answers/emoji", value: "lots", reason: "guess" });
    assert.equal((await adminApi("POST", "/v1/state/reject", { id: p2.data.id })).status, 200);
    assert.equal((await api("GET", "/v1/state?scope=global&key=answers/emoji")).status, 404);
  } finally {
    a.close();
  }
});

test("value size cap and secret screen", async () => {
  const a = await openAgent(hub.base, { name: "capper" });
  try {
    const big = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "big", value: "x".repeat(5000) });
    assert.equal(big.status, 413);
    assert.match(big.data.error, /cap is 4096/);
    const sec = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "k", value: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    assert.equal(sec.status, 422);
    const bigProp = await api("POST", "/v1/state/propose", { ...a.me, key: "k", value: "y".repeat(5000), reason: "r" });
    assert.equal(bigProp.status, 413);
  } finally {
    a.close();
  }
});

test("TTL expiry emits an expire event", async () => {
  const a = await openAgent(hub.base, { name: "ttl" });
  try {
    const s = await api("POST", "/v1/state/set", { ...a.me, scope: "project:demo", key: "short", value: 1, ttl_s: 0.3 });
    assert.equal(s.status, 200);
    await a.waitFor((e) => e.event === "state" && e.data.key === "short" && e.data.op === "expire", 3000);
    assert.equal((await api("GET", "/v1/state?scope=project:demo&key=short")).status, 404);
  } finally {
    a.close();
  }
});

test("peer join/offline events are recorded", async () => {
  const start = (await fetch(`${hub.base}/health`).then((r) => r.json())).seq;
  const a = await openAgent(hub.base, { name: "joiner" });
  a.close();
  await new Promise((r) => setTimeout(r, 150));
  const ch = (await api("GET", `/v1/changes?since=${start}`)).data.changes.filter((c) => c.address === "h:joiner");
  assert.deepEqual(ch.map((c) => c.op), ["join", "offline"]);
});

test("messages and state survive a hub restart; streams do not", async () => {
  const h1 = await startHub();
  const a1 = client(h1.base);
  const s = await openAgent(h1.base, { name: "s" });
  const t = await openAgent(h1.base, { name: "t", session: "t1" });
  t.close();
  await new Promise((r) => setTimeout(r, 100));
  const m = await a1("POST", "/v1/send", { ...s.me, to: "h:t", body: "survives" });
  const st = await a1("POST", "/v1/state/set", { ...s.me, scope: "project:p", key: "k", value: "v" });
  s.close();
  await h1.stop({ keepTmp: true });
  const h2 = await startHub({}, { tmp: h1.tmp });
  try {
    const a2 = client(h2.base);
    assert.equal((await a2("GET", "/v1/inbox?address=h:t")).data.messages[0].id, m.data.id);
    assert.equal((await a2("GET", "/v1/state?scope=project:p&key=k")).data.version, st.data.version);
    assert.ok((await a2("GET", "/v1/peers")).data.peers.every((p) => !p.online), "nobody online after restart");
    const t2 = await openAgent(h2.base, { name: "t", session: "t1" });
    await t2.waitFor((e) => e.event === "message" && e.data.id === m.data.id);
    const next = await a2("POST", "/v1/state/set", { ...t2.me, scope: "project:p", key: "k", value: "w" });
    assert.ok(next.data.version > st.data.version, "seq keeps increasing across restarts");
    t2.close();
  } finally {
    await h2.stop();
  }
});
