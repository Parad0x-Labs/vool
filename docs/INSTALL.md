# VOOL Install

This is the canonical install and quickstart doc.

The quickest route is the app download from the
[v0.8.1-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.1-beta):
`VOOL-0.8.1-beta-macos-arm64.dmg` for Apple Silicon Macs, `VOOL-0.8.1-beta-macos-x86_64.dmg` for
Intel Macs (both macOS 14 or newer), and the Linux x86_64 tarball described
[below](#linux-x86_64-tarball). The macOS first-open steps are in
[Install](getting-started/install.md#first-open-on-a-mac). The rest of this page covers
source installs and the Linux tarball in detail.

macOS / Linux source installs are pinned to `v0.8.1-beta`. Development on `main` is an explicit opt-in with `--ref main` and a matching script URL.

## Fast Path

macOS / Linux:

```bash
curl -fsSLo bootstrap_vool.sh https://raw.githubusercontent.com/Parad0x-Labs/vool/v0.8.1-beta/installer/bootstrap_vool.sh
bash bootstrap_vool.sh --ref v0.8.1-beta
```

To pin another release, change the tag in both the script URL and `--ref`. `--ref` takes a branch name or a release tag (`v0.8.1-beta`), not a commit hash:

```bash
tmp="$(mktemp)" && curl -fsSLo "$tmp" https://raw.githubusercontent.com/Parad0x-Labs/vool/v0.8.1-beta/installer/bootstrap_vool.sh && bash "$tmp" --ref v0.8.1-beta --install-profile ollama-max && rm -f "$tmp"
```

On Windows the same pin is `-Ref v0.8.1-beta`.

Windows PowerShell:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/Parad0x-Labs/vool/main/installer/bootstrap_vool.ps1 -OutFile bootstrap_vool.ps1; powershell -ExecutionPolicy Bypass -File .\bootstrap_vool.ps1
```

Local Windows checkout with guided installer:

```powershell
powershell -ExecutionPolicy Bypass -File .\Install_And_Run_VOOL.ps1
```

Build a checksumed Windows zip package from a checkout:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\build_windows_package.ps1 -PackageVersion local-test
```

To Authenticode-sign the PowerShell entrypoints during packaging, provide a real certificate thumbprint:

```powershell
powershell -ExecutionPolicy Bypass -File .\installer\build_windows_package.ps1 -SigningCertificateThumbprint "<thumbprint>"
```

Probe the machine and provider reality before or after install:

```bash
bash Probe_VOOL_Stack.sh
```

```powershell
.\Probe_VOOL_Stack.bat
```

Force a supported install profile instead of taking the auto recommendation:

```bash
bash bootstrap_vool.sh --ref v0.8.1-beta --install-profile local-only

bash bootstrap_vool.sh --ref v0.8.1-beta --install-profile local-max
```

```powershell
powershell -ExecutionPolicy Bypass -File .\bootstrap_vool.ps1 -InstallProfile local-max
```

Safe one-line profile shortcuts for macOS / Linux:

```bash
tmp="$(mktemp)" && curl -fsSLo "$tmp" https://raw.githubusercontent.com/Parad0x-Labs/vool/v0.8.1-beta/installer/bootstrap_vool.sh && bash "$tmp" --ref v0.8.1-beta --install-profile ollama-only && rm -f "$tmp"
```

```bash
tmp="$(mktemp)" && curl -fsSLo "$tmp" https://raw.githubusercontent.com/Parad0x-Labs/vool/v0.8.1-beta/installer/bootstrap_vool.sh && bash "$tmp" --ref v0.8.1-beta --install-profile ollama-max && rm -f "$tmp"
```

After install, inspect or switch profiles without editing env vars:

```bash
cd ~/vool-local && .venv/bin/python -m apps.vool_cli install-profile
cd ~/vool-local && .venv/bin/python -m apps.vool_cli install-profile --set ollama-only
cd ~/vool-local && .venv/bin/python -m apps.vool_cli install-profile --set ollama-max
```

Recommended profile guidance:

1. `local-only` / `ollama-only` for smaller machines or anyone who wants a strict no-remote default.
2. `local-max` / `ollama-max` for stronger local boxes, roughly 24 GiB+ unified memory or 20+ GiB VRAM / 48 GiB RAM class hardware, and the installer now pulls the local helper model too.

The probe reports:

1. machine hardware summary
2. installed Ollama models
3. whether the machine can reasonably run one local model or a primary/helper local pair
4. whether the stronger optional local verifier lane is supported on the current hardware
5. which install profile those local stacks map to in the shipped runtime

Manual local shortcut:

```bash
git clone --branch v0.8.1-beta --depth 1 https://github.com/Parad0x-Labs/vool.git
cd vool
bash Install_And_Run_VOOL.sh
```

Removing that source install: `bash installer/uninstall_vool_local.sh` from the
checkout stops a running VOOL first — only processes proven to belong to that
install — and removes nothing if it cannot stop it. It keeps your chats and
settings in `~/.vool_runtime` and says so when it finishes; a fresh install
finds them there again. Run it again with `--remove-data` to delete them too; it
asks once, and `--yes` skips the question for scripts. Ollama's own models
folder is never deleted.


## Linux x86_64 tarball

Download `vool-0.8.1-beta-linux-x86_64.tar.gz` and its `.sha256` sidecar from the
[v0.8.1-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.1-beta),
check it, and run the bundled installer:

```bash
curl -fLO https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/vool-0.8.1-beta-linux-x86_64.tar.gz
curl -fLO https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/vool-0.8.1-beta-linux-x86_64.tar.gz.sha256
sha256sum -c vool-0.8.1-beta-linux-x86_64.tar.gz.sha256
tar -xzf vool-0.8.1-beta-linux-x86_64.tar.gz
bash vool-0.8.1-beta-linux-x86_64/install.sh
~/.local/bin/vool
# Server only: ~/.local/bin/vool --headless
# Remove package: bash ~/.local/share/vool/current/uninstall.sh
# Also delete saved chats and settings: bash ~/.local/share/vool/current/uninstall.sh --remove-data
```

No sudo or system Python is required. The payload lives in `~/.local/share/vool`,
the command in `~/.local/bin/vool`, and the application menu entry in
`~/.local/share/applications/vool.desktop`. Add `~/.local/bin` to PATH if needed.
The desktop opens the local chat in your browser; closing the browser does not
stop the runtime. Headless mode ends with Ctrl-C. Uninstall stops a running
VOOL first and removes nothing if it cannot stop it. It keeps your chats, settings
and memory in `~/.vool_runtime` and says so when it finishes; a fresh install
finds them there again. To delete them too, delete that folder, or uninstall with
`--remove-data` and answer its one question (`--yes` skips it for scripts).
Uninstall never deletes anything outside VOOL's own folders.
The runtime and lean dependencies are included; Ollama/models and optional
training/native GTK capabilities are separate. Supported package test targets:
Ubuntu 22.04 and 24.04 on x86_64. The same app also comes as a `.deb` for apt; see
[Install](getting-started/install.md).

### Commands in chat on Linux

VOOL runs every command you ask for in chat inside a safety box, so a command can only
touch your workspace. On Linux that box is built by bubblewrap. Everything else in VOOL
works without it; without it, VOOL says that it can't run commands yet.

```bash
sudo apt install bubblewrap
```

Ubuntu 24.04 and newer also stop bubblewrap from starting until it is allowed to create
its own user namespace. This one-time AppArmor profile allows that for bubblewrap only
(the rest of the system keeps the restriction):

```bash
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```
### Local model first steps (Linux)

The Linux package does not include a local model server. VOOL uses
[Ollama](https://ollama.com) for local models. If Ollama is not on the computer yet,
install it from [ollama.com](https://ollama.com) and start it. VOOL then picks a local
model that fits the machine by itself — a qwen3 model, for example `qwen3:4b` on a
smaller computer without a graphics card. If that model is not downloaded yet,
`ollama pull qwen3:4b` (or the model VOOL names) fetches it. Before the model can
answer, VOOL checks it once on your computer: press **Use this model** under **Settings → Models &
Providers → This Mac** (or **This computer**). On a computer without a graphics card the check can
take several minutes.
[Run a local model](guides/local-models.md) has the details.

From 0.7.5 on, the tarball install updates inside VOOL. With "Go online on its own" on
(Settings > Privacy & Permissions), VOOL checks for a new version when it starts and once a
day, and shows a notice. Press Update. The new version is installed next to
the running one in `~/.local/share/vool/versions/`, and `current` switches to it in one step.
If the new version does not start properly, VOOL switches back to the previous one by
itself. A manual Roll back button is not offered for the tarball install yet.

## What The Source Installer Does

1. creates a Python environment and installs dependencies
2. probes hardware and selects an Ollama model tier
3. installs Ollama if it is missing
4. pulls the selected local model
5. starts the VOOL API server on `127.0.0.1:11435`
6. installs the `Probe_VOOL_Stack` command into the install root so the machine can be re-checked later without guesswork
7. on macOS, hands off the final launch to `Start_VOOL.command` so the running services are owned by Terminal.app instead of the short-lived installer shell

The OpenClaw integration is retired: the installer no longer registers an agent in, writes config for, or installs third-party OpenClaw software. An existing OpenClaw installation on the machine is left untouched.

If you want the shortest user path, this is it.

If you already have a verified archive digest, pass it to the bootstrap script with `--sha256` on macOS/Linux or `-ArchiveSha256` on Windows so the download is checked before extraction.

## First URLs

- VOOL API health: `http://127.0.0.1:11435/healthz`
- VOOL trace rail: `http://127.0.0.1:11435/trace`
- Special web addresses page: `http://127.0.0.1:11435/web0`

## Manual Developer Setup

VOOL needs Python 3.11 or newer. On Ubuntu 22.04, whose own Python is 3.10, install
`python3.11` and `python3.11-venv` and create the environment with `python3.11 -m venv .venv`.

```bash
git clone https://github.com/Parad0x-Labs/vool.git
cd vool
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev,runtime]"
```

Start the local API:

```bash
python -m apps.vool_api_server
```

Optional local surfaces:

```bash
python -m apps.vool_agent --input "<message>"
python -m apps.meet_and_greet_server
python -m apps.brain_hive_watch_server
```

## MLX Inference Lane (Apple Silicon)

Optional high-throughput local inference via MLX. Requires Apple Silicon (M1 or later).

Set the following env vars before starting the VOOL server, or add them to your shell profile / `~/.vool_local/config/provider-env.sh`:

```bash
# MLX inference lane (optional — Apple Silicon)
MLX_BASE_URL=http://127.0.0.1:8096/v1
VOOL_MLX_MODEL=mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit
VOOL_MLX_CONTEXT_WINDOW=32768
```

Start the MLX server separately (requires `mlx-lm`):

```bash
mlx_lm.server --model mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit --port 8096
```

VOOL will detect `MLX_BASE_URL` at boot and route eligible requests through the MLX lane automatically.

## Optional Public Hive Write Auth (research only)

Public Hive is retained experimental research and is not part of any release. This
section applies only to research deployments that run their own watch server. Public Hive
reads can exist without write auth, but signed write hydration is a separate step.

If your runtime reports that Public Hive writes are not hydrated yet, run:

```bash
python -m ops.ensure_public_hive_auth --watch-host <your-watch-host> --remote-config-path /etc/vool-hive-mind/watch-config.json
```

What this does:

1. reads the watcher config over SSH with your existing VOOL key
2. hydrates the local runtime `agent-bootstrap.json` with the real auth token and seed URLs
3. keeps the write step explicit instead of making runtime boot reach out on its own

Related env vars if you want to wire this once and keep the command shorter:

- `VOOL_PUBLIC_HIVE_WATCH_HOST`
- `VOOL_PUBLIC_HIVE_REMOTE_CONFIG`
- `VOOL_PUBLIC_HIVE_SSH_KEY_PATH`

## Launchers

After install, the expected local VOOL API port is `11435`.

The convenience launchers (on macOS every `*.sh` launcher also gets a double-clickable `*.command` twin, and the installer drops branded **VOOL** (opens the chat page) and **Stop VOOL** app icons on the Desktop):

- Chat with VOOL (the primary surface, VOOL's own chat page at `/chat`) — macOS / Linux: `Open_Chat.sh` · Windows: `Open_Chat.bat`
- Start the VOOL API — macOS / Linux: `Start_VOOL.sh` · Windows: `Start_VOOL.bat`
- Open the special web addresses page — macOS / Linux: `Open_Web0.sh` · Windows: `Open_Web0.bat`
- Terminal chat — macOS / Linux: `Talk_To_VOOL.sh` · Windows: `Talk_To_VOOL.bat`
- Stop every VOOL process + disable auto-restart — macOS / Linux: `Stop_VOOL.sh` · Windows: `Stop_VOOL.bat`
- Machine/provider probe — macOS / Linux: `Probe_VOOL_Stack.sh` · Windows: `Probe_VOOL_Stack.bat`

The retired `OpenClaw_VOOL` launchers remain as side-effect-free stubs: they print where native startup lives, point OpenClaw-specific skills at the separate [openclaw-skills repository](https://github.com/Parad0x-Labs/openclaw-skills), and exit nonzero without starting or configuring OpenClaw. If you deliberately run VOOL from a custom runtime home, set `VOOL_HOME` before opening the launcher so the runtime points at the home you actually want.

## Stopping VOOL

VOOL installs a keep-alive supervisor (a launchd `KeepAlive` agent on macOS, a logon task on Windows), so closing a window does not stop it. To hard-stop every VOOL process — API, agent workers, any leftover gateway — and disable auto-restart:

- macOS / Linux: run `bash Stop_VOOL.sh`, double-click `Stop_VOOL.command`, or click the red **Stop VOOL** icon on the Desktop. Equivalent one-liner: `.venv/bin/python -m installer.vool_stop --project-root "$(pwd)"`.
- Windows: run `Stop_VOOL.bat` or double-click the red **Stop VOOL** shortcut.

On macOS the Stop control boots out the launchd keep-alive agent and frees port `11435` (API); relaunching from the Desktop icon or `Start_VOOL` starts it again. Ollama, the shared local model server on `11434`, is left running on purpose.

## Web Access (opt-in)

VOOL is local-first. Live web lookup (`web.search`, `web.fetch`, `web.research`, browser render) is opt-in and OFF by default: a fresh runtime does not search or browse for answers unless you deliberately turn it on. That includes live facts such as weather or market prices: they are fetched from public web services only while Web lookups is on. Local Only mode and the local-only install profile block those too.

**Local-only profile:** the local-only profile (`VOOL_INSTALL_PROFILE=local-only`) is a hard "nothing leaves the box" guarantee. It keeps live web lookup OFF and that guarantee **overrides** the opt-in — `VOOL_ENABLE_WEB=1` will not turn web on while local-only is active. To use live web lookup, run a **non-local-only profile** (and/or set `VOOL_ENABLE_WEB=1` when not local-only).

On a non-local-only profile, enable web for a session with either environment variable:

```bash
VOOL_ENABLE_WEB=1 .venv/bin/python -m apps.vool_cli web "latest qwen release notes"
# VOOL_ALLOW_WEB=1 is accepted as an alias
```

To make it persistent, export the flag in your shell profile or set `system.allow_web_fallback: true` in `config/default_policy.yaml`.

Drive web directly from the CLI or chat once it is enabled:

```bash
.venv/bin/python -m apps.vool_cli web "telegram bot api docs"     # search
.venv/bin/python -m apps.vool_cli web --fetch https://example.com  # fetch one URL
.venv/bin/python -m apps.vool_cli web --browse https://example.com # render JS-heavy page
```

In chat, use `/web <query>`. While web is off, both surfaces print a clear note pointing you to `VOOL_ENABLE_WEB=1`, and `GET /api/runtime/capabilities` reports `web.live_lookup` and `browser_render` as unsupported with that same enable hint.

## Remote dial (opt-in)

A `null://` request normally runs LOCALLY. Remote dial lets a request instead reach the named `.null` agent's on-chain x402 endpoint, hand it the task, and return that agent's result — falling back to the local run on any miss. It is opt-in and OFF by default; network egress AND spend are both separately gated.

Enable remote dial for a session:

```bash
VOOL_ENABLE_NULL_DIAL=1 .venv/bin/python -m apps.vool_cli dial web0.null "summarize this page"
# VOOL_ALLOW_NULL_DIAL=1 is accepted as an alias
```

To make it persistent, export the flag or set `system.allow_null_dial: true` in `config/default_policy.yaml`.

The dial never pays. If the endpoint answers with HTTP 402 (payment required), you get a no-spend preview of what it is asking for; the old `--allow-spend` pay step is retired and refuses. Payments go only through VOOL's wallet, as a proposal you approve.

In chat, use `/dial <name>.null "<task>"`. While dial is off, the CLI prints how to enable it and makes zero network calls. The SSRF guard rejects any endpoint that resolves to a private, loopback, link-local, or otherwise internal address.

## Common Notes

- VOOL is beta. Read [STATUS.md](STATUS.md) before assuming a surface is production-ready.
- `main` is the current beta trunk; do not keep reading the repo as if the real runtime lives on an unmerged side branch.
- The supported lane is the local-first runtime. Hive, mesh and peer networking are retained experimental research and are off in releases.
- The strongest default install lane is still accurate auto selection from current hardware and configured providers.
- Safe machine reads are intentionally narrow: Desktop, Downloads, and Documents are supported; arbitrary filesystem reads outside the active workspace are not.

## Local Model By Hardware

With Ollama, VOOL picks the largest local Qwen model the machine can run (`core/hardware_tier.py`):

| Model | GPU memory | or system memory | Apple Silicon memory |
|---|---|---|---|
| `qwen2.5:72b` | 48 GB | 80 GB | 96 GB |
| `qwen2.5:32b` | 20 GB | 48 GB | 64 GB |
| `qwen2.5:14b` | 10 GB | 24 GB | 36 GB |
| `qwen2.5:7b` | 4 GB | 12 GB | 12 GB |
| `qwen2.5:3b` | 2 GB | 6 GB | 6 GB |
| `qwen2.5:0.5b` | less | less | less |

To use a different Ollama model, set `VOOL_OLLAMA_MODEL` (for example `VOOL_OLLAMA_MODEL=mistral:7b`) before starting VOOL.

## Troubleshooting

- If install succeeded but the local API is missing, verify `http://127.0.0.1:11435/healthz`.
- If you need the broader maturity picture, read [STATUS.md](STATUS.md).
