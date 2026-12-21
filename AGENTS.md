# AI Coding Agent Guidelines (`AGENTS.md`)

If you are an AI coding agent (Claude Code, Codex, Gemini, Cursor, Windsurf, etc.) helping a contributor prepare a pull request for **VOOL (`v1.x · Goblin Edition`)**, follow these repository invariants strictly:

## 1. Hard Architectural Rules (CI Fails Immediately If Violated)

1. **Zero Runtime `npm` Dependencies:**
   - Never run `npm install <pkg>` at the repository root and never add `"dependencies"` to `package.json`.
   - Use Node.js `>=22.13.0` built-in standard library modules (`node:http`, `node:sqlite`, `node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:test`, `node:assert/strict`).
2. **Strict Frontend CSP (`public/`):**
   - `src/server.mjs` serves the UI with strict `Content-Security-Policy` (`script-src 'self'; style-src 'self'`).
   - **Zero `.innerHTML` assignments** and **zero inline `style="..."` attributes** in HTML or JS. Construct elements with `document.createElement`, `textContent`, `classList`, and CSS rules in `public/styles.css`.
3. **Byte-Identical Static Prompt Prefix (`F018-10`):**
   - Prompt caching across Ollama KV cache, Anthropic ephemeral `cache_control`, and OpenAI prefix caching depends on the static system prompt and core tool schemas remaining deterministic.
   - Put dynamic or per-chat state in the volatile prompt section — never mutate the static prefix casually.
4. **Fail-Closed Permissions & Privacy:**
   - Never weaken `src/authority.mjs` approval checks, `workspace_sandbox` Seatbelt confinement on macOS, `allow_unconfined_once` checks on Linux/Windows, or `cloud_memory_policy = "exclude_all"`.
   - Never delete or weaken an existing test to make a suite green.
5. **Loopback & Clean Paths Only:**
   - Runtime listeners and Tauri IPC (`desktop/src-tauri/capabilities/default.json`) bind strictly to `127.0.0.1`.
   - Never hardcode developer home paths, temporary directories, or real API keys in code, tests, screenshots, or docs.

## 2. Verification Before Proposing Changes

Always run the deterministic suite locally with the ephemeral in-memory secret store (`$0.00` spend, zero Keychain prompts):

```bash
GOBLIN_SECRET_STORE=memory npm test
```

If you modified `goblin.sh` or `packaging/`:

```bash
./goblin.sh smoke
```

If you modified `desktop/src-tauri/`:

```bash
cd desktop/src-tauri && cargo test --lib && cargo clippy --lib -- -D warnings
```

Keep diffs minimal, readable, and focused on the owning module (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).
