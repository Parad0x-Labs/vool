# Contributing to VOOL (`v1.x · Goblin Edition`)

Welcome! VOOL Goblin Edition is intentionally small, zero-dependency, and fast to test so outside developers can ship high-impact PRs without wrestling with slow builds or dependency hell.

---

## 1. Quickstart (60 Seconds, Zero `npm install`)

You only need **Node.js `>= 22.13.0`** (which includes built-in unflagged `node:sqlite`) and Git:

```bash
git clone https://github.com/Parad0x-Labs/vool.git
cd vool

# Verify offline runtime, Seatbelt, cache & privacy invariants (~20s, $0 spend)
GOBLIN_SECRET_STORE=memory npm test

# Start the local workbench at http://127.0.0.1:41866
npm start
```

> **Working on the Tauri v2 desktop shell (`desktop/`)?** Run `npm run desktop:stage` once to stage the bundled Node sidecar, then run `cargo test --lib && cargo clippy --lib -- -D warnings` inside `desktop/src-tauri`. Most runtime and UI contributions only touch `src/`, `public/`, and `tests/` and do **not** require Rust.

---

## 2. Where Everything Lives

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full request lifecycle. At a glance:

```text
vool/
├── bin/               # `vool` zero-dep terminal & headless SSH CLI (`vool status`, `vool spark buy`, `vool gift`)
├── src/               # Zero-dep Node.js ESM runtime, routes, local 3-Gear advisor & CLI modules
├── public/            # Vanilla DOM UI (strict CSP: 0 innerHTML)
├── desktop/src-tauri/ # Thin Tauri v2 desktop shell (.dmg, NSIS .exe, .deb)
├── packaging/         # Portable CLI wrappers & per-user launchers (macOS, Windows, Linux)
├── tests/             # Deterministic node:test suites
├── docs/              # Architecture, benchmarks & visual assets
└── goblin.sh          # POSIX controller (start, status, smoke, stop; goblin.cmd on Windows)
```

---

## 3. What Makes a Great External PR vs. What Needs an Issue First

| Green-Light PRs (Jump Right In!) | Open an Issue / RFC Before Coding |
| :--- | :--- |
| • **Workbench UI/UX polish** in `public/` (accessibility, keyboard shortcuts, layout, themes) | • **Authority & approval logic** (`src/authority.mjs`, `src/shell.mjs` confinement policies) |
| • **Skills Hub improvements & `SKILL.md` recipes** | • **Secret storage & Tauri IPC capabilities** (`src/secrets.mjs`, `desktop/src-tauri/capabilities/`) |
| • **Provider ergonomics** (Ollama discovery, SSD model drive picker, VOOL Spark / OpenRouter picker UX, pricing/telemetry display) | • **Static system prompt prefix & core tool schemas** (guarded by `F018-10` KV-cache parity tests) |
| • **Cross-platform packaging & Linux/Windows compatibility** | • **Adding ANY runtime npm dependency** (`package.json` `dependencies` must remain empty!) |
| • **Documentation, benchmarks, and deterministic `node:test` coverage** | • **SQLite schema migrations** that alter persisted user profile tables (`src/db.mjs`) |

---

## 4. Non-Negotiable Engineering Invariants (Enforced by `<90s` CI)

To keep VOOL fast, auditable, and supply-chain safe, CI enforces five simple rules on every PR:

1. **Zero Runtime `npm` Dependencies:** `package.json` must have **zero** runtime `dependencies`. Use Node.js `>=22.13.0` built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`, `node:test`).
2. **Strict Frontend CSP Hygiene:** `public/` runs under `style-src 'self'; script-src 'self'`. Never introduce `.innerHTML = ...`, `insertAdjacentHTML`, or inline `style="..."` attributes — build DOM nodes cleanly with `document.createElement` and CSS classes.
3. **Private Local Memory Boundary:** Never weaken `cloud_memory_policy: "exclude_all"`. Personal local memory must never egress to cloud providers unless explicitly permitted by the user's policy setting.
4. **Fail-Closed Governance:** Never bypass approval cards, `workspace_sandbox` Seatbelt checks, or `host_unconfined` disclosures to make a feature "easier." Fix the owning module cleanly.
5. **Static Prompt Prefix Parity (`F018-10`):** Dynamic per-turn context (such as Global Rules or volatile state) belongs in the volatile block so the static system/tool prefix stays byte-identical for KV-cache hits.
6. **Real Behavioral `node:test` Coverage & `<= 400` LOC Modular Cap:** Every helper under `bin/` and `src/{cli,tools,cloud,local,routes}/` must stay `<= 400` lines, every `child_process` call must set `windowsHide: true`, and every PR must include real `node:test` runtime assertions (**zero** Python `.py` test scripts, **zero** `fs.readFileSync('src/...')` regex source-greps masquerading as tests, and **zero** hollow mocks — see [AGENTS.md](AGENTS.md)).

---

## 5. How Fast CI Works on Your PR

No 2-hour CI queues here:

- **Docs-only PRs** (`*.md`, `docs/**`) run **Docs & Workflow Hygiene + Gitleaks** and finish green in **`~15 seconds`**.
- **Runtime / UI PRs** (`src/**`, `public/**`, `tests/**`) run **Zero-Dep & CSP Guards + Linux, macOS & Windows `npm test` + Smoke** in **`60–90 seconds`**.
- **Desktop Rust PRs** (`desktop/**`) additionally run cached **`cargo test --lib` + `cargo clippy`** in **`3–6 minutes`**.

---

## 6. Submitting Your Pull Request

1. Create a focused branch (`fix/short-description` or `feat/short-description`).
2. Add or update a deterministic test in `tests/` covering both the fix and relevant edge/refusal cases.
3. Run `GOBLIN_SECRET_STORE=memory npm test` (plus `./goblin.sh smoke` if touching startup/packaging) and verify the real user workflow end-to-end — passing unit checks never substitutes for testing the live UX.
4. Ensure no personal filesystem paths (`/Users/...`), API keys, or `profile/` databases are staged.
5. Open your PR using the repository PR template!

> **Using an AI coding assistant (Claude Code, Codex, Gemini, Cursor)?** Point it at [AGENTS.md](AGENTS.md) first so its edits automatically follow VOOL's zero-dependency and CSP rules.

---

## License

By contributing to VOOL, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE) (see also [TRADEMARKS.md](TRADEMARKS.md)).
