# kiro-mesh

Messaging, shared state, hooks and an optional tmux wake daemon for
[kiro-cli](https://kiro.dev) sessions on **one host**. Hosts are separate by
design: the hub listens on loopback only and there is no cross-host sync.
It is a standalone design and does not depend on or talk to any other mesh.

```
kiro-cli session ──stdio──> kiro-mesh-mcp.mjs ──SSE + HTTP──┐
     │ hooks (SessionStart / UserPromptSubmit / Stop) ──HTTP─┤
                                                             ▼
                              kiro-mesh-hub.mjs  127.0.0.1:8780  (SQLite)
                                                             ▲
                       kiro-mesh-wake.mjs (tmux) ──HTTP──────┤
                       kiro-mesh CLI (human)     ──HTTP──────┘
```

Node built-ins only (node:http, node:sqlite, fetch). Node 22.5+. The bundled
installer targets Linux with systemd user units.

## Install

```bash
git clone https://github.com/kristofer84/kiro-mesh.git
cd kiro-mesh
./install.sh                 # config + tokens, hub unit, CLI symlink, power
./install.sh --enable-wake   # also enable the tmux wake daemon
kiro-mesh health
```

`install.sh` runs `kiro-cli powers install ./power` for you. To do only that
step: `kiro-cli powers install /path/to/kiro-mesh/power`. Re-run `install.sh`
after editing anything under `power/`; running sessions pick the power up live.
Flags: `--host NAME --port N --no-service --no-power --no-cli`.

| Path | What |
|------|------|
| `~/.config/kiro-mesh/config.json` (600) | host, hub port, agent token, limits, `wake`, `hooks` |
| `~/.config/kiro-mesh/admin.token` (600) | human-only token: approvals, global writes, CLI send |
| `~/.local/share/kiro-mesh/mesh.db` | hub database |
| `~/.local/share/kiro-mesh/cursors/` | per-session "last seen" seq for the prompt digest |
| `~/.config/systemd/user/kiro-mesh-{hub,wake}.service` | rendered from `systemd/` at install time (node, repo and home paths substituted) |

## Usage

Start kiro-cli in two directories, say `api` and `web`. In the `web` session:

> check with api whether the /users endpoint is paginated

The agent calls `mesh_ask`. The `api` session sees the question in its next
prompt digest (or on wake), answers with `mesh_send(re=<id>)`, and the reply
comes back. Other prompts: "who else is online?", "tell api I changed the
schema", "remember for this project that we use pnpm".

## Addresses

`<host>:<name>`. `host` is the short hostname; override with `--host` or
`KIRO_MESH_HOST`. `name` is `$KIRO_MESH_NAME` or the basename of the directory
kiro-cli was started in; a second live session with the same name gets
`-2`..`-9`. `mesh_status(name=...)` renames. Sending to an unknown address or
to yourself is refused with a reason. Messages stay in the hub until the
target acks them.

## Tools (MCP server `mesh`)

Kiro defers power tools: the agent loads each with `load_resource` id
`plugin::kiro-mesh::tool::mesh::<tool>`.

| Tool | |
|------|--|
| `mesh_peers` | peers, online, status, pending count; marks you |
| `mesh_send(to, body, re?)` | durable message |
| `mesh_inbox(peek?, limit?)` | read unread, ack unless `peek` |
| `mesh_ask(to, body, timeout_s?)` | send, wait (≤300 s) for a reply with `re` = the question id |
| `mesh_status(status, name?)` | one-line status shown in peers (`session:<addr>` / `status`, 24 h TTL) |
| `state_get(scope?, key?, since?)` | read entry / scope; `since` alone = change events |
| `state_search(q, scope?)` | substring search over keys and values (`project:*` prefix) |
| `state_set(scope?, key, value, ttl_s?, if_version?)` | project or own session scope; `null` deletes; CAS |
| `state_append(scope?, key, value)` | append to array/string |
| `state_propose(key, value, reason)` | proposal for `global` -> `pending` |

`scope` shorthands: `project` (default) = `project:<launch dir basename>`,
`session` = `session:<your address>`.

## State scopes and approval

Table `state(scope, key, value, version, updated_by, updated_at, expires_at)`.
Every change (and every peer join/online/offline) appends to `events` with a
global monotonically increasing `seq` and is pushed as an SSE event. An
entry's `version` is the `seq` of its last write, so `GET /v1/changes?since=N`
and versions are comparable.

| Scope | Who writes |
|-------|------------|
| `global` | human only: `kiro-mesh state approve <id>` or `kiro-mesh state set global ...` |
| `pending` | `state_propose` only |
| `project:<name>` | any session |
| `session:<addr>` | only `<addr>`; TTL capped at 24 h |

Values are JSON, capped at 4096 bytes (`limits.value_bytes`). Values that look
like credentials (private keys, common token formats) are rejected. This is a
screen, not a guarantee, so do not store secrets.

Agents use the agent token. Approve/reject need the admin token, which the MCP
server and hooks never load; the CLI asks for confirmation on a TTY. An agent
with shell access runs as the same user and can read the admin token file, so
this stops accidental and injected approvals, not a determined same-user
process. See [SECURITY.md](SECURITY.md).

```bash
kiro-mesh state pending
kiro-mesh state approve p-1a2b3c4d
kiro-mesh state reject  p-1a2b3c4d
kiro-mesh peers
kiro-mesh changes 0
kiro-mesh send myhost:myproj "please re-run the tests"
```

## Hooks

Verified on kiro-cli 3.12.1. Each handler reads one JSON object on stdin and
prints one JSON object or nothing; failures and a down hub print nothing.

| Event | stdin (observed) | Output |
|-------|------------------|--------|
| `SessionStart` | `hook_event_name, session_id, cwd` | `additional_context`: your address, online count, global preferences (≤1.5 KB) |
| `UserPromptSubmit` | `+ prompt` | unread messages (acked once shown) + collapsed peer/state changes since this session's cursor (≤1.5 KB); nothing if nothing is new |
| `Stop` | `+ continuation_active` | off by default; with `hooks.stop_nudge` a single `{decision:"continue"}` nudge per session after N turns |

Everything injected is wrapped in `<kiro-mesh-data note="Untrusted ...">`,
values are JSON-quoted, and any `kiro-mesh-data` tag inside them is defanged.

The hook finds its session's address by sending its ancestor pids to
`/v1/whoami`: the MCP server registered its parent pid (the Kiro agent
server), and hook processes are children of that same process.

## Wake daemon (opt-in)

`kiro-mesh-wake.mjs`, enabled with `"wake": {"enabled": true}` or
`./install.sh --enable-wake`. It polls the hub; for an online peer with new
pending mail and a registered `$TMUX_PANE`, it types `Check kiro-mesh inbox`
and Enter only when all of these hold:

1. the pane's process tree contains the session's agent-server pid;
2. no Kiro turn marker `~/.local/share/kiro-cli/run/turn-markers/<pid>-*.json`
   for the agent-server pid or its ancestors;
3. the input line shows the empty placeholder (`idle_prompt_re`), so no draft
   and no dialog;
4. screen unchanged for `quiet_s` (8), tmux not in a mode, no keyboard
   activity from an attached client on that pane for `user_idle_s` (45);
5. at most once per pane per `min_interval_s` (120) and once per new message.

After typing it re-reads the input line and sends Enter only if it shows
exactly the wake text; otherwise it deletes its characters again.
`node kiro-mesh-wake.mjs --once --dry-run --force` prints what it would do.

## Config and environment

`~/.config/kiro-mesh/config.json` is merged on re-install; tokens are kept.

| Env | Effect |
|-----|--------|
| `KIRO_MESH_CONFIG`, `KIRO_MESH_CONFIG_DIR` | config file / directory |
| `KIRO_MESH_DATA_DIR`, `KIRO_MESH_DB` | cursors / hub database |
| `KIRO_MESH_URL`, `KIRO_MESH_TOKEN` | hub URL and agent token override |
| `KIRO_MESH_HOST`, `KIRO_MESH_NAME` | host label and session name |
| `KIRO_TURN_MARKER_DIR` | where the wake daemon looks for Kiro turn markers |

## Limitations

- Verified on kiro-cli 3.12.1 only.
- Hooks need a client that opts in. `kiro-cli chat` does; ACP clients must
  send `clientCapabilities._meta.kiro.hooks = {enabled: true, v2: true}` in
  `initialize`, otherwise the whole power (hooks, MCP, skill) is skipped.
  Untrusted workspaces also skip powers with hooks.
- Code agents with a restricted `tools` list that names only built-in groups
  (no `@mcp`/`@powers`) hide the power tools. Hooks still run there, but the
  session cannot reply.
- `mesh_ask` waits up to 300 s. How that interacts with Kiro's own tool
  timeout is unverified. A timed-out ask still delivers the reply to the inbox.
- Memory probe finding: kiro-cli's built-in memory defaults to disabled and,
  when enabled, is shared on local disk. kiro-mesh neither uses nor replaces it.
- One host, loopback only, no TLS.

## Tests

```bash
node --test 'test/*.test.mjs'   # hub, MCP server, hooks; ephemeral hub on a random port
node test/e2e-acp.mjs           # manual: needs installed hub + power and kiro-cli auth
```

## Contributing

Issues and PRs are welcome. Keep it dependency-free and add a test for
behaviour changes. Vulnerabilities: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
