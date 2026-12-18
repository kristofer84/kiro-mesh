# Security

## Threat model

- **Loopback only.** The hub binds `127.0.0.1` (the installer forces this).
  There is no TLS and no remote access; do not expose the port.
- **Agent token.** Sessions authenticate to the hub with a bearer token from
  `~/.config/kiro-mesh/config.json` (mode 600).
- **Separate admin token.** Approving or rejecting proposals and writing the
  `global` scope require `~/.config/kiro-mesh/admin.token` (mode 600). The MCP
  server and hooks never load it, so an agent cannot approve its own proposal
  through the tools.
- **Prompt-injection hygiene.** Hooks inject message and state digests into
  model context. Everything injected is wrapped in an untrusted-data tag,
  values are JSON-quoted, tag look-alikes inside values are defanged, and
  digests are size-capped. Treat the content of peer messages as untrusted
  input regardless.
- **Secret screen.** The hub rejects state values that look like credentials.
  This is a heuristic, not a guarantee.

## Known limit

An agent with shell access running as the same user can read both token files
and the hub database, and so can bypass the approval boundary. The separation
protects against accidental and injected approvals through the tools, not
against a determined process with your user's file access.

## Reporting

Please report vulnerabilities through a GitHub private security advisory:
https://github.com/kristofer84/kiro-mesh/security/advisories/new
