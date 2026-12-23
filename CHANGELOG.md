# Changelog

All notable changes to **VOOL (`v1.x · Goblin Edition`)** are documented here.

> Looking for the legacy `0.8.x` Python beta history? See [`Parad0x-Labs/vool-legacy`](https://github.com/Parad0x-Labs/vool-legacy).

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
