<p align="center">
  <img src="docs/assets/vool-flag-banner.png" alt="VOOL — Your machine, your agent" width="100%" />
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/vool-hero-title-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/vool-hero-title-light.png" />
    <img src="docs/assets/vool-hero-title-light.png" alt="VOOL — v1.0 Goblin Edition" height="62" />
  </picture>
</p>

<p align="center">
  <img src="docs/assets/vool-tagline.svg" alt="0 npm deps. Remembers locally. Spends less." width="580" />
</p>

<p align="center">
  <strong>The local-first personal AI workbench built on pure Node.js stdlib + native Tauri v2.</strong><br />
  Free &amp; Apache-2.0 licensed · No account · <code>0</code> runtime npm dependencies · <code>~115 MiB</code> RAM · Local Ollama or 1,000+ OpenRouter models.
</p>

<p align="center">
  <a href="#install"><img src="https://img.shields.io/badge/macOS_·_Linux_·_Portable-download-ea580c?style=for-the-badge&labelColor=1c1917" alt="Download for macOS and Linux" /></a>
  <a href="docs/ARCHITECTURE.md"><img src="https://img.shields.io/badge/0_npm_deps-~115_MiB_RAM-eee8d5?style=for-the-badge&labelColor=1c1917" alt="Zero runtime npm dependencies and ~115 MiB RAM" /></a>
  <a href="#sealed-competitive-benchmarks"><img src="https://img.shields.io/badge/tokens-3--12.5x_fewer-eee8d5?style=for-the-badge&labelColor=1c1917" alt="3 to 12.5x fewer tokens" /></a><br />
  <a href=".github/workflows/ci.yml"><img src="https://img.shields.io/badge/CI-%3C90s_fast--lane-22c55e?labelColor=1c1917" alt="CI <90s fast-lane" /></a>
  <a href=".github/workflows/security.yml"><img src="https://img.shields.io/badge/security-Gitleaks_%2B_CSP-22c55e?labelColor=1c1917" alt="Security Gitleaks + CSP" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-eee8d5?labelColor=1c1917" alt="Apache-2.0 License" /></a>
  <a href="https://discord.gg/V9NkjP3Fzz"><img src="https://img.shields.io/badge/community-Discord-eee8d5?labelColor=1c1917" alt="Discord community" /></a>
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#why-goblin-edition"><strong>Why Goblin Edition</strong></a> ·
  <a href="#sealed-competitive-benchmarks"><strong>Benchmarks</strong></a> ·
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> ·
  <a href="CONTRIBUTING.md"><strong>Contribute</strong></a> ·
  <a href="FOR-AI-AGENTS.md"><strong>Facts with Proof</strong></a> ·
  <a href="SECURITY.md"><strong>Security</strong></a>
</p>

> **What is Goblin Edition?** All `v1.x` releases of **VOOL** run on the **Goblin** engine — a ground-up rewrite replacing the `0.8.x` Python monolith with a zero-dependency Node.js `>=22.13.0` (`node:sqlite`) core and a thin **Tauri v2** native desktop shell. Looking for the Python `0.8.x` beta? It lives in `Parad0x-Labs/vool-legacy`.

---

## Inside the Workbench

<p align="center">
  <img src="docs/assets/ui-workbench-hero.png" alt="VOOL v1.0 Goblin Edition workbench — governed workspace audit with live cloud token, cache hit %, and USD cost meter" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/ui-model-picker.png" alt="Folded OpenRouter model picker with Free & Trial models, Favorites, and live per-1M pricing" width="100%" />
      <p align="center"><sub><strong>Instant Local ↔ Cloud Switch:</strong> Folded OpenRouter picker orders <em>Free &amp; Trial</em> → <em>★ Favorites</em> → alphabetical families with live <code>$in / $out</code> pricing and real-time cache/cost meters.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/ui-skills-hub.png" alt="VOOL Skills & Plugins Hub — drop-in SKILL.md recipes and opt-in local MCP servers" width="100%" />
      <p align="center"><sub><strong>Skills &amp; Plugins Hub:</strong> Create or drop in <code>SKILL.md</code> workflows and opt-in stdio MCP tools. Disabled extensions consume <code>0</code> memory and <code>0</code> prompt tokens.</sub></p>
    </td>
  </tr>
</table>

---

## Install

### 1. Native Desktop App (Zero Terminal Required)

The native **Tauri v2** desktop bundle ships its own verified Node 22 sidecar — **no terminal commands, no external browser, and no Node installation needed.**

| Platform | Package | Size | Status |
| :--- | :--- | :---: | :--- |
| **macOS (Apple Silicon, M1+)** | `VOOL_<ver>_aarch64.dmg` (`VOOL.app`) | `~41`&nbsp;`MiB` | Ready (macOS 14+) |
| **Linux (`x86_64` / `arm64`)** | `VOOL_<ver>_amd64.deb` / `arm64.deb` | `~45`&nbsp;`MiB` | Ready (Ubuntu 24.04+) |
| **Portable Tarball (macOS & Linux)** | `vool-goblin-<ver>-{macos,linux}.tar.gz` | `~375`&nbsp;`KiB` | Ready (`node >= 22.13.0`) |
| **Windows 10/11 (`x64`)** | NSIS / MSI Desktop Installer & `.zip` | — | Pre-wired; final sign-off in progress |

Every release publishes deterministic `SHA256SUMS.txt` digests so you can verify downloads offline before opening.

### 2. Run from Source in 15 Seconds (Zero `npm install`)

Because VOOL Goblin uses **only** Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`), there is **no `node_modules` folder to download**:

```bash
git clone https://github.com/Parad0x-Labs/VOOL.git && cd VOOL

# Prerequisites: Node.js >= 22.13.0 (includes built-in unflagged node:sqlite)
node --version

# Run 198+ deterministic unit, security & privacy tests (~14s, $0 spend)
npm test

# Launch the loopback workbench at http://127.0.0.1:41866
npm start
```

Or use the lifecycle controller (`./goblin.sh prereq`, `./goblin.sh start --open-browser`, `./goblin.sh smoke`, `./goblin.sh status`, `./goblin.sh stop`).

---

## Why Goblin Edition

<table>
  <tr>
    <td width="33%" valign="top">
      <strong><code>0</code> Runtime npm Dependencies</strong><br /><br />
      No supply-chain bloat, no 800 MB <code>node_modules</code>, no Electron Chromium tax. The persistent Node 22 + SQLite server idles around <code>~90–120 MiB</code> RSS — <strong>5×–10× lighter</strong> than competing local agents.
    </td>
    <td width="33%" valign="top">
      <strong>Private Memory Stays Local</strong><br /><br />
      Facts you save carry across local Ollama chats automatically. Switch a chat to OpenRouter and <code>cloud_memory_policy: "exclude_all"</code> guarantees <strong><code>0%</code> of your private local memory is transmitted to cloud providers</strong> by default.
    </td>
    <td width="33%" valign="top">
      <strong>Local <code>$0</code> or 1,000+ Cloud Models</strong><br /><br />
      Auto-detects local Ollama models at <code>$0.00</code> or connects your OpenRouter key with live pricing, <code>FREE</code> model grouping, favorites, Anthropic/OpenAI prompt caching, and exact settled USD meters per turn.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <strong>Governed Tools, Not Blind YOLO</strong><br /><br />
      macOS confines shell commands with Apple Seatbelt (<code>workspace_sandbox</code>); Linux discloses unconfined host scope honestly before execution. Includes folder-access cards, 15-minute scoped single-command grants, and retry-spiral guards.
    </td>
    <td width="33%" valign="top">
      <strong>Deletion Recovery Vault</strong><br /><br />
      When an agent deletes or replaces workspace files, VOOL moves originals into a local <strong>Recovery Vault</strong> instead of running irreversible <code>rm</code> — one click restores exact bytes and SHA-256 integrity.
    </td>
    <td width="33%" valign="top">
      <strong>Forensic Receipts &amp; Strict CSP</strong><br /><br />
      Every turn records model digest, TTFT, prefill/decode timings, cached tokens, and tool decisions. The frontend enforces <code>style-src 'self'</code> with <code>0</code> <code>innerHTML</code> sinks and loopback-only Tauri IPC.
    </td>
  </tr>
</table>

---

## Sealed Competitive Benchmarks

<p align="center">
  <img src="docs/assets/goblin-benchmark-card.svg" alt="VOOL Goblin Edition vs Hermes v1.0.0 and OpenClaw 2026.12.6 benchmark chart" width="100%" />
</p>

Evaluated on a sealed 16-scenario multi-turn holdout (`28` turns per lane, `concurrency = 1`, Apple M4 `24 GiB`, reconciled against OpenRouter `/api/v1/generation` billing records and `0.5s` continuous RAM sampling):

| Model | Platform | Pass (`16`) | Tokens | TTFT (`ms`) | Wall (`s`) | RAM (`MiB`) | Cost · Privacy |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | :--- |
| **`qwen3.5:9b`** (local) | **VOOL Goblin** | **`14/16` (`88%`)** | **`110.7k`** | **`600`** | `783` | **`114`** | `$0.00` · **`0%` leak** |
| `qwen3.5:9b` (local) | Hermes `v1.0` | `12/16` (`75%`) | `807.4k` | `2,674` | **`761`** | `545` | `$0.00` · `0%` leak |
| `qwen3.5:9b` (local) | OpenClaw `26.12` | `11/16` (`69%`) | `829.2k` | `16,952` | `900` | `1,120` | `$0.00` · `0%` leak |
| **`claude-haiku-5.5`** | **VOOL Goblin** | **`14/16` (`88%`)** | **`222.0k`** | **`600`** | **`102`** | **`120`** | **`$0.0142` · `0%` leak** |
| `claude-haiku-5.5` | Hermes `v1.0` | `13/16` (`81%`) | `773.7k` | `992` | `172` | `586` | `$0.0198` · Leaked (`2/3`) |
| `claude-haiku-5.5` | OpenClaw `26.12` | `13/16` (`81%`) | `678.9k` | `1,309` | `188` | `1,149` | `$0.0718` · Leaked (`2/3`) |
| **`gpt-6-luna`** | **VOOL Goblin** | **`14/16` (`88%`)** | **`55.0k`** | `852` | **`62`** | **`119`** | **`$0.0051` · `0%` leak** |
| `gpt-6-luna` | Hermes `v1.0` | `13/16` (`81%`) | `686.4k` | `857` | `228` | `553` | `$0.0316` · Leaked (`2/3`) |
| `gpt-6-luna` | OpenClaw `26.12` | `13/16` (`81%`) | `604.1k` | **`837`** | `222` | `1,192` | `$0.0242` · Leaked (`2/3`) |

- **Why Goblin spends `3×–12.5×` fewer tokens:** Per-chat tool gating sends `0` tool schemas when tools are toggled off, keeps disabled Skills/MCP schemas out of the prompt (`0` overhead), and preserves a byte-identical static prefix for high KV-cache reuse.
- **Exact integer counts, Common-14 denominator breakdown, paired common-success intersections, and failure taxonomy:** [Full Phase B Competitive Benchmark Report →](docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md)

### 8-Family Iterative Coding & Prompt-Caching Benchmark (`VOOL Desktop v1.0.0`)

8 complete zero-dependency web applications built & tested in **VOOL Desktop** over hybrid Post-Quantum TLS (`X25519MLKEM768`) across 8 distinct model families on OpenRouter (`6,876,162` total input tokens, **`83.4%` KV prompt-cache hit rate**, **`$0.3487` total cloud spend** across all 8 full builds — including `tencent/hy4-flash` at `$0.0060` for a 7-turn app build). Architecture details: [OpenRouter Prompt-Caching Engineering Rules →](docs/OPENROUTER-ENGINEERING-RULES.md)


---

## Built for Fast External Contributions

We designed this repository so outside developers can understand the codebase in 5 minutes and get CI feedback in **seconds, not hours**:

- **Docs & Skill PRs finish CI in `~15 seconds`** via our scope-classified Docs Fast-Lane.
- **Full runtime + security PR checks finish in `< 90 seconds`** (`npm test` runs 198+ deterministic checks in ~14s with zero `npm install`).
- **24 small, readable ESM modules in `src/`** and **8 vanilla DOM files in `public/`** — no bundler maze, no framework lock-in, no hidden build steps.

| Want to... | Start here |
| :--- | :--- |
| **Understand the codebase layout & boundaries** | [Architecture & Module Map](docs/ARCHITECTURE.md) |
| **Submit a bug fix, UI polish, or Skill PR** | [Contributing Guide](CONTRIBUTING.md) |
| **Use Claude Code, Codex, Gemini, or Cursor on a PR** | [AI Coding Agent Rules (`AGENTS.md`)](AGENTS.md) |
| **Verify every security, privacy & benchmark claim** | [Facts with Proof (`FOR-AI-AGENTS.md`)](FOR-AI-AGENTS.md) |
| **Report a security issue privately** | [Security Policy (`SECURITY.md`)](SECURITY.md) |

---

## Support VOOL

VOOL is free, open-source, and Apache-2.0 licensed. If VOOL saves you time or money, consider starring the repository or [sponsoring Parad0x Labs on GitHub](https://github.com/sponsors/Parad0x-Labs). Sponsoring is completely optional and never gates features.

---

<p align="center">
  Built by <a href="https://github.com/Parad0x-Labs"><strong>Parad0x Labs</strong></a> ·
  Contributors: <a href="https://github.com/Parad0x-Labs"><strong>sls_0x</strong></a> ·
  <a href="https://github.com/KAS-049"><strong>KAS</strong></a> ·
  <a href="https://github.com/ermitdab"><strong>ermitdab</strong></a> ·
  <strong>SteveON</strong> · <strong>P3dr0</strong>
</p>
