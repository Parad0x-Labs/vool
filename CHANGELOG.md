# Changelog

All notable changes to **VOOL (`v1.x · Goblin Edition`)** are documented here.

> Looking for the `0.8.x` Python beta release history? See `Parad0x-Labs/vool-legacy`.

---

## [1.0.0-goblin] — Upcoming Initial Goblin Edition Release

### Ground-Up Goblin Engine (`0` Runtime npm Dependencies)
- **Zero-dependency Node.js `>=22.13.0` core (`src/`):** Replaced the `0.8.x` Python runtime with 24 focused ESM modules using built-in `node:http`, `node:sqlite`, `node:crypto`, `node:fs`, and `node:child_process` (`~90–120 MiB` peak runtime RSS).
- **Native Tauri v2 Desktop App (`desktop/`):** Self-contained macOS (`.app` / `.dmg`, `~41 MiB`) and Linux (`.deb`, `~45 MiB`) bundles with bundled Node 22 sidecar, orphan-proof parent-pipe lifecycle, native OS folder pickers, and strict `127.0.0.1` IPC capabilities.
- **Reproducible Portable Packages (`packaging/`):** Bit-for-bit deterministic `macos-universal` and `linux-universal` `.tar.gz` distributions with `MANIFEST.sha256` verification and `./goblin.sh` lifecycle management (`prereq`, `start`, `status`, `smoke`, `restart`, `stop`).

### Models, Caching & Live Cost Transparency
- **Local Ollama (`$0.00`) + OpenRouter Cloud:** Instant per-chat switching between local Ollama models and 1,000+ OpenRouter models.
- **Folded OpenRouter Picker:** Live search, `Free & Trial Models` and `★ Favorites` pinned at the top, alphabetical provider families, and fetched `$in / $out` per-1M pricing badges.
- **Prompt Prefix Caching & Live Meters:** Byte-identical static prompt prefix (`F018-10`), Anthropic ephemeral `cache_control`, OpenAI prefix caching, and real-time per-turn & per-chat token / cache-hit `%` / settled USD meters on cloud chats.

### Privacy, Governance & Recoverability
- **Local Memory Stays Local (`exclude_all` Default):** Cross-session SQLite personal memory recalls across local chats while withholding `100%` of private local memory from cloud providers by default.
- **Governed Workspace & Shell Confinement:** Apple Seatbelt (`workspace_sandbox`) confinement on macOS, honest `UNCONFINED HOST SCOPE` disclosures (`allow_unconfined_once` / `GOBLIN_UNCONFINED_SHELL_POLICY=block`) on Linux, folder-access bind cards, 15-minute scoped single-command grants, and consecutive-failure retry-spiral guards.
- **Deletion Recovery Vault & Forensic Receipts:** Agent file deletions move originals to `<profile>/vault/` for lossless restoration, and every turn records auditable tool/timing receipts under a strict `0`-`innerHTML` frontend CSP.
- **Skills & Plugins Hub:** Local `SKILL.md` discovery (`profile/skills/`) and opt-in trusted stdio MCP tool integration with `0` token overhead when disabled.
