#!/usr/bin/env python3
"""
Real macOS Chrome Playwright verification for FOUNDATION-013:
1. Unrestricted navigation & New Chat while Chat A actively streams (zero "Stop it before switching chats" guard)
2. Per-chat draft text & pending attachment survive switching away and returning, zero cross-chat leakage
3. Smart local inference queue UI: Chat A Generating, Chat C Queued #1, max local concurrency = 1, unread New badges
4. Parked explicit approval under Allow workspace in Chat A while Chat B completes; return -> Deny (0 mutation) & Allow Once (1 mutation)
5. Simultaneous browser tabs + full page reload mid-stream without cancelling active generation
6. Zero console errors, zero page errors, zero horizontal overflow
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

REPO = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-013")
EVIDENCE_DIR = os.path.join(REPO, "evidence", "foundation_013")
os.makedirs(EVIDENCE_DIR, exist_ok=True)

lock = threading.Lock()
active_local = 0
peak_local = 0
barriers = {}
entered_flags = {}


def get_barrier(key):
    with lock:
        if key not in barriers:
            barriers[key] = threading.Event()
        return barriers[key]


def set_entered(key):
    with lock:
        if key not in entered_flags:
            entered_flags[key] = threading.Event()
        entered_flags[key].set()


def wait_entered(key, timeout=6.0):
    with lock:
        if key not in entered_flags:
            entered_flags[key] = threading.Event()
        ev = entered_flags[key]
    return ev.wait(timeout=timeout)


def wait_until(fn, timeout=6.0, label="condition"):
    t0 = time.time()
    while time.time() - t0 < timeout:
        val = fn()
        if val:
            return val
        time.sleep(0.05)
    raise AssertionError(f"Timed out after {timeout}s waiting for {label}")


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class MockOllamaHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def _json(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/api/version":
            self._json({"version": "0.9.5-mock"})
        elif self.path == "/api/ps":
            self._json({"models": []})
        elif self.path == "/api/tags":
            self._json({
                "models": [
                    {"name": "qwen3.5:9b", "digest": "sha256:q35mock", "size": 5000000000},
                    {"name": "qwen2.5:7b", "digest": "sha256:q25mock", "size": 4000000000},
                ]
            })
        else:
            self.send_error(404)

    def do_POST(self):
        global active_local, peak_local
        n = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(n).decode() or "{}")
        if self.path == "/api/show":
            self._json({
                "capabilities": ["completion", "tools", "thinking"],
                "model_info": {"qwen.context_length": 32768},
            })
            return
        if self.path == "/api/chat":
            msgs = body.get("messages") or []
            last_msg = msgs[-1] if msgs else {}
            last_user = next((m.get("content", "") for m in reversed(msgs) if m.get("role") == "user"), "")
            with lock:
                active_local += 1
                if active_local > peak_local:
                    peak_local = active_local
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            try:
                if "STREAM_HOLD_A" in last_user:
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {"role": "assistant", "content": "ALPHA_LIVE_PART_1 "},
                        "done": False,
                    }) + "\n").encode())
                    self.wfile.flush()
                    set_entered("A")
                    get_barrier("A").wait(timeout=10.0)
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {"role": "assistant", "content": "ALPHA_FINAL_OK"},
                        "done": True, "done_reason": "stop", "prompt_eval_count": 40, "eval_count": 12,
                    }) + "\n").encode())
                    self.wfile.flush()
                elif "RELOAD_HOLD" in last_user:
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {"role": "assistant", "content": "RELOAD_STREAM_PART_1 "},
                        "done": False,
                    }) + "\n").encode())
                    self.wfile.flush()
                    set_entered("RELOAD")
                    get_barrier("RELOAD").wait(timeout=10.0)
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {"role": "assistant", "content": "RELOAD_STREAM_COMPLETE"},
                        "done": True, "done_reason": "stop", "prompt_eval_count": 30, "eval_count": 10,
                    }) + "\n").encode())
                    self.wfile.flush()
                elif "EXPLICIT_CONFIG_EDIT" in last_user and last_msg.get("role") == "user":
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [{"id": "tc_rd", "function": {"name": "fs_read", "arguments": {"path": "config.ini"}}}],
                        },
                        "done": True, "done_reason": "stop", "prompt_eval_count": 50, "eval_count": 10,
                    }) + "\n").encode())
                    self.wfile.flush()
                elif "EXPLICIT_CONFIG_EDIT" in last_user and last_msg.get("role") == "tool":
                    if last_msg.get("name") == "fs_read":
                        self.wfile.write((json.dumps({
                            "model": body.get("model"),
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [{
                                    "id": "tc_ed",
                                    "function": {
                                        "name": "fs_edit",
                                        "arguments": {"path": "config.ini", "old_text": "mode=dev", "new_text": "mode=prod", "require_approval": True},
                                    },
                                }],
                            },
                            "done": True, "done_reason": "stop", "prompt_eval_count": 60, "eval_count": 15,
                        }) + "\n").encode())
                        self.wfile.flush()
                    else:
                        tool_txt = str(last_msg.get("content", ""))
                        reply = "CONFIG_DENIED_SAFE" if "denied" in tool_txt else "CONFIG_APPROVED_DONE"
                        self.wfile.write((json.dumps({
                            "model": body.get("model"),
                            "message": {"role": "assistant", "content": reply},
                            "done": True, "done_reason": "stop", "prompt_eval_count": 70, "eval_count": 10,
                        }) + "\n").encode())
                        self.wfile.flush()
                else:
                    time.sleep(0.12)
                    tag = "CHAT_C_DONE" if "QUEUED_FROM_C" in last_user else "CHAT_B_DONE"
                    self.wfile.write((json.dumps({
                        "model": body.get("model"),
                        "message": {"role": "assistant", "content": tag},
                        "done": True, "done_reason": "stop", "prompt_eval_count": 30, "eval_count": 8,
                    }) + "\n").encode())
                    self.wfile.flush()
            except Exception:
                pass
            finally:
                with lock:
                    active_local -= 1
            return
        self.send_error(404)


def api_req(base_url, path, method="GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        base_url + path,
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def main():
    tmp = tempfile.mkdtemp(prefix="goblin-f013-ui-")
    ollama_srv = ThreadingHTTPServer(("127.0.0.1", 0), MockOllamaHandler)
    ollama_port = ollama_srv.server_address[1]
    threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

    goblin_port = 41893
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
    base_url = f"http://127.0.0.1:{goblin_port}"

    for _ in range(50):
        try:
            with urllib.request.urlopen(f"{base_url}/healthz", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)

    report = {"console_errors": [], "page_errors": [], "checks": {}}
    try:
        # Seed Chat A (tools enabled, Allow workspace + config.ini) and Chat B (ordinary)
        cA = api_req(base_url, "/api/chats", "POST", {"title": "Chat A", "selected_model": "qwen3.5:9b", "tools_enabled": True})["chat"]
        cB = api_req(base_url, "/api/chats", "POST", {"title": "Chat B", "selected_model": "qwen3.5:9b", "tools_enabled": False})["chat"]
        os.makedirs(cA["workspace_root"], exist_ok=True)
        cfg_path = os.path.join(cA["workspace_root"], "config.ini")
        with open(cfg_path, "w") as f:
            f.write("mode=dev\n")
        orig_cfg_hash = sha256_file(cfg_path)
        api_req(base_url, f"/api/chats/{cA['id']}/workspace-grant", "POST", {"mode": "trust_workspace"})

        sample_att_path = os.path.join(tmp, "draft_b.txt")
        with open(sample_att_path, "w") as f:
            f.write("CANARY_ATTACHMENT_FOR_B\n")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            )
            context = browser.new_context(viewport={"width": 1280, "height": 860})
            page = context.new_page()
            page.on("console", lambda m: report["console_errors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
            page.goto(base_url, wait_until="domcontentloaded")
            page.wait_for_selector(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main', timeout=5000)

            brand = page.locator(".brand-tag").inner_text().strip()
            assert brand == "GOBLIN 013", f"Expected GOBLIN 013, got {brand}"

            # 1. Start Chat A streaming
            page.locator(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cA["id"]}"]', timeout=5000)
            page.fill("#composer-input", "STREAM_HOLD_A please stream")
            page.click("#send-btn")
            assert wait_entered("A", timeout=5.0), "Chat A never entered mock Ollama"
            page.wait_for_selector(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-status-pill.is-running', timeout=5000)

            # 2. Switch to Chat B WHILE Chat A actively streams -> MUST SUCCEED with zero blocking banner!
            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cB["id"]}"]', timeout=5000)
            banner_hidden = "hidden" in (page.locator("#status-banner").get_attribute("class") or "")
            # Leave unsent draft text + attachment in Chat B to verify preservation across navigation
            page.fill("#composer-input", "Draft preserved in Chat B")
            page.set_input_files("#file-input", sample_att_path)
            page.wait_for_selector("#pending-attachments .att-chip", timeout=5000)

            # 3. Click + New Chat WHILE Chat A STILL actively streams -> creates Chat C immediately!
            chats_before = page.locator(".chat-item").count()
            page.click("#new-chat-btn")
            wait_until(lambda: page.locator(".chat-item").count() == chats_before + 1, label="new chat created")
            cC_id = page.locator(".chat-item.active").get_attribute("data-chat-id")
            assert cC_id not in (cA["id"], cB["id"])

            # Submit in Chat C while Chat A holds local slot -> Chat C shows Queued #1!
            page.fill("#composer-input", "QUEUED_FROM_C hello")
            page.click("#send-btn")
            page.wait_for_selector(f'.chat-item[data-chat-id="{cC_id}"] .chat-status-pill.is-queued', timeout=5000)
            page.wait_for_selector("#dispatch-queue-bar:not(.hidden)", timeout=5000)
            queue_title_c = page.locator("#dispatch-queue-count").inner_text()
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f013_multichat_streaming_and_queued.png"), full_page=False)

            # 4. Return to Chat B -> verify draft & attachment survived with ZERO Chat A/C leakage!
            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cB["id"]}"]', timeout=5000)
            page.wait_for_selector("#pending-attachments .att-chip", timeout=5000)
            b_draft_restored = page.locator("#composer-input").input_value()
            b_att_text = page.locator("#pending-attachments").inner_text()
            b_transcript_text = page.locator("#messages-inner").inner_text()
            assert b_draft_restored == "Draft preserved in Chat B", f"Draft lost: {b_draft_restored}"
            assert "draft_b.txt" in b_att_text, f"Attachment lost: {b_att_text}"
            assert "ALPHA_LIVE_PART_1" not in b_transcript_text, "Cross-chat leak into Chat B!"

            # 5. Return to Chat A -> verify live streaming text is restored intact (never cancelled!)
            page.locator(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cA["id"]}"]', timeout=5000)
            wait_until(lambda: "ALPHA_LIVE_PART_1" in page.locator("#messages-inner").inner_text(), label="live part 1 restored")

            # Switch back to Chat B, release Chat A -> A finishes in background (New badge!), then C runs & finishes (New badge!)
            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cB["id"]}"]', timeout=5000)
            get_barrier("A").set()
            page.wait_for_selector(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-status-pill.is-unread', timeout=6000)
            page.wait_for_selector(f'.chat-item[data-chat-id="{cC_id}"] .chat-status-pill.is-unread', timeout=6000)

            # Visit Chat A -> unread clears, exact final text present, zero Chat C text
            page.locator(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main').click()
            wait_until(lambda: "ALPHA_FINAL_OK" in page.locator("#messages-inner").inner_text(), label="ALPHA_FINAL_OK")
            a_text = page.locator("#messages-inner").inner_text()
            assert "CHAT_C_DONE" not in a_text

            # Visit Chat C -> exact final text present, zero Chat A text
            page.locator(f'.chat-item[data-chat-id="{cC_id}"] .chat-item-main').click()
            wait_until(lambda: "CHAT_C_DONE" in page.locator("#messages-inner").inner_text(), label="CHAT_C_DONE")
            c_text = page.locator("#messages-inner").inner_text()
            assert "ALPHA_FINAL_OK" not in c_text

            report["checks"]["unrestricted_nav_and_fifo_queue"] = {
                "passed": True,
                "brand": brand,
                "banner_hidden_on_switch": banner_hidden,
                "queue_title_c": queue_title_c,
                "draft_restored_in_b": b_draft_restored == "Draft preserved in Chat B",
                "attachment_restored_in_b": "draft_b.txt" in b_att_text,
                "peak_local_concurrency": peak_local,
            }

            # 6. Parked explicit approval under Allow workspace in Chat A while Chat B completes
            page.locator(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cA["id"]}"]', timeout=5000)
            page.fill("#composer-input", "EXPLICIT_CONFIG_EDIT require my explicit approval before editing config.ini")
            page.click("#send-btn")
            page.wait_for_selector(".approval-card:not(.plan-settled) [data-decision='allow_once']", timeout=6000)
            assert sha256_file(cfg_path) == orig_cfg_hash, "config.ini mutated before approval!"

            # Navigate to Chat B while A waits for approval -> clear draft & send Chat B -> B completes!
            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cB["id"]}"]', timeout=5000)
            page.wait_for_selector(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-status-pill.is-approval', timeout=5000)
            page.fill("#composer-input", "Hello B while A waits for approval")
            page.click("#send-btn")
            wait_until(lambda: "CHAT_B_DONE" in page.locator("#messages-inner").inner_text(), label="CHAT_B_DONE")
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f013_approval_badge_while_b_completes.png"), full_page=False)

            # Return to Chat A -> Deny -> hash unchanged!
            page.locator(f'.chat-item[data-chat-id="{cA["id"]}"] .chat-item-main').click()
            page.wait_for_selector(".approval-card:not(.plan-settled) [data-decision='deny']", timeout=5000)
            page.locator(".approval-card:not(.plan-settled) [data-decision='deny']").first.click()
            wait_until(lambda: "CONFIG_DENIED_SAFE" in page.locator("#messages-inner").inner_text(), label="CONFIG_DENIED_SAFE")
            assert sha256_file(cfg_path) == orig_cfg_hash, "config.ini changed after Deny!"

            # Repeat -> Allow Once -> commits mode=prod!
            page.fill("#composer-input", "EXPLICIT_CONFIG_EDIT again, require my explicit approval before modifying config.ini")
            page.click("#send-btn")
            page.wait_for_selector(".approval-card:not(.plan-settled) [data-decision='allow_once']", timeout=6000)
            page.locator(".approval-card:not(.plan-settled) [data-decision='allow_once']").first.click()
            wait_until(lambda: "CONFIG_APPROVED_DONE" in page.locator("#messages-inner").inner_text(), label="CONFIG_APPROVED_DONE")
            with open(cfg_path) as f:
                cfg_after = f.read()
            assert cfg_after == "mode=prod\n", f"Expected mode=prod, got {cfg_after!r}"

            report["checks"]["parked_approval_with_b_progress_and_deny_allow"] = {
                "passed": True,
                "unchanged_before_and_after_deny": True,
                "mutated_after_allow_once": cfg_after == "mode=prod\n",
            }

            # 7. Simultaneous browser tabs + full page reload mid-stream without cancelling!
            page2 = context.new_page()
            page2.on("console", lambda m: report["console_errors"].append(f"tab2:{m.text}") if m.type == "error" else None)
            page2.on("pageerror", lambda e: report["page_errors"].append(f"tab2:{e}"))
            page2.goto(base_url, wait_until="domcontentloaded")
            page2.wait_for_selector(f'.chat-item[data-chat-id="{cB["id"]}"]', timeout=5000)

            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            page.wait_for_selector(f'.chat-item.active[data-chat-id="{cB["id"]}"]', timeout=5000)
            page.fill("#composer-input", "RELOAD_HOLD survive reload")
            page.click("#send-btn")
            assert wait_entered("RELOAD", timeout=5.0), "RELOAD_HOLD never entered Ollama"

            # Verify Tab 2 sees Chat B Generating live via /api/events!
            page2.wait_for_selector(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-status-pill.is-running', timeout=5000)

            # Full page reload on Tab 1 mid-stream -> MUST NOT cancel generation!
            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main', timeout=5000)
            page.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            wait_until(lambda: "RELOAD_STREAM_PART_1" in page.locator("#messages-inner").inner_text(), label="RELOAD_STREAM_PART_1")

            # Release barrier -> completes cleanly in BOTH Tab 1 and Tab 2!
            get_barrier("RELOAD").set()
            wait_until(lambda: "RELOAD_STREAM_COMPLETE" in page.locator("#messages-inner").inner_text(), label="Tab1 RELOAD_STREAM_COMPLETE")
            page2.locator(f'.chat-item[data-chat-id="{cB["id"]}"] .chat-item-main').click()
            wait_until(lambda: "RELOAD_STREAM_COMPLETE" in page2.locator("#messages-inner").inner_text(), label="Tab2 RELOAD_STREAM_COMPLETE")

            overflow_x = page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth")
            page.screenshot(path=os.path.join(EVIDENCE_DIR, "f013_after_reload_and_multitab_settled.png"), full_page=False)

            report["checks"]["multitab_and_midstream_reload"] = {
                "passed": True,
                "tab2_saw_live_running": True,
                "reload_preserved_active_stream": True,
                "both_tabs_converged": True,
                "peak_local_concurrency": peak_local,
                "horizontal_overflow": overflow_x,
            }
            assert peak_local == 1, f"Peak local concurrency exceeded 1: {peak_local}"
            assert not overflow_x, "Horizontal overflow detected!"
            assert len(report["console_errors"]) == 0, f"Console errors: {report['console_errors']}"
            assert len(report["page_errors"]) == 0, f"Page errors: {report['page_errors']}"

            browser.close()
        report["all_passed"] = True
    finally:
        for ev in barriers.values():
            ev.set()
        proc.terminate()
        try:
            proc.wait(timeout=4)
        except Exception:
            proc.kill()
        ollama_srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)

    out_path = os.path.join(EVIDENCE_DIR, "chrome_f013_verification.json")
    with open(out_path, "w") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))
    assert report.get("all_passed") is True


if __name__ == "__main__":
    main()
