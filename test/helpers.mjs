// Test helpers: ephemeral hub on a random loopback port with a temp DB.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TOKEN = "test-agent-token";
export const ADMIN = "test-admin-token";

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export async function startHub(extraEnv = {}, { tmp: reuseTmp } = {}) {
  const tmp = reuseTmp ?? mkdtempSync(join(tmpdir(), "kiro-mesh-test-"));
  const port = await freePort();
  const env = {
    ...process.env,
    KIRO_MESH_CONFIG: join(tmp, "none.json"),
    KIRO_MESH_CONFIG_DIR: tmp,
    KIRO_MESH_TOKEN: TOKEN,
    KIRO_MESH_ADMIN_TOKEN: ADMIN,
    KIRO_MESH_PORT: String(port),
    KIRO_MESH_DB: join(tmp, "mesh.db"),
    ...extraEnv,
  };
  const proc = spawn(process.execPath, ["--no-warnings", join(ROOT, "kiro-mesh-hub.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (c) => (log += c));
  proc.stderr.on("data", (c) => (log += c));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      /* retry */
    }
    if (proc.exitCode !== null) throw new Error(`hub exited: ${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    port,
    base,
    tmp,
    proc,
    log: () => log,
    async stop({ keepTmp = false } = {}) {
      proc.kill("SIGTERM");
      await new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
      if (!keepTmp) rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export function client(base, token = TOKEN) {
  return async function api(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };
}

/** Open an SSE stream as an agent; collects events. */
export async function openAgent(base, { host = "h", name, session, pane, pid, kas_pid } = {}) {
  const ac = new AbortController();
  const p = new URLSearchParams({ host, name });
  if (session) p.set("session", session);
  if (pane) p.set("pane", pane);
  if (pid) p.set("pid", String(pid));
  if (kas_pid) p.set("kas_pid", String(kas_pid));
  const res = await fetch(`${base}/v1/stream?${p}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    return { status: res.status, error: data.error };
  }
  const events = [];
  const waiters = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let ev = "message";
          let data = "";
          for (const l of chunk.split("\n")) {
            if (l.startsWith("event: ")) ev = l.slice(7);
            else if (l.startsWith("data: ")) data += l.slice(6);
          }
          if (!data) continue;
          const e = { event: ev, data: JSON.parse(data) };
          events.push(e);
          for (const w of [...waiters]) if (w.pred(e)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(e));
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const agent = {
    status: 200,
    events,
    close: () => ac.abort(),
    waitFor(pred, ms = 3000) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error("waitFor timeout")), ms).unref();
      });
    },
  };
  const hello = await agent.waitFor((e) => e.event === "hello");
  agent.address = hello.data.address;
  agent.connection_id = hello.data.connection_id;
  agent.me = { from: agent.address, connection_id: agent.connection_id };
  return agent;
}
