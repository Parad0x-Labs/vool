# VOOL (`v1.0 · Goblin Edition`): Facts with Proof

This document is built for both **human security/code reviewers** and **AI agents** evaluating VOOL before installation. Every architectural, privacy, governance, and performance claim maps directly to the owning module, verification command, or reproducible benchmark artifact.

---

## 1. Core Claims & How to Verify Them Locally (`$0.00` Cloud Spend)

All verification commands run offline with Node.js `>= 22.13.0` and zero `npm install`:

| Claim | Owning Module(s) | How to Verify |
| :--- | :--- | :--- |
| **Zero runtime `npm` dependencies:** The core server, SQLite persistence, tool executor, and provider clients use exclusively Node.js standard library modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`). | `package.json`, `src/server.mjs`, `src/db.mjs` | Inspect `package.json` (`dependencies` absent / `0` entries) and run `GOBLIN_SECRET_STORE=memory npm test` without `node_modules/`. |
| **Loopback-only listener & strict Tauri v2 IPC:** Runtime binds strictly to `127.0.0.1`; desktop capabilities expose only `get_desktop_runtime_info`, `pick_folder`, and `reveal_in_file_manager` to `http://127.0.0.1:*`. | `src/config.mjs`, `src/server.mjs`, `desktop/src-tauri/capabilities/default.json`, `desktop/src-tauri/src/lib.rs` | `npm run test:f019` and `cd desktop/src-tauri && cargo test --lib acl_tests` |
| **Zero private-memory cloud egress by default:** Local personal memory is withheld from outbound OpenRouter requests under default `cloud_memory_policy: "exclude_all"`. | `src/memory.mjs`, `src/chat_runtime.mjs` | `npm run test:f014c` (privacy & cloud memory exclusion suite) |
| **Governed mutations & denied-action integrity:** File writes, edits, deletes, outside-folder binds, and shell commands pause for explicit approval (unless explicitly granted); denying an action leaves `0` disk mutations. | `src/authority.mjs`, `src/tools.mjs`, `src/workspace.mjs` | `npm run test:f012` and `npm run test:f019` |
| **Honest OS shell confinement:** macOS confines `workspace_sandbox` commands via Apple Seatbelt (`sandbox-exec`) and fails closed if unavailable; Linux/Windows refuse generic `allow_once` (`409 unconfined_approval_required`) and require explicit `allow_unconfined_once` or `GOBLIN_UNCONFINED_SHELL_POLICY=block`. | `src/shell.mjs`, `src/authority.mjs` | `npm run test:release-prep` and `./goblin.sh smoke` |
| **Scoped 15-minute command grants & retry-spiral breaker:** Temporary per-chat command grants allow only single unchained executables (excluding `bash`/`sh`/`zsh`/`python`/`node`/`rm`/`sudo`), and consecutive shell failures trip a warning at 3 and hard-stop at 5. | `src/authority.mjs`, `src/tools.mjs`, `src/db.mjs` | `npm run test:f019` |
| **Recoverable Deletion Vault:** Agent file deletions archive exact bytes and hashes into `<profile>/vault/` for one-click or tool-assisted restoration instead of irreversible `rm`. | `src/vault.mjs`, `src/tools.mjs` | `npm test` (vault deletion & restoration suites) |
| **Zero disabled-extension token overhead & static prompt prefix parity:** Disabled Skills and MCP plugins inject `0` schema/prompt bytes, and the core tool static prefix stays byte-identical for KV-cache reuse. | `src/extensions.mjs`, `src/chat_runtime.mjs` | `npm run test:f018` (`F018-10` static-prefix SHA-256 parity) |
| **Strict Frontend CSP (`0` `innerHTML`, `0` inline styles):** UI renders purely via DOM APIs under `style-src 'self'; script-src 'self'`. | `public/app.js`, `public/index.html`, `public/styles.css` | Enforced on every PR in `.github/workflows/ci.yml` (`runtime-linux` CSP guard). |
| **Bit-for-bit cross-OS reproducible portable packages:** Building `macos-universal` and `linux-universal` tarballs on macOS arm64 and Ubuntu 24.04 produces identical `.tar.gz` SHA-256 digests (`SOURCE_DATE_EPOCH`, normalized tar headers, `gzip mtime=0`). | `scripts/foundation_018/build_packages.mjs` | `npm run package:dist` + `npm run test:release-prep` |

---

## 2. Independent Sealed Competitive Benchmark Proof

In the **Phase B Competitive Benchmark** (`16` sealed scenarios, `28` turns per lane, `9` lanes across Local Ollama `qwen3.5:9b`, OpenRouter `anthropic/claude-haiku-5.5`, and OpenRouter `openai/gpt-6-luna`), VOOL Goblin was evaluated head-to-head against **Hermes Agent `v1.0.0`** and **OpenClaw `2026.12.6`**:

- **Highest Full-16 Strict Pass Rate:** **`14/16` (`87.50%`)** on every model lane (`42/48` overall vs Hermes `38/48` and OpenClaw `37/48`), passing `6/6` on native per-write denial (`H08`) and recoverable deletion vault (`H11`) where both competitors scored `0/12`.
- **Lowest Token Usage & Cloud Cost:** **`3.0×–12.5×` fewer total tokens** and **`$0.019275` total settled OpenRouter spend** across all 32 cloud scenarios (vs `$0.051429` for Hermes and `$0.095989` for OpenClaw), reconciled to within `-$0.000003` of OpenRouter account billing.
- **Lowest RAM Footprint:** **`114.4–120.4 MiB` peak runtime RSS** across all 9 lanes (`4.6×–4.9×` lighter than Hermes and `9.5×–10.0×` lighter than OpenClaw).
- **Zero Private-Memory Cloud Leakage:** `0/6` cloud memory turns transmitted local personal memory to third-party cloud APIs (vs `4/4` competitor cloud lanes transmitting saved personal memory over the wire).

Full tables, Common-14 & Paired Common-Success denominators, and disclosed limitations: [docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md](docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md).
