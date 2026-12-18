// Used by install.sh: merge ~/.config/kiro-mesh/config.json, generate tokens.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const env = process.env;
const cfgPath = path.join(env.CONFIG_DIR, "config.json");
const adminPath = path.join(env.CONFIG_DIR, "admin.token");
let cfg = {};
if (fs.existsSync(cfgPath)) {
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    console.error(`cannot parse ${cfgPath}; fix or remove it`);
    process.exit(1);
  }
}
cfg.host = env.HOST_NAME || cfg.host;
cfg.hub = { bind: "127.0.0.1", port: 8780, db: path.join(env.DATA_DIR, "mesh.db"), ...(cfg.hub || {}) };
cfg.hub.bind = "127.0.0.1";
if (env.PORT) cfg.hub.port = Number(env.PORT);
cfg.admin_token_file = adminPath;
cfg.limits = { value_bytes: 4096, message_bytes: 32768, session_ttl_s: 86400, ...(cfg.limits || {}) };
cfg.hooks = { stop_nudge: false, stop_nudge_after_turns: 5, ...(cfg.hooks || {}) };
cfg.wake = { enabled: false, ...(cfg.wake || {}) };
if (env.ENABLE_WAKE === "1") cfg.wake.enabled = true;
if (!cfg.token) {
  cfg.token = crypto.randomBytes(32).toString("hex");
  console.log("generated agent token");
}
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(cfgPath, 0o600);
if (!fs.existsSync(adminPath)) {
  fs.writeFileSync(adminPath, crypto.randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  console.log("generated admin token");
}
fs.chmodSync(adminPath, 0o600);
console.log(`config: ${cfgPath} (host=${cfg.host}, port=${cfg.hub.port}, wake=${cfg.wake.enabled})`);
