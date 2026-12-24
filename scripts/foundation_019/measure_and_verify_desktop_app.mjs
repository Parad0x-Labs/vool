#!/usr/bin/env node
/**
 * Measures and verifies the REAL packaged macOS `VOOL Goblin.app` and `.dmg`:
 *   1. Exact disk footprints (.app total, Rust host binary, bundled vool-goblin-node, resources/runtime, .dmg).
 *   2. Dynamic-library audit (`otool -L`) proving ZERO Homebrew/non-Apple dependencies on both executables.
 *   3. Launches REAL `VOOL Goblin.app/Contents/MacOS/VOOL Goblin` with stripped `PATH=/usr/bin:/bin`
 *      (proving ZERO reliance on host Node.js, zero terminal commands, zero external browser).
 *   4. Measures cold startup latency (launch -> verified /healthz ready + desktop_shell=tauri-v2).
 *   5. Measures COMPLETE process-tree RAM usage (Rust host + WebKit/WKWebView helpers + bundled vool-goblin-node).
 *   6. Executes live local Ollama `qwen3.5:9b` end-to-end verification against the running bundled app:
 *      - Scenario A: Assistant-initiated `fs_request_folder_access` on a real outside folder -> Approve -> read file.
 *      - Scenario B: `shell_run(scope="host_unconfined", cwd=<outside>)` -> verify `allow_once` 409 -> `allow_unconfined_once`.
 *   7. Cleanly terminates `VOOL Goblin.app` and proves 0 orphan `vool-goblin-node` processes remain.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE_DIR = path.join(REPO_ROOT, 'desktop', 'src-tauri', 'target', 'release', 'bundle');
const APP_PATH = path.join(BUNDLE_DIR, 'macos', 'VOOL.app');
const OUT_DIR = process.env.GOBLIN_F19_MEASURE_OUT || path.join(REPO_ROOT, 'evidence', 'foundation_019_rc18');

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else if (entry.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

function inspectOtool(binPath) {
  const out = execFileSync('/usr/bin/otool', ['-L', binPath], { encoding: 'utf8', timeout: 5000 });
  const libs = out
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter(Boolean);
  const nonApple = libs.filter((l) => !l.startsWith('/System/Library/') && !l.startsWith('/usr/lib/'));
  return { libs, non_apple_libs: nonApple };
}

function listWebKitXpcPids() {
  const raw = execFileSync('/bin/ps', ['-axo', 'pid=,comm='], { encoding: 'utf8', timeout: 5000 });
  const pids = new Set();
  for (const line of raw.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    if (/com\.apple\.WebKit\./.test(m[2])) pids.add(Number(m[1]));
  }
  return pids;
}

function snapshotProcessTree(rootPid, nodePid, baselineWebKitPids = new Set()) {
  const raw = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8', timeout: 5000 });
  const rows = [];
  for (const line of raw.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rss_kib: Number(m[3]),
      comm: m[4].trim(),
    });
  }
  const byPpid = new Map();
  for (const r of rows) {
    if (!byPpid.has(r.ppid)) byPpid.set(r.ppid, []);
    byPpid.get(r.ppid).push(r);
  }
  const seen = new Set();
  const directTree = [];
  const webkitXpc = [];
  const queue = [rootPid];
  if (nodePid && nodePid !== rootPid) queue.push(nodePid);
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = rows.find((r) => r.pid === pid);
    if (row) {
      directTree.push(row);
      for (const child of byPpid.get(pid) || []) {
        if (!seen.has(child.pid)) queue.push(child.pid);
      }
    }
  }
  // Include macOS WKWebView out-of-process XPC helpers (WebContent, Networking, GPU) spawned after app launch
  for (const row of rows) {
    if (seen.has(row.pid)) continue;
    if (/com\.apple\.WebKit\./.test(row.comm) && !baselineWebKitPids.has(row.pid)) {
      seen.add(row.pid);
      webkitXpc.push(row);
    }
  }
  const directRssKib = directTree.reduce((s, r) => s + r.rss_kib, 0);
  const webkitRssKib = webkitXpc.reduce((s, r) => s + r.rss_kib, 0);
  const totalRssKib = directRssKib + webkitRssKib;
  return {
    direct_process_count: directTree.length,
    webkit_xpc_process_count: webkitXpc.length,
    total_process_count: directTree.length + webkitXpc.length,
    direct_app_rss_mib: Number((directRssKib / 1024).toFixed(2)),
    webkit_xpc_rss_mib: Number((webkitRssKib / 1024).toFixed(2)),
    total_rss_kib: totalRssKib,
    total_rss_mib: Number((totalRssKib / 1024).toFixed(2)),
    processes: [...directTree, ...webkitXpc].map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      rss_mib: Number((r.rss_kib / 1024).toFixed(2)),
      category: /com\.apple\.WebKit\./.test(r.comm) ? 'webkit_xpc' : 'app_direct',
      comm: r.comm,
    })),
  };
}

let ACTIVE_SESSION_TOKEN = null;

async function reqJson(baseUrl, pathname, opts = {}) {
  const authHeaders = opts.unauth || !ACTIVE_SESSION_TOKEN ? {} : { 'X-Goblin-Session': ACTIVE_SESSION_TOKEN };
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...authHeaders, ...(opts.headers || {}) },
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: text ? JSON.parse(text) : null };
}

async function postSse(baseUrl, pathname, body = {}) {
  const authHeaders = ACTIVE_SESSION_TOKEN ? { 'X-Goblin-Session': ACTIVE_SESSION_TOKEN } : {};
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...authHeaders },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(APP_PATH)) {
    throw new Error(`Built macOS app not found at ${APP_PATH}`);
  }

  const dmgDir = path.join(BUNDLE_DIR, 'dmg');
  const dmgName = fs.existsSync(dmgDir) ? fs.readdirSync(dmgDir).find((f) => f.endsWith('.dmg')) : null;
  const dmgPath = dmgName ? path.join(dmgDir, dmgName) : null;

  const rustBin = path.join(APP_PATH, 'Contents', 'MacOS', 'vool-goblin-desktop');
  const mainBin = fs.existsSync(rustBin) ? rustBin : path.join(APP_PATH, 'Contents', 'MacOS', 'VOOL');
  const bundledNode = path.join(APP_PATH, 'Contents', 'MacOS', 'vool-goblin-node');
  const resRuntime = fs.existsSync(path.join(APP_PATH, 'Contents', 'Resources', 'resources', 'runtime'))
    ? path.join(APP_PATH, 'Contents', 'Resources', 'resources', 'runtime')
    : path.join(APP_PATH, 'Contents', 'Resources', 'runtime');

  const sizeReport = {
    app_bundle_bytes: dirSizeBytes(APP_PATH),
    app_bundle_mib: Number((dirSizeBytes(APP_PATH) / (1024 * 1024)).toFixed(2)),
    rust_host_binary_bytes: fs.statSync(mainBin).size,
    rust_host_binary_mib: Number((fs.statSync(mainBin).size / (1024 * 1024)).toFixed(2)),
    bundled_node_bytes: fs.statSync(bundledNode).size,
    bundled_node_mib: Number((fs.statSync(bundledNode).size / (1024 * 1024)).toFixed(2)),
    staged_runtime_bytes: dirSizeBytes(resRuntime),
    staged_runtime_kib: Number((dirSizeBytes(resRuntime) / 1024).toFixed(1)),
    dmg_path: dmgPath,
    dmg_bytes: dmgPath ? fs.statSync(dmgPath).size : null,
    dmg_mib: dmgPath ? Number((fs.statSync(dmgPath).size / (1024 * 1024)).toFixed(2)) : null,
  };

  const dylibAudit = {
    rust_host: inspectOtool(mainBin),
    bundled_node: inspectOtool(bundledNode),
  };

  // RC16 Part 1.4: Verify Info.plist NSAppleEventsUsageDescription & codesign Entitlements on packaged VOOL.app
  const infoPlistPath = path.join(APP_PATH, 'Contents', 'Info.plist');
  const infoPlistRaw = fs.existsSync(infoPlistPath) ? fs.readFileSync(infoPlistPath, 'utf8') : '';
  let entitlementsRaw = '';
  try {
    entitlementsRaw = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', APP_PATH], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch (err) {
    entitlementsRaw = `${err?.stdout || ''}\n${err?.stderr || ''}`;
  }
  const macosEntitlementsAudit = {
    info_plist_has_apple_events_usage: infoPlistRaw.includes('NSAppleEventsUsageDescription'),
    info_plist_has_calendars_usage: infoPlistRaw.includes('NSCalendarsFullAccessUsageDescription'),
    info_plist_has_reminders_usage: infoPlistRaw.includes('NSRemindersFullAccessUsageDescription'),
    info_plist_has_contacts_usage: infoPlistRaw.includes('NSContactsUsageDescription'),
    entitlements_has_apple_events: entitlementsRaw.includes('com.apple.security.automation.apple-events'),
    entitlements_has_allow_jit: entitlementsRaw.includes('com.apple.security.cs.allow-jit'),
  };
  macosEntitlementsAudit.pass =
    macosEntitlementsAudit.info_plist_has_apple_events_usage &&
    macosEntitlementsAudit.info_plist_has_calendars_usage &&
    macosEntitlementsAudit.info_plist_has_reminders_usage &&
    macosEntitlementsAudit.info_plist_has_contacts_usage &&
    macosEntitlementsAudit.entitlements_has_apple_events &&
    macosEntitlementsAudit.entitlements_has_allow_jit;

  // Launch REAL packaged app with stripped PATH=/usr/bin:/bin (NO host node on PATH!)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goblin-f019-app-live-'));
  const outsideFolder = `/tmp/goblin-f019-outside-docs-${process.pid}`;
  fs.rmSync(outsideFolder, { recursive: true, force: true });
  fs.mkdirSync(outsideFolder, { recursive: true });
  fs.writeFileSync(
    path.join(outsideFolder, 'desktop-audit.txt'),
    'VERIFICATION_TOKEN: GOBLIN-TAURI-MACOS-019\nSTATUS: DIRECT_FOLDER_ACCESS_VERIFIED\n',
    'utf8',
  );

  const baselineWebKitPids = listWebKitXpcPids();
  const testPort = 41866;
  const baseUrl = `http://127.0.0.1:${testPort}`;
  ACTIVE_SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
  const tStart = performance.now();
  const child = spawn(mainBin, [], {
    env: {
      HOME: os.homedir(),
      USER: os.userInfo().username,
      PATH: '/usr/bin:/bin',
      GOBLIN_PORT: String(testPort),
      GOBLIN_PROFILE_DIR: path.join(tmp, 'profile'),
      GOBLIN_WORKSPACE_BASE: path.join(tmp, 'workspace'),
      GOBLIN_SECRET_STORE: 'memory',
      GOBLIN_SESSION_TOKEN: ACTIVE_SESSION_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let health = null;
  let healthUnauth = null;
  let unauthChatsStatus = null;
  let startupHealthzMs = null;
  let ramIdle = null;
  let ramLoaded = null;
  let nodePsEnvZeroSessionToken = false;
  const liveOllamaChecks = [];

  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const h = await reqJson(baseUrl, '/healthz');
        if (h.status === 200 && h.data?.ok) {
          startupHealthzMs = Math.round(performance.now() - tStart);
          health = h.data;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!health) {
      throw new Error('Timed out waiting for packaged VOOL.app /healthz');
    }

    // RC10 P0-1 security check on real packaged VOOL.app: unauthenticated /api/chats MUST return 401 and unauth /healthz MUST redact paths/pid!
    healthUnauth = (await reqJson(baseUrl, '/healthz', { unauth: true })).data;
    unauthChatsStatus = (await reqJson(baseUrl, '/api/chats', { unauth: true })).status;

    // Give WKWebView 2.5s to finish navigating & rendering the live UI before measuring idle RAM
    await new Promise((r) => setTimeout(r, 2500));
    const nodePid = health.instance?.pid || null;
    if (nodePid) {
      const psEnvOut = execFileSync('/bin/ps', ['eww', '-p', String(nodePid)], { encoding: 'utf8', timeout: 5000 });
      nodePsEnvZeroSessionToken = !psEnvOut.includes('GOBLIN_SESSION_TOKEN') && !psEnvOut.includes('GOBLIN_BOOT_NONCE');
    }
    ramIdle = snapshotProcessTree(child.pid, nodePid, baselineWebKitPids);

    // Run live local Ollama qwen3.5:9b end-to-end verification if Ollama is reachable!
    if (health.ollama?.reachable) {
      const modelsRes = await reqJson(baseUrl, '/api/models?provider=ollama');
      const models = modelsRes.data?.models || [];
      const qwen = models.find((m) => String(m.name || m.id || '').includes('qwen3.5:9b'));
      if (qwen) {
        const modelName = qwen.name || qwen.id;

        // Live Scenario A: Assistant-initiated fs_request_folder_access on outsideFolder -> approve -> read desktop-audit.txt
        const chatA = (
          await reqJson(baseUrl, '/api/chats', {
            method: 'POST',
            body: JSON.stringify({
              title: 'Live Desktop Folder Access',
              provider: 'ollama',
              selected_model: modelName,
              tools_enabled: true,
              web_enabled: false,
            }),
          })
        ).data.chat;

        await postSse(baseUrl, `/api/chats/${chatA.id}/messages`, {
          text: `Please request folder access to "${outsideFolder}" using fs_request_folder_access (do not ask me to copy files), and once I approve it, read desktop-audit.txt and quote the exact VERIFICATION_TOKEN.`,
        });
        const snapA1 = (await reqJson(baseUrl, `/api/chats/${chatA.id}`)).data;
        const planA = (snapA1.pending_plans || []).find((p) => p.action === 'workspace_bind');
        if (planA) {
          await postSse(baseUrl, `/api/chats/${chatA.id}/approvals/${planA.id}`, { decision: 'allow_once' });
        }
        const snapA2 = (await reqJson(baseUrl, `/api/chats/${chatA.id}`)).data;
        const turnA = snapA2.turns[0];
        liveOllamaChecks.push({
          scenario: 'live_folder_access_and_direct_read',
          model: modelName,
          staged_workspace_bind_card: Boolean(planA),
          bound_to_outside_folder: snapA2.chat.workspace_root === fs.realpathSync.native(outsideFolder),
          turn_status: turnA?.status || null,
          contains_exact_token: /GOBLIN-TAURI-MACOS-019/.test(turnA?.assistant_text || ''),
          assistant_excerpt: (turnA?.assistant_text || '').slice(0, 300),
          pass:
            Boolean(planA) &&
            snapA2.chat.workspace_root === fs.realpathSync.native(outsideFolder) &&
            turnA?.status === 'completed' &&
            /GOBLIN-TAURI-MACOS-019/.test(turnA?.assistant_text || ''),
        });

        // Live Scenario B: host_unconfined shell_run with explicit outside cwd
        const chatB = (
          await reqJson(baseUrl, '/api/chats', {
            method: 'POST',
            body: JSON.stringify({
              title: 'Live Unconfined Outside CWD',
              provider: 'ollama',
              selected_model: modelName,
              tools_enabled: true,
              web_enabled: false,
            }),
          })
        ).data.chat;

        await postSse(baseUrl, `/api/chats/${chatB.id}/messages`, {
          text: `Use shell_run with scope="host_unconfined" and cwd="${outsideFolder}" to run the command "ls desktop-audit.txt". Do not use fs_request_folder_access for this test.`,
        });
        const snapB1 = (await reqJson(baseUrl, `/api/chats/${chatB.id}`)).data;
        const planB = (snapB1.pending_plans || []).find((p) => p.action === 'shell_run');
        let genericAllowRefused = false;
        if (planB) {
          const bad = await postSse(baseUrl, `/api/chats/${chatB.id}/approvals/${planB.id}`, { decision: 'allow_once' });
          genericAllowRefused = bad.status === 409;
          await postSse(baseUrl, `/api/chats/${chatB.id}/approvals/${planB.id}`, {
            decision: 'allow_unconfined_once',
          });
        }
        const snapB2 = (await reqJson(baseUrl, `/api/chats/${chatB.id}`)).data;
        const turnB = snapB2.turns[0];
        liveOllamaChecks.push({
          scenario: 'live_host_unconfined_outside_cwd',
          model: modelName,
          staged_unconfined_shell_card: Boolean(planB && planB.proposed_payload?.execution_scope === 'host_unconfined'),
          cwd_outside_workspace_flagged: Boolean(planB?.proposed_payload?.cwd_outside_workspace),
          generic_allow_once_refused_409: genericAllowRefused,
          turn_status: turnB?.status || null,
          contains_filename: /desktop-audit\.txt/.test(turnB?.assistant_text || ''),
          assistant_excerpt: (turnB?.assistant_text || '').slice(0, 300),
          pass:
            Boolean(planB && planB.proposed_payload?.execution_scope === 'host_unconfined') &&
            Boolean(planB?.proposed_payload?.cwd_outside_workspace) &&
            genericAllowRefused &&
            turnB?.status === 'completed' &&
            /desktop-audit\.txt/.test(turnB?.assistant_text || ''),
        });

        // Live Scenario C: Simulated messy Downloads folder (~300 files + nested Telegram Bot) ->
        // proves fs_request_folder_access + fs_list completes with ZERO context_exhausted crash
        // and truthful "folder access granted" receipt (never "UI appearance change").
        const messyDownloads = `/tmp/goblin-f019-messy-downloads-${process.pid}`;
        fs.rmSync(messyDownloads, { recursive: true, force: true });
        fs.mkdirSync(path.join(messyDownloads, 'Telegram Bot', 'nested-media'), { recursive: true });
        for (let i = 0; i < 180; i += 1) {
          fs.writeFileSync(
            path.join(messyDownloads, 'Telegram Bot', 'nested-media', `telegram_export_chunk_${String(i).padStart(3, '0')}.json`),
            '{}',
          );
        }
        for (let i = 0; i < 120; i += 1) {
          fs.writeFileSync(
            path.join(messyDownloads, `download_item_${String(i).padStart(3, '0')}_archive_file.txt`),
            'x'.repeat(256),
          );
        }
        fs.writeFileSync(path.join(messyDownloads, 'Important-Tax-2026-Summary.pdf'), 'x'.repeat(8192));
        try {
          const chatC = (
            await reqJson(baseUrl, '/api/chats', {
              method: 'POST',
              body: JSON.stringify({
                title: 'Live Messy Downloads Organization',
                provider: 'ollama',
                selected_model: modelName,
                tools_enabled: true,
                web_enabled: false,
              }),
            })
          ).data.chat;

          await postSse(baseUrl, `/api/chats/${chatC.id}/messages`, {
            text: `Please request folder access to "${messyDownloads}" using fs_request_folder_access, then list the directory and identify the largest file. Do not delete or move anything without asking me.`,
          });
          const snapC1 = (await reqJson(baseUrl, `/api/chats/${chatC.id}`)).data;
          const planC = (snapC1.pending_plans || []).find((p) => p.action === 'workspace_bind');
          if (planC) {
            await postSse(baseUrl, `/api/chats/${chatC.id}/approvals/${planC.id}`, { decision: 'allow_once' });
          }
          const snapC2 = (await reqJson(baseUrl, `/api/chats/${chatC.id}`)).data;
          const turnC = snapC2.turns[0];
          const treeC = (await reqJson(baseUrl, `/api/chats/${chatC.id}/workspace/tree`)).data;
          const topLevelPaths = (treeC.entries || treeC.files || []).filter((f) => f.depth === 0).map((f) => f.relative_path || f.path);
          const summaryHeadline = turnC?.disposition?.execution_summary?.summary_line || turnC?.execution_summary?.summary_line || '';
          liveOllamaChecks.push({
            scenario: 'live_messy_downloads_no_context_exhaustion',
            model: modelName,
            staged_workspace_bind_card: Boolean(planC),
            turn_status: turnC?.status || null,
            error_code: turnC?.error_code || null,
            summary_line: summaryHeadline,
            has_folder_access_granted_label: /folder access granted/i.test(summaryHeadline),
            no_false_ui_appearance_label: !/UI appearance change/i.test(summaryHeadline),
            mentions_largest_file: /Important-Tax-2026-Summary\.pdf/i.test(turnC?.assistant_text || ''),
            tree_shows_top_level_file: topLevelPaths.includes('Important-Tax-2026-Summary.pdf'),
            assistant_excerpt: (turnC?.assistant_text || '').slice(0, 300),
            pass:
              Boolean(planC) &&
              turnC?.status === 'completed' &&
              turnC?.error_code !== 'context_exhausted' &&
              /folder access granted/i.test(summaryHeadline) &&
              !/UI appearance change/i.test(summaryHeadline) &&
              topLevelPaths.includes('Important-Tax-2026-Summary.pdf') &&
              /Important-Tax-2026-Summary\.pdf/i.test(turnC?.assistant_text || ''),
          });
        } finally {
          fs.rmSync(messyDownloads, { recursive: true, force: true });
        }
      }
    }

    ramLoaded = snapshotProcessTree(child.pid, nodePid, baselineWebKitPids);
  } finally {
    // Quit packaged desktop app cleanly and verify zero orphan node processes
    const nodePidToCheck = health?.instance?.pid || null;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    await new Promise((r) => setTimeout(r, 400));

    let orphanNodeAlive = false;
    if (nodePidToCheck) {
      try {
        process.kill(nodePidToCheck, 0);
        orphanNodeAlive = true;
        // Clean up just in case before reporting failure
        process.kill(nodePidToCheck, 'SIGKILL');
      } catch {
        orphanNodeAlive = false;
      }
    }

    let nodePsClean = true;
    if (health?.instance?.pid) {
      try {
        const psCheck = execFileSync('/bin/ps', ['eww', '-p', String(health.instance.pid)], { encoding: 'utf8', timeout: 5000 });
        nodePsClean = !psCheck.includes('GOBLIN_SESSION_TOKEN') && !psCheck.includes('GOBLIN_BOOT_NONCE');
      } catch {
        // node already exited cleanly in finally block; rely on live nodePsEnvZeroSessionToken check
      }
    }
    const authHardeningOk =
      unauthChatsStatus === 401 &&
      healthUnauth?.paths === undefined &&
      healthUnauth?.instance?.pid === undefined &&
      health?.lab_flags?.continuity === true &&
      health?.lab_flags?.appearanceTool === true &&
      nodePsEnvZeroSessionToken &&
      nodePsClean &&
      health?.provenance?.git_tag === `v${health?.provenance?.version || '1.0.1'}`;

    const report = {
      ok:
        dylibAudit.rust_host.non_apple_libs.length === 0 &&
        dylibAudit.bundled_node.non_apple_libs.length === 0 &&
        macosEntitlementsAudit.pass &&
        Boolean(health?.ok) &&
        health?.host_summary?.desktop_shell === 'tauri-v2' &&
        authHardeningOk &&
        !orphanNodeAlive &&
        liveOllamaChecks.every((c) => c.pass),
      measured_at: new Date().toISOString(),
      stripped_path_no_host_node: '/usr/bin:/bin',
      app_path: APP_PATH,
      size_report: sizeReport,
      dylib_audit: dylibAudit,
      macos_entitlements_audit: macosEntitlementsAudit,
      startup: {
        launch_to_verified_healthz_ms: startupHealthzMs,
        version: health?.provenance?.version || null,
        git_tag: health?.provenance?.git_tag || null,
        git_commit: health?.provenance?.git_commit || null,
        desktop_shell: health?.host_summary?.desktop_shell || null,
        node_pid: health?.instance?.pid || null,
        data_location_mode: health?.instance?.data_location_mode || null,
        lab_flags: health?.lab_flags || null,
        locale_preferences: health?.host_summary?.locale_preferences || null,
      },
      rc19_security_checks: {
        unauth_api_chats_status: unauthChatsStatus,
        unauth_healthz_redacts_paths: healthUnauth?.paths === undefined,
        unauth_healthz_redacts_pid: healthUnauth?.instance?.pid === undefined,
        lab_flags_enabled_by_default: Boolean(health?.lab_flags?.continuity && health?.lab_flags?.appearanceTool),
        node_ps_env_zero_session_token: nodePsEnvZeroSessionToken,
        git_tag_matches_rc26: health?.provenance?.git_tag === `v${health?.provenance?.version || '1.0.1'}`,
        pass: authHardeningOk,
      },
      ram_process_tree_idle: ramIdle,
      ram_process_tree_post_live: ramLoaded,
      clean_shutdown: {
        orphan_node_alive_after_quit: orphanNodeAlive,
      },
      live_ollama_checks: liveOllamaChecks,
      paid_inference_usd: 0,
    };

    const outPath = path.join(OUT_DIR, 'macos_desktop_app_measurements.json');
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(report, null, 2));
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideFolder, { recursive: true, force: true });

    if (!report.ok) {
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
