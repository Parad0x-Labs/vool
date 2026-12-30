# AI Coding Agent & PR Review Guidelines (`AGENTS.md`)

If you are an AI coding agent (Claude Code, Codex, Gemini, Cursor, Windsurf, etc.) authoring or reviewing a pull request for **VOOL (`v1.x · Goblin Edition`)**, follow every rule below without exception. Pull requests that violate any rule are rejected immediately.

---

## 1. Hard Architectural & Security Invariants (CI Fails Immediately)

1. **Zero Runtime `npm` Dependencies & Pure Node.js `>= 22.13.0` Stdlib:**
   - Never run `npm install <pkg>` and never add `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies` to `package.json`.
   - Use exclusively Node.js `>= 22.13.0` built-in modules (`node:http`, `node:sqlite`, `node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:test`, `node:assert/strict`).
2. **400-Line Modular Anti-Monolith Ceiling:**
   - Every file under `bin/` and `src/{cli,tools,cloud,local,routes}/` **must stay `<= 400` lines** (enforced in CI Job 1). Split focused helpers cleanly instead of bloating existing modules.
3. **Strict Frontend CSP (`public/`):**
   - `src/server.mjs` enforces `Content-Security-Policy: script-src 'self'; style-src 'self'`.
   - **Zero `.innerHTML`**, **zero `insertAdjacentHTML`**, **zero `eval` / `new Function`**, and **zero inline `style="..."` attributes** in HTML or JS. Build DOM nodes with `document.createElement`, `textContent`, `classList`, and CSS classes in `public/styles.css`.
4. **Byte-Identical Static Prompt Prefix & Provider Cache Physics (`F018-10`, `CACHE-01..04`):**
   - Never mutate the static system prompt or core `tools[]` schemas casually; dynamic or per-chat state belongs strictly in the volatile context block.
   - Preserve provider-specific wire invariants (`anthropic_ephemeral_breakpoints` rolling `BP2`, `implicit_prefix_stable_order` with `0` `cache_control` markers + flat string `role: "tool"` + sticky zero-PII `session_id` on OpenAI, DeepSeek, Gemini 4 / Helium, etc.).
5. **Fail-Closed Authority, Sandbox Confinement & `exclude_all` Privacy:**
   - Never weaken `src/authority.mjs` approval checks, macOS Seatbelt SBPL rules (`src/shell.mjs`, `src/plugin_confinement.mjs`), Windows/POSIX path guards (`src/tools/workspace_ntfs_guards.mjs`), Action PIN gates, or `cloud_memory_policy = "exclude_all"`.
6. **Cross-OS & Windows 10/11 Discipline (`darwin`, `win32`, `linux`):**
   - Always pass `windowsHide: true` to every `spawn` / `spawnSync` / `execFile` / `execFileSync` call so Windows never flashes background console windows.
   - Use `node:path` (`path.join`, `path.resolve`) and handle CRLF (`\r?\n`), case-insensitive NTFS/APFS paths, and Windows PowerShell 5.1 syntax cleanly.
7. **Loopback `127.0.0.1` & Zero-PII / Zero-Secret Hygiene:**
   - Bind listeners and Tauri IPC strictly to `127.0.0.1`.
   - Never commit personal home paths (`/Users/<real>`, `C:\Users\<real>`), LAN IPs, machine hostnames, `profile/` SQLite files, or real API/pass tokens.

---

## 2. Anti-Fake-Test Policy (Zero Source-Greps, Zero Python Scripts, Zero Hollow Mocks)

PRs are rejected if their tests only pretend to test the change:

1. **No Python (`.py`) test scripts or external runners:** All tests must be deterministic `node:test` ESM suites in `tests/**/*.test.mjs` using `node:assert/strict` (`$0.00` cloud spend).
2. **No `fs.readFileSync('src/...')` regex/string-grep "fake tests":** Asserting that a substring exists inside a `.mjs` source file does **not** test runtime behavior. Execute the real module, real loopback `http.Server` endpoint (with `X-Goblin-Session` auth), real `node:sqlite` database, or real CLI child process.
3. **No hollow mocks that stub out the code under test:** Only mock external network boundaries (e.g. a local `127.0.0.1` mock OpenRouter or Ollama HTTP server) while exercising the real VOOL runtime, SQLite state transitions, and tool pipeline end-to-end.
4. **Test both happy path AND refusal / crash / restart edge cases:** Include adversarial inputs, mid-turn restart/recovery, Windows/POSIX path edge cases, and permission-denial assertions where applicable. Never delete, skip, or weaken an existing test to make CI green.

---

## 3. Mandatory Blast-Radius Check & Verification Commands

Before opening or approving any PR, explicitly verify its **blast radius** across:
- **KV Cache & Wire Payload:** Does `system[0]`, `tools[]`, or `messages[]` serialization shift?
- **Authority & Confinement:** Does `STANDARD`, `STRICT`, or `FULL YOLO` (`host_yolo` / per-chat `permission_mode_override`) gain unintended auto-grants or false popups?
- **Cross-OS Parity:** Does it behave identically on macOS, Linux, and Windows (`windowsHide: true`, NTFS paths, CRLF)?
- **Persistence & Restart:** Are `node:sqlite` migrations additive/idempotent, and does state survive server restart cleanly?

Run all applicable offline checks locally before pushing (`$0.00` spend, zero Keychain prompts):

```bash
# Full deterministic Node 22 test suite
GOBLIN_SECRET_STORE=memory npm test

# Auth-strict CLI & loopback session suite (if touching bin/, src/cli/, src/server.mjs, or src/authority.mjs)
env -u GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK npm run test:f021

# Controller / packaging smoke (if touching goblin.sh, goblin.cmd, or packaging/)
./goblin.sh smoke

# Tauri v2 Rust shell (if touching desktop/src-tauri/)
cd desktop/src-tauri && cargo test --lib && cargo clippy --lib -- -D warnings
```

Keep diffs surgical, minimal, and confined to the owning module (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).
