# VOOL (`v1.x · Goblin Edition`) — Architecture & Module Map

VOOL Goblin Edition is split into three clean, loosely coupled layers:

1. **Zero-Dependency Node.js Runtime (`src/`)** — Pure Node.js `>=22.13.0` ESM server (`node:http` + `node:sqlite`), loopback-only on `127.0.0.1`.
2. **CSP-Clean Vanilla Workbench Frontend (`public/`)** — Zero-framework, zero-build-step DOM UI served by `src/server.mjs`.
3. **Thin Tauri v2 Native Desktop Shell (`desktop/src-tauri/`)** — Bundles a verified Node 22 sidecar binary (`vool-goblin-node`) with orphan-proof parent-pipe lifecycle management and native OS folder pickers.

```mermaid
flowchart LR
  UI["Workbench UI (public/)\nStrict CSP · 0 innerHTML"] <-->|"Loopback HTTP + SSE\n127.0.0.1"| SRV["src/server.mjs\nHTTP Router & Turn Stream"]
  TAURI["Tauri v2 Shell (desktop/)\nNative Window & Folder Dialog"] <-->|"Restricted IPC\n127.0.0.1 only"| UI
  TAURI -->|"stdin pipe + parent PID\n(0 orphan processes)"| SRV
  SRV --> RT["src/chat_runtime.mjs\nStatic Prefix + Tool Loop"]
  RT --> AUTH["src/authority.mjs\nApprovals & 15m Scoped Grants"]
  AUTH --> TOOLS["src/tools.mjs\nWorkspace, Shell, Web, Vault"]
  TOOLS --> SBX["macOS Seatbelt / Honest Unconfined Gate"]
  RT --> DB[("src/db.mjs\nnode:sqlite + Recovery Vault")]
  RT --> OLLAMA["src/ollama.mjs\nLocal Inference ($0)"]
  RT --> OR["src/openrouter.mjs\nCloud SSE + Cache + Cost"]
```

---

## 1. Runtime Module Directory (`src/`)

Every file in `src/` has a single, clear responsibility:

| Module | Responsibility |
| :--- | :--- |
| `src/server.mjs` | Loopback `node:http` server, strict CSP headers, REST & SSE streaming endpoints, `/healthz`. |
| `src/config.mjs` | Shared storage-mode resolution (`portable` vs `OS AppData` vs explicit `GOBLIN_PROFILE_DIR` / `GOBLIN_WORKSPACE_BASE`). |
| `src/db.mjs` | Built-in `node:sqlite` (`DatabaseSync`) schema, chats, turns, tool receipts, settings, Global Rules, and scoped shell grants. |
| `src/chat_runtime.mjs` | Single-model agent loop, byte-identical static prefix builder (`F018-10`), per-chat tool gating, live turn queueing, and telemetry. |
| `src/authority.mjs` | Permission evaluation, per-action approval pause/resume cards, 15-minute scoped single-command allowlists, and replay prevention (`409`). |
| `src/tools.mjs` | Core tool definitions & dispatch (`fs_*`, `shell_run`, `memory_*`, `web_*`, `system_info`), retry-spiral circuit breaker, and web-budget refunds. |
| `src/workspace.mjs` | Canonical workspace path containment, symlink escape guards, folder-access bind cards, and extension/duplicate directory summaries. |
| `src/shell.mjs` | Subprocess execution, Apple Seatbelt (`sandbox-exec`) `workspace_sandbox` profile generation, and `host_unconfined` fail-closed enforcement. |
| `src/vault.mjs` | Recoverable Deletion Vault (`<profile>/vault/`) storing pre-delete file snapshots and SHA-256 digests for lossless restoration. |
| `src/memory.mjs` | Cross-session local personal memory (`remember`, `recall`, `forget`) and `cloud_memory_policy` (`exclude_all` default) enforcement. |
| `src/ollama.mjs` | Native Ollama NDJSON streaming adapter, capability discovery, `keep_alive` management, and prefill/decode timing extraction. |
| `src/openrouter.mjs` | OpenRouter SSE client, 1,000-model catalog & pricing sync, Anthropic ephemeral `cache_control`, and settled cost accounting. |
| `src/secrets.mjs` | OS secret storage backend (macOS Keychain, POSIX `0600` `.secrets.json` on Linux, NTFS ACLs on Windows, `memory` mode for tests). |
| `src/extensions.mjs` | Local `SKILL.md` discovery (`profile/skills/`) and opt-in trusted stdio MCP server bridge (`0` prompt tokens when disabled). |
| `src/web.mjs` | Opt-in web search/fetch tools, redirect-stub detection, and deterministic byte caps. |
| `src/attachments.mjs` | Local text/code/JSON/CSV/Markdown attachment ingestion (plus macOS `PDFKit`/`textutil` extractors where available). |
| `src/cost.mjs` & `src/budget.mjs` | Provider token pricing calculation, cache-read/write cost attribution, and context/turn budget guards. |
| `src/launcher_ctl.mjs` | Cross-platform daemon lifecycle controller (`start`, `stop`, `restart`, `status`, `prereq`, `smoke`, `/proc/<pid>/cmdline` ownership checks). |
| `src/system_info.mjs`, `src/export.mjs`, `src/scheduler.mjs`, `src/text_slicing.mjs` | Runtime capability introspection (including `skills_hub` paths), session export, local scheduling, and safe UTF-8 slicing. |

---

## 2. Workbench Frontend (`public/`)

No Webpack, Vite, or React build step is required — edit and reload instantly:

- `public/index.html` — Semantic shell, Settings views, Onboarding `<dialog>`, and Execution Inspector drawer (`0` inline `style=""` attributes).
- `public/app.js` — State synchronization, SSE stream rendering, approval cards, folded OpenRouter model picker (`Free & Trial` -> `★ Favorites` -> Provider Families), and cloud cost meters (`0` `.innerHTML` sinks).
- `public/styles.css` & `public/designs.css` — Light/Dark themes, accent palettes, pinned Settings tabs, and responsive split panes.
- `public/markdown.js`, `public/charts.js`, `public/icons.js` — Safe DOM-constructed Markdown renderer, telemetry visuals, and SVG icon builders.

---

## 3. Native Desktop Shell (`desktop/src-tauri/`)

- **Zero runtime duplication:** `npm run desktop:stage` copies the exact verified `src/` + `public/` runtime and a platform Node 22 binary (`vool-goblin-node`) into Tauri's bundle resources.
- **Orphan-proof sidecar:** `desktop/src-tauri/src/lib.rs` spawns `vool-goblin-node` with a dedicated stdin pipe and `GOBLIN_PARENT_PID`; if the window closes or crashes (`SIGKILL`), the Node child exits immediately (`0` lingering background processes).
- **Minimal Tauri ACL:** `desktop/src-tauri/capabilities/default.json` restricts IPC commands strictly to `http://127.0.0.1:*`.
