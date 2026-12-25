# Changelog

All notable changes to **VOOL (`v1.x · Goblin Edition`)** are documented here.

> Looking for the legacy `0.8.x` Python beta history? See [`Parad0x-Labs/vool-legacy`](https://github.com/Parad0x-Labs/vool-legacy).

---

## [1.0.5] — 2026-12-26 (`VOOL Goblin v1.0.5` Quiet Quality, KV-Cache & Multi-Turn UX Hardening)

- **Post-Screenshot KV Cache Breakpoint #2 & `200K–256K` Cloud Headroom (`src/openrouter.mjs`, `src/budget.mjs`):** Scoped `auto` prompt-caching attachment detection strictly to inline attachment blocks inside the Breakpoint #2 prefix so uploading an early screenshot no longer disables Breakpoint #2 on subsequent turns; raised verified OpenRouter effective context headroom to `200K–256K` (`262,144` cap on `1M` models); preserved already-spent `provider_cost_usd` & cached token counts when a later tool-loop call hits HTTP `402`/`429`; and added `meta.n_ctx_train` context detection for local `llama-server` (`local_openai`).
- **Live Keychain Rotation Sync, `PERM: FULL YOLO` Continuity & Skill Guards (`src/tools.mjs`, `src/authority.mjs`, `src/extensions.mjs`, `src/secrets.mjs`):** Refreshes OS Keychain / vault secrets before `ext_skill_run` so external Terminal key rotations take effect without restarting VOOL; removes `PERM: FULL YOLO` approval popups on `"plan first, then..."` phrasing, workspace-confined `chmod -R`, and `mcp__*` calls (deduplicating `createOperationPlan` and `executeAutoGrantedShellPlanAsync` checks); validates bundled `.mjs`/`.js`/`.cjs` skill syntax via `node --check` at `ext_skill_save` time; raises explicit `ext_skill_run` timeouts up to `300s`; allows echoing `.secrets.json` into `*ignore` files; and makes Linux/Terminal secret helper loops POSIX-`sh` and `set -e` safe.
- **In-Chat `vool-cards` State Persistence, `Retry` Attachments & Banner Polish (`public/app.js`, `src/server.mjs`):** Preserves sibling card draft edits and `Skip` toggles across transcript re-renders when posting from a `vool-cards` deck; retains original `attachment_ids` when clicking `Retry` on a failed (`402`/offline) turn; renders high-contrast `Error` banner tone (`isError` + Action PIN `403` detection) instead of info `Notice`; preserves copied `text/plain` alongside images on rich `Cmd+V` / `Ctrl+V` pastes; and allows `..` inside workspace image filenames (`chart..v2.png`) while keeping path-segment `..` traversal blocked.
- **Lossless Unicode PDF `Hot-Edit` & Resilient 2-Click Updater (`src/doc_formats.mjs`, `src/attachments.mjs`, `src/updater.mjs`):** Embeds compressed UTF-8 Markdown source (`/Type /VoolSource`) inside VOOL-compiled PDFs so Lithuanian (`ąčęėįšųūž`) and non-ASCII text survives `fs_read` and `fs_edit` (`Hot-Edit`) without WinAnsi diacritic loss while remaining 100% compatible with macOS Quartz and Windows WinRT PDF renderers; falls back to GitHub Releases if the primary update CDN returns invalid JSON or captive-portal HTML; and automatically prunes superseded installer binaries in `profile/updates/`.

---

## [1.0.4] — 2026-12-25 (`VOOL Goblin v1.0.4` Unified Native Windows 10/11 `x64` Release & Cross-Platform Chaos Hardening)

- **Native Windows 10/11 (`x64`) Tauri v2 Release (`desktop/`, `src/shell.mjs`, `src/secrets.mjs`, `src/doc_formats.mjs`, `src/attachments.mjs`, `public/`):** Ships official Windows 10/11 `x64` NSIS installer (`VOOL_1.0.4_x64-setup.exe`) and portable `.zip` bundling OpenJS Foundation Authenticode-signed Node.js `v22.24.0` (`OpenSSL 3.5.10`, hybrid Post-Quantum `X25519MLKEM768` TLS, `node:sqlite`), `CREATE_NO_WINDOW` orphan-proof sidecar lifecycle, Windows Credential Manager (`vool-desktop`) + NTFS ACL vault, CUDA/NVML environment preservation (`nvidia-smi.exe`), WinRT PDF page previews + `@2x` `<svg>→.png` Hot-Edit, pure-JS `.odt`/`.rtf`/`.doc` extractors, `explorer.exe /select,` file reveal, and bundled `TwemojiCountryFlags.woff2`.
- **`shell_run` Self-Snooping & Credential CLI Guard (`src/tools.mjs`, `src/plugin_confinement.mjs`):** Deterministically blocks `shell_run` access to VOOL's internal runtime directory, `profile/goblin.sqlite`, loopback control port (`127.0.0.1:41866`), and OS credential CLIs (`security`, `secret-tool`, `cmdkey`, `.secrets.json`) — eliminating 18-step self-inspection spirals and approval popup spam while keeping per-chat scratch workspaces (`vool-goblin/workspace/...`) unrestricted.
- **Grouped Multi-Step Reasoning & Accurate Paused-Turn KV Cache Telemetry (`public/app.js`, `src/tools.mjs`):** Collapses consecutive multi-step reasoning bars into a single `▸ Reasoning (N steps)` disclosure in `Detailed` view (including live SSE streaming and `Everyday` post-message drawers, while `Forensic` retains per-call bars), preserves real `prompt_eval_cached_count` & `provider_cost_usd` when pausing at `step_budget_reached`, and interpolates the exact `+12` / `+20` / `+35` step grant in the pause banner.
- **Cross-Platform Hot-Swap, Wallet & Paste Polish (`src/server.mjs`, `src/ollama.mjs`, `src/tools.mjs`, `public/app.js`):** Allows generating blind Solana burner keys directly from pending `Create skill` cards in chat, auto-scrolls/focuses inline Action PIN inputs on approval errors, scrubs `sensitive` memories on `Local → Cloud` `ordinary_only` switches, normalizes `Cloud → Local Ollama` tool-call argument replay, and fixes `Cmd+V` / `Ctrl+V` screenshot paste timestamps (`screenshot-YYYYMMDD-HHMMSS.png`).

---

## [1.0.3] — 2026-12-24 (`VOOL Goblin v1.0.3` Native In-Chat Action Cards, Live HTML Preview & Drag/Paste Patch)

- **Native Interactive In-Chat Cutout Cards (`public/markdown.js`, `public/app.js`, `public/styles.css`):** Added ` ```vool-cards ` declarative pure-DOM interactive card decks directly inside chat messages — complete with source quote cutouts, status pills, live character-counted editable draft `<textarea>` fields, and 1-click `Post / Dry-Run`, inline `↻ Redo + Comment`, and `Skip` actions that dispatch straight back into the active chat without opening an external browser.
- **Sandboxed Null-Origin `.html` Live Preview (`src/server.mjs`, `public/app.js`):** Added `GET /api/chats/:id/workspace-html-preview` with HTTP `Content-Security-Policy: sandbox allow-scripts allow-forms; connect-src 'none'` (`0` `allow-same-origin`, `0` network, `0` session/Keychain exposure) and opaque-origin `postMessage` composer prefill so workspace `.html` dashboards and mini-apps preview live inside chat.
- **Desktop Drag-and-Drop & `Cmd+V` Clipboard Screenshot Paste (`desktop/src-tauri/tauri.conf.json`, `public/app.js`):** Disabled Tauri v2's native file-drop swallow (`dragDropEnabled: false`) so Finder files and macOS floating screenshot thumbnails drop directly into chat attachments, and added `Cmd+V` / `Ctrl+V` clipboard image/file paste on the chat composer.

---

## [1.0.2] — 2026-12-24 (`VOOL Goblin v1.0.2` Stability, Full YOLO & Multi-Model Meter Patch)

- **WebKit Streaming Markdown Infinite-Loop Freeze Fix (`public/markdown.js`):** Fixed a block-starter vs. paragraph-stopper mismatch on multi-word code fence info strings (` ```bash # comment `) and inline triple-backtick spans that could lock the renderer timer in an infinite DOM allocation loop during streaming.
- **True `PERM: FULL YOLO` & Scaled Step Budgets (`src/tools.mjs`, `src/authority.mjs`, `src/shell.mjs`):** Raised automatic step budgets to `75` steps (`+35` per Continue) in `PERM: FULL YOLO` and `40` steps (`+20` per Continue) in `PERM: YOLO`; auto-approved Seatbelt-confined workspace cleanup (`rm -rf <subpath>` without `sudo`), non-home `fs_request_folder_access` binds, and hash-verified non-PIN `ext_skill_run` (`mode="write"`) under `PERM: FULL YOLO` while keeping unconfined host destructive gates intact.
- **Live Keychain Refresh, Seatbelt Popup Guard & Skill Secret UX (`src/secrets.mjs`, `src/server.mjs`, `src/tools.mjs`, `public/app.js`):** Stopped caching negative Keychain lookups past 2s, added `POST /api/secrets/refresh` + bare `-a <ENV>` account auto-adoption, blocked `/usr/bin/security` Keychain writes inside Seatbelt `shell_run` (eliminating macOS `"Keychain Not Found"` popups), and added `↻ Refresh Keychain`, `>_ Copy Terminal Command`, and high-contrast `✓ Saved` / `⚠ Missing` rows on skill cards.
- **Per-Family Logo KV Cache Meter (`public/app.js`, `public/styles.css`):** Added inline LLM family SVG badges (`GPT`, `Claude`, `DeepSeek`, `Gemini`, `Qwen`, `Mistral`, `GLM`, `Hy`, `Grok`, `Local`) with per-family prompt tokens and KV cache hit `%` whenever a chat spans multiple model families.

---

## [1.0.1] — 2026-12-24 (`VOOL Goblin v1.0.1` UX & Updater Patch)

- **Skill Approval Action PIN Modal & `PERM: FULL YOLO` Continuity (`public/app.js`, `src/tools.mjs`):** Wired inline `promptActionPinModal` directly into `skill_save` approval cards so PIN-protected skills can create or verify a 4–6 digit Action PIN in 1 step inside chat; scoped mandatory PIN gates strictly to `pin_entrypoints` and burner wallet keys (allowing non-wallet Seatbelt skills under `PERM: FULL YOLO` to save/update without popup friction); and fixed live `configured` Keychain badge detection on skill update cards.
- **OS Keychain Session Cache & Loud Settings PIN Feedback (`src/secrets.mjs`, `public/app.js`):** Added in-memory session secret caching + stale Keychain entry replacement on update to eliminate repeated macOS Keychain prompts, paired with visible banner + `aria-invalid` validation feedback on Action PIN save/clear.
- **Dual-Origin Newer-Semver Updater Resolution (`src/updater.mjs`):** `checkForSignedUpdate` and `downloadAndVerifySignedUpdate` now cross-check the GitHub Releases signed manifest fallback whenever the primary static CDN manifest has not yet advanced past `currentVersion`.

---

## [1.0.0] — 2026-12-23 (`VOOL Goblin v1.0` Public Release)

### Zero-Dependency Goblin Core & Native Tauri v2 Desktop (`<43 MiB`)
- **Pure Node.js `>=22.13.0` stdlib runtime (`src/`, 30 ESM modules, `<40K` core engine LOC, `0` npm dependencies):** Built on `node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`, and `node:zlib` (`~90–120 MiB` peak runtime RSS, default port `41866`).
- **Native Tauri v2 Desktop Bundles (`desktop/`):** Self-contained macOS Apple Silicon (`arm64`, `40.6 MiB` `.dmg`), macOS Intel (`x64`, `42.6 MiB` `.dmg`), and reproducible Linux/macOS universal portable `.tar.gz` bundles with orphan-proof sidecar lifecycle and `stdin` session-token IPC (`0` tokens in `ps eww`).
- **Post-Quantum Cryptography & Signed 2-Click Updater:** Hybrid Post-Quantum TLS (`X25519MLKEM768` via bundled `OpenSSL 3.5.7`) on cloud connections, `0` unsolicited cold-boot WAN packets, and dual-origin (`vool.dev` → GitHub Releases) 2-click updates verified with **Ed25519 + `SHA-256` + Post-Quantum `SHA3-512`** while preserving 100% of user chats, memories, skills, Vault files, and Keychain secrets.

### Byte-Exact 21-Family KV Prompt Caching & Hardware-Aware Local AI
- **83.4%–97.2% KV Prompt-Caching Engine (`src/openrouter.mjs`, `src/tools.mjs`):** Turn-1 Call-1 2-breakpoint floor clearance (`CACHE-01..03`), raw string `role: "tool"` preservation, sticky zero-PII `session_id`, `12K/36K` `wire_tool_history` persistence on `>=200K` cloud models (`CACHE-04`), and automatic non-chat audio/embedding endpoint filtering.
- **Metal / MLX / CUDA / ROCm Hardware Setup Advisor (`src/hardware_advisor.mjs`):** `<80 ms` zero-LLM detection of Apple Unified Memory, Linux/Windows NVIDIA `CUDA` (`nvidia-smi`), and AMD `ROCm` (`/sys/class/drm`) discrete GPU VRAM to recommend zero-lag local models (`qwen3.5:4b`, `qwen3.5:9b`, `gemma4:12b`, `gpt-oss:20b`, `qwen3.8:27b`, `qwen4:35b-a3b`) with a FIFO in-app pull queue and `<1.5s` local server scanner.

### Self-Forged Seatbelt Skills, Chief-of-Staff `KYU` & Universal Document `Hot-Edit`
- **Self-Forged Skills & Blind Keychain Vault (`0` Registry Poisoning):** On-the-fly zero-dep local `SKILL.md` / CLI / `mcp_stdio` skill creation pinned by `SHA-256` inside macOS Apple Seatbelt (`src/plugin_confinement.mjs`), backed by single-provider OS Keychain verification (OpenRouter, Brave, Tavily, Fal.ai, Helius), Blind Burner Wallets, and a fail-closed 4–6 digit Action PIN.
- **Universal Zero-Dep Document & Media Compiler (`src/doc_formats.mjs`):** Native reading, creation, inline preview, and 1-click `fs_edit` binary hot-recompilation for `.pdf`, `.xlsx` (live `=SUM` formulas), `.docx`, `.rtf`, `<svg>→.png`, `.zip`, and `.tar.gz`, plus parallel turn-local `fs_edit` preimage chaining (`EDIT-01`).
- **Chief-of-Staff `KYU` Memory, Smart `PERM: YOLO` & 8-Locale UI:** O(1) cross-chat local memory with `exclude_all` cloud privacy scrubbing, native VOOL Reminder Toasts (`0` `Script Editor` AppleScript hijacks), live CPU/RAM-module/unmounted-drive `system_info` under `PERM: YOLO`, lossless Deletion Recovery Vault, searchable FAQ + PII-scrubbed private Bug Reporter, and 1-click flag language switching across `EN`, `ES`, `ZH`, `PT`, `DE`, `FR`, `JA`, and `KO`.
