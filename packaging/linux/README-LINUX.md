# VOOL Goblin (`1.1.0`) — Native Linux Guide

This archive is the **native Linux release package** (`vool-goblin-1.1.0-linux-universal.tar.gz`). It is architecture-independent JavaScript (ESM) + POSIX shell and runs natively on Linux `x86_64` and `aarch64` with **zero npm dependencies**, automatic NVIDIA `CUDA` (`nvidia-smi`) and AMD `ROCm` (`/sys/class/drm`) VRAM sizing, and hybrid Post-Quantum TLS (`X25519MLKEM768`).

## 1. Prerequisites

- **Node.js `>= 22.13.0`** with built-in unflagged `node:sqlite` (`DatabaseSync`).
- **Bash** (`/usr/bin/env bash`) and standard Linux `/proc` filesystem (or `procps` `ps`) for launcher process-ownership verification.
- **Optional:** Local [Ollama](https://ollama.com) listening on `http://127.0.0.1:11434` (override via `GOBLIN_OLLAMA_URL`), zero-key **VOOL Spark** (**VOOL Mind** `vool/mind`), or an explicit OpenRouter API key entered in **Settings -> Model**.
- **Optional (desktop only):** `xdg-open` with `DISPLAY` or `WAYLAND_DISPLAY` for `--open-browser`. Headless/SSH sessions remain silent and never attempt GUI browser launch.

## 2. Unpack, Verify & Run

```bash
tar -xzf vool-goblin-1.1.0-linux-universal.tar.gz
cd vool-goblin-1.1.0-linux

# Verify packaged file integrity & runtime prerequisites
sha256sum -c MANIFEST.sha256
./goblin.sh verify
./goblin.sh prereq

# Start background server on loopback 127.0.0.1:41866
./vool-goblin start
./vool-goblin status

# Run deterministic local self-verification ($0.00 spend, isolated temp profile)
./vool-goblin smoke

# Restart (preserves SQLite chats, memory, recovery vault & settings) and stop cleanly
./vool-goblin restart
./vool-goblin stop
```

## 3. Optional Per-User Install (CLI Symlink + Desktop Entry)

To expose `vool-goblin` in `~/.local/bin` and add a Freedesktop launcher in `${XDG_DATA_HOME:-~/.local/share}/applications` without root privileges:

```bash
./install-user.sh
# Optional direct `vool` terminal & SSH harness symlink (also linked automatically when bin/vool is present):
mkdir -p ~/.local/bin && [ -f ./bin/vool ] && ln -sfn "$(pwd)/bin/vool" ~/.local/bin/vool
# Verify: vool status · vool spark buy --no-open · vool gift VOOL-GIFT-... · git diff | vool -q "review"
# To remove only the symlink and .desktop entry later (preserves all user data):
./install-user.sh --uninstall
```

An optional systemd user unit template is included at `linux/vool-goblin.service.example` (never auto-installed or enabled).

## 4. Storage Modes & XDG Paths

Zero silent migration occurs between modes; inspect resolved paths at any time with `./vool-goblin paths`:

1. **Portable Mode (Default, or explicit `--portable`):**
   - Stores `profile/` and `workspace/` inside the unpacked folder.
   - Explicit `--portable` overrides an inherited `GOBLIN_USE_OS_APPDATA=1`.
2. **XDG Per-User Application Data Mode (`--use-os-appdata` or `GOBLIN_USE_OS_APPDATA=1`):**
   - Stores profile at `${XDG_DATA_HOME:-$HOME/.local/share}/vool-goblin/profile` and workspace base at `.../workspace`.
   - Passing both `--portable` and `--use-os-appdata` fails fast with exit code `2` before creating any directory.
3. **Explicit Overrides (Highest Precedence):**
   - `GOBLIN_PROFILE_DIR` and `GOBLIN_WORKSPACE_BASE` override both defaults.

## 5. Linux Platform Security & Honest Limitations

- **Shell Execution (`host_unconfined` — platform limitation, not equivalent to macOS Seatbelt):** Linux does not ship macOS `sandbox-exec`. When `workspace_sandbox` isolation is unavailable, GOBLIN refuses generic `allow_once` approval (`409 unconfined_approval_required`) and requires a distinct affirmative per-action approval (`allow_unconfined_once` / `Run unconfined`) with explicit `UNCONFINED HOST SCOPE` disclosure. Standing workspace file grants never authorize unconfined shell execution. Set `GOBLIN_UNCONFINED_SHELL_POLICY=block` to hard-block shell commands whenever workspace write isolation is unavailable.
- **API Key Storage:** On Linux, configured API keys are stored via `secret-tool` (`libsecret`) when a desktop keyring is unlocked, or locally in `<profile_dir>/.secrets.json` with POSIX `0600` permissions inside a `0700` profile directory (never transmitted except to the explicitly selected provider).
- **Trusted-Local Stdio MCP:** User-registered local stdio MCP servers run as unconfined user subprocesses with stripped environments (no implicit host API keys) and require explicit discovery, enablement, per-tool authorization, and per-call approval.
- **Zero-Dep Documents & Attachments:** Plain text, code, CSV, JSON, Markdown, HTML, `.pdf`, `.xlsx`, `.docx`, `.odt`, `.rtf`, `.doc`, `.zip`, and `.tar.gz` work natively via pure Node.js stdlib extractors with zero external packages.
