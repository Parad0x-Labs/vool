# VOOL Goblin (`1.1.0`) — Native Desktop Shell (`desktop/`)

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
npm run desktop:stage:arm64   # or npm run desktop:stage:x64
cd desktop && npx -y @tauri-apps/cli@2 build --target aarch64-apple-darwin --bundles app,dmg
```

Outputs:
- `desktop/src-tauri/target/<triple>/release/bundle/macos/VOOL.app`
- `VOOL_1.1.0_AppleSilicon_arm64.dmg` / `VOOL_1.1.0_Intel_x64.dmg`

### Windows 10/11 (`x86_64-pc-windows-msvc` — Shipped Live)

Bundles official OpenJS Foundation Authenticode-signed Node.js `v22.24.0` (`OpenSSL 3.5.10`, `X25519MLKEM768` PQ-TLS, `node:sqlite`), `CREATE_NO_WINDOW` orphan-proof sidecar lifecycle, `explorer.exe /select,` file reveal, and branded NSIS installer packaging (`nsis/installer-sidebar.bmp`, `nsis/installer-header.bmp`, `nsis/hooks.nsh` registering `$INSTDIR\resources\runtime\bin` into User `Path` for `vool` CLI):

```powershell
node desktop\scripts\stage_desktop_runtime.mjs --target-triple x86_64-pc-windows-msvc
cd desktop
npx -y @tauri-apps/cli@2 build --target x86_64-pc-windows-msvc --bundles nsis
```

Outputs:
- `VOOL_1.1.0_x64-setup.exe` (native Tauri v2 NSIS installer)
- `vool-goblin-1.1.0-windows-x64.zip` (portable desktop + CLI archive)

### Linux (Ubuntu / Debian `.deb` & Universal Portable)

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
