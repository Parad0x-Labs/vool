use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::{DialogExt, FilePath};

const DEFAULT_DESKTOP_PORT: u16 = 41866;

fn generate_csprng_hex_32() -> String {
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    {
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            let _ = f.read_exact(&mut bytes);
        }
    }
    #[cfg(not(unix))]
    {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        for chunk in bytes.chunks_mut(8) {
            let mut h = RandomState::new().build_hasher();
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            h.write_u128(now);
            h.write_u32(std::process::id());
            let v = h.finish().to_le_bytes();
            chunk.copy_from_slice(&v[..chunk.len()]);
        }
    }
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

#[derive(Clone, Debug, Serialize)]
struct DesktopRuntimeInfo {
    ready: bool,
    url: Option<String>,
    port: u16,
    launch_instance_id: String,
    node_bin: String,
    runtime_dir: String,
    pid: Option<u32>,
    startup_ms: Option<u64>,
    error: Option<String>,
}

struct RuntimeState {
    child: Arc<Mutex<Option<Child>>>,
    info: Arc<Mutex<DesktopRuntimeInfo>>,
    stderr_tail: Arc<Mutex<String>>,
}

impl RuntimeState {
    fn shutdown_child(&self) {
        let mut guard = match self.child.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(mut child) = guard.take() {
            // Close stdin pipe first so the bundled Node runtime sees instant EOF and begins graceful shutdown
            drop(child.stdin.take());
            let pid = child.id();
            #[cfg(unix)]
            {
                let _ = Command::new("/bin/kill")
                    .arg("-TERM")
                    .arg(pid.to_string())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let deadline = Instant::now() + Duration::from_millis(1500);
                while Instant::now() < deadline {
                    match child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) => thread::sleep(Duration::from_millis(30)),
                        Err(_) => break,
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn pick_available_loopback_port() -> Result<u16, String> {
    if let Ok(raw) = std::env::var("GOBLIN_PORT") {
        if let Ok(explicit_port) = raw.trim().parse::<u16>() {
            if explicit_port > 0 {
                if let Ok(listener) = TcpListener::bind(("127.0.0.1", explicit_port)) {
                    let p = listener.local_addr().map(|a| a.port()).unwrap_or(explicit_port);
                    drop(listener);
                    return Ok(p);
                }
                return Err(format!("Requested GOBLIN_PORT={} is already in use.", explicit_port));
            }
        }
    }
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", DEFAULT_DESKTOP_PORT)) {
        let p = listener.local_addr().map(|a| a.port()).unwrap_or(DEFAULT_DESKTOP_PORT);
        drop(listener);
        return Ok(p);
    }
    let ephemeral = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to bind local loopback port on 127.0.0.1: {}", e))?;
    let port = ephemeral
        .local_addr()
        .map_err(|e| format!("Failed to inspect ephemeral loopback port: {}", e))?
        .port();
    drop(ephemeral);
    Ok(port)
}

fn resolve_bundled_node_bin() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("Unable to locate current executable: {}", e))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Unable to locate executable parent directory".to_string())?;

    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        candidates.push(exe_dir.join("vool-goblin-node.exe"));
        candidates.push(exe_dir.join("vool-goblin-node-x86_64-pc-windows-msvc.exe"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(exe_dir.join("vool-goblin-node"));
        if cfg!(target_os = "macos") {
            candidates.push(exe_dir.join("vool-goblin-node-aarch64-apple-darwin"));
            candidates.push(exe_dir.join("vool-goblin-node-x86_64-apple-darwin"));
        } else {
            candidates.push(exe_dir.join("vool-goblin-node-aarch64-unknown-linux-gnu"));
            candidates.push(exe_dir.join("vool-goblin-node-x86_64-unknown-linux-gnu"));
        }
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    // Dev fallback (`cargo run` / `tauri dev`) — only probed when no packaged sidecar sits next to exe_dir
    let manifest_bins = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
    if let Ok(entries) = std::fs::read_dir(&manifest_bins) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.starts_with("vool-goblin-node") {
                        return Ok(p);
                    }
                }
            }
        }
    }
    Err(format!(
        "Bundled Node.js runtime sidecar (vool-goblin-node) not found next to {}",
        exe_dir.display()
    ))
}

fn resolve_runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("resources").join("runtime"));
        candidates.push(res_dir.join("runtime"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // Windows / portable side-by-side layout
            candidates.push(exe_dir.join("resources").join("runtime"));
            candidates.push(exe_dir.join("runtime"));
            if let Some(parent_dir) = exe_dir.parent() {
                // macOS Contents/MacOS/../Resources/...
                candidates.push(parent_dir.join("Resources").join("resources").join("runtime"));
                candidates.push(parent_dir.join("Resources").join("runtime"));
                // Linux .deb / AppImage FHS layout: /usr/bin/../lib/VOOL/resources/runtime
                candidates.push(parent_dir.join("lib").join("VOOL").join("resources").join("runtime"));
                candidates.push(parent_dir.join("lib").join("VOOL").join("runtime"));
                candidates.push(parent_dir.join("lib").join("vool").join("resources").join("runtime"));
                candidates.push(parent_dir.join("lib").join("VOOL Goblin").join("resources").join("runtime"));
                candidates.push(parent_dir.join("lib").join("VOOL Goblin").join("runtime"));
                candidates.push(parent_dir.join("lib").join("vool-goblin").join("resources").join("runtime"));
                candidates.push(parent_dir.join("lib").join("vool-goblin-desktop").join("resources").join("runtime"));
            }
        }
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("runtime"));

    for dir in &candidates {
        if dir.join("src").join("server.mjs").is_file() {
            return Ok(dir.clone());
        }
    }
    let searched: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
    Err(format!(
        "Bundled GOBLIN runtime directory (src/server.mjs) not found. Searched: {}",
        searched.join(", ")
    ))
}

fn probe_healthz(port: u16, expected_instance_id: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let req = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    if stream.read_to_string(&mut resp).is_err() {
        return false;
    }
    resp.starts_with("HTTP/1.1 200") && resp.contains(expected_instance_id)
}

fn spawn_and_monitor_runtime(app: &AppHandle, state: &RuntimeState) {
    let started = Instant::now();
    let node_bin = match resolve_bundled_node_bin() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[VOOL Goblin] {}", e);
            if let Ok(mut info) = state.info.lock() {
                info.error = Some(e);
            }
            return;
        }
    };
    let runtime_dir = match resolve_runtime_dir(app) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[VOOL Goblin] {}", e);
            if let Ok(mut info) = state.info.lock() {
                info.error = Some(e);
            }
            return;
        }
    };
    let port = match pick_available_loopback_port() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[VOOL Goblin] {}", e);
            if let Ok(mut info) = state.info.lock() {
                info.error = Some(e);
            }
            return;
        }
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let instance_id = format!("inst_tauri_{}_{}", std::process::id(), now_ms);
    let session_token = std::env::var("GOBLIN_SESSION_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 32)
        .unwrap_or_else(generate_csprng_hex_32);
    let boot_nonce = generate_csprng_hex_32();
    let server_entry = runtime_dir.join("src").join("server.mjs");

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&server_entry)
        .current_dir(&runtime_dir)
        .env("GOBLIN_HOST", "127.0.0.1")
        .env("GOBLIN_PORT", port.to_string())
        .env("GOBLIN_NO_OPEN", "1")
        .env("GOBLIN_DESKTOP_SHELL", "tauri-v2")
        .env("GOBLIN_PARENT_PID", std::process::id().to_string())
        .env("GOBLIN_LAUNCH_INSTANCE_ID", &instance_id)
        .env_remove("GOBLIN_SESSION_TOKEN")
        .env_remove("GOBLIN_BOOT_NONCE")
        .env("GOBLIN_IPC_HANDSHAKE", "stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    // Respect explicit user overrides (`GOBLIN_PROFILE_DIR` / `GOBLIN_DATA_MODE=portable` / `GOBLIN_USE_OS_APPDATA`)
    let has_profile_override = std::env::var("GOBLIN_PROFILE_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_data_mode = std::env::var("GOBLIN_DATA_MODE")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_os_appdata_env = std::env::var("GOBLIN_USE_OS_APPDATA")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if !has_profile_override && !has_data_mode && !has_os_appdata_env {
        cmd.env("GOBLIN_USE_OS_APPDATA", "1");
    }

    for k in [
        "GOBLIN_LAB_CONTINUITY",
        "GOBLIN_LAB_SELF_AWARENESS",
        "GOBLIN_LAB_EVIDENCE_LEDGER",
        "GOBLIN_LAB_APPEARANCE_TOOL",
    ] {
        let val = std::env::var(k)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "1".to_string());
        cmd.env(k, val);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            if let Ok(mut info) = state.info.lock() {
                info.error = Some(format!(
                    "Failed to launch bundled Node.js runtime ({}): {}",
                    node_bin.display(),
                    e
                ));
            }
            return;
        }
    };

    let child_pid = child.id();
    if let Some(ref mut stdin_pipe) = child.stdin {
        let _ = writeln!(
            stdin_pipe,
            "{{\"session_token\":\"{}\",\"boot_nonce\":\"{}\"}}",
            session_token, boot_nonce
        );
        let _ = stdin_pipe.flush();
    }

    // Drain stderr continuously so the child never blocks on a full OS pipe buffer
    if let Some(stderr_pipe) = child.stderr.take() {
        let stderr_tail = Arc::clone(&state.stderr_tail);
        thread::spawn(move || {
            let mut reader = stderr_pipe;
            let mut buf = [0u8; 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = String::from_utf8_lossy(&buf[..n]);
                        if let Ok(mut tail) = stderr_tail.lock() {
                            tail.push_str(&chunk);
                            if tail.len() > 4096 {
                                let keep_from = tail.len().saturating_sub(4096);
                                let trimmed = tail[keep_from..].to_string();
                                *tail = trimmed;
                            }
                        }
                    }
                }
            }
        });
    }

    if let Ok(mut guard) = state.child.lock() {
        *guard = Some(child);
    }
    if let Ok(mut info) = state.info.lock() {
        info.port = port;
        info.launch_instance_id = instance_id.clone();
        info.node_bin = node_bin.display().to_string();
        info.runtime_dir = runtime_dir.display().to_string();
        info.pid = Some(child_pid);
    }

    let app_handle = app.clone();
    let child_arc = Arc::clone(&state.child);
    let info_arc = Arc::clone(&state.info);
    let stderr_arc = Arc::clone(&state.stderr_tail);
    let boot_url = format!("http://127.0.0.1:{}/?boot={}", port, boot_nonce);

    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            // Check if child exited early
            let exited_status = {
                if let Ok(mut guard) = child_arc.lock() {
                    if let Some(ref mut ch) = *guard {
                        ch.try_wait().ok().flatten()
                    } else {
                        return;
                    }
                } else {
                    None
                }
            };
            if let Some(status) = exited_status {
                let tail = stderr_arc.lock().map(|s| s.clone()).unwrap_or_default();
                if let Ok(mut info) = info_arc.lock() {
                    info.error = Some(format!(
                        "Bundled runtime exited early ({}). {}",
                        status,
                        tail.trim()
                    ));
                }
                return;
            }

            if probe_healthz(port, &instance_id) {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                if let Ok(mut info) = info_arc.lock() {
                    info.ready = true;
                    info.url = Some(boot_url.clone());
                    info.startup_ms = Some(elapsed_ms);
                }
                if let Some(win) = app_handle.get_webview_window("main") {
                    if let Ok(parsed) = boot_url.parse() {
                        let _ = win.navigate(parsed);
                    }
                }
                return;
            }
            thread::sleep(Duration::from_millis(40));
        }

        let tail = stderr_arc.lock().map(|s| s.clone()).unwrap_or_default();
        if let Ok(mut info) = info_arc.lock() {
            info.error = Some(format!(
                "Timed out waiting for VOOL Goblin runtime on 127.0.0.1:{}. {}",
                port,
                tail.trim()
            ));
        }
    });
}

#[tauri::command]
fn get_desktop_runtime_info(state: tauri::State<'_, RuntimeState>) -> DesktopRuntimeInfo {
    state
        .info
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|e| e.into_inner().clone())
}

#[tauri::command]
async fn pick_folder(
    app: AppHandle,
    #[allow(unused_variables)] window: tauri::Window,
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Select Folder for VOOL".to_string());
    let start_dir = default_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    let mut builder = app
        .dialog()
        .file()
        .set_title(dialog_title)
        .set_can_create_directories(true);
    #[cfg(any(windows, target_os = "macos"))]
    {
        builder = builder.set_parent(&window);
    }
    if let Some(dir) = start_dir {
        builder = builder.set_directory(dir);
    }

    let (tx, rx) = std::sync::mpsc::channel();
    builder.pick_folder(move |path| {
        let _ = tx.send(path);
    });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| format!("Native folder picker failed: {}", e))?;

    match picked {
        Some(FilePath::Path(path)) => Ok(Some(path.to_string_lossy().into_owned())),
        Some(FilePath::Url(url)) => Ok(url
            .to_file_path()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())),
        None => Ok(None),
    }
}

#[tauri::command]
fn reveal_in_file_manager(target_path: String) -> Result<(), String> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err("Empty path".to_string());
    }
    let p = Path::new(trimmed);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", trimmed));
    }
    let is_dir = p.is_dir();
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/open");
        if !is_dir {
            cmd.arg("-R");
        }
        cmd.arg(p)
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        let dir_target = if is_dir { p } else { p.parent().unwrap_or(p) };
        Command::new("xdg-open")
            .arg(dir_target)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if is_dir {
            cmd.arg(p);
        } else {
            cmd.arg(format!("/select,{}", p.display()));
        }
        cmd.spawn()
            .map_err(|e| format!("Failed to open Explorer: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn set_dock_badge(
    window: tauri::Window,
    count: u32,
    bounce: Option<bool>,
    focus: Option<bool>,
) -> Result<(), String> {
    let badge_opt = if count > 0 { Some(count as i64) } else { None };
    if window.set_badge_count(badge_opt).is_err() {
        #[cfg(target_os = "macos")]
        {
            let label_opt = if count > 0 { Some(count.to_string()) } else { None };
            let _ = window.set_badge_label(label_opt);
        }
    }
    if bounce == Some(true) && count > 0 {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    if focus == Some(true) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

fn build_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_state = RuntimeState {
        child: Arc::new(Mutex::new(None)),
        info: Arc::new(Mutex::new(DesktopRuntimeInfo {
            ready: false,
            url: None,
            port: DEFAULT_DESKTOP_PORT,
            launch_instance_id: String::new(),
            node_bin: String::new(),
            runtime_dir: String::new(),
            pid: None,
            startup_ms: None,
            error: None,
        })),
        stderr_tail: Arc::new(Mutex::new(String::new())),
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(runtime_state)
        .invoke_handler(tauri::generate_handler![
            get_desktop_runtime_info,
            pick_folder,
            reveal_in_file_manager,
            set_dock_badge
        ])
        .setup(|app| {
            let state = app.state::<RuntimeState>();
            spawn_and_monitor_runtime(app.handle(), &state);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { .. } = event {
                    let state = window.app_handle().state::<RuntimeState>();
                    state.shutdown_child();
                    window.app_handle().exit(0);
                }
            }
        })
        .build(build_context())
        .expect("Failed to initialize VOOL Goblin desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<RuntimeState>();
            state.shutdown_child();
        }
    });
}

#[cfg(test)]
mod acl_tests {
    use tauri::ipc::Origin;

    #[test]
    fn loopback_origin_allows_custom_desktop_commands_and_denies_external_origins() {
        let mut ctx = super::build_context();
        let auth = ctx.runtime_authority_mut();

        let allowed_origins = [
            Origin::Local,
            Origin::Remote {
                url: "http://127.0.0.1:41852/".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41852/?chat=chat_test_123".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:59123/".parse().unwrap(),
            },
        ];
        let blocked_origins = [
            Origin::Remote {
                url: "https://evil.example.com/".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://192.168.1.50:41845/".parse().unwrap(),
            },
        ];

        for cmd in [
            "pick_folder",
            "get_desktop_runtime_info",
            "reveal_in_file_manager",
            "set_dock_badge",
        ] {
            for origin in &allowed_origins {
                assert!(
                    auth.resolve_access(cmd, "main", "main", origin).is_some(),
                    "Expected command `{}` to be ALLOWED on origin {:?}",
                    cmd,
                    origin.to_string()
                );
            }
            for origin in &blocked_origins {
                assert!(
                    auth.resolve_access(cmd, "main", "main", origin).is_none(),
                    "Expected command `{}` to be DENIED on origin {:?}",
                    cmd,
                    origin.to_string()
                );
            }
        }
    }
}
