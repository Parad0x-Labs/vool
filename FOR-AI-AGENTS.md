# VOOL Goblin (`v1.1.5`): Facts with Proof

This document is built for **human security/architecture reviewers** and **AI coding agents** evaluating VOOL before installation. Every security, privacy, caching, and performance claim maps directly to the owning source module and an offline verification command (`$0.00` cloud spend).

---

## 1. Core Claims & Local Offline Verification (`$0.00` Spend, Zero `npm install`)

| Claim | Owning Module(s) | Offline Verification Command |
| :--- | :--- | :--- |
| **Zero runtime `npm` dependencies (`68.2K` net shipped product SLOC: `48.0K` core engine SLOC across 68 ESM modules in `src/` + `185` CLI SLOC in `bin/` + `19.2K` UI SLOC across 14 files in `public/` + `863` Rust SLOC in `desktop/src-tauri/src/`):** Core server, SQLite persistence, document compiler, PQ-TLS cloud client, `VOOL CLI`, and tool executor use exclusively Node.js `>= 22.13.0` built-ins (verified by `87` separate `node:test` suites / `351` tests). | `package.json`, `src/server.mjs`, `src/db.mjs`, `bin/vool.mjs` | Inspect `package.json` (`dependencies` & `devDependencies` absent) and run `./goblin.sh smoke` + `GOBLIN_SECRET_STORE=memory npm test`. |
| **`VOOL Mind` & `VOOL Hybrid` smart routing (`$0` 3-Gear Local Hands + Sterile Cloud Brain + `1h` KV Shield):** Routes everyday workspace, private-`KYU`, and `$0` local turns to hardware-matched 3-Gear local models while escalating deep multi-file reasoning or consecutive local tool stalls to `VOOL Mind` (`vool/mind`, `vool/fast`, `vool/frontier`) with `100%` local memory scrubbing (`exclude_all`). | `src/cloud/hybrid_mind_router.mjs`, `src/chat_runtime.mjs`, `src/local/*` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_020_cloud_pass/v1_1_hybrid_local_mind_router.test.mjs` |
| **`0` unsolicited cold-boot WAN packets ("Little Snitch Test") & `VOOL Spark` sanitization:** Cold startup, `/healthz`, `/api/settings`, `/api/models?provider=vool_cloud` (unconfigured), and `/api/setup/scan-local` emit zero outbound non-loopback requests; `VOOL Spark` (`vool/mind` + `vool/auto` alias) exposes strictly `0%–100%` fuel gauges (`0` wholesale USD fields) and preserves BYOK `openrouter_api_key` isolation. | `src/server.mjs`, `src/openrouter.mjs`, `src/hardware_advisor.mjs` | `npm run test:f020` & `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/v1_0_release_and_live_update_preservation.test.mjs` (`V1.0-10`) |
| **Hybrid Post-Quantum TLS (`X25519MLKEM768`) & `stdin` IPC token handshake:** Bundled Node 22 (`v22.23.1` / `OpenSSL 3.5.7` on macOS, Authenticode-signed `v22.24.0` / `OpenSSL 3.5.10` on Windows) negotiates `X25519MLKEM768` on cloud connections; session tokens pass via `stdin` (`0` `GOBLIN_SESSION_TOKEN` in `ps eww`). | `src/openrouter.mjs`, `src/server.mjs`, `desktop/src-tauri/src/lib.rs` | `npm run test:f019` (`rc13_post_quantum_and_polish.test.mjs` & `F019-31.6`) |
| **Ed25519 + `SHA-256` + Post-Quantum `SHA3-512` 2-click updater:** Verifies detached canonical-JSON Ed25519 signatures and dual hashes across dual origins (`vool.dev/releases/goblin-desktop-latest.json` → GitHub Releases) for all 6 platform keys (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `windows-x64`) while preserving 100% of user chats, memories, Vault files, and Keychain / Credential Manager secrets. | `src/updater.mjs` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/v1_0_release_and_live_update_preservation.test.mjs` (`V1.0-2`) |
| **`VOOL CLI` (`vool` / `vool status`), `VOOL Gift` (`VOOL-GIFT-*`), 15m `vool spark buy` & per-chat `permission_mode_override`:** Attaches over strict `X-Goblin-Session` loopback auth (`0o600` symlink-guarded `goblin.instance.json`), isolates `--yolo`/`--strict` and `/yolo`·`/standard`·`/strict` per chat without mutating global Desktop permission settings, strips BiDi/ANSI/OSC-52 escapes, and enforces explicit `2026-12-29` gift terms consent. | `bin/vool.mjs`, `src/cli/*`, `src/authority.mjs` | `env -u GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK npm run test:f021` |
| **Zero private-memory cloud egress (`exclude_all` default):** Scrubs case-insensitive, short (`2–3` char), multi-word paraphrased, and recalled-then-forgotten local `KYU` memories from outbound cloud wire payloads. | `src/tools.mjs`, `src/memory.mjs`, `src/chat_runtime.mjs` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/rc24_final_security_cache_release_lock.test.mjs` (`F019-31.2`) |
| **macOS Seatbelt skill/MCP/shell confinement + Self-Snooping Guard + Blind Keychain Action PIN:** Blocks `~/Desktop`, `~/.ssh`, Keychains, SQLite/secret backups, sibling skills, VOOL's runtime bundle/control port, and OS credential CLIs (`security`, `secret-tool`, `cmdkey`); fail-closed 4–6 digit Action PIN gates `pin_entrypoints`, wallet skills, and `ext:*` secret overwrites/deletes across macOS Keychain, Windows Credential Manager, and Linux secret storage. | `src/plugin_confinement.mjs`, `src/shell.mjs`, `src/tools.mjs`, `src/secrets.mjs` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/rc24_final_security_cache_release_lock.test.mjs` (`F019-31.3`, `F019-31.5`) & `v1_0_release_and_live_update_preservation.test.mjs` (`V1.0-14`) |
| **Byte-exact 21-family KV prompt caching (`CACHE-01..04`):** Preserves raw string `role: "tool"` messages, places Turn-1 Call-1 2nd breakpoint to clear `4,096`-token floors, persists `12K/36K` `wire_tool_history` on `>=200K` cloud models, and injects `0` disabled-skill tokens (`F018-10`). | `src/openrouter.mjs`, `src/tools.mjs`, `docs/OPENROUTER-ENGINEERING-RULES.md` | `npm run test:f018` (`F018-10`) and `npm run test:f019` (`F019-31.1`, `F019-32.2`) |
| **Zero-dep PDF / Excel / Word / PNG / Archive compiler & `Hot-Edit`:** Generates, reads, previews, and binary-hot-edits `.pdf` (macOS PDFKit & Windows WinRT page previews), `.xlsx` (live `=SUM` formulas), `.docx`, `.odt`, `.rtf`, `.doc`, `<svg>→.png`, `.zip`, and `.tar.gz` without external packages. | `src/doc_formats.mjs`, `src/attachments.mjs`, `src/tools.mjs` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/v1_0_release_and_live_update_preservation.test.mjs` (`V1.0-7`) |
| **GPU-VRAM-aware Hardware Advisor (Metal / MLX / CUDA / ROCm):** Sizes local model recommendations to Apple Unified Memory, Linux/Windows NVIDIA `CUDA` (`nvidia-smi`), and AMD `ROCm` (`/sys/class/drm`) discrete GPU VRAM in `<80 ms`. | `src/hardware_advisor.mjs` | `GOBLIN_SECRET_STORE=memory node --test tests/foundation_019_desktop/v1_0_release_and_live_update_preservation.test.mjs` (`V1.0-10`) |
| **Strict Frontend CSP (`0` `innerHTML`, `0` inline styles) & Tauri v2 ACL:** UI constructs DOM nodes strictly under `style-src 'self'; script-src 'self'`, and Tauri IPC rejects non-`127.0.0.1` origins. | `public/`, `desktop/src-tauri/src/lib.rs`, `desktop/src-tauri/capabilities/default.json` | `npm run desktop:stage && cargo test --manifest-path desktop/src-tauri/Cargo.toml --locked` |

---

## 2. Empirical Benchmark Proofs

1. **`v1.1.1` Frontier Wire Benchmark vs. Hermes `main` (Post-PR `#179204`) & OpenClaw `2026.12.24` (`anthropic/claude-sonnet-5.6` · `T1`–`T4`, `19/19` checks):**
   - **#1 fastest (`112.80 s` vs. `168.96 s` Hermes `1.50×` & `186.23 s` OpenClaw `1.65×`)** and **#1 lowest reconciled cost (`$0.28176` vs. `$0.40942` Hermes `1.45×` & `$1.12251` OpenClaw `3.98×`)** using **`2.37×` fewer input tokens** than Hermes `main` (`246,759` vs. `584,060`, `78.63%` KV cache hit via rolling `BP2`).
   - Full wire report: [docs/BENCHMARK-V1.1.1-VS-HERMES-MAIN-VS-OPENCLAW-2026-12-30.md](docs/BENCHMARK-V1.1.1-VS-HERMES-MAIN-VS-OPENCLAW-2026-12-30.md).
2. **`v1.1.3` Gemini Helium Implicit Prefix Cache Benchmark (`google/gemini-helium` · `T1`–`T4`, `19/19` checks):**
   - **#1 fastest (`157.38 s` vs. `186.73 s` OpenClaw `1.19×` & `237.22 s` Hermes `main` `1.51×`)**, **#1 lowest cold input tokens (`92,643`)**, and **#1 lowest input-only spend (`$0.14516` vs. `$0.18075` OpenClaw `1.25×` & `$0.22099` Hermes `1.52×`)** with `0/28` `cache_control` markers + sticky zero-PII `session_id` (reconciled to `$0.000000` `/api/v1/credits` variance).
   - Full wire report: [docs/BENCHMARK-V1.1.3-GEMINI-HELIUM-2026-12-30.md](docs/BENCHMARK-V1.1.3-GEMINI-HELIUM-2026-12-30.md).
3. **Sealed Phase B Head-to-Head vs. Hermes `v1.0.0` & OpenClaw `2026.12.6` (`16` scenarios × `9` lanes):**
   - **`14/16` (`87.5%`) strict pass rate** on every model lane (`42/48` overall vs Hermes `38/48` and OpenClaw `37/48`), passing `6/6` on native per-write denial (`H08`) and Deletion Recovery Vault (`H11`) where both competitors scored `0/12`.
   - **`3.0×–12.5×` fewer tokens**, **`114–120 MiB` peak runtime RSS** (`4.6×–10.0×` lighter), **`$0.0193` total settled cloud cost across 32 tasks**, and **`0%` private-memory cloud leakage** (vs `4/4` competitor cloud lanes leaking saved personal memory).
   - Full report: [docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md](docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md).
4. **8-Family Iterative Coding & Prompt-Caching Benchmark (`8` complete apps, `56` sequential turns, `344` tool calls):**
   - **`5,732,539 / 6,876,162` prompt tokens served from KV cache (`83.4%` global hit rate, peaking at `90.1%–97.2%` on Turn 7)** across Anthropic, Google, Tencent, OpenAI, DeepSeek, Qwen, Mistral, and Z.AI for **`$0.3487` total combined cloud spend** (`$0.0060` for a complete 7-turn app build on `tencent/hy4-flash`).
   - Engineering specification: [docs/OPENROUTER-ENGINEERING-RULES.md](docs/OPENROUTER-ENGINEERING-RULES.md).
5. **Live Local `llama-server` (`llama.cpp` `b9690`) Multi-Slot KV Prefix Benchmark (`5` coding turns, `10` `/v1` tool calls, `$0.00` spend):**
   - **`10 / 10` calls preserved byte-identical `1,426 B` `system[0]`, `100%` flat strings (`0` array-wrapped `role: "tool"`), and `0` `cache_control` markers** (`custom_endpoint_unverified`), locking onto `llama-server`'s LCP slot matcher (`f_keep = 0.993`) with **`75.6%` warm KV reuse, peaking at `94.3%–97.4%` mid-loop (`3,697 ms → 230 ms` TTFT, `16.1×` faster)**.
   - Full trace & reproduction commands: [docs/benchmarks/LLAMA-SERVER-KV-SLOT-BENCHMARK.md](docs/benchmarks/LLAMA-SERVER-KV-SLOT-BENCHMARK.md).

---

## 3. Live Guides & Reference Pages (`vool.dev`)

| Topic | Canonical URL |
| :--- | :--- |
| **Local AI (`$0.00` Ollama / MLX / `llama.cpp` / VRAM Sizing)** | [https://vool.dev/local-ai](https://vool.dev/local-ai) |
| **OpenRouter Desktop (`0%`-Markup BYOK & 21-Family KV Caching)** | [https://vool.dev/openrouter-desktop](https://vool.dev/openrouter-desktop) |
| **Free AI APIs & `$0` Cloud Model Tiers** | [https://vool.dev/free-ai-apis](https://vool.dev/free-ai-apis) |
| **Head-to-Head Agent Comparison (`VOOL v1.1.5` vs Alternatives)** | [https://vool.dev/compare](https://vool.dev/compare) |
| **VOOL Spark & VOOL Gift (`$5 / $15 / $10 USDC`, `VOOL-GIFT-*` & `VOOL Mind` Zero-Key Cloud)** | [https://vool.dev/spark](https://vool.dev/spark) |
| **VOOL News (Engineering Dispatches & Pricing Teardowns)** | [https://vool.dev/news](https://vool.dev/news) |
