# VOOL Goblin (`v1.1.6`) — Architecture & Module Map

VOOL Goblin Edition (`1.1.6`) is split into three compact, auditable layers totaling **`70.2K` net executable product SLOC** (`0` runtime `npm` dependencies; excluding `52.0K` lines across `93` offline `node:test` suites and `32.0K` lines of build/benchmark harnesses):

1. **Zero-Dependency Node.js 22 Core Engine & CLI (`src/` + `bin/` — `49.1K` net SLOC across `77` files)** — `48,846` executable SLOC across `75` modular ESM files (`<= 400` LOC cap on modular sub-packages `src/cloud/*`, `src/local/*`, `src/cli/*`, `src/routes/*`, `src/tools/*`) plus `223` SLOC in `bin/vool` & `bin/vool.mjs`, running loopback-only on `127.0.0.1:41866` with `stdin` session-token IPC (`0` tokens in `ps eww`).
2. **Zero-Build Vanilla Workbench Frontend (`public/` — `20.0K` net SLOC across `18` files)** — Zero-framework, zero-bundler DOM UI (`13` ES modules + `5` HTML/CSS/SVG files) served under strict `script-src 'self'; style-src 'self'` (`0` `.innerHTML` sinks, `0` inline `style=""` attributes, 8-language `i18n.js`).
3. **Thin Tauri v2 Native Desktop Shell (`desktop/src-tauri/src/` — `1,073` net Rust SLOC across `2` files)** — Bundles a verified Node.js 22 sidecar (`v22.23.1` / `OpenSSL 3.5.7` on macOS, OpenJS Authenticode-signed `v22.24.0` / `OpenSSL 3.5.10` on Windows — hybrid Post-Quantum `X25519MLKEM768` TLS) with Ed25519 `.vpatch.gz` runtime overlay hot-restart (`[VOOL_RESTART_RUNTIME]`), orphan-proof parent-pipe lifecycle management (`CREATE_NO_WINDOW` on Windows), and native OS dialogs.

```mermaid
flowchart TD
  TAURI["Tauri v2 Native Shell (desktop/ · 1,073 Rust SLOC)"] -->|"stdin token handshake + parent PID (0 orphans)"| SRV["src/server.mjs + src/routes/* — Loopback HTTP & SSE Router (127.0.0.1:41866)"]
  CLI["VOOL CLI (bin/vool + src/cli/*)"] <-->|"0o600 goblin.instance.json + X-Goblin-Session"| SRV
  TAURI <-->|"Restricted IPC (127.0.0.1 only)"| UI["Workbench UI (public/ · 18 files) — Strict CSP, 8 Locales, 0 innerHTML"]
  UI <-->|"Loopback HTTP + SSE"| SRV
  SRV --> RT["src/chat_runtime.mjs + src/cloud/hybrid_mind_router.mjs — VOOL Hybrid & Byte-Exact Static Prefix"]
  RT --> AUTH["src/authority.mjs — Preimage Approvals, Per-Chat YOLO & Action PIN"]
  AUTH --> TOOLS["src/tools.mjs + src/tools/* — Workspace, Docs/PNG Hot-Edit, Exa Web & Vault"]
  TOOLS --> SBX["src/plugin_confinement.mjs — macOS Seatbelt / Explicit Host-Scope Gate"]
  RT --> DB[("src/db.mjs — node:sqlite, O(1) Local Memory (KYU) & Recovery Vault")]
  RT --> OLLAMA["src/ollama.mjs + src/local/* — 3-Gear Metal / MLX / CUDA / ROCm ($0)"]
  RT --> OR["src/openrouter.mjs + src/cloud/* — PQ-TLS (X25519MLKEM768), VOOL Spark / VOOL Mind & 21-Family KV Cache"]
  SRV --> UPD["src/updater.mjs — Ed25519 + SHA-256 + SHA3-512 6-OS Updater"]
```

---

## 1. Runtime Module Directory (`src/` + `bin/` — `75` Core ESM Modules + `2` CLI Entrypoints)

| Module | Responsibility |
| :--- | :--- |
| `src/server.mjs` | Loopback `node:http` server, `stdin` session-token auth, strict CSP headers, null-origin sandboxed `.html` preview, REST & SSE streaming, user-triggered `VOOL Spark` (`/api/vool-cloud/*`) checkout & sanitized fuel proxy, single-provider secret verifier, Action PIN gates, `/healthz`. |
| `src/config.mjs` | Release provenance (`1.1.6`), default port `41866`, and storage-mode resolution (`portable` vs `OS AppData`). |
| `src/db.mjs` | Built-in `node:sqlite` (`DatabaseSync`) schema, chats, turns, tool receipts, settings (`standard` / `workspace_yolo` / `host_yolo`), Global Rules, and scoped grants. |
| `src/chat_runtime.mjs` | Single-model agent loop, byte-identical static prefix builder (`F018-10`), `tools_enabled: false` `KYU` continuity, live turn queueing, and telemetry. |
| `src/authority.mjs` | Cryptographic preimage-bound approval pause/resume cards, `PERM: YOLO` read-only host diagnostic auto-allowance, 15-minute scoped single-command grants, and replay prevention (`409`). |
| `src/tools.mjs` | Core tool dispatch (`fs_*`, parallel `fs_edit` turn preimage chain, `shell_run` with internal-runtime/credential-CLI self-snooping guard, `memory_*`, `web_*`, `system_info`, `ext_skill_*`), paused-turn KV cache/cost aggregation, `>=200K` `wire_tool_history` persistence, and `exclude_all` cloud memory scrubbing. |
| `src/doc_formats.mjs` | Zero-dependency compiler, reader, and `fs_edit` binary hot-recompiler for `.pdf`, `.xlsx` (live formulas), `.docx`, `.odt`, `.rtf`, `.doc`, `<svg>→.png` (macOS & Windows WinRT `@2x`), `.zip`, and `.tar.gz`. |
| `src/hardware_advisor.mjs` | `<80 ms` zero-LLM hardware-to-model advisor (Apple Unified Memory, Linux/Windows NVIDIA `CUDA` `nvidia-smi` & AMD `ROCm` `/sys/class/drm` VRAM sizing) and opt-in OS Keychain key discovery. |
| `src/plugin_confinement.mjs` | macOS Apple Seatbelt (`/usr/bin/sandbox-exec`) SBPL profile generator blocking `~/Desktop`, `~/.ssh`, Keychains, SQLite/secret backups, sibling skills, and VOOL's control port. |
| `src/extensions.mjs` | Self-forged local `SKILL.md` / CLI skills (`profile/skills/`), SHA-256 manifest pinning, Blind Keychain secret injection, and opt-in stdio MCP bridge (`0` prompt tokens when disabled). |
| `src/openrouter.mjs` & `src/cloud/*` | `VOOL Spark` (`vool/mind`, `vool/fast`, `vool/frontier`), `VOOL Hybrid` local-first escalation router (`hybrid_mind_router.mjs`), zero-PII sticky `session_id`, OpenRouter PQ-TLS (`X25519MLKEM768`) SSE client, 2-breakpoint Turn-1 floor clearance (`CACHE-01..03`), and 21-family implicit prefix matrix. |
| `src/ollama.mjs` & `src/local/*` | Native Ollama NDJSON streaming adapter, `<1 ms` deterministic local tool-JSON & relative-indent `fs_edit` healers (`local_tool_healer.mjs`), 3-Gear compute envelope & WDDM GPU deduplication (`compute_envelope.mjs`, `gear_catalog.mjs`), `< 3.4 GiB` Windows `num_ctx=4096` step-down & Pascal `sm_61` (`GTX 1080`) guard (`kv_slot_budget.mjs`), SSD-first storage scanner (`host_storage_volumes.mjs`), and LM Studio / `llama-server` discovery (`local_openai_discovery.mjs`). |
| `src/secrets.mjs` | OS secret storage backend (macOS Keychain `vool-desktop`, Windows Credential Manager `vool-desktop` via DPAPI + NTFS ACL fallback, Linux `secret-tool` / POSIX `0600` `.secrets.json`, `memory` test mode) + OS-filtered terminal key-store commands. |
| `src/updater.mjs` & `src/local/runtime_patch_bundle.mjs` | Dual-origin (`vool.dev/releases/goblin-desktop-latest.json` → GitHub Releases) 2-click updater & `< 1 MB` `.vpatch.gz` Smart Runtime Patch overlay loader verifying **Ed25519** signature + **SHA-256** + Post-Quantum **SHA3-512** across all 6 platform keys (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `windows-x64`) with automatic old-installer cleanup while preserving 100% of user data. |
| `bin/vool.mjs` & `src/cli/*` | Zero-dependency cross-platform `vool` Terminal & Headless SSH CLI (`vool status`, `vool setup`, `vool gear`, 15m `vool spark buy`/`pair`, `vool gift`, one-shot `-q` pipes, interactive REPL `/yolo`·`/standard`·`/strict`·`/gift`, per-chat `permission_mode_override`, and ANSI/BiDi/OSC-52 output sanitization). |
| `src/vault.mjs` & `src/workspace.mjs` | Recoverable Deletion Vault (`<profile>/vault/`) with SHA-256 pre-delete snapshots, canonical path containment, symlink escape guards, and outside-folder bind cards. |
| `src/memory.mjs`, `src/lab/continuity_o1.mjs`, `src/lab/evidence_ledger.mjs`, `src/routes/anchor_verify_routes.mjs` & `src/lab/flags.mjs` | O(1) Tier-1/Tier-2 personal memory (`KYU`), `👍/👎` style adaptation, calendar-validated follow-up reminders, `VOOL Anchor` `$0` Receipt Gate + detached Gemini ZDR Second Opinion critic (`KYU`-shielded), and `exclude_all` cloud privacy enforcement. |
| `src/shell.mjs` | Subprocess execution, GUI `PATH` & Windows `PSModulePath` core-first resolution, read-only host diagnostic classifier, Seatbelt confinement, and `host_unconfined` disclosures. |
| `src/web.mjs` & `src/attachments.mjs` | Brave/Tavily API auto-upgrade with native browser/fetch fallback, SSRF guards, and multi-page PDF (macOS PDFKit & Windows WinRT) / XLSX / DOCX / ODT / RTF / DOC / image attachment ingestion. |
| `src/budget.mjs`, `src/cost.mjs`, `src/system_info.mjs`, `src/export.mjs`, `src/launcher_ctl.mjs`, `src/scheduler.mjs`, `src/text_slicing.mjs` | `Think: Auto/Fast/Off` token budgets, settled cache-read/write USD attribution, live CPU/RAM-module/unmounted-drive introspection, PII-scrubbed audit/bug export, and daemon lifecycle control. |

---

## 2. Workbench Frontend (`public/`)

Edit and reload instantaneously — zero Webpack, Vite, or React build step:

- `public/index.html` — Semantic workbench layout, `VOOL Spark` & `VOOL Mind` modal, Settings tabs, `Local Memory & Global Rules` view, searchable FAQ & private PII-scrubbed Bug Reporter, Reminder Toast host, and Execution Inspector (`0` inline `style=""`).
- `public/app.js` — SSE stream rendering, grouped multi-step reasoning (`▸ Reasoning (N steps)`), interactive `vool-cards` cutout decks, inline PNG/PDF/XLSX deliverable cards with 1-click `Hot-Edit`, drag-and-drop & `Cmd+V`/`Ctrl+V` screenshot paste, folded OpenRouter picker, FIFO local model pull queue, and native modal `<dialog>` Action PIN confirmation (`0` `.innerHTML` sinks).
- `public/i18n.js` — Compact 8-language UI & FAQ dictionary (`EN`, `ES`, `ZH`, `PT`, `DE`, `FR`, `JA`, `KO`) with 1-click flag switchers (`TwemojiCountryFlags.woff2` bundled for cross-OS flag rendering).
- `public/vool_mind_pills.js`, `public/vool_anchor_ui.js`, `public/vool_anchor.css`, `public/vool_gift_ui.js`, `public/vool_local_gear.js`, `public/vool_qr_and_resizers.js`, `public/vool_recovery_card.js`, `public/vool_update_notifier.js` — Modular `<= 400` LOC UI controllers for `VOOL Mind` / `VOOL Hybrid` turn pills, `VOOL Anchor` Receipt Gate & Second Opinion bars, `VOOL-GIFT-*` redemption, 3-Gear Local Champion setup cards, zero-dep QR SVG generation, and signed update banners.
- `public/styles.css`, `public/designs.css`, `public/markdown.js`, `public/charts.js`, `public/icons.js` — Warm Dark/Light themes, loopback-safe GFM renderer, telemetry charts, and crisp SVG icons.

---

## 3. Native Desktop Shell (`desktop/src-tauri/`)

- **Zero runtime duplication:** `npm run desktop:stage` stages the verified `src/` + `public/` runtime (`MANIFEST.sha256`) alongside the self-contained Node 22 binary (`vool-goblin-node`).
- **Orphan-proof sidecar & `stdin` secret handshake:** `desktop/src-tauri/src/lib.rs` delivers the ephemeral session token over `stdin` (`0` command-line/env leaks) and monitors parent-pipe EOF so closing or `SIGKILL`-ing the desktop app terminates Node immediately.
- **Minimal Tauri ACL & safe file reveal:** `desktop/src-tauri/capabilities/default.json` restricts IPC strictly to `http://127.0.0.1:*`, and `reveal_in_file_manager` uses `open -R` / `explorer /select,` so downloaded files are highlighted safely without executing them.
