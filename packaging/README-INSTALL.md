# VOOL Goblin (`1.1.3`) — Installation & Operations Guide

VOOL GOBLIN ships both **native self-contained desktop packages** (`.dmg` on macOS for Apple Silicon `aarch64` and Apple Intel `x86_64`, NSIS `.exe` installer & portable `.zip` on Windows 10/11 `x64`, and `.deb` / universal portable `.tar.gz` on Linux — bundling Tauri v2 + Node.js 22 PQ-TLS runtime with zero host prerequisites) and **reproducible zero-dependency portable runtime archives** built strictly on Node.js standard library modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:child_process`).

- **Zero runtime npm dependencies:** `node_modules` is neither required nor created.
- **Loopback-only listener:** binds exclusively to `127.0.0.1:41866` with per-boot `HttpOnly; SameSite=Strict` session auth and `stdin` session-token IPC (override port with `GOBLIN_PORT` or `--port` / `-Port`).
- **Multi-engine local + optional cloud AI:** auto-detects **Local Ollama (`:11434`)** (with SSD-first local model storage drive selection), **LM Studio (`:1234/v1`, Apple MLX & GGUF)**, **`llama.cpp` `llama-server` (`:8080/v1`)**, zero-key **VOOL Spark** (**VOOL Mind** `vool/mind`), and optional **OpenRouter** cloud models over hybrid Post-Quantum TLS (`X25519MLKEM768`), with a built-in GPU-VRAM-aware Hardware Setup Advisor (Apple Metal, NVIDIA `CUDA`, AMD `ROCm`) and 8-language UI pack (`en`, `es`, `zh`, `pt`, `de`, `fr`, `ja`, `ko`).
- **2-click Ed25519 + SHA-256 + SHA3-512 signed updates (`1.0.0+` → `1.1.3`):** verifies release signatures and dual checksums locally across all 6 platform keys (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `windows-x64`) while preserving 100% of chats, memories, skills, Deletion Vault backups, and OS Keychain / Credential Manager secrets in `~/Library/Application Support/VOOL-Goblin` (or `$XDG_DATA_HOME/vool-goblin` / `%LOCALAPPDATA%\VOOL-Goblin`).

---

## 1. Native Desktop App Installation (`1.1.3` `.dmg`, Windows `.exe`, & Linux)

### macOS Native Desktop (`VOOL_1.1.3_AppleSilicon_arm64.dmg` for Apple Silicon · `VOOL_1.1.3_Intel_x64.dmg` for Intel Mac)
1. Open **`VOOL_1.1.3_AppleSilicon_arm64.dmg`** (M1/M2/M3/M4 Apple Silicon Macs — native `arm64`, zero Rosetta needed) or **`VOOL_1.1.3_Intel_x64.dmg`** (Intel Macs) and drag **`VOOL.app`** into **`/Applications`**.
2. **macOS Gatekeeper note (non-notarized GitHub builds):** If macOS displays *"VOOL.app Not Opened"* or *"cannot verify developer"*, clear the download quarantine attribute with one command in Terminal:
   ```bash
   xattr -cr /Applications/VOOL.app
   ```
   *(Alternatively, run the bundled `packaging/macos/Install_VOOL_macOS.command` helper, which copies `VOOL.app` if adjacent, verifies CPU architecture, runs `xattr -cr /Applications/VOOL.app`, and opens VOOL.)*
3. Launch **`/Applications/VOOL.app`**. If no local models are installed yet, VOOL's **First-Boot Hardware Setup Advisor** automatically scans your RAM/VRAM and storage drives and offers 1-click model setup via Ollama, LM Studio, **VOOL Spark** (`VOOL Mind`), or OpenRouter.

### Windows 10/11 Native Desktop (`VOOL_1.1.3_x64-setup.exe`)
1. Run **`VOOL_1.1.3_x64-setup.exe`** (`23.6 MiB` per-user NSIS installer — zero admin or Node install required; bundles Authenticode-signed Node `v22.24.0` with `X25519MLKEM768` PQ-TLS and registers `vool` CLI into User `Path`).
2. Launch **VOOL** from the Start Menu or Desktop shortcut. VOOL automatically detects NVIDIA `CUDA` GPUs (`nvidia-smi.exe`), local Ollama / LM Studio servers, and stores API keys in **Windows Credential Manager (`vool-desktop`)**.

### Linux Native Desktop (`vool-goblin-desktop_1.1.3_arm64.deb` / `amd64.deb`)
```bash
sudo apt install ./vool-goblin-desktop_1.1.3_$(dpkg --print-architecture).deb
vool-goblin-desktop
```

---

## 2. Portable Source Distribution Prerequisites (Archive Builds)

1. **Node.js `>= 22.13.0` with built-in `node:sqlite`**:
   ```sh
   node --version
   ```
   - Unflagged `import { DatabaseSync } from 'node:sqlite'` requires **Node.js `>= 22.13.0`**. Every controller (`goblin.sh`, Finder `.command`, `goblin.ps1`, `goblin.cmd`, and `src/server.mjs`) runs an explicit Node version and in-memory `node:sqlite` capability check before startup (`./goblin.sh prereq`).
2. **Local or cloud model runtime:** [Ollama](https://ollama.com/download) (`http://127.0.0.1:11434`), [LM Studio](https://lmstudio.ai) (`http://127.0.0.1:1234/v1`), `llama-server` (`http://127.0.0.1:8080/v1`), zero-key **VOOL Spark** (`5 / 15 USDC` prepaid cloud with **VOOL Mind**), or an OpenRouter API key in **Settings -> Model**.

---

## 3. macOS Portable Archive (`vool-goblin-1.1.3-macos-universal.tar.gz`)

```bash
tar -xzf vool-goblin-1.1.3-macos-universal.tar.gz
cd vool-goblin-1.1.3-macos
shasum -a 256 -c MANIFEST.sha256
./goblin.sh prereq
./goblin.sh start --open-browser
./goblin.sh status
./goblin.sh smoke
./goblin.sh stop
```
You may also double-click `Start VOOL Goblin.command` and `Stop VOOL Goblin.command` in Finder (and `Install_VOOL_macOS.command` for unquarantining `/Applications/VOOL.app`).

**`vool` Terminal & Headless SSH CLI (`PATH` Symlink & `VOOL Spark` Commands):**
```bash
mkdir -p ~/.local/bin && ln -sfn "$(pwd)/bin/vool" ~/.local/bin/vool
vool status                        # Verify Desktop attach, OS Keychain, Post-Quantum TLS & 3-Gear hardware
vool spark buy starter             # Buy $5 Starter, `pro` ($15), `burst` ($10 never-expiring), or `<5..250>` custom USDC top-up
vool spark buy pro --no-open       # Headless SSH: print 15m #pair= checkout URL + Verify Tag (0 browser spawn)
vool spark status                  # Check active routing mode & remaining VOOL Spark Units / fuel %
vool spark otp --email you@x.com   # Sign in across devices via 6-digit Email OTP (plus `rotate-key` / `signout`)
vool gift VOOL-GIFT-...            # Preview & redeem never-expiring Gift Card into OS Keychain (or `/gift` inside `vool>`)
git diff | vool -q "review" --mode hybrid --yolo
```

---

## 4. Native Linux Portable Archive (`vool-goblin-1.1.3-linux-universal.tar.gz`)

```bash
tar -xzf vool-goblin-1.1.3-linux-universal.tar.gz
cd vool-goblin-1.1.3-linux
sha256sum -c MANIFEST.sha256
./goblin.sh verify
./goblin.sh prereq
./vool-goblin start
./vool-goblin status
./vool-goblin smoke
./install-user.sh
./vool-goblin stop
```

---

## 5. Windows Portable Archive (`vool-goblin-1.1.3-windows-x64.zip`)

```powershell
Expand-Archive -Path .\vool-goblin-1.1.3-windows-x64.zip -DestinationPath .\
cd .\vool-goblin-1.1.3-windows
.\goblin.cmd verify
.\goblin.cmd prereq
.\goblin.cmd start
.\goblin.cmd smoke
.\goblin.cmd stop
```

---

## 6. Data Persistence & Shared Storage-Mode Contract

All entry points share `resolveRuntimeConfig` in `src/config.mjs` with zero silent data migration between modes:

1. **OS Per-User Application Data Mode (Desktop `.app` / `.deb` default, or `GOBLIN_USE_OS_APPDATA=1` / `--use-os-appdata`):**
   - **macOS:** `~/Library/Application Support/VOOL-Goblin/profile` and `~/Library/Application Support/VOOL-Goblin/workspace`
   - **Linux:** `$XDG_DATA_HOME/vool-goblin/profile` (or `~/.local/share/vool-goblin/profile`) and `.../workspace`
   - **Windows:** `%LOCALAPPDATA%\VOOL-Goblin\profile` and `%LOCALAPPDATA%\VOOL-Goblin\workspace`
   - Replacing `/Applications/VOOL.app` or installing a newer `.deb` / `.dmg` preserves 100% of your SQLite chats, memories, managed skills, Deletion Vault backups, and Keychain secrets (`vool-desktop`).
2. **Portable Mode (Portable archive default, or explicit `--portable` / `-Portable`):**
   - Stores `<install_dir>/profile/goblin.sqlite`, `vault/`, `attachments/`, and `<install_dir>/workspace/`.
3. **Explicit Path Overrides:** `GOBLIN_PROFILE_DIR` and `GOBLIN_WORKSPACE_BASE` always take highest precedence.

---

## 7. Platform Security & Kernel Sandboxing

- **macOS (`workspace_sandbox`, `skill_confined` & `mcp_seatbelt_confined`):** Governed `shell_run` commands, `ext_skill_run` skill scripts, and local `mcp_stdio` servers execute under Apple Seatbelt (`/usr/bin/sandbox-exec`). Read-mode skill runs (`mode: "read"`) enforce kernel read-only protection on `$VOOL_SKILL_DATA_DIR`, while write-mode runs require explicit human approval. Sensitive credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, VOOL `profileDir`) and the live VOOL control port remain kernel-blocked.
- **Linux & Windows (`host_unconfined`):** Require explicit `allow_unconfined_once` (`Run unconfined`) confirmation whenever OS kernel Seatbelt is unavailable, or `GOBLIN_UNCONFINED_SHELL_POLICY=block` to block unconfined execution outright.
