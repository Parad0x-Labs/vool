<p align="center">
  <img src="docs/assets/vool-flag-banner.png" alt="VOOL — Your machine, your agent" width="100%" />
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/vool-hero-title-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/vool-hero-title-light.png" />
    <img src="docs/assets/vool-hero-title-light.png" alt="VOOL Goblin v1.1.6" height="62" />
  </picture>
</p>

<p align="center">
  <img src="docs/assets/vool-tagline.svg" alt="0 npm deps. Remembers locally. Spends less." width="580" />
</p>

<p align="center">
  <strong>A clean-sheet, local-first AI workstation for Desktop &amp; Terminal (<code>vool</code>). Not another wrapper around an agent framework.</strong><br />
  Apache-2.0 · <code>70.2K</code> shipped SLOC · <code>0</code> npm dependencies · Native Tauri v2 (<code>~91 MiB</code> Win / <code>~117 MiB</code> Mac installed incl. Node 22 PQ-TLS, <code>~115 MiB</code> RAM) · <code>$0</code> Offline Local Models + Sterile Cloud Escalation.
</p>

<p align="center">
  <a href="#install"><img src="https://raw.githubusercontent.com/Parad0x-Labs/Parad0x-Labs/badges/assets/badges/badge-release.svg" height="28" alt="Download latest VOOL Goblin release for macOS, Windows, and Linux" /></a>
  <a href="https://github.com/Parad0x-Labs/vool/stargazers"><img src="https://raw.githubusercontent.com/Parad0x-Labs/Parad0x-Labs/badges/assets/badges/badge-stars.svg" height="28" alt="Star Parad0x-Labs/vool on GitHub" /></a>
  <a href="https://github.com/Parad0x-Labs/vool/releases/latest"><img src="https://raw.githubusercontent.com/Parad0x-Labs/Parad0x-Labs/badges/assets/badges/badge-downloads.svg" height="28" alt="VOOL total downloads" /></a><br />
  <a href="docs/ARCHITECTURE.md"><img src="docs/assets/badge-zero-deps.svg" height="22" alt="Zero runtime npm dependencies and ~115 MiB RAM" /></a>
  <a href="#8-family-iterative-coding--prompt-caching-benchmark-vool-desktop-v10"><img src="docs/assets/badge-kv-cache.svg" height="22" alt="83.4% to 97.2% KV prompt cache hit rate" /></a>
  <a href="SECURITY.md"><img src="docs/assets/badge-pqtls.svg" height="22" alt="Hybrid Post-Quantum TLS X25519MLKEM768 and SHA3-512" /></a><br />
  <a href=".github/workflows/ci.yml"><img src="docs/assets/badge-ci.svg" height="22" alt="macOS, Windows, and Linux zero-install CI in under 90s" /></a>
  <a href=".github/workflows/security.yml"><img src="docs/assets/badge-security.svg" height="22" alt="Seatbelt + Gitleaks + strict CSP" /></a>
  <a href="LICENSE"><img src="docs/assets/badge-license.svg" height="22" alt="Apache-2.0 License" /></a>
  <a href="https://discord.gg/V9NkjP3Fzz"><img src="docs/assets/badge-discord.svg" height="22" alt="Discord community" /></a>
</p>

<p align="center">
  <a href="#what-makes-vool-different"><strong>Why It's Different</strong></a> ·
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#3-vool-cli-vool--terminal-ssh-vool-spark-plans-top-ups--gift-cards"><strong>VOOL CLI &amp; Spark</strong></a> ·
  <a href="#inside-the-v116-workbench"><strong>Screenshots</strong></a> ·
  <a href="#why-goblin-edition"><strong>9 Pillars</strong></a> ·
  <a href="#sealed-competitive-benchmarks"><strong>Benchmarks</strong></a> ·
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> ·
  <a href="FOR-AI-AGENTS.md"><strong>Facts with Proof</strong></a> ·
  <a href="SECURITY.md"><strong>Security</strong></a>
</p>

<p align="center">
  <sub><strong>Guides on <a href="https://vool.dev">vool.dev</a>:</strong>
  <a href="https://vool.dev/local-ai">Local AI (<code>$0</code> Offline)</a> ·
  <a href="https://vool.dev/openrouter-desktop">OpenRouter Desktop</a> ·
  <a href="https://vool.dev/free-ai-apis">Free AI APIs</a> ·
  <a href="https://vool.dev/compare">Compare Agents</a> ·
  <a href="https://vool.dev/spark">VOOL Spark &amp; Gift</a> ·
  <a href="https://vool.dev/news">VOOL News</a></sub>
</p>

<p align="center">
  <sub>⭐ <strong>100% Independent &amp; Open Source (<code>Apache-2.0</code>, <code>0</code> telemetry, <code>0</code> VC lock-in):</strong> If VOOL saves you RAM, cloud tokens, or subscription fees, please <a href="https://github.com/Parad0x-Labs/vool"><strong>click ★ Star at the top-right of this repo</strong></a> so more builders can discover it.</sub>
</p>

---

## What Makes VOOL Different

**VOOL Goblin (`v1.1.6`) is a clean-sheet, local-first AI workstation. Not another wrapper around an agent framework.**

Most AI desktop apps and coding agents wrap Electron (`~1 GB` RAM), pull hundreds of megabytes of third-party packages, and send your saved personal context to cloud servers on every message. VOOL is built around a much tighter integration boundary — one self-contained runtime where the desktop app, terminal CLI, local memory, sandboxed tools, and wire-level prompt caching are designed together from scratch:

- **`70.2K` SLOC across the complete shipped product** — `48.8K` core engine (`75` modular Node.js 22 ESM files) + `20.0K` zero-build UI (`18` files) + `1,073` lines of Rust (`Tauri v2`) + `223` lines of CLI (`bin/vool`), excluding tests and build scripts.
- **No Electron. Zero `npm` dependencies or `node_modules`.** Built directly on Node.js `>= 22.13.0` standard library modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:zlib`). Idles around `~90–120 MiB` RAM and emits `0` network packets on cold boot.
- **Native Tauri v2 desktop shell + `vool` CLI** — `~91 MiB` Windows / `~117 MiB` macOS (`arm64`) installed (`23.6–42.9 MiB` installers; includes bundled Node 22 PQ-TLS runtime — VOOL's own shell + app is `<10 MiB`). Use the visual workbench on your desktop or run `vool` in any terminal or headless SSH session against the same local engine.
- **Fully offline `$0` execution with local models** — probes Apple Metal / MLX, NVIDIA `CUDA`, AMD `ROCm`, and SSD speed in `<80 ms` to pick local models (`Ollama`, `LM Studio`, `llama.cpp`) that fit your hardware cleanly.
- **Hybrid local/cloud execution with sterile cloud escalation (`VOOL Hybrid`)** — everyday tasks and private chats stay free on your local GPU; complex multi-file work escalates to cloud models automatically with **100% of your local memories (`KYU`) stripped** before leaving your machine.
- **Smart model routing, persistent local memory, and `83.4%–97.2%` KV-cache hit rates** — run zero-key cloud via **`VOOL Spark`** (`$5` Starter · `$15` Pro · `$10` Burst · never-expiring `VOOL-GIFT-*` cards powering **`VOOL Mind`** with no 5-hour lockouts) or bring your own OpenRouter account at `0%` markup over hybrid Post-Quantum TLS.

*Looking for the archived Python `0.8.x` prototype? See [`Parad0x-Labs/vool-legacy`](https://github.com/Parad0x-Labs/vool-legacy).*

---

## Inside the `v1.1.6` Workbench

<p align="center">
  <img src="docs/assets/ui-workbench-hero.png" alt="VOOL Goblin v1.1.6 Workbench — VOOL Hybrid Smart Routing ($0 Local Gear + VOOL Mind Frontier with 1h KV Shield), VOOL Spark Pro 92% Fuel Pill, 94.2% KV Cache Hit, and Inline PNG Hot-Edit" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/ui-spark-and-gift.png" alt="VOOL Spark & VOOL Gift Modal — Zero-key VOOL Mind cloud credits, 92% fuel bar, 91% KV memory saved, USDC +10% bonus tiers, and VOOL-GIFT-* card redemption" width="100%" />
      <p align="center"><sub><strong>VOOL Spark &amp; VOOL Gift:</strong> Prepaid cloud AI with no accounts, no subscriptions, and no 5-hour lockouts. Top up as needed (<code>$5</code> / <code>$15</code> / <code>$10</code> Burst with <code>+10%</code> USDC bonus), redeem never-expiring <code>VOOL-GIFT-*</code> cards in Desktop or <code>vool gift</code>, or sync devices via 6-digit Email OTP.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/ui-model-picker.png" alt="Folded 300+ OpenRouter & $0 Free/Trial Model Picker alongside VOOL Spark Pro fuel gauge and live per-1M pricing" width="100%" />
      <p align="center"><sub><strong>VOOL Hybrid, <code>$0</code> Local &amp; 300+ Cloud Models:</strong> Run 100% free on your own GPU, let <strong>VOOL Hybrid</strong> pair <code>$0</code> local turns with <strong>VOOL Mind</strong> cloud escalation, or choose directly from 300+ OpenRouter models with live pricing and KV-cache hit meters.</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <img src="docs/assets/ui-skills-hub.png" alt="VOOL Self-Forged Seatbelt Skills & Blind Keychain Vault — SHA-256 hash-pinned skills inside OS Seatbelt with 0 disabled token overhead" width="100%" />
      <p align="center"><sub><strong>Self-Forged Sandboxed Skills &amp; Keychain Vault:</strong> Never pulls unvetted plugins from public skill registries. VOOL writes and SHA-256 pins its own zero-dependency Skills and stdio MCP tools inside OS sandboxes — backed by OS Keychain / Windows Credential Manager storage, a 4–6 digit Action PIN, and <code>0</code> prompt-token overhead when disabled.</sub></p>
    </td>
  </tr>
</table>

---

## Install

### 1. Native Desktop App (`~91 MiB` Win / `~117 MiB` Mac Installed · `23.6–42.9 MiB` Download, Zero Terminal or Node Install Required)

Download, open, and run — no terminal setup or separate Node.js install required. Each **Tauri v2** bundle ships its own verified Node.js 22 runtime (`0` third-party dynamic libraries, hybrid Post-Quantum TLS enabled) and verifies 2-click updates via **Ed25519 + `SHA-256` + `SHA3-512`**, preserving all of your chats, local memories (`KYU`), skills, Vault backups, and OS Keychain secrets across upgrades.

| Platform | Direct Release Asset (`v1.1.6` · [All Releases](https://github.com/Parad0x-Labs/vool/releases/latest)) | Size | Integrity & Notes |
| :--- | :--- | :---: | :--- |
| **macOS (Apple Silicon, M1–M4)** | [`VOOL_1.1.6_AppleSilicon_arm64.dmg`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/VOOL_1.1.6_AppleSilicon_arm64.dmg) | `41.0 MiB` | Native `arm64` (`macOS 13+`) · Metal / MLX ready |
| **macOS (Intel `x86_64`)** | [`VOOL_1.1.6_Intel_x64.dmg`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/VOOL_1.1.6_Intel_x64.dmg) | `42.9 MiB` | Native `x86_64` (`macOS 13+`) |
| **Windows 10/11 (`x64` Installer)** | [`VOOL_1.1.6_x64-setup.exe`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/VOOL_1.1.6_x64-setup.exe) | `23.6 MiB` | Native Tauri v2 NSIS Installer (`CUDA` `nvidia-smi` + Credential Manager + `vool` PATH) |
| **Windows 10/11 (`x64` Portable)** | [`vool-goblin-1.1.6-windows-x64.zip`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/vool-goblin-1.1.6-windows-x64.zip) | `35.8 MiB` | Self-contained portable desktop + CLI archive (Node `22.24.0` PQ-TLS) |
| **Linux (`x86_64` & `aarch64`)** | [`vool-goblin-1.1.6-linux-universal.tar.gz`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/vool-goblin-1.1.6-linux-universal.tar.gz) | `971 KiB` | Portable + desktop launcher (`CUDA` & `ROCm` VRAM-aware) |
| **macOS Universal Portable** | [`vool-goblin-1.1.6-macos-universal.tar.gz`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/vool-goblin-1.1.6-macos-universal.tar.gz) | `969 KiB` | Deterministic portable archive (`node >= 22.13.0`) |
| **Checksums & Signed Manifest** | [`SHA256SUMS.txt`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/SHA256SUMS.txt) · [`SHA3-512SUMS.txt`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/SHA3-512SUMS.txt) | — | Ed25519-signed [`goblin-desktop-latest.json`](https://github.com/Parad0x-Labs/vool/releases/download/v1.1.6/goblin-desktop-latest.json) |

> **macOS Gatekeeper Note (Unsigned Open-Source Build):** macOS `.dmg` releases are currently unsigned/non-notarized Apache-2.0 community builds. Verify the `SHA256SUMS.txt` checksum above (or run directly from source below), then clear Apple's download quarantine once after dragging `VOOL.app` to `/Applications`:
> ```bash
> xattr -dr com.apple.quarantine /Applications/VOOL.app && open -a /Applications/VOOL.app
> ```
>
> **Windows Code Signing Policy:** Free code signing on Windows provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org) — see [`SECURITY.md` → Code Signing Policy](SECURITY.md#code-signing-policy-windows-authenticode).

### 2. Run from Source in 15 Seconds (Zero `npm install`)

Because VOOL Goblin uses **only** Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`, `node:zlib`), there is **no `node_modules` folder to download**:

```bash
git clone https://github.com/Parad0x-Labs/vool.git && cd vool

# Prerequisite: Node.js >= 22.13.0 (built-in unflagged node:sqlite)
node --version

# Verify offline runtime, Seatbelt confinement, PQ-TLS, cache & privacy invariants (~20s, $0 spend)
npm test

# Launch the loopback workbench at http://127.0.0.1:41866
npm start
```

Or manage the background daemon via `./goblin.sh` on macOS/Linux or `.\goblin.cmd` on Windows (`prereq`, `start --open-browser`, `smoke`, `status`, `stop`).

### 3. `VOOL CLI` (`vool`) — Terminal, SSH, `VOOL Spark` Plans, Top-Ups & Gift Cards

`vool` is linked automatically into `PATH` by the macOS, Windows NSIS, and Linux installers (or run directly via `./bin/vool.mjs`). It attaches automatically to a running VOOL Desktop session (`0o600` `goblin.instance.json` + `X-Goblin-Session` auth) or boots its own loopback daemon on headless servers.

#### A. Buy a `VOOL Spark` Plan or Custom USDC Top-Up (`$5–$250`, `+10%` USDC Bonus)

On a local terminal, `vool spark buy` opens `vool.dev/spark` in your default browser and polls for up to **15 minutes**, unlocking your OS Keychain automatically the instant checkout confirms. On **headless SSH** (or with `--no-open`), it prints the `#pair=` URL and **`Verify Tag`** so you can pay from any phone or laptop browser:

```bash
vool spark buy starter            # $5 Starter  (500 Units · 550 w/ +10% USDC · 30d + 1-mo rollover)
vool spark buy pro                # $15 Pro     (1,875 Units · 2,063 w/ +10% USDC · 30d + 1-mo rollover; default)
vool spark buy burst              # $10 Burst   (+1,200 Units · +1,320 w/ +10% USDC · never expires, spends last)
vool spark buy 25                 # Custom $5–$250 USDC top-up (e.g. $25 -> 3,438 Units w/ +10% USDC)
vool spark buy pro --no-open      # Headless SSH / remote server: prints #pair= URL + Verify Tag (0 browser spawn)
vool spark pair burst --no-wait   # Emit pairing URL + Verify Tag immediately (add --json for scripts)
```

#### B. Redeem `VOOL-GIFT-*` Cards, Check Fuel Balance, Email OTP Sync & Key Rotation

```bash
vool gift VOOL-GIFT-XXXX-...      # Preview pack & redeem never-expiring Gift Card into OS Keychain
vool gift                         # Interactive hidden-echo paste (zero gift code in shell history!)
vool gift <code-or-url> --accept-terms --json   # Non-interactive / CI gift redemption
vool spark status                 # Show active routing mode (VOOL Mind / Hybrid) & remaining Units / % fuel
vool spark otp --email you@x.com  # Passwordless 6-digit Email OTP sign-in to sync an existing pass across devices
vool spark rotate-key             # Rotate device token in OS Keychain & revoke previous credentials
vool spark signout                # Sign out & remove VOOL Spark device token from this machine
```

#### C. Coding, One-Shot Pipes, Routing Modes & Hardware Commands

```bash
vool                              # Interactive vool> REPL (launches 4-choice wizard on first boot)
vool setup                        # Re-run 4-choice setup ([1] VOOL Mind [2] VOOL Hybrid [3] $0 Local [4] BYOK)
vool status                       # Check Desktop link, OS Keychain, Post-Quantum TLS & 3-Gear tier
vool gear --pull                  # Detect CPU/RAM/VRAM 3-Gear tier & pull recommended $0 Local Champion
git diff | vool -q "audit diff" --mode hybrid --yolo   # Piped one-shot turn (--mode mind|hybrid|local|byok)
vool -q "fix failing test" --cwd ./api --strict --jsonl # Per-chat permission override + JSONL receipts
vool --resume                     # Resume your latest chat thread (or --resume <chat_id>)
```

#### D. Mid-Session `vool>` REPL Slash Commands (No Need to Exit Chat)

Inside `vool>`, manage `VOOL Spark`, redeem Gift Cards, or switch models and permissions on the fly without touching VOOL Desktop's global permission default:

| Slash Command | Action Inside Interactive `vool>` Session |
| :--- | :--- |
| `/spark status` · `/spark buy [starter\|pro\|burst\|<5..250>]` | Check `VOOL Spark` balance or start a plan purchase / custom USDC top-up (`--no-open` on SSH) |
| `/spark otp` · `/gift [VOOL-GIFT-...]` | Sign in via 6-digit Email OTP or redeem a never-expiring `VOOL-GIFT-*` card mid-chat |
| `/mode <mind\|hybrid\|local\|byok>` · `/model [tag]` | Switch active chat between `VOOL Mind`, `VOOL Hybrid`, `$0 Local`, or `BYOK OpenRouter` |
| `/yolo` · `/standard` · `/strict` *(or `/perm <mode>`)* | Set per-chat `permission_mode_override` (global Desktop `default_permission_mode` stays untouched) |
| `/gear [--pull]` · `/status` · `/new` · `/resume [id]` · `/help` · `/exit` | Inspect/pull 3-Gear local model, run `VOOL Status`, switch chat sessions, or exit cleanly |

---

## Why Goblin Edition

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>1 · <code>0</code> Runtime npm Dependencies</strong><br /><br />
      No Electron, no 800 MB <code>node_modules</code>, no third-party dependency chain to audit. The core engine is <code>48.0K</code> SLOC across <code>68</code> ESM files and idles around <code>~90–120 MiB</code> RAM.
    </td>
    <td width="33%" valign="top">
      <strong>2 · Post-Quantum TLS &amp; <code>0</code>-Packet Boot</strong><br /><br />
      Cloud traffic uses hybrid Post-Quantum TLS (<code>X25519MLKEM768</code>), updates verify <strong>Ed25519 + <code>SHA3-512</code></strong>, session tokens pass over <code>stdin</code> IPC (never visible in <code>ps</code>), and cold boot sends <strong><code>0</code> outbound network packets</strong>.
    </td>
    <td width="33%" valign="top">
      <strong>3 · <code>83.4%–97.2%</code> KV Prompt Caching</strong><br /><br />
      Wire-level prompt shaping across 21 model families keeps static prefixes byte-identical, preserves raw string tool results, and reuses warm KV cache on both cloud APIs and local <code>llama-server</code>.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <strong>4 · Self-Forged Sandboxed Skills</strong><br /><br />
      Never downloads unvetted plugins from public skill registries. VOOL writes zero-dep local Skills and stdio MCP tools on demand, pins their SHA-256 hashes inside <strong>macOS Apple Seatbelt</strong>, and spends <code>0</code> tokens on disabled skills.
    </td>
    <td width="33%" valign="top">
      <strong>5 · Persistent Local Memory &amp; Sterile Cloud</strong><br /><br />
      Local Memory (<code>KYU</code>), thumbs-up/down style learning, and reminders persist in local SQLite across chats — while <code>exclude_all</code> strips <strong>100% of personal memories</strong> before any cloud call leaves your machine.
    </td>
    <td width="33%" valign="top">
      <strong>6 · Native Docs, Images &amp; Action Cards</strong><br /><br />
      Reads, builds, and hot-edits <code>.pdf</code>, <code>.xlsx</code>, <code>.docx</code>, <code>.png</code>, and <code>.zip</code> natively; accepts drag-and-drop and clipboard screenshots; renders sandboxed HTML previews and clickable in-chat draft cards.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <strong>7 · 3-Gear Local GPU Engine (<code>$0</code>)</strong><br /><br />
      Probes Apple Unified Memory (Metal / MLX), NVIDIA <code>CUDA</code> VRAM, AMD <code>ROCm</code> VRAM, and NVMe/SSD vs HDD drives in <code>&lt;80 ms</code> to recommend local models that fit your hardware without swapping.
    </td>
    <td width="33%" valign="top">
      <strong>8 · Scoped YOLO Modes &amp; Recovery Vault</strong><br /><br />
      <code>FOLDER YOLO</code> and <code>FULL YOLO</code> run confined workspace edits, local Git, builds, and read-only diagnostics with zero popups, while outside-workspace, destructive, and root/Keychain actions stay approval-gated or fail closed and deleted files archive into a lossless <strong>SHA-256 Recovery Vault</strong>.
    </td>
    <td width="33%" valign="top">
      <strong>9 · Desktop + CLI + VOOL Spark (8 Locales)</strong><br /><br />
      One engine powers VOOL Desktop and the <code>vool</code> terminal/SSH CLI across 8 languages (<code>EN/ES/ZH/PT/DE/FR/JA/KO</code>), with zero-key <strong>VOOL Spark</strong> cloud credits, never-expiring <code>VOOL-GIFT-*</code> cards, and OS Keychain + <strong>Action PIN</strong> security.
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
- **Latest `v1.1.1` Wire Benchmark (`2026-12-30`, Post-Hermes PR `#179204`):** [Wire Benchmark: VOOL Goblin `v1.1.1` vs. Hermes `main` vs. OpenClaw `2026.12.24` →](docs/BENCHMARK-V1.1.1-VS-HERMES-MAIN-VS-OPENCLAW-2026-12-30.md)
- **Gemini Helium Wire Benchmark (`2026-12-30`, `v1.1.3` Implicit Prefix Cache):** [Wire Benchmark: VOOL Goblin `v1.1.3` vs. Hermes `main` vs. OpenClaw `2026.12.24` on `google/gemini-helium` →](docs/BENCHMARK-V1.1.3-GEMINI-HELIUM-2026-12-30.md)
- **Full methodology, Common-14 & Paired Common-Success breakdowns, and failure taxonomy:** [Phase B Competitive Benchmark Report →](docs/benchmarks/PHASE-B-COMPETITIVE-BENCHMARK.md)

---

### 8-Family Iterative Coding & Prompt-Caching Benchmark (`VOOL Desktop v1.0`)

8 complete zero-dependency web applications built, quirk-tested, and refactored message-by-message in **VOOL Desktop** over hybrid Post-Quantum TLS (`X25519MLKEM768`) across **8 distinct provider families** on OpenRouter (`56` sequential coding turns, `344` tool executions, `6,876,162` prompt tokens → **`5,732,539` served from KV cache (`83.4%` global hit rate, peaking at `90.1%–97.2%` on Turn 7)** for **`$0.3487` total cloud spend across all 8 full app builds combined**):

| # | Family & Model | VOOL Cache Strategy | Quality | Prompt Tokens | Cached Tokens | Hit % (All) | Peak T7 Hit % | Decode Speed | Billed USD *(vs Uncached)* | Net Saved |
| :---: | :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | **Anthropic** `claude-haiku-5.5` | `anthropic_ephemeral_breakpoints` | **10/10** | `478,976` | `363,623` | `75.9%` | **`90.8%`** | **492 tok/s** | **`$0.0328`** *(`$0.0642`)* | **48.9%** |
| 2 | **Google** `gemini-3.5-flash-lite` | `gemini_ephemeral_breakpoints` | **10/10** | `489,807` | `362,031` | `73.9%` | **`97.2%`** | 98 tok/s | **`$0.1186`** *(`$0.1987`)* | **40.3%** |
| 3 | **Tencent** `hy4-flash` | `tencent_ephemeral_breakpoints` | **10/10** | `458,517` | `390,266` | `85.1%` | **`96.6%`** | 192 tok/s | **`$0.0060`** *(`$0.0381`)* | **84.3%** |
| 4 | **OpenAI** `gpt-6-luna-pro` | `implicit_prefix_stable_order` | **10/10** | `1,474,690` | `1,369,963` | **`92.9%`** | **`95.6%`** | **925 tok/s** | **`$0.0443`** *(`$0.1670`)* | **73.5%** |
| 5 | **DeepSeek** `deepseek-v4.1-flash-1214` | `implicit_prefix_stable_order` | **10/10** | `819,395` | `731,648` | **`89.3%`** | **`90.1%`** | 422 tok/s | **`$0.0283`** *(`$0.0465`)* | **39.3%** |
| 6 | **Qwen** `qwen3.7-flash` | `implicit_prefix_stable_order` | `6/10` | `2,226,312` | `1,922,496` | **`86.4%`** | `86.3%` | 121 tok/s | **`$0.0606`** *(`$0.0736`)* | 17.7% |
| 7 | **Mistral** `mistral-5-nano` | `implicit_prefix_stable_order` | **10/10** | `377,697` | `263,296` | `69.7%` | **`93.7%`** | 315 tok/s | **`$0.0121`** *(`$0.0243`)* | **50.1%** |
| 8 | **Z.AI** `glm-5.3-flash` | `implicit_prefix_stable_order` | **10/10** | `550,768` | `329,216` | `59.8%` | `71.6%` | 195 tok/s | **`$0.0460`** *(`$0.0921`)* | **50.1%** |
| — | **TOTAL (`8` Built Apps)** | **3 Explicit + 5 Implicit** | **`76/80`** | **`6,876,162`** | **`5,732,539`** | **`83.4%`** | **`97.2%` max** | — | **`$0.3487`** *(`$0.7046`)* | **`50.5%`** |

Full wire-shaping invariants (`CACHE-01..04` & `21`-family implicit prefix matrix): [OpenRouter Prompt-Caching Engineering Rules →](docs/OPENROUTER-ENGINEERING-RULES.md) (`tencent/hy4-flash` built a complete 7-turn tested app for `$0.0060`) · [Live `llama-server` (`llama.cpp`) KV Slot Prefix Benchmark (`97.4%` peak / `16.1×` TTFT speedup) →](docs/benchmarks/LLAMA-SERVER-KV-SLOT-BENCHMARK.md).

---

## Built for Fast External Contributions & Curated Skills (`0` Registry Poisoning)

Outside developers can understand the entire codebase in 5 minutes and get CI feedback in **seconds, not hours**:

- **Zero unvetted 3rd-party skill downloads:** Community `SKILL.md` recipes are proposed via audited GitHub Issue/PR templates ([Propose a Skill Recipe →](.github/ISSUE_TEMPLATE/skill_submission.yml)) and signed **VOOL Armory** packs (`vool.dev/armory`), never pulled blindly from public npm/community registries.
- **Full cross-OS runtime, Seatbelt, CSP & headless browser PR checks finish in `< 90 seconds`** with zero `npm install` or external test runners.
- **75 focused ESM modules in `src/` (`48.8K` net executable SLOC, `<= 400` LOC modular sub-packages)**, **`bin/vool` CLI (`223` SLOC)**, **18 zero-build vanilla DOM/CSS files in `public/` (`20.0K` SLOC)**, and a **`1,073`-SLOC Rust Tauri v2 shell** (`70.2K` total shipped product SLOC) — one self-contained codebase you can read and audit end-to-end without chasing external dependency trees.

| Want to... | Start here |
| :--- | :--- |
| **Understand the 75-module engine layout & security boundaries** | [Architecture & Module Map (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md) |
| **Verify every PQ-TLS, Seatbelt, cache & privacy claim offline** | [Facts with Proof (`FOR-AI-AGENTS.md`)](FOR-AI-AGENTS.md) |
| **Inspect our 21-family KV prompt-caching wire rules** | [OpenRouter Engineering Rules (`docs/OPENROUTER-ENGINEERING-RULES.md`)](docs/OPENROUTER-ENGINEERING-RULES.md) |
| **Submit a bug fix, UI polish, or `SKILL.md` recipe PR** | [Contributing Guide (`CONTRIBUTING.md`)](CONTRIBUTING.md) |
| **Use Claude Code, Codex, Gemini, or Cursor on a PR** | [AI Coding Agent Rules (`AGENTS.md`)](AGENTS.md) |
| **Review data-flow guarantees or report a vulnerability** | [Security Policy (`SECURITY.md`)](SECURITY.md) & [Trademarks (`TRADEMARKS.md`)](TRADEMARKS.md) |

---

## Support VOOL

VOOL is `$0` forever, `0`-telemetry, and **Apache-2.0 licensed** (see [LICENSE](LICENSE) and [TRADEMARKS.md](TRADEMARKS.md)). If VOOL saves you RAM, cloud tokens, or `$20–$200/mo` AI subscriptions, **[click ★ Star on `Parad0x-Labs/vool`](https://github.com/Parad0x-Labs/vool)** (top-right of this page) or [sponsor Parad0x Labs on GitHub](https://github.com/sponsors/Parad0x-Labs).

---

<p align="center">
  <a href="https://vool.dev"><strong>vool.dev</strong></a> ·
  Built by <a href="https://github.com/Parad0x-Labs"><strong>Parad0x Labs</strong></a> ·
  Contributors: <a href="https://github.com/Parad0x-Labs"><strong>sls_0x</strong></a>, <a href="https://github.com/KAS-049"><strong>KAS</strong></a>
</p>
