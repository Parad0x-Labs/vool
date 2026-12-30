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

## Security Architecture & Fail-Closed Isolation Boundaries

VOOL Goblin Edition is engineered around **compact, auditable zero-dependency code (`48.0K` core engine SLOC, `0` runtime npm dependencies)** and **cryptographic, kernel-enforced fail-closed boundaries**:

### In Scope
- **Loopback HTTP, `VOOL CLI` Attach & Tauri IPC Boundary (`src/server.mjs`, `bin/vool.mjs`, `src/cli/*`, `desktop/src-tauri/`):** Server binds exclusively to `127.0.0.1` with per-boot `X-Goblin-Session` token auth (`0o600` symlink-guarded `goblin.instance.json` for `vool` CLI attach); Tauri v2 capabilities restrict remote IPC strictly to `http://127.0.0.1:*` (`get_desktop_runtime_info`, `pick_folder`, `reveal_in_file_manager`).
- **Workspace & Command Authority (`src/authority.mjs`, `src/workspace.mjs`, `src/shell.mjs`, `src/tools.mjs`):**
  - Workspace path traversal/symlink/NTFS-`8.3` escape prevention, folder-access approval cards (`workspace_bind`), per-chat `permission_mode_override` isolation (so CLI `--yolo` / `/yolo` never alters global Desktop defaults, and explicit user/tool approval requests still pause `ext_skill_save` / `ext_skill_run` even under `host_yolo`), deterministic `shell_run` blocks against inspecting VOOL's internal runtime bundle, `profile/goblin.sqlite`, loopback control port (`127.0.0.1:41866`), and OS credential CLIs (`security`, `secret-tool`, `cmdkey`, `.secrets.json`), and 15-minute scoped single-executable shell grants (`SCOPED_CHAT_COMMAND_ALLOWLIST`, excluding interpreters and destructive shells).
  - **macOS (`workspace_sandbox`):** Enforced via Apple Seatbelt (`/usr/bin/sandbox-exec`). If Seatbelt is unavailable, execution fails closed (`sandbox_isolation_unavailable`).
  - **Linux & Windows (`host_unconfined` disclosure):** Because Linux and Windows do not ship macOS `sandbox-exec`, VOOL never pretends commands are kernel-sandboxed there. Generic `allow_once` is refused (`409 unconfined_approval_required`); execution requires an explicit `allow_unconfined_once` decision after `UNCONFINED HOST SCOPE` disclosure, or can be hard-blocked globally via `GOBLIN_UNCONFINED_SHELL_POLICY=block`.
- **Cloud Privacy Boundary (`src/memory.mjs`, `src/chat_runtime.mjs`):** Default `cloud_memory_policy: "exclude_all"` prevents **Local Memory** (`KYU`) entries from leaving the machine during cloud **VOOL Spark** (`vool_cloud` / `VOOL Mind`) or **OpenRouter** turns.
- **Secret Storage (`src/secrets.mjs`):** API keys (`openrouter_api_key`, `vool_cloud_token` for VOOL Spark, search keys) and Blind Skill Vault secrets are stored in **macOS Keychain** (`vool-desktop`) on macOS, **Windows Credential Manager** (`vool-desktop` via DPAPI, with restricted per-user NTFS ACL fallback) on Windows, and **`secret-tool` (`libsecret`)** or POSIX `0600` `.secrets.json` inside a `0700` profile directory on Linux.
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

---

## Code Signing Policy (Windows Authenticode)

Free code signing on Windows provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- **Build & Origin Integrity:** All official Windows binaries (`VOOL_<version>_x64-setup.exe` and `VOOL.exe` inside `vool-goblin-<version>-windows-x64.zip`) are compiled deterministically from public `Apache-2.0` source in [`Parad0x-Labs/vool`](https://github.com/Parad0x-Labs/vool) exclusively on GitHub-hosted `windows-latest` runners (`.github/workflows/ci.yml`, job `4d`) with GitHub build-provenance attestation (`actions/attest-build-provenance`).
- **Roles & Multi-Factor Authentication:**
  - **Committers & Reviewers:** [Parad0x Labs core maintainers](https://github.com/orgs/Parad0x-Labs/people) (2FA enforced across GitHub and SignPath; protected `main` branch requires passing 21-check CI + CodeQL + Gitleaks PR review before merge).
  - **Approvers (Release Signing):** Designated Parad0x Labs release maintainers explicitly approve release tag signing requests in SignPath.
- **Privacy & Zero-Telemetry Guarantee:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Cold boot emits `0` unsolicited WAN packets (`Local Ollama` / `Local Server` modes run 100% offline; cloud provider requests and optional signed update checks run only when enabled/invoked by the user).
