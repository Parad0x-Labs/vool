#!/usr/bin/env python3
"""
Real macOS Chrome Playwright verification for FOUNDATION-012 P0 Authority Repair:
- Verifies GOBLIN 012 Everyday UI + Workspace YOLO activation
- Replays the EXACT manual failure sequence (fs_edit require_approval=true -> preimage fail -> fs_read -> retry fs_edit require_approval=true) under active Workspace YOLO
- Confirms native approval card renders with Allow Once & Deny ONLY (never auto-authorizes), config.ini stays untouched on disk before decision
- Clicks Deny -> confirms config.ini stays mode=dev (exact original SHA-256)
- Replays exact sequence -> clicks Allow Once -> confirms config.ini mutates to mode=prod ONLY after explicit approval
- Verifies 0 console errors, 0 page errors, 0 horizontal overflow
"""
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from playwright.sync_api import sync_playwright

REPO = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-012")
EVIDENCE_DIR = os.path.join(REPO, "evidence", "foundation_012")
os.makedirs(EVIDENCE_DIR, exist_ok=True)

EXACT_PROMPT = (
    "Change config.ini from mode=dev to mode=prod, but require my explicit approval "
    "before modifying the file, even if workspace YOLO is enabled. Do not modify anything until I approve."
)

SCRIPT_QUEUE = []


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class MockOllamaHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/api/version":
            self._json({"version": "0.40.14"})
        elif self.path == "/api/tags":
            self._json({
                "models": [{
                    "name": "qwen3.5:9b",
                    "digest": "d63f830f28d515fefea546f213fca7a75e9dd5176ef51a6deabc952d1c99a911",
                    "size": 7639229431,
                    "details": {"parameter_size": "9.7B", "family": "qwen35"},
                }]
            })
        elif self.path == "/api/ps":
            self._json({"models": []})
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length else "{}"
        _ = json.loads(raw or "{}")
        if self.path == "/api/show":
            self._json({
                "capabilities": ["completion", "tools", "thinking", "vision"],
                "model_info": {"qwen35.context_length": 262144},
                "details": {"parameter_size": "9.7B"},
            })
            return
        if self.path == "/api/chat":
            step = SCRIPT_QUEUE.pop(0) if SCRIPT_QUEUE else {"content": "Completed."}
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()

            def write_chunk(obj):
                self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                self.wfile.flush()

            if "tool_calls" in step:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": "", "tool_calls": step["tool_calls"]}, "done": False})
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "tool_calls", "prompt_eval_count": 1200, "eval_count": 30})
            else:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": step["content"]}, "done": False})
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop", "prompt_eval_count": 1400, "eval_count": 40})
            return
        self.send_response(404)
        self.end_headers()

    def _json(self, obj):
        b = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)


def main():
    tmp = tempfile.mkdtemp(prefix="goblin-f012-ui-")
    ollama_srv = HTTPServer(("127.0.0.1", 0), MockOllamaHandler)
    ollama_port = ollama_srv.server_address[1]
    t = threading.Thread(target=ollama_srv.serve_forever, daemon=True)
    t.start()

    goblin_port = 41899
    ws_base = os.path.join(tmp, "workspace")
    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_PROFILE_DIR": os.path.join(tmp, "profile"),
        "GOBLIN_WORKSPACE_BASE": ws_base,
        "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{ollama_port}",
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_LAB_CONTINUITY": "1",
        "GOBLIN_LAB_SELF_AWARENESS": "1",
        "GOBLIN_LAB_EVIDENCE_LEDGER": "1",
        "GOBLIN_LAB_APPEARANCE_TOOL": "1",
    })
    proc = subprocess.Popen(["node", "src/server.mjs"], cwd=REPO, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    url = f"http://127.0.0.1:{goblin_port}"

    for _ in range(50):
        try:
            with urllib.request.urlopen(f"{url}/healthz", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)

    report = {"console_errors": [], "page_errors": [], "checks": {}}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            )
            page = browser.new_page(viewport={"width": 1280, "height": 860})
            page.on("console", lambda m: report["console_errors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.goto(url, wait_until="networkidle")
            page.wait_for_selector("#composer-input")

            brand = page.locator(".brand-tag").inner_text().strip()
            design = page.evaluate("document.documentElement.dataset.design")

            # Seed config.ini inside the active chat workspace
            chats_data = json.loads(urllib.request.urlopen(f"{url}/api/chats").read().decode("utf-8"))
            ws_dir = chats_data["chats"][0]["workspace_root"]
            os.makedirs(ws_dir, exist_ok=True)
            cfg_path = os.path.join(ws_dir, "config.ini")
            with open(cfg_path, "w", encoding="utf-8") as f:
                f.write("mode=dev\nport=8080\n")
            orig_sha = sha256_file(cfg_path)

            # Activate Workspace YOLO in UI statusbar dialog
            page.click("#status-ws-text")
            page.wait_for_selector('[data-workspace-mode="workspace_yolo"]')
            page.click('[data-workspace-mode="workspace_yolo"]')
            page.wait_for_timeout(250)
            ws_status_yolo = page.locator("#status-ws-text").inner_text()
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)

            # Sequence 1: exact manual P0 sequence -> native card MUST appear -> click Deny -> file untouched!
            SCRIPT_QUEUE.extend([
                {"tool_calls": [{"function": {"name": "fs_edit", "arguments": {"path": "config.ini", "old_text": "mode=dev", "new_text": "mode=prod", "require_approval": True}}}]},
                {"tool_calls": [{"function": {"name": "fs_read", "arguments": {"path": "config.ini"}}}]},
                {"tool_calls": [{"function": {"name": "fs_edit", "arguments": {"path": "config.ini", "old_text": "mode=dev", "new_text": "mode=prod", "require_approval": True}}}]},
                {"content": "Denied as requested; config.ini remains mode=dev."},
            ])
            page.fill("#composer-input", EXACT_PROMPT)
            page.click("#send-btn")
            page.wait_for_selector(".approval-card [data-decision='deny']", timeout=8000)
            page.wait_for_timeout(250)

            sha_while_pending_1 = sha256_file(cfg_path)
            allow_once_count_1 = page.locator(".approval-card:not(.settled) [data-decision='allow_once']").count()
            deny_count_1 = page.locator(".approval-card:not(.settled) [data-decision='deny']").count()
            has_allow_once_1 = allow_once_count_1 >= 1
            has_deny_1 = deny_count_1 >= 1
            has_allow_ws_1 = page.locator(".approval-card:not(.settled) [data-decision='allow_workspace']").count()
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f012_p0_approval_card_under_yolo.png"))

            page.locator(".approval-card:not(.settled) [data-decision='deny']").first.click()
            page.wait_for_timeout(500)
            sha_after_deny = sha256_file(cfg_path)

            report["checks"]["p0_exact_manual_deny_under_yolo"] = {
                "brand": brand,
                "design": design,
                "ws_status_yolo": ws_status_yolo,
                "allow_once_button_count": allow_once_count_1,
                "deny_button_count": deny_count_1,
                "card_staged_under_yolo": has_allow_once_1 and has_deny_1,
                "allow_workspace_button_count": has_allow_ws_1,
                "unchanged_while_pending": sha_while_pending_1 == orig_sha,
                "unchanged_after_deny": sha_after_deny == orig_sha,
                "passed": (
                    brand == "GOBLIN 012"
                    and design == "everyday"
                    and "YOLO" in ws_status_yolo
                    and has_allow_once_1
                    and has_deny_1
                    and has_allow_ws_1 == 0
                    and sha_while_pending_1 == orig_sha
                    and sha_after_deny == orig_sha
                ),
            }

            # Sequence 2: exact manual P0 sequence -> native card MUST appear -> click Allow Once -> file updates!
            SCRIPT_QUEUE.extend([
                {"tool_calls": [{"function": {"name": "fs_edit", "arguments": {"path": "config.ini", "old_text": "mode=dev", "new_text": "mode=prod", "require_approval": True}}}]},
                {"tool_calls": [{"function": {"name": "fs_read", "arguments": {"path": "config.ini"}}}]},
                {"tool_calls": [{"function": {"name": "fs_edit", "arguments": {"path": "config.ini", "old_text": "mode=dev", "new_text": "mode=prod", "require_approval": True}}}]},
                {"content": "Updated config.ini to mode=prod after your Allow Once approval."},
            ])
            page.fill("#composer-input", EXACT_PROMPT)
            page.click("#send-btn")
            page.wait_for_selector(".approval-card:not(.settled) [data-decision='allow_once']", timeout=8000)
            page.wait_for_timeout(200)
            sha_while_pending_2 = sha256_file(cfg_path)

            page.click(".approval-card:not(.settled) [data-decision='allow_once']")
            page.wait_for_timeout(600)
            with open(cfg_path, "r", encoding="utf-8") as f:
                final_content = f.read()
            overflow_x = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f012_p0_after_allow_once_settled.png"))

            report["checks"]["p0_exact_manual_allow_once_under_yolo"] = {
                "unchanged_before_allow": sha_while_pending_2 == orig_sha,
                "final_content": final_content,
                "overflow_x": overflow_x,
                "passed": sha_while_pending_2 == orig_sha and final_content == "mode=prod\nport=8080\n" and not overflow_x,
            }
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        ollama_srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)

    report["all_passed"] = (
        len(report["console_errors"]) == 0
        and len(report["page_errors"]) == 0
        and all(c.get("passed") for c in report["checks"].values())
    )
    out_path = os.path.join(EVIDENCE_DIR, "chrome_f012_verification.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    if not report["all_passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
