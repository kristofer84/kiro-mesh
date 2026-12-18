// Minimal ACP (Agent Client Protocol) driver for kiro-cli, used by the
// empirical verification scripts. Newline-delimited JSON-RPC over stdio.
// Not used by the unit tests (those need no kiro-cli).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class AcpClient {
  constructor({ env = {}, cwd = process.cwd(), verbose = false } = {}) {
    this.verbose = verbose;
    this.nextId = 1;
    this.pending = new Map();
    this.updates = [];
    this.listeners = [];
    this.proc = spawn("kiro-cli", ["acp", "--agent-engine=v3", "--auth-method=cli"], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderr = "";
    this.proc.stderr.on("data", (c) => (this.stderr += c));
    createInterface({ input: this.proc.stdout }).on("line", (l) => this.#onLine(l));
  }

  #onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (this.verbose) console.error("<-", line.slice(0, 300));
    if (m.id !== undefined && (m.result !== undefined || m.error) && this.pending.has(m.id)) {
      const { resolve, reject } = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error ? reject(Object.assign(new Error(m.error.message), { rpc: m.error })) : resolve(m.result);
      return;
    }
    if (m.method === "session/request_permission") {
      // Auto-approve: only used against throwaway test sessions.
      const opt = m.params?.options?.find((o) => /allow/i.test(o.kind ?? o.optionId ?? "")) ?? m.params?.options?.[0];
      this.#write({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: opt?.optionId } } });
      return;
    }
    if (m.id !== undefined && m.method) {
      this.#write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by test client" } });
      return;
    }
    if (m.method === "session/update") {
      this.updates.push(m.params);
      for (const l of this.listeners) l(m.params);
    }
  }

  #write(o) { this.proc.stdin.write(JSON.stringify(o) + "\n"); }

  request(method, params, timeoutMs = 120_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout ${method}`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * kiro-cli only runs Agent Plugin hooks when the client opts in with
   * clientCapabilities._meta.kiro.hooks = { enabled: true, v2: true }
   * (found in the 3.12.1 runtime; a client without it gets
   * "the plugin declares hooks, and this client does not run hooks" and the
   * whole power is skipped). Interactive `kiro-cli chat` is a client that sends it.
   */
  async init({ hooks = true } = {}) {
    const clientCapabilities = hooks ? { _meta: { kiro: { hooks: { enabled: true, v2: true } } } } : {};
    return this.request("initialize", { protocolVersion: 1, clientCapabilities });
  }

  async newSession(cwd, mcpServers = [], { mode } = {}) {
    const r = await this.request("session/new", { cwd, mcpServers });
    this.sessionId = r.sessionId;
    // Agents whose `tools` list omits MCP/power tools hide the kiro-mesh tools;
    // the bundled "vibe" mode does not.
    if (mode) await this.request("session/set_mode", { sessionId: this.sessionId, modeId: mode });
    return r;
  }

  /** Send a prompt, resolve with { stopReason, text, toolCalls }. */
  async prompt(text, timeoutMs = 240_000) {
    const start = this.updates.length;
    const r = await this.request(
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      timeoutMs,
    );
    const mine = this.updates.slice(start).filter((u) => u.sessionId === this.sessionId);
    const text_ = mine
      .filter((u) => u.update?.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content?.text ?? "")
      .join("");
    const toolCalls = mine
      .filter((u) => u.update?.sessionUpdate === "tool_call")
      .map((u) => u.update.title ?? u.update.rawInput ?? "tool");
    return { stopReason: r.stopReason, text: text_, toolCalls };
  }

  close() { try { this.proc.stdin.end(); this.proc.kill("SIGTERM"); } catch { /* gone */ } }
}
