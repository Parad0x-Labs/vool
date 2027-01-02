use serde::{Deserialize, Serialize};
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

#[cfg(target_os = "windows")]
mod win_os {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    #[repr(C)] #[derive(Default)]
    struct IoCounters { r_op: u64, w_op: u64, o_op: u64, r_b: u64, w_b: u64, o_b: u64 }
    #[repr(C)] #[derive(Default)]
    struct JobBasicLimitInfo { proc_t: i64, job_t: i64, limit_flags: u32, min_ws: usize, max_ws: usize, act_lim: u32, aff: usize, prio: u32, sched: u32 }
    #[repr(C)] #[derive(Default)]
    struct JobExtendedLimitInfo { basic: JobBasicLimitInfo, io: IoCounters, proc_mem: usize, job_mem: usize, peak_proc: usize, peak_job: usize }

    #[link(name = "advapi32")]
    extern "system" { fn SystemFunction036(buf: *mut c_void, len: u32) -> u8; }
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attrs: *const c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(job: *mut c_void, cls: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, proc_h: *mut c_void) -> i32;
        fn CloseHandle(h: *mut c_void) -> i32;
    }

    pub fn fill_os_random(buf: &mut [u8]) -> bool {
        unsafe { SystemFunction036(buf.as_mut_ptr() as *mut c_void, buf.len() as u32) != 0 }
    }

    pub struct KillOnCloseJob(*mut c_void);
    unsafe impl Send for KillOnCloseJob {}
    unsafe impl Sync for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn create_and_assign(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() { return None; }
                let mut info = JobExtendedLimitInfo::default();
                info.basic.limit_flags = 0x0000_2000 | 0x0000_0800; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
                let ok = SetInformationJobObject(job, 9, &info as *const _ as *const c_void, std::mem::size_of::<JobExtendedLimitInfo>() as u32);
                if ok == 0 || AssignProcessToJobObject(job, child.as_raw_handle() as *mut c_void) == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { let _ = CloseHandle(self.0); }
                self.0 = std::ptr::null_mut();
            }
        }
    }
}

fn generate_csprng_hex_32() -> String {
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    {
        let mut f = std::fs::File::open("/dev/urandom").expect("Failed to open /dev/urandom");
        f.read_exact(&mut bytes)
            .expect("Failed to read 32 CSPRNG bytes from /dev/urandom");
    }
    #[cfg(target_os = "windows")]
    {
        assert!(
            win_os::fill_os_random(&mut bytes),
            "Windows OS CSPRNG (RtlGenRandom) failed"
        );
    }
    #[cfg(not(any(unix, target_os = "windows")))]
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
    #[cfg(target_os = "windows")]
    job: Arc<Mutex<Option<win_os::KillOnCloseJob>>>,
    pending_win_installer: Arc<Mutex<Option<PathBuf>>>,
    info: Arc<Mutex<DesktopRuntimeInfo>>,
    stderr_tail: Arc<Mutex<String>>,
}

fn validate_pending_win_installer_path(raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('"') || trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err("Invalid installer path".to_string());
    }
    let p = PathBuf::from(trimmed);
    if !p.is_absolute() || !p.is_file() {
        return Err("Installer binary does not exist".to_string());
    }
    let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let low = fname.to_ascii_lowercase();
    if !low.starts_with("vool_") || !low.ends_with("-setup.exe") || fname.contains("..") {
        return Err("Installer filename must match VOOL_*_setup.exe".to_string());
    }
    let parent_name = p
        .parent()
        .and_then(|d| d.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !parent_name.eq_ignore_ascii_case("updates") {
        return Err("Installer must reside in profile updates directory".to_string());
    }
    let receipt = p.with_file_name(format!("{}.verified.json", fname));
    if !receipt.is_file() {
        return Err("Verified installer receipt (.verified.json) is missing".to_string());
    }
    Ok(p)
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
            #[cfg(unix)]
            {
                let pid = child.id();
                let _ = Command::new("/bin/kill")
                    .arg("-TERM")
                    .arg(pid.to_string())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            let deadline = Instant::now() + Duration::from_millis(3000);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => thread::sleep(Duration::from_millis(30)),
                    Err(_) => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(mut jg) = self.job.lock() {
                drop(jg.take());
            }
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

fn normalize_windows_verbatim_path(p: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = p.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            if !stripped.starts_with("UNC\\") && !stripped.starts_with("unc\\") {
                return PathBuf::from(stripped);
            }
        }
    }
    p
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
            return Ok(normalize_windows_verbatim_path(candidate.clone()));
        }
    }

    // Dev fallback (`cargo run` / `tauri dev`) — omitted from release binaries to prevent build-host path leakage
    #[cfg(debug_assertions)]
    {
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
    }
    Err(format!(
        "Bundled Node.js runtime sidecar (vool-goblin-node) not found next to {}",
        exe_dir.display()
    ))
}

#[derive(Deserialize)]
struct RuntimeOverlayMeta {
    schema: String,
    version: String,
    min_binary_version: String,
}

fn parse_semver_triple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches('v').trim_start_matches('V');
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next()?.parse().ok()?;
    let patch: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn resolve_default_profile_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("GOBLIN_PROFILE_DIR") {
        let t = explicit.trim();
        if !t.is_empty() {
            return Some(PathBuf::from(t));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(lad) = std::env::var("LOCALAPPDATA") {
            if !lad.trim().is_empty() {
                return Some(PathBuf::from(lad).join("VOOL-Goblin").join("profile"));
            }
        }
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return Some(
                    PathBuf::from(home)
                        .join("Library")
                        .join("Application Support")
                        .join("VOOL-Goblin")
                        .join("profile"),
                );
            }
        }
        return None;
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return Some(PathBuf::from(xdg).join("vool-goblin").join("profile"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return Some(
                    PathBuf::from(home)
                        .join(".local")
                        .join("share")
                        .join("vool-goblin")
                        .join("profile"),
                );
            }
        }
        None
    }
}

fn resolve_verified_runtime_overlay_dir(bin_ver_str: &str) -> Option<PathBuf> {
    if std::env::var("GOBLIN_DISABLE_RUNTIME_OVERLAY").ok().as_deref() == Some("1") {
        return None;
    }
    let bin_ver = parse_semver_triple(bin_ver_str)?;
    let profile_dir = resolve_default_profile_dir()?;
    let overlay_dir = profile_dir.join("runtime_overlay");
    let sym = std::fs::symlink_metadata(&overlay_dir).ok()?;
    if sym.file_type().is_symlink() || !sym.is_dir() {
        return None;
    }
    let meta_path = overlay_dir.join("overlay.verified.json");
    let meta_raw = std::fs::read_to_string(&meta_path).ok()?;
    let meta: RuntimeOverlayMeta = serde_json::from_str(&meta_raw).ok()?;
    if meta.schema != "vool.runtime_overlay.v1" {
        return None;
    }
    let overlay_ver = parse_semver_triple(&meta.version)?;
    let min_bin_ver = parse_semver_triple(&meta.min_binary_version)?;
    // If native binary was upgraded >= overlay version (or is incompatible), auto-prune stale overlay
    if overlay_ver <= bin_ver || bin_ver < min_bin_ver {
        let _ = std::fs::remove_dir_all(&overlay_dir);
        return None;
    }
    let entry_meta = std::fs::symlink_metadata(overlay_dir.join("src").join("server.mjs")).ok()?;
    if entry_meta.file_type().is_symlink() || !entry_meta.is_file() {
        return None;
    }
    Some(normalize_windows_verbatim_path(overlay_dir))
}

fn resolve_bundled_runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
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
    #[cfg(debug_assertions)]
    {
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("runtime"));
    }

    for dir in &candidates {
        if dir.join("src").join("server.mjs").is_file() {
            return Ok(normalize_windows_verbatim_path(dir.clone()));
        }
    }
    let searched: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
    Err(format!(
        "Bundled GOBLIN runtime directory (src/server.mjs) not found. Searched: {}",
        searched.join(", ")
    ))
}

fn resolve_runtime_dir(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    if let Some(overlay) = resolve_verified_runtime_overlay_dir(env!("CARGO_PKG_VERSION")) {
        return Ok((overlay, true));
    }
    let bundled = resolve_bundled_runtime_dir(app)?;
    Ok((bundled, false))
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
        Err(e) => { eprintln!("[VOOL Goblin] {}", e); if let Ok(mut info) = state.info.lock() { info.error = Some(e); } return; }
    };
    let (runtime_dir, using_overlay) = match resolve_runtime_dir(app) {
        Ok(pair) => pair,
        Err(e) => { eprintln!("[VOOL Goblin] {}", e); if let Ok(mut info) = state.info.lock() { info.error = Some(e); } return; }
    };
    let port = match pick_available_loopback_port() {
        Ok(p) => p,
        Err(e) => { eprintln!("[VOOL Goblin] {}", e); if let Ok(mut info) = state.info.lock() { info.error = Some(e); } return; }
    };

    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let instance_id = format!("inst_tauri_{}_{}", std::process::id(), now_ms);
    let session_token = std::env::var("GOBLIN_SESSION_TOKEN").ok().map(|s| s.trim().to_string()).filter(|s| s.len() >= 32).unwrap_or_else(generate_csprng_hex_32);
    let boot_nonce = generate_csprng_hex_32();
    let server_entry = runtime_dir.join("src").join("server.mjs");

    let mut cmd = Command::new(&node_bin);
    cmd.arg("--no-warnings")
        .arg(&server_entry)
        .current_dir(&runtime_dir)
        .env("GOBLIN_HOST", "127.0.0.1")
        .env("GOBLIN_PORT", port.to_string())
        .env("GOBLIN_NO_OPEN", "1")
        .env("GOBLIN_DESKTOP_SHELL", "tauri-v2")
        .env("GOBLIN_DESKTOP_BINARY_VERSION", env!("CARGO_PKG_VERSION"))
        .env("GOBLIN_RUNTIME_OVERLAY_ACTIVE", if using_overlay { "1" } else { "0" })
        .env("GOBLIN_PARENT_PID", std::process::id().to_string())
        .env("GOBLIN_LAUNCH_INSTANCE_ID", &instance_id)
        .env_remove("GOBLIN_SESSION_TOKEN")
        .env_remove("GOBLIN_BOOT_NONCE")
        .env("GOBLIN_IPC_HANDSHAKE", "stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let non_empty_env = |k: &str| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false);
    if !non_empty_env("GOBLIN_PROFILE_DIR") && !non_empty_env("GOBLIN_DATA_MODE") && !non_empty_env("GOBLIN_USE_OS_APPDATA") {
        cmd.env("GOBLIN_USE_OS_APPDATA", "1");
    }
    for k in ["GOBLIN_LAB_CONTINUITY", "GOBLIN_LAB_SELF_AWARENESS", "GOBLIN_LAB_EVIDENCE_LEDGER", "GOBLIN_LAB_APPEARANCE_TOOL"] {
        let val = std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).unwrap_or_else(|| "1".to_string());
        cmd.env(k, val);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            if let Ok(mut info) = state.info.lock() { info.error = Some(format!("Failed to launch bundled Node.js runtime ({}): {}", node_bin.display(), e)); }
            return;
        }
    };
    let child_pid = child.id();
    if let Some(ref mut stdin_pipe) = child.stdin {
        let _ = writeln!(stdin_pipe, "{{\"session_token\":\"{}\",\"boot_nonce\":\"{}\"}}", session_token, boot_nonce);
        let _ = stdin_pipe.flush();
    }
    if let Some(stderr_pipe) = child.stderr.take() {
        let stderr_tail = Arc::clone(&state.stderr_tail);
        let pending_upd = Arc::clone(&state.pending_win_installer);
        let expected_marker = format!("[VOOL_WIN_APPLY_UPDATE:{}]", instance_id);
        let restart_marker = format!("[VOOL_RESTART_RUNTIME:{}]", instance_id);
        let app_for_stderr = app.clone();
        thread::spawn(move || {
            let mut reader = stderr_pipe;
            let mut buf = [0u8; 1024];
            let mut line_buf = String::new();
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 { break; }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                if let Ok(mut tail) = stderr_tail.lock() {
                    tail.push_str(&chunk);
                    if tail.len() > 4096 { let keep = tail.len().saturating_sub(4096); *tail = tail[keep..].to_string(); }
                }
                line_buf.push_str(&chunk);
                while let Some(nl) = line_buf.find('\n') {
                    let line = line_buf[..nl].trim().to_string();
                    line_buf.drain(..=nl);
                    if line == restart_marker {
                        let st = app_for_stderr.state::<RuntimeState>();
                        st.shutdown_child();
                        spawn_and_monitor_runtime(&app_for_stderr, &st);
                        return;
                    }
                    if let Some(raw_exe) = line.strip_prefix(&expected_marker) {
                        if let Ok(valid_exe) = validate_pending_win_installer_path(raw_exe) {
                            if let Ok(mut g) = pending_upd.lock() {
                                *g = Some(valid_exe);
                            }
                            app_for_stderr.exit(0);
                            return;
                        }
                    }
                }
                if line_buf.len() > 4096 {
                    line_buf.clear();
                }
            }
        });
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(mut jg) = state.job.lock() {
            *jg = win_os::KillOnCloseJob::create_and_assign(&child);
        }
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
    let overlay_dir_for_fallback = if using_overlay { Some(runtime_dir.clone()) } else { None };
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
                if let Some(ref bad_overlay) = overlay_dir_for_fallback {
                    let _ = std::fs::remove_dir_all(bad_overlay);
                    let st = app_handle.state::<RuntimeState>();
                    st.shutdown_child();
                    spawn_and_monitor_runtime(&app_handle, &st);
                    return;
                }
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
                    info.url = Some(format!("http://127.0.0.1:{}/", port));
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

        if let Some(ref bad_overlay) = overlay_dir_for_fallback {
            let _ = std::fs::remove_dir_all(bad_overlay);
            let st = app_handle.state::<RuntimeState>();
            st.shutdown_child();
            spawn_and_monitor_runtime(&app_handle, &st);
            return;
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
async fn pick_folder(app: AppHandle, #[allow(unused_variables)] window: tauri::Window, title: Option<String>, default_path: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = title.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "Select Folder for VOOL".to_string());
    let start_dir = default_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).map(PathBuf::from).filter(|p| p.is_dir());
    let mut builder = app.dialog().file().set_title(dialog_title).set_can_create_directories(true);
    #[cfg(any(windows, target_os = "macos"))]
    { builder = builder.set_parent(&window); }
    if let Some(dir) = start_dir { builder = builder.set_directory(dir); }
    let (tx, rx) = std::sync::mpsc::channel();
    builder.pick_folder(move |path| { let _ = tx.send(path); });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.map_err(|e| format!("Native folder picker failed: {}", e))?;
    match picked {
        Some(FilePath::Path(path)) => Ok(Some(path.to_string_lossy().into_owned())),
        Some(FilePath::Url(url)) => Ok(url.to_file_path().ok().map(|p| p.to_string_lossy().into_owned())),
        None => Ok(None),
    }
}

fn is_subpath_ci(base: &Path, target: &Path) -> bool {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let b: Vec<String> = base.components().map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase()).collect();
        let t: Vec<String> = target.components().map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase()).collect();
        return t.len() >= b.len() && t[..b.len()] == b[..];
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        target.starts_with(base)
    }
}

fn validate_reveal_target_path(raw_input: &str) -> Result<PathBuf, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("Empty path".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("Control characters in path are blocked".to_string());
    }
    if trimmed.starts_with(r"\\")
        || trimmed.starts_with("//")
        || trimmed.to_ascii_lowercase().starts_with(r"\\?\unc\")
    {
        return Err("UNC network paths are blocked".to_string());
    }
    let p = Path::new(trimmed);
    if !p.exists() {
        return Err("Target path does not exist".to_string());
    }
    let canonical = normalize_windows_verbatim_path(
        p.canonicalize()
            .map_err(|_| "Unable to resolve canonical target path".to_string())?,
    );
    let disp = canonical.to_string_lossy();
    if disp.starts_with(r"\\") || disp.starts_with("//") {
        return Err("UNC network paths are blocked".to_string());
    }

    // Block sensitive OS and credential directories
    #[cfg(not(target_os = "windows"))]
    {
        for sys_dir in ["/System", "/etc", "/private/etc", "/var/db", "/private/var/db", "/proc", "/sys", "/dev", "/Library/Keychains"] {
            if is_subpath_ci(Path::new(sys_dir), &canonical) {
                return Err("Revealing protected system path is blocked".to_string());
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        for sys_dir in [
            std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string()),
            r"C:\Program Files".to_string(),
            r"C:\Program Files (x86)".to_string(),
            r"C:\ProgramData".to_string(),
        ] {
            if is_subpath_ci(Path::new(&sys_dir), &canonical) {
                return Err("Revealing protected Windows system path is blocked".to_string());
            }
        }
    }

    let home_opt = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .map(PathBuf::from)
        .map(|h| normalize_windows_verbatim_path(h.canonicalize().unwrap_or(h)));

    if let Some(ref home) = home_opt {
        for sens in [
            ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".password-store",
            "Library/Keychains", "AppData/Roaming/Microsoft/Credentials",
            "AppData/Roaming/Microsoft/Protect", "AppData/Local/Microsoft/Credentials",
            "AppData/Local/Microsoft/Vault",
        ] {
            let mut sp = home.clone();
            for part in sens.split('/') {
                sp.push(part);
            }
            if is_subpath_ci(&sp, &canonical) {
                return Err("Revealing sensitive credential path is blocked".to_string());
            }
        }
    }

    let temp_canon = {
        let t = std::env::temp_dir();
        normalize_windows_verbatim_path(t.canonicalize().unwrap_or(t))
    };
    let in_home = home_opt.as_ref().map(|h| is_subpath_ci(h, &canonical)).unwrap_or(false);
    let in_temp = is_subpath_ci(&temp_canon, &canonical)
        || is_subpath_ci(Path::new("/tmp"), &canonical)
        || is_subpath_ci(Path::new("/private/tmp"), &canonical);
    let in_external = is_subpath_ci(Path::new("/Volumes"), &canonical)
        || is_subpath_ci(Path::new("/media"), &canonical)
        || is_subpath_ci(Path::new("/mnt"), &canonical)
        || is_subpath_ci(Path::new("/run/media"), &canonical);
    let in_app = is_subpath_ci(Path::new("/Applications/VOOL.app"), &canonical)
        || std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|d| d.to_path_buf()))
            .map(|d| is_subpath_ci(&d, &canonical))
            .unwrap_or(false);
    #[cfg(target_os = "windows")]
    let in_win_data_drive = {
        let low = disp.to_ascii_lowercase();
        low.len() >= 3 && low.as_bytes()[1] == b':' && !low.starts_with("c:\\")
    };
    #[cfg(not(target_os = "windows"))]
    let in_win_data_drive = false;

    if !(in_home || in_temp || in_external || in_app || in_win_data_drive) {
        return Err("Path is outside allowed user workspace/home scope".to_string());
    }
    Ok(canonical)
}

#[tauri::command]
fn reveal_in_file_manager(target_path: String) -> Result<(), String> {
    let canonical = validate_reveal_target_path(&target_path)?;
    let p = canonical.as_path();
    let is_dir = p.is_dir();
    #[cfg(target_os = "macos")]
    {
        let lower_ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let is_macos_bundle = matches!(
            lower_ext.as_str(),
            "app" | "pkg" | "bundle" | "kext" | "plugin" | "prefpane"
        );
        let mut cmd = Command::new("/usr/bin/open");
        if !is_dir {
            cmd.arg("-R");
        } else if is_macos_bundle {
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
        use std::os::windows::process::CommandExt;
        let raw_disp = canonical.display().to_string();
        let clean = raw_disp.strip_prefix(r"\\?\").unwrap_or(&raw_disp);
        if clean.contains('"') || clean.starts_with(r"\\") { return Err("Invalid Windows Explorer path".to_string()); }
        let mut cmd = Command::new(r"C:\Windows\explorer.exe");
        if is_dir { cmd.raw_arg(format!("\"{}\"", clean)); }
        else if clean.contains(' ') || clean.contains(',') { cmd.raw_arg(format!("/select,\"{}\"", clean)); }
        else { cmd.arg(format!("/select,{}", p.display())); }
        cmd.spawn().map_err(|e| format!("Failed to open Explorer: {}", e))?;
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

fn is_allowed_main_webview_navigation(nav_url: &tauri::Url, bound_port: u16) -> bool {
    let scheme = nav_url.scheme();
    if scheme == "tauri" || scheme == "about" || scheme == "blob" {
        return true;
    }
    let host = nav_url.host_str().unwrap_or("");
    if (scheme == "http" || scheme == "https") && host == "tauri.localhost" {
        return true;
    }
    if scheme == "http" && (host == "127.0.0.1" || host == "localhost") {
        if nav_url.path().ends_with("/workspace-html-preview") {
            return false;
        }
        return nav_url.port() == Some(bound_port);
    }
    false
}

fn build_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_state = RuntimeState {
        child: Arc::new(Mutex::new(None)),
        #[cfg(target_os = "windows")]
        job: Arc::new(Mutex::new(None)),
        pending_win_installer: Arc::new(Mutex::new(None)),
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
            let info_for_nav = Arc::clone(&state.info);
            if let Some(win_cfg) = app.config().app.windows.first() {
                tauri::WebviewWindowBuilder::from_config(app.handle(), win_cfg)?
                    .on_navigation(move |nav_url| {
                        let bound_port = info_for_nav
                            .lock()
                            .map(|g| g.port)
                            .unwrap_or(DEFAULT_DESKTOP_PORT);
                        is_allowed_main_webview_navigation(nav_url, bound_port)
                    })
                    .build()?;
            }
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
            #[cfg(target_os = "windows")]
            {
                let next_installer = state.pending_win_installer.lock().ok().and_then(|mut g| g.take());
                if let Some(installer_path) = next_installer {
                    let _ = Command::new(&installer_path)
                        .args(["/UPDATE", "/P", "/R"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn();
                }
            }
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
                url: "http://127.0.0.1:41866/".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41866/?boot=abc".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41852/?chat=chat_test_123".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41866/#spark".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41866/?boot=abc#spark".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41866/index.html".parse().unwrap(),
            },
            Origin::Remote {
                url: "http://127.0.0.1:41866/index.html?boot=abc".parse().unwrap(),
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
            Origin::Remote {
                url: "http://127.0.0.1:41866/api/chats/c1/workspace-html-preview?path=a.html"
                    .parse()
                    .unwrap(),
            },
            Origin::Remote {
                url: "about:srcdoc".parse().unwrap(),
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

    #[test]
    fn main_webview_navigation_allows_win32_http_tauri_localhost_and_blocks_external_hosts() {
        let port = 41866u16;
        for allowed in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/",
            "tauri://localhost/",
            "about:blank",
            "blob:http://127.0.0.1:41866/550e8400-e29b-41d4-a716-446655440000",
            "http://127.0.0.1:41866/?boot=abc",
            "http://localhost:41866/",
        ] {
            let u: tauri::Url = allowed.parse().unwrap();
            assert!(
                super::is_allowed_main_webview_navigation(&u, port),
                "Expected navigation `{}` to be ALLOWED",
                allowed
            );
        }
        for blocked in [
            "https://evil.example.com/",
            "https://vool.dev/terms",
            "http://127.0.0.1:9999/",
            "http://localhost:8080/",
            "http://192.168.1.50:41866/",
            "http://127.0.0.1:41866/api/chats/chat_1/workspace-html-preview?path=index.html",
        ] {
            let u: tauri::Url = blocked.parse().unwrap();
            assert!(
                !super::is_allowed_main_webview_navigation(&u, port),
                "Expected navigation `{}` to be BLOCKED",
                blocked
            );
        }
    }

    #[test]
    fn reveal_in_file_manager_restricts_scope_and_blocks_unc_and_system_paths() {
        assert!(super::validate_reveal_target_path(r"\\192.168.1.9\share\a.txt").is_err());
        assert!(super::validate_reveal_target_path("//evil.example/share/a.txt").is_err());
        #[cfg(not(target_os = "windows"))]
        {
            assert!(super::validate_reveal_target_path("/etc/hosts").is_err());
            assert!(super::validate_reveal_target_path("/dev/null").is_err());
        }
        let tmp_dir = std::env::temp_dir();
        assert!(super::validate_reveal_target_path(&tmp_dir.to_string_lossy()).is_ok());
    }

    #[test]
    fn pending_win_installer_path_requires_verified_receipt_and_updates_dir() {
        let base = std::env::temp_dir().join(format!("vool_upd_acl_test_{}", std::process::id()));
        let upd = base.join("updates");
        let _ = std::fs::create_dir_all(&upd);
        let exe = upd.join("VOOL_1.1.4_x64-setup.exe");
        std::fs::write(&exe, b"MZ-mock-nsis").unwrap();
        // Missing .verified.json -> rejected
        assert!(super::validate_pending_win_installer_path(&exe.to_string_lossy()).is_err());
        // With .verified.json -> accepted
        let receipt = upd.join("VOOL_1.1.4_x64-setup.exe.verified.json");
        std::fs::write(&receipt, b"{\"sha256\":\"abc\"}").unwrap();
        assert!(super::validate_pending_win_installer_path(&exe.to_string_lossy()).is_ok());
        // Wrong folder / UNC -> rejected
        let outside = base.join("VOOL_1.1.4_x64-setup.exe");
        std::fs::write(&outside, b"MZ").unwrap();
        std::fs::write(base.join("VOOL_1.1.4_x64-setup.exe.verified.json"), b"{}").unwrap();
        assert!(super::validate_pending_win_installer_path(&outside.to_string_lossy()).is_err());
        assert!(super::validate_pending_win_installer_path(r"\\192.168.1.9\updates\VOOL_1.1.4_x64-setup.exe").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
