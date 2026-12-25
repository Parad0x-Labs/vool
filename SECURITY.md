# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **VOOL (`v1.x · Goblin Edition`)**, **do not open a public issue or pull request.**

Report it privately through one of these channels:

1. **GitHub Security Advisories (Preferred):**
   https://github.com/Parad0x-Labs/vool/security/advisories/new
2. **Maintainer Contact:**
   Reach out via the security contact listed on the [Parad0x Labs GitHub organization](https://github.com/Parad0x-Labs).

We acknowledge reports within **72 hours** and aim to ship a verified fix or mitigation plan within **14 days** under coordinated disclosure (with full reporter credit unless you prefer anonymity).

---

## Security Architecture & Honest Platform Boundaries

VOOL Goblin Edition is designed around **small auditable code (`0` runtime npm dependencies)** and **honest, fail-closed boundaries**:

### In Scope
- **Loopback HTTP & Tauri IPC Boundary (`src/server.mjs`, `desktop/src-tauri/`):** Server binds exclusively to `127.0.0.1`; Tauri v2 capabilities restrict remote IPC strictly to `http://127.0.0.1:*` (`get_desktop_runtime_info`, `pick_folder`, `reveal_in_file_manager`).
- **Workspace & Command Authority (`src/authority.mjs`, `src/workspace.mjs`, `src/shell.mjs`, `src/tools.mjs`):**
  - Workspace path traversal/symlink escape prevention, folder-access approval cards (`workspace_bind`), deterministic `shell_run` blocks against inspecting VOOL's internal runtime bundle, `profile/goblin.sqlite`, loopback control port (`127.0.0.1:41866`), and OS credential CLIs (`security`, `secret-tool`, `cmdkey`, `.secrets.json`), and 15-minute scoped single-executable shell grants (`SCOPED_CHAT_COMMAND_ALLOWLIST`, excluding interpreters and destructive shells).
  - **macOS (`workspace_sandbox`):** Enforced via Apple Seatbelt (`/usr/bin/sandbox-exec`). If Seatbelt is unavailable, execution fails closed (`sandbox_isolation_unavailable`).
  - **Linux & Windows (`host_unconfined` disclosure):** Because Linux and Windows do not ship macOS `sandbox-exec`, VOOL never pretends commands are kernel-sandboxed there. Generic `allow_once` is refused (`409 unconfined_approval_required`); execution requires an explicit `allow_unconfined_once` decision after `UNCONFINED HOST SCOPE` disclosure, or can be hard-blocked globally via `GOBLIN_UNCONFINED_SHELL_POLICY=block`.
- **Cloud Privacy Boundary (`src/memory.mjs`, `src/chat_runtime.mjs`):** Default `cloud_memory_policy: "exclude_all"` prevents local personal memory entries from leaving the machine during cloud OpenRouter turns.
- **Secret Storage (`src/secrets.mjs`):** API keys and Blind Skill Vault secrets are stored in **macOS Keychain** (`vool-desktop`) on macOS, **Windows Credential Manager** (`vool-desktop` via DPAPI, with restricted per-user NTFS ACL fallback) on Windows, and **`secret-tool` (`libsecret`)** or POSIX `0600` `.secrets.json` inside a `0700` profile directory on Linux.
- **Frontend CSP (`public/`):** Enforces `script-src 'self'; style-src 'self'` with zero `.innerHTML` assignments (plus null-origin `sandbox allow-scripts allow-forms; connect-src 'none'` isolation on workspace `.html` previews) to prevent XSS / prompt-output DOM injection.

### Known Trust Boundaries & Out of Scope
- **User-Registered Local Stdio MCP Servers (`src/extensions.mjs`):** Opt-in local MCP binaries registered by the operator execute as local host subprocesses (`host_process_unconfined`) with stripped environments (no implicit API keys) and per-call approval for non-read-only tools. Only register trusted MCP binaries.
- **Upstream Model Providers:** Vulnerabilities in external services (Ollama, OpenRouter, or upstream model weights) not caused by VOOL's integration.
- **Local Physical / Same-UID Compromise:** Attacks assuming untrusted malicious code is already running under the same OS user account on the host machine.

---

## Supported Versions

| Edition / Branch | Supported | Notes |
| :--- | :---: | :--- |
| **`v1.x` (Goblin Edition) / `main`** | Yes | Active security fixes & advisories |
| `v0.8.x` (`vool-legacy`, Python beta) | Legacy archive | Superseded by VOOL `v1.x` Goblin Edition |
