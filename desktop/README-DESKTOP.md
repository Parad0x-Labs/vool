# VOOL 1.0 GOBLIN — Native Desktop Shell (`desktop/`)

Thin **Tauri v2** desktop shell wrapping the unchanged, zero-dependency GOBLIN Node.js runtime (`src/` + `public/`).

## Design Principles

- **Zero runtime npm dependencies in root `package.json`.**
- **Self-contained runtime:** bundles a verified Node.js `>=22.13.0` (`node:sqlite`) sidecar binary (`vool-goblin-node`) and staged `src/` + `public/` runtime inside the native bundle — users need **no terminal commands, no external browser, and no manual Node installation**.
- **Strict loopback-only Tauri IPC:** `capabilities/default.json` restricts remote IPC strictly to `http://127.0.0.1:*` (exposing only `get_desktop_runtime_info`, native `pick_folder`, and `reveal_in_file_manager`).
- **Orphan-proof sidecar lifecycle:** passes a dedicated stdin pipe + `GOBLIN_PARENT_PID` from the Rust host to `vool-goblin-node`; if the desktop window closes or the host terminates abruptly (`SIGTERM`/`SIGKILL`), `vool-goblin-node` shuts down cleanly with zero orphan processes.
- **Preserves storage-mode precedence:** defaults to `GOBLIN_USE_OS_APPDATA=1` when no explicit `GOBLIN_PROFILE_DIR` / `GOBLIN_DATA_MODE` / `GOBLIN_USE_OS_APPDATA` override is present.

## Building

### macOS (Apple Silicon / Intel)

```bash
npm run desktop:stage
cd desktop && npx -y @tauri-apps/cli@2 build --bundles app,dmg
```

Outputs:
- `desktop/src-tauri/target/release/bundle/macos/VOOL Goblin.app`
- `desktop/src-tauri/target/release/bundle/dmg/VOOL Goblin_0.28.0_aarch64.dmg`

### Linux (Ubuntu / Debian `.deb` & `.AppImage`)

System prerequisites (Ubuntu 24.04):
```bash
sudo apt-get install -y build-essential pkg-config libssl-dev \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

Build:
```bash
npm run desktop:stage
cd desktop && npx -y @tauri-apps/cli@2 build --bundles deb
```

### Windows (`x86_64-pc-windows-msvc` — Prepared for Next Cycle / `KAS-049`)

Configuration is pre-wired in `desktop/src-tauri/tauri.conf.json` (`bundle.windows.nsis`, `icon.ico`), `desktop/src-tauri/src/lib.rs` (`CREATE_NO_WINDOW`, `vool-goblin-node.exe`, `explorer`), `src/server.mjs` (`http://ipc.localhost` CSP connect-src), and `desktop/scripts/stage_desktop_runtime.mjs` (`--target-triple x86_64-pc-windows-msvc`).

On Windows (`KAS-049` with MSVC Build Tools, Rust stable, Node `>=22.13.0`, and WebView2 Runtime):
```powershell
node desktop\scripts\stage_desktop_runtime.mjs --target-triple x86_64-pc-windows-msvc
cd desktop
npx -y @tauri-apps/cli@2 build --bundles nsis,msi
```
