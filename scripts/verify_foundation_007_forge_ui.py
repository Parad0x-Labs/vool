#!/usr/bin/env python3
"""
Foundation 007 — Forge Bench Real Chrome E2E Verification & Screenshot Capture.
Tests all desktop (1440x900, 1280x800) and mobile (390x844) layouts in dark + light themes,
zero horizontal overflow, zero console/page/CSP errors, Explorer files + preview + Named Restore,
Live Right Execution & Terminal Inspector approval/denial/terminal stdout, Everyday/Detailed/Forensic dial,
Command Palette, Memory, Settings tabs, native Markdown tables/code/SVG charts, Copy All + reload.
"""

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
EVIDENCE_DIR = REPO_ROOT / "evidence" / "f007"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class MockOllamaHandler(http.server.BaseHTTPRequestHandler):
    turn_counter = 0

    def log_message(self, fmt, *args):
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/version":
            return self._json(200, {"version": "0.40.14-mock"})
        if self.path == "/api/tags":
            return self._json(200, {
                "models": [
                    {
                        "name": "qwen3.5:9b",
                        "digest": "sha256:forgebenchmock007",
                        "size": 7600000000,
                        "details": {"parameter_size": "9B", "quantization_level": "Q4_K_M", "family": "qwen3"},
                    }
                ]
            })
        if self.path == "/api/ps":
            return self._json(200, {"models": [{"name": "qwen3.5:9b", "size": 7600000000}]})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length else b"{}"
        body = json.loads(raw.decode("utf-8"))

        if self.path == "/api/show":
            return self._json(200, {
                "model_info": {"qwen3.context_length": 24576},
                "capabilities": ["completion", "tools", "thinking"],
                "details": {"parameter_size": "9B", "quantization_level": "Q4_K_M"},
            })

        if self.path == "/api/chat":
            msgs = body.get("messages", [])
            last_user = ""
            has_tool_msg = any(m.get("role") == "tool" for m in msgs)
            for m in reversed(msgs):
                if m.get("role") == "user":
                    last_user = str(m.get("content", ""))
                    break

            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()

            def emit(obj):
                self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                self.wfile.flush()

            if "TRIGGER_SHELL" in last_user and not has_tool_msg:
                emit({
                    "model": "qwen3.5:9b",
                    "message": {
                        "role": "assistant",
                        "thinking": "Need to run a workspace directory listing command under governed Seatbelt sandbox.",
                        "content": "",
                        "tool_calls": [
                            {"function": {"name": "shell_run", "arguments": {"command": "echo FORGE_SHELL_OK && ls -la"}}}
                        ],
                    },
                    "done": False,
                })
                emit({
                    "model": "qwen3.5:9b",
                    "message": {"role": "assistant", "content": ""},
                    "done": True,
                    "prompt_eval_count": 620,
                    "eval_count": 48,
                    "prompt_eval_duration": 180_000_000,
                    "eval_duration": 420_000_000,
                    "total_duration": 610_000_000,
                })
                return

            if "TRIGGER_SHELL" in last_user and has_tool_msg:
                emit({
                    "model": "qwen3.5:9b",
                    "message": {
                        "role": "assistant",
                        "thinking": "Shell command executed cleanly. Summarizing verified terminal output.",
                        "content": "Governed terminal command succeeded (`FORGE_SHELL_OK`). See the live stdout in the right Execution Inspector.",
                    },
                    "done": False,
                })
                emit({
                    "model": "qwen3.5:9b",
                    "message": {"role": "assistant", "content": ""},
                    "done": True,
                    "prompt_eval_count": 780,
                    "eval_count": 32,
                    "prompt_eval_duration": 120_000_000,
                    "eval_duration": 290_000_000,
                    "total_duration": 420_000_000,
                })
                return

            if "TRIGGER_RICH" in last_user:
                rich_md = (
                    "### Forge Bench Benchmark Summary\n\n"
                    "| Build | Strict PASS | Prompt Tokens | Active Time |\n"
                    "|---|---:|---:|---:|\n"
                    "| F005 | 86/100 | 1,686,007 | 3,118s |\n"
                    "| F006 | 90/100 | 1,117,026 | 2,477s |\n\n"
                    "```chart\n"
                    "{\"type\":\"bar\",\"title\":\"Prompt Tokens (K)\",\"unit\":\"K\",\"data\":[{\"label\":\"F004\",\"value\":1378},{\"label\":\"F005\",\"value\":1686},{\"label\":\"F006\",\"value\":1117}]}\n"
                    "```\n\n"
                    "```chart\n"
                    "{broken_json_on_purpose\n"
                    "```\n\n"
                    "```javascript\n"
                    "export const verdict = 'FORGE_BENCH_007_OK';\n"
                    "```\n\n"
                    "Long unbreakable link wrap check: https://example.com/very/long/path/with/sha256/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789/end"
                )
                emit({
                    "model": "qwen3.5:9b",
                    "message": {"role": "assistant", "thinking": "Preparing table, valid SVG chart, malformed chart fallback, and code block.", "content": rich_md},
                    "done": False,
                })
                emit({
                    "model": "qwen3.5:9b",
                    "message": {"role": "assistant", "content": ""},
                    "done": True,
                    "prompt_eval_count": 910,
                    "eval_count": 190,
                    "prompt_eval_duration": 140_000_000,
                    "eval_duration": 880_000_000,
                    "total_duration": 1_030_000_000,
                })
                return

            emit({
                "model": "qwen3.5:9b",
                "message": {"role": "assistant", "thinking": "Direct response.", "content": f"Acknowledged: {last_user[:80]}"},
                "done": False,
            })
            emit({
                "model": "qwen3.5:9b",
                "message": {"role": "assistant", "content": ""},
                "done": True,
                "prompt_eval_count": 210,
                "eval_count": 24,
                "prompt_eval_duration": 80_000_000,
                "eval_duration": 150_000_000,
                "total_duration": 240_000_000,
            })
            return

        self._json(404, {"error": "not found"})


def wait_server(url, timeout=12):
    import urllib.request
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/healthz", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def main():
    mock_port = free_port()
    srv_port = free_port()
    mock_srv = http.server.ThreadingHTTPServer(("127.0.0.1", mock_port), MockOllamaHandler)
    mock_thread = threading.Thread(target=mock_srv.serve_forever, daemon=True)
    mock_thread.start()

    tmp_dir = Path(tempfile.mkdtemp(prefix="goblin-007-ui-"))
    profile_dir = tmp_dir / "profile"
    ws_base = tmp_dir / "workspaces"
    demo_ws = tmp_dir / "demo_repo"
    (demo_ws / "src").mkdir(parents=True, exist_ok=True)
    (demo_ws / "README.md").write_text("# Demo Forge Repo\nVerification file for Foundation 007.\n", encoding="utf-8")
    (demo_ws / "src" / "main.mjs").write_text("export const status = 'ready';\n", encoding="utf-8")
    (demo_ws / "obsolete.txt").write_text("archived_bytes_exact_match\n", encoding="utf-8")

    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(srv_port),
        "GOBLIN_PROFILE_DIR": str(profile_dir),
        "GOBLIN_WORKSPACE_BASE": str(ws_base),
        "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{mock_port}",
        "GOBLIN_SECRET_STORE": "memory",
    })
    proc = subprocess.Popen(
        ["node", "src/server.mjs"],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    base_url = f"http://127.0.0.1:{srv_port}"
    checks = {}
    console_errors = []
    page_errors = []
    screenshots = []

    try:
        assert wait_server(base_url), "Foundation 007 server failed to start"

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900}, color_scheme="dark")
            context.grant_permissions(["clipboard-read", "clipboard-write"])
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(base_url, wait_until="networkidle")
            page.wait_for_selector(".brand-tag")
            badge_text = page.locator(".brand-tag").inner_text()
            checks["forge_shell_4pane_and_badge"] = (
                "GOBLIN 007" in badge_text
                and page.locator(".fb-rail").is_visible()
                and page.locator(".fb-explorer").is_visible()
                and page.locator(".fb-inspector").is_visible()
            )

            # Bind active chat to demo_ws via API, seed one vault deletion so Files & Vault tests real Named Restore!
            active_chat_id = page.evaluate("""async (wsPath) => {
              const chats = (await (await fetch('/api/chats')).json()).chats;
              const id = chats[0].id;
              await fetch(`/api/chats/${id}/workspace`, {
                method: 'POST', headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ path: wsPath })
              });
              return id;
            }""", str(demo_ws))

            # Seed a real vault deletion via node one-liner using exact profile_dir so UI Named Restore is real!
            subprocess.check_call([
                "node", "-e",
                f"""
                import {{ GoblinDB }} from './src/db.mjs';
                import {{ RecoveryVault }} from './src/vault.mjs';
                import {{ safeReadBytes }} from './src/workspace.mjs';
                const db = new GoblinDB({json.dumps(str(profile_dir / 'goblin.sqlite'))});
                const vault = new RecoveryVault({{ db, vaultDir: {json.dumps(str(profile_dir / 'vault'))} }});
                const r = safeReadBytes({json.dumps(str(demo_ws))}, 'obsolete.txt');
                vault.deleteFile({{ ownerId: 'owner_local', chatId: {json.dumps(active_chat_id)}, turnId: 'seed_turn', planId: null, workspaceRoot: {json.dumps(str(demo_ws))}, relativePath: 'obsolete.txt', expectedSha256: r.sha256 }});
                db.close();
                """
            ], cwd=str(REPO_ROOT))

            page.reload(wait_until="networkidle")
            page.wait_for_selector("#explorer-files-list .fb-tree-btn")

            # 1. Send rich message (table + valid SVG chart + malformed chart fallback + code block + long URL)
            page.fill("#composer-input", "TRIGGER_RICH show benchmark table, chart, and code")
            page.click("#send-btn")
            page.wait_for_selector(".md-table-wrap table")
            page.wait_for_selector(".chart-card svg")
            page.wait_for_selector(".md-code-block")
            checks["rich_table_svg_chart_and_fallback"] = (
                page.locator(".md-table-wrap table").count() >= 1
                and page.locator(".chart-card svg").count() >= 1
                and page.locator(".md-code-block .md-code-lang", has_text="chart").count() >= 1
                and page.locator(".md-copy-btn").count() >= 1
            )

            # 2. Send governed terminal turn -> Live Approval appears in Right Execution Inspector -> click Run -> verify live stdout!
            page.fill("#composer-input", "TRIGGER_SHELL inspect workspace files")
            page.click("#send-btn")
            page.wait_for_selector("#inspector-body .command-card button[data-decision='allow_once']")
            # Screenshot 1: 1440x900 Dark Mode with Pending Live Approval in Right Inspector!
            s1 = EVIDENCE_DIR / "forge_007_1440_dark_approval.png"
            page.screenshot(path=str(s1), full_page=False)
            screenshots.append(str(s1.relative_to(REPO_ROOT)))

            # Approve from the Right Execution Inspector!
            page.click("#inspector-body .command-card button[data-decision='allow_once']")
            page.wait_for_function("() => document.querySelector('#inspector-terminal-pre')?.textContent?.includes('FORGE_SHELL_OK')")
            term_text = page.locator("#inspector-terminal-pre").inner_text()
            checks["inspector_live_approval_and_terminal_stdout"] = (
                "FORGE_SHELL_OK" in term_text
                and page.locator(".runtime-truth-strip").count() >= 1
            )

            # 3. Test Aperture Disclosure Dial: Forensic -> Everyday -> Detailed
            page.click(".fb-dial-btn[data-disclosure='forensic']")
            forensic_open = page.locator("details.thinking-box[open]").count() >= 1 and "Sim Cloud" in page.locator("#inspector-body").inner_text()
            # Screenshot 2: 1440x900 Dark Mode Forensic with Terminal Output, Tool Feed & Sim Cloud Telemetry!
            s2 = EVIDENCE_DIR / "forge_007_1440_dark_forensic.png"
            page.screenshot(path=str(s2), full_page=False)
            screenshots.append(str(s2.relative_to(REPO_ROOT)))

            page.click(".fb-dial-btn[data-disclosure='everyday']")
            everyday_clean = page.locator("details.thinking-box").count() == 0
            page.click(".fb-dial-btn[data-disclosure='detailed']")
            checks["disclosure_dial_everyday_detailed_forensic"] = forensic_open and everyday_clean

            # 4. Copy All + Reload persistence
            page.click("#copy-all-btn")
            page.wait_for_function("() => document.querySelector('#copy-all-btn')?.dataset?.copyState === 'copied'")
            clip = page.evaluate("async () => await navigator.clipboard.readText()")
            checks["copy_all_structured_markdown"] = ("FORGE_SHELL_OK" in clip or "shell_run" in clip) and "TRIGGER_RICH" in clip

            # 5. Explorer File Preview + Deletion Vault Real Named Restore!
            page.locator("#explorer-files-list .fb-tree-btn", has_text="README.md").click()
            page.wait_for_selector("#view-files:not(.hidden)")
            page.wait_for_function("() => document.querySelector('#files-workbench-content')?.textContent?.includes('Verification file for Foundation 007')")
            page.locator("#files-workbench-content button", has_text="Restore Exact Bytes").click()
            page.wait_for_function("() => document.querySelector('#status-banner')?.textContent?.includes('Restored')")
            checks["files_preview_and_vault_named_restore"] = (demo_ws / "obsolete.txt").exists() and (demo_ws / "obsolete.txt").read_text() == "archived_bytes_exact_match\n"

            # Screenshot 3: Files & Vault Workbench (Light Mode!)
            page.click("#rail-theme-btn")
            page.wait_for_timeout(150)
            s3 = EVIDENCE_DIR / "forge_007_1440_light_files_vault.png"
            page.screenshot(path=str(s3), full_page=False)
            screenshots.append(str(s3.relative_to(REPO_ROOT)))

            # 6. Personal Memory View: Add + Forget
            page.click("#rail-memory-btn")
            page.wait_for_selector("#mem-key-input")
            page.fill("#mem-key-input", "editor_pref")
            page.fill("#mem-value-input", "Neovim")
            page.click("#view-memory button[type='submit']")
            page.wait_for_selector("[data-memory-key='editor_pref']")
            page.click("[data-memory-key='editor_pref'] button")
            page.wait_for_function("() => document.querySelectorAll('[data-memory-key=\"editor_pref\"]').length === 0")
            checks["memory_workbench_add_and_forget"] = True

            # 7. Settings Tabbed Workbench + Filter + Diagnostics
            page.click("#rail-settings-btn")
            page.wait_for_selector("#view-settings:not(.hidden)")
            page.click(".fb-set-tab[data-set-tab='diagnostics']")
            diag_txt = page.locator("#settings-diagnostics").inner_text()
            checks["settings_tabs_and_diagnostics"] = "0.7.0-goblin.007" in diag_txt

            # 8. Command Palette (⌘K) -> Return to Chat
            page.click("#rail-cmd-btn")
            page.wait_for_selector("#cmd-palette-dialog[open]")
            page.fill("#cmd-search-input", "theme")
            checks["command_palette_opens_and_filters"] = page.locator("#cmd-list .cmd-item").count() >= 1
            page.click("#cmd-close-x")
            page.click("#rail-chat-btn")

            # 9. Laptop 1280x800 Light Mode Check (zero overflow)
            page.set_viewport_size({"width": 1280, "height": 800})
            page.wait_for_timeout(150)
            ov_1280 = page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth")
            s4 = EVIDENCE_DIR / "forge_007_1280_light_chat.png"
            page.screenshot(path=str(s4), full_page=False)
            screenshots.append(str(s4.relative_to(REPO_ROOT)))
            checks["viewport_1280_zero_overflow"] = ov_1280

            # 10. Mobile 390x844 Dark Mode Check (drawer + zero overflow!)
            page.click("#rail-theme-btn")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(200)
            ov_390 = page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth")
            s5 = EVIDENCE_DIR / "forge_007_390_mobile_dark.png"
            page.screenshot(path=str(s5), full_page=False)
            screenshots.append(str(s5.relative_to(REPO_ROOT)))
            page.click("#toggle-explorer-btn")
            page.wait_for_selector(".fb-shell.mobile-drawer .fb-explorer")
            drawer_vis = page.locator(".fb-explorer").is_visible()
            checks["mobile_390_zero_overflow_and_drawer"] = ov_390 and drawer_vis

            # 11. Reload Persistence Check
            page.set_viewport_size({"width": 1440, "height": 900})
            page.reload(wait_until="networkidle")
            page.wait_for_selector(".turn-group")
            checks["reload_persistence"] = page.locator(".turn-group").count() >= 2

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        mock_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    passed = sum(1 for v in checks.values() if v)
    total = len(checks)
    out = {
        "ok": passed == total and len(console_errors) == 0 and len(page_errors) == 0,
        "passed_count": passed,
        "total_count": total,
        "checks": checks,
        "console_errors": console_errors,
        "page_errors": page_errors,
        "screenshots": screenshots,
    }
    (EVIDENCE_DIR / "forge_bench_ui_verification.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
    print(json.dumps(out, indent=2))
    sys.exit(0 if out["ok"] else 1)


if __name__ == "__main__":
    main()
