#!/usr/bin/env python3
"""
Real macOS Chrome Playwright verification for FOUNDATION-011 Phase 2 Reliability:
- Brand GOBLIN 011 + Everyday presentation intact
- Workspace Mode dialog (Ask / YOLO / Revoke)
- Large 138KB attachment upload, chip lifecycle, reload persistence, nested OL rendering
- Personal Memory Cloud Scoped Consent UI:
  * Default exclude_all disclosure text
  * Opt-in ordinary_only -> Scope for 24h -> visible expiry status -> Revoke cloud consent -> reverts cleanly to exclude_all
- Zero console errors, zero page errors, zero horizontal overflow
"""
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

REPO = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-011")
EVIDENCE_DIR = os.path.join(REPO, "evidence", "foundation_011")
os.makedirs(EVIDENCE_DIR, exist_ok=True)


class MockOllamaHandler(BaseHTTPRequestHandler):
    call_idx = 0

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
            MockOllamaHandler.call_idx += 1
            idx = MockOllamaHandler.call_idx
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()

            def write_chunk(obj):
                self.wfile.write((json.dumps(obj) + "\n").encode("utf-8"))
                self.wfile.flush()

            if idx == 1:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": "", "thinking": "Inspecting large 138KB attachment..."}, "done": False})
                time.sleep(0.8)
                md = (
                    "Verified large attachment summary:\n\n"
                    "1. Line count verified\n"
                    "   - Total lines: 1,200\n"
                    "   - Final token: `FINAL-UI-9912`\n"
                    "2. Hash intact\n"
                    "   - Zero workspace copies created\n"
                    "3. Reload safe\n"
                )
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": md}, "done": False})
            else:
                write_chunk({"model": "qwen3.5:9b", "message": {"role": "assistant", "content": "Follow-up complete."}, "done": False})

            write_chunk({
                "model": "qwen3.5:9b",
                "message": {"role": "assistant", "content": ""},
                "done": True,
                "done_reason": "stop",
                "prompt_eval_count": 1200,
                "eval_count": 80,
                "total_duration": 180000000,
                "load_duration": 1000000,
                "prompt_eval_duration": 40000000,
                "eval_duration": 130000000,
            })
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
    tmp = tempfile.mkdtemp(prefix="goblin-f011-ui-")
    ollama_srv = HTTPServer(("127.0.0.1", 0), MockOllamaHandler)
    ollama_port = ollama_srv.server_address[1]
    t = threading.Thread(target=ollama_srv.serve_forever, daemon=True)
    t.start()

    goblin_port = 41898
    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(goblin_port),
        "GOBLIN_PROFILE_DIR": os.path.join(tmp, "profile"),
        "GOBLIN_WORKSPACE_BASE": os.path.join(tmp, "workspace"),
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
        large_txt = os.path.join(tmp, "large_138kb.txt")
        with open(large_txt, "w", encoding="utf-8") as f:
            for i in range(1, 1200):
                f.write(f"LINE-{i:04d}: " + ("payload " * 13) + "\n")
            f.write("LINE-1200: FINAL-UI-9912\n")
        large_size = os.path.getsize(large_txt)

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

            # 1. Check brand & Everyday baseline + Workspace YOLO dialog
            brand = page.locator(".brand-tag").inner_text().strip()
            design = page.evaluate("document.documentElement.dataset.design")
            page.click("#status-ws-text")
            page.wait_for_selector('[data-workspace-mode="workspace_yolo"]')
            page.click('[data-workspace-mode="workspace_yolo"]')
            page.wait_for_timeout(200)
            ws_yolo = page.locator("#status-ws-text").inner_text()
            page.click('[data-workspace-mode="ask"]')
            page.wait_for_timeout(200)
            ws_ask = page.locator("#status-ws-text").inner_text()
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)

            report["checks"]["brand_everyday_and_yolo"] = {
                "brand": brand,
                "design": design,
                "ws_yolo": ws_yolo,
                "ws_ask": ws_ask,
                "passed": brand == "GOBLIN 011" and design == "everyday" and ("YOLO" in ws_yolo) and ("YOLO" not in ws_ask),
            }

            # 2. Upload 138KB+ attachment, verify chip moves to user bubble & reload persistence
            page.set_input_files("#file-input", large_txt)
            page.wait_for_selector("#pending-attachments .att-chip")
            page.fill("#composer-input", "Inspect large_138kb.txt and confirm the last line.")
            page.click("#send-btn")
            page.wait_for_selector(".assistant-markdown ol", timeout=8000)
            page.wait_for_timeout(300)

            ol_count = page.locator(".assistant-markdown ol").count()
            ol_li_count = page.locator(".assistant-markdown > ol > li").count()
            user_chips_settled = page.locator(".turn-group .turn-attachments .att-chip").count()
            overflow_x = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f011_chat_large_attachment.png"))

            page.reload(wait_until="networkidle")
            page.wait_for_selector(".turn-group .turn-attachments .att-chip")
            chips_after_reload = page.locator(".turn-group .turn-attachments .att-chip").count()
            report["checks"]["large_attachment_ui_and_reload"] = {
                "file_bytes": large_size,
                "ol_count": ol_count,
                "ol_li_count": ol_li_count,
                "user_chips_settled": user_chips_settled,
                "chips_after_reload": chips_after_reload,
                "overflow_x": overflow_x,
                "passed": large_size > 130000 and ol_count == 1 and ol_li_count == 3 and user_chips_settled == 1 and chips_after_reload == 1 and not overflow_x,
            }

            # 3. Personal Memory Cloud Scoped Consent UI (default exclude_all -> opt-in -> Scope 24h -> Revoke)
            page.click("#rail-memory-btn")
            page.wait_for_selector("#policy-cloud-mem-select")
            default_val = page.locator("#policy-cloud-mem-select").input_value()
            default_status = page.locator("#cloud-consent-status-row").inner_text()
            revoke_hidden_default = page.locator("#cloud-consent-revoke-btn").count() == 0

            # Opt in to ordinary_only
            page.select_option("#policy-cloud-mem-select", "ordinary_only")
            page.wait_for_selector("#cloud-consent-24h-btn")
            page.click("#cloud-consent-24h-btn")
            page.wait_for_timeout(300)
            scoped_status = page.locator("#cloud-consent-status-row").inner_text()
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f011_cloud_memory_scoped_consent.png"))

            # Revoke cloud consent immediately
            page.click("#cloud-consent-revoke-btn")
            page.wait_for_timeout(300)
            revoked_val = page.locator("#policy-cloud-mem-select").input_value()
            revoked_status = page.locator("#cloud-consent-status-row").inner_text()
            revoke_hidden_after = page.locator("#cloud-consent-revoke-btn").count() == 0

            report["checks"]["cloud_memory_scoped_consent_ui"] = {
                "default_val": default_val,
                "default_status": default_status,
                "revoke_hidden_default": revoke_hidden_default,
                "scoped_status": scoped_status,
                "revoked_val": revoked_val,
                "revoked_status": revoked_status,
                "revoke_hidden_after": revoke_hidden_after,
                "passed": (
                    default_val == "exclude_all"
                    and "exclude_all" in default_status
                    and revoke_hidden_default
                    and "expires" in scoped_status.lower()
                    and revoked_val == "exclude_all"
                    and revoke_hidden_after
                ),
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
    out_path = os.path.join(EVIDENCE_DIR, "chrome_f011_verification.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    if not report["all_passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
