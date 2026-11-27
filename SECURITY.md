# Security Policy

## Core Security & Privacy Guarantees

**Ant Colony** is built with strict local execution boundaries and zero-credential access rules:

1. **Official CLIs & Host RPC Only (Zero Reverse Proxies)**:
   - Model calls and quota telemetry go exclusively through Antigravity's native Language Server RPC, the official OpenAI Codex CLI (`@openai/codex`), and the official DeepSeek Harness CLI (`@deepseek-ai/dsh`).
   - Third-party reverse proxies or unofficial API relays are strictly unsupported.

2. **Zero Credential File Access**:
   - Ant Colony **never** reads, parses, stores, or prints `auth.json`, `.credentials.yaml`, API keys, or raw OAuth tokens.
   - Because `dsh` does not expose a wallet-balance subcommand, DSH quota tiles honestly report metered call/token counts rather than probing credential files.

3. **Sandbox & Workspace Boundary Enforcement**:
   - `colony_spawn` defaults to `sandbox: "read-only"` and validates both `colony_spawn` and `colony_send` strictly against `["read-only", "workspace-write"]` (with DSH permanently locked to `read-only`).
   - `cwd` inputs are resolved via `fs.realpathSync` and blocked if they escape the active workspace root.
   - Concurrent multi-file Codex edits use isolated Git worktrees (`--worktree`).

4. **Sidecar & UI Hardening**:
   - The Sidecar board binds strictly to loopback (`127.0.0.1`), validates `Host` and `Origin` headers, enforces `X-Sidecar-Token` via `sidecar_sdk`, sets strict `Content-Security-Policy` headers, isolates data per `window.sidecar.conversationId`, and whitelists all CSS state/channel/engine classes rendered into HTML/SVG.

5. **Crash & Zombie Recovery**:
   - On MCP startup, `recoverOrphanedCliAnts()` safely reconciles any `working`/`queued` CLI workers left behind by unexpected process exits.

## Reporting a Security Issue

Please open an issue at https://github.com/yc0203/ant-colony/issues (avoid posting any private logs, tokens, or local system paths).
