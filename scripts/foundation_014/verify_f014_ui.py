import os
#!/usr/bin/env python3
"""
Real macOS Chrome Playwright Verification for FOUNDATION-014:
- Workstream A: Selected-chat restoration WITHOUT corrective click, both directions,
  across active/queued/completed chats, background completion never stealing selection,
  two independent tabs, stale/deleted selection fallback, drafts, attachments, scroll,
  and rapid A->B->C->B switches.
- Workstream E: Pending approval card stays immediately actionable; denied plan renders
  as compact collapsed <details> in Everyday & Detailed (expandable on click) and expanded
  full audit in Forensic; distinct non-error denial badge styling vs failure; Copy All intact.
"""
import http.server, json, os, shutil, socketserver, subprocess, tempfile, threading, time, urllib.request
from playwright.sync_api import sync_playwright

F14 = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-014")
EVID = f"{F14}/evidence/foundation_014"
os.makedirs(EVID, exist_ok=True)
OUT_JSON = f"{EVID}/chrome_f014_verification.json"

hold_stream_event = threading.Event()
stream_started_event = threading.Event()


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps({"models": [{"name": "mock-local:latest", "digest": "sha256:m14", "size": 100}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        if self.path == "/api/show":
            body = json.dumps({"capabilities": ["completion", "tools"], "model_info": {"general.context_length": 32768}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        payload = json.loads(raw) if raw else {}
        msgs = payload.get("messages", [])
        last_user = ""
        for m in reversed(msgs):
            if m.get("role") == "user":
                last_user = str(m.get("content", ""))
                break
        last_msg = msgs[-1] if msgs else {}

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()

        if "HOLD_STREAM_SLOW" in last_user:
            self.wfile.write((json.dumps({"model": "mock-local:latest", "message": {"role": "assistant", "content": "Part 1 streaming... "}, "done": False}) + "\n").encode())
            self.wfile.flush()
            stream_started_event.set()
            hold_stream_event.wait(timeout=10.0)
            self.wfile.write((json.dumps({"model": "mock-local:latest", "message": {"role": "assistant", "content": "Part 2 complete."}, "done": True, "done_reason": "stop"}) + "\n").encode())
            self.wfile.flush()
            return

        if "LONG_SCROLL_CONTENT" in last_user:
            long_text = "\n\n".join([f"Paragraph {i}: detailed verification text for detached scroll restoration testing." for i in range(1, 45)])
            self.wfile.write((json.dumps({"model": "mock-local:latest", "message": {"role": "assistant", "content": long_text}, "done": True, "done_reason": "stop"}) + "\n").encode())
            self.wfile.flush()
            return

        if "TRIGGER_DENY_APPROVAL" in last_user:
            if last_msg.get("role") != "tool":
                self.wfile.write((json.dumps({
                    "model": "mock-local:latest",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{"function": {"name": "fs_write", "arguments": {"path": "deny_ui.txt", "content": "NOPE", "mode": "create", "require_approval": True}}}],
                    },
                    "done": True,
                    "done_reason": "stop",
                }) + "\n").encode())
            else:
                self.wfile.write((json.dumps({
                    "model": "mock-local:latest",
                    "message": {"role": "assistant", "content": "Understood — your denial is final and deny_ui.txt was not created."},
                    "done": True,
                    "done_reason": "stop",
                }) + "\n").encode())
            self.wfile.flush()
            return

        self.wfile.write((json.dumps({"model": "mock-local:latest", "message": {"role": "assistant", "content": f"Reply to: {last_user[:40]}"}, "done": True, "done_reason": "stop"}) + "\n").encode())
        self.wfile.flush()


class ThreadedHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def api(base, path, method="GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"{base}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def wait_until(fn, timeout=12.0, step=0.05):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    raise RuntimeError("Timeout waiting for condition")


def health_ok(base):
    try:
        return api(base, "/healthz").get("ok")
    except Exception:
        return False


ollama_srv = ThreadedHTTP(("127.0.0.1", 0), MockOllama)
ollama_port = ollama_srv.server_address[1]
threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp(prefix="goblin-f014-ui-")
srv_proc = None
console_errors = []
page_errors = []

try:
    sock = socketserver.TCPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
    app_port = sock.server_address[1]
    sock.server_close()

    env = os.environ.copy()
    env.update({
        "GOBLIN_PORT": str(app_port),
        "GOBLIN_PROFILE_DIR": f"{tmp}/profile",
        "GOBLIN_WORKSPACE_BASE": f"{tmp}/workspace",
        "GOBLIN_OLLAMA_URL": f"http://127.0.0.1:{ollama_port}",
        "GOBLIN_LAB_CONTINUITY": "1",
        "GOBLIN_LAB_SELF_AWARENESS": "1",
        "GOBLIN_LAB_EVIDENCE_LEDGER": "1",
        "GOBLIN_LAB_APPEARANCE_TOOL": "1",
    })
    srv_proc = subprocess.Popen(["node", f"{F14}/src/server.mjs"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base))

    # Prepare 3 chats (C oldest, B middle, A newest)
    chat_c = api(base, "/api/chats", "POST", {"title": "Chat C Queued", "selected_model": "mock-local:latest", "tools_enabled": False})["chat"]
    time.sleep(0.03)
    chat_b = api(base, "/api/chats", "POST", {"title": "Chat B Viewed", "selected_model": "mock-local:latest", "tools_enabled": True})["chat"]
    time.sleep(0.03)
    chat_a = api(base, "/api/chats", "POST", {"title": "Chat A Streaming", "selected_model": "mock-local:latest", "tools_enabled": False})["chat"]

    # Put long scrollable conversation in Chat B & interaction in Chat A so Chat A is strictly newest (chats[0])
    api(base, f"/api/chats/{chat_b['id']}/messages", "POST", {"text": "LONG_SCROLL_CONTENT", "mode": "async"})
    wait_until(lambda: len(api(base, f"/api/chats/{chat_b['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat_b['id']}")["turns"][0]["status"] == "completed")
    api(base, f"/api/chats/{chat_a['id']}/messages", "POST", {"text": "Initial turn in A", "mode": "async"})
    wait_until(lambda: len(api(base, f"/api/chats/{chat_a['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat_a['id']}")["turns"][0]["status"] == "completed")

    # Create sample upload file for attachment survival check
    att_file = os.path.join(tmp, "draft_note.txt")
    with open(att_file, "w") as f:
        f.write("F014 attachment survival test\n")

    results = {"checks": {}}

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        ctx = browser.new_context(viewport={"width": 1280, "height": 820})
        page1 = ctx.new_page()
        page1.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page1.on("pageerror", lambda e: page_errors.append(str(e)))

        page1.goto(base, wait_until="domcontentloaded")
        page1.wait_for_selector(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        brand = page1.locator(".brand-tag").inner_text().strip()

        # --- CHECK A1: Explicit selection & reload WITHOUT corrective click (both directions + draft + attachment + scroll!) ---
        page1.click(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        wait_until(lambda: page1.locator(".chat-item.active").get_attribute("data-chat-id") == chat_b["id"])
        wait_until(lambda: "Paragraph 40:" in page1.locator("#messages-inner").inner_text())

        # Type unsent draft, attach file, and scroll up (detached scroll) in Chat B
        page1.fill("#composer-input", "Unsent draft in B surviving reload")
        page1.set_input_files("#file-input", att_file)
        page1.wait_for_selector("#pending-attachments .att-chip")
        page1.evaluate("() => { const s = document.getElementById('messages-scroll'); s.scrollTop = 120; s.dispatchEvent(new Event('scroll')); }")
        time.sleep(0.1)

        # Reload Tab 1 WITHOUT ANY CLICK! Must restore Chat B, draft, attachment, and detached scroll!
        page1.reload(wait_until="domcontentloaded")
        page1.wait_for_selector(".chat-item.active")
        wait_until(lambda: "Paragraph 40:" in page1.locator("#messages-inner").inner_text())
        page1.wait_for_selector("#pending-attachments .att-chip")
        active_after_reload_b = page1.locator(".chat-item.active").get_attribute("data-chat-id")
        draft_after_reload_b = page1.locator("#composer-input").input_value()
        scroll_after_reload_b = page1.evaluate("() => document.getElementById('messages-scroll').scrollTop")

        # Reverse direction: switch to Chat A, reload WITHOUT click -> stays on Chat A!
        page1.click(f'.chat-item[data-chat-id="{chat_a["id"]}"]')
        wait_until(lambda: page1.locator(".chat-item.active").get_attribute("data-chat-id") == chat_a["id"])
        page1.reload(wait_until="domcontentloaded")
        page1.wait_for_selector(".chat-item.active")
        time.sleep(0.25)
        active_after_reload_a = page1.locator(".chat-item.active").get_attribute("data-chat-id")

        results["checks"]["A1_reload_both_directions_draft_att_scroll"] = {
            "passed": (
                brand == "GOBLIN 014"
                and active_after_reload_b == chat_b["id"]
                and draft_after_reload_b == "Unsent draft in B surviving reload"
                and scroll_after_reload_b > 0
                and scroll_after_reload_b < 500
                and active_after_reload_a == chat_a["id"]
            ),
            "brand": brand,
            "active_after_reload_b": active_after_reload_b,
            "draft_preserved": draft_after_reload_b == "Unsent draft in B surviving reload",
            "scroll_after_reload_b": scroll_after_reload_b,
            "active_after_reload_a": active_after_reload_a,
        }

        # --- CHECK A2: Active streaming in Chat A + Queued Chat C while viewing Chat B; background completion NEVER steals selection; reload stays on B! ---
        page1.click(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        wait_until(lambda: page1.locator(".chat-item.active").get_attribute("data-chat-id") == chat_b["id"])
        hold_stream_event.clear()
        stream_started_event.clear()
        api(base, f"/api/chats/{chat_a['id']}/messages", "POST", {"text": "HOLD_STREAM_SLOW", "mode": "async"})
        stream_started_event.wait(timeout=8.0)
        api(base, f"/api/chats/{chat_c['id']}/messages", "POST", {"text": "Queued task in C", "mode": "async"})
        time.sleep(0.2)

        # Reload Tab 1 while Chat A is streaming and Chat C is queued -> MUST stay on Chat B!
        page1.reload(wait_until="domcontentloaded")
        page1.wait_for_selector(".chat-item.active")
        time.sleep(0.25)
        active_while_bg_streaming = page1.locator(".chat-item.active").get_attribute("data-chat-id")
        page1.screenshot(path=f"{EVID}/f014_selected_chat_b_preserved_on_reload.png")

        # Let Chat A and Chat C finish in background -> MUST NOT steal selection from Chat B!
        hold_stream_event.set()
        wait_until(lambda: len(api(base, f"/api/chats/{chat_c['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat_c['id']}")["turns"][0]["status"] == "completed")
        time.sleep(0.35)
        active_after_bg_done = page1.locator(".chat-item.active").get_attribute("data-chat-id")

        results["checks"]["A2_bg_streaming_and_completion_never_steals_selection"] = {
            "passed": active_while_bg_streaming == chat_b["id"] and active_after_bg_done == chat_b["id"],
            "active_while_bg_streaming": active_while_bg_streaming,
            "active_after_bg_done": active_after_bg_done,
        }

        # --- CHECK A3: Two independent tabs (Tab 1 stays on Chat B, Tab 2 stays on Chat C across independent reloads!) ---
        page2 = ctx.new_page()
        page2.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page2.on("pageerror", lambda e: page_errors.append(str(e)))
        page2.goto(base, wait_until="domcontentloaded")
        page2.wait_for_selector(f'.chat-item[data-chat-id="{chat_c["id"]}"]')
        page2.click(f'.chat-item[data-chat-id="{chat_c["id"]}"]')
        wait_until(lambda: page2.locator(".chat-item.active").get_attribute("data-chat-id") == chat_c["id"])

        # Rapid A->B->C->B switches on Tab 1 end cleanly on Chat B
        page1.click(f'.chat-item[data-chat-id="{chat_a["id"]}"]')
        page1.click(f'.chat-item[data-chat-id="{chat_c["id"]}"]')
        page1.click(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        wait_until(lambda: page1.locator(".chat-item.active").get_attribute("data-chat-id") == chat_b["id"])

        # Reload BOTH tabs without clicking!
        page1.reload(wait_until="domcontentloaded")
        page2.reload(wait_until="domcontentloaded")
        page1.wait_for_selector(".chat-item.active")
        page2.wait_for_selector(".chat-item.active")
        time.sleep(0.3)
        tab1_after = page1.locator(".chat-item.active").get_attribute("data-chat-id")
        tab2_after = page2.locator(".chat-item.active").get_attribute("data-chat-id")

        results["checks"]["A3_two_independent_tabs_and_rapid_switch"] = {
            "passed": tab1_after == chat_b["id"] and tab2_after == chat_c["id"],
            "tab1_restored": tab1_after,
            "tab2_restored": tab2_after,
        }

        # --- CHECK A4: Stale/deleted selection fallback (corrupted sessionStorage + cross-tab deletion!) ---
        page2.evaluate("() => sessionStorage.setItem('vool_goblin_selected_chat_v1', 'chat_stale_deleted_999')")
        page2.reload(wait_until="domcontentloaded")
        page2.wait_for_selector(".chat-item.active")
        time.sleep(0.25)
        stale_fallback_id = page2.locator(".chat-item.active").get_attribute("data-chat-id")
        valid_ids = {chat_a["id"], chat_b["id"], chat_c["id"]}

        # Select Chat C in Tab 2, then delete Chat C via API -> Tab 2 must fall back cleanly to valid chat!
        page2.click(f'.chat-item[data-chat-id="{chat_c["id"]}"]')
        wait_until(lambda: page2.locator(".chat-item.active").get_attribute("data-chat-id") == chat_c["id"])
        api(base, f"/api/chats/{chat_c['id']}", "DELETE")
        wait_until(lambda: page2.locator(".chat-item.active").get_attribute("data-chat-id") in {chat_a["id"], chat_b["id"]})
        deleted_fallback_id = page2.locator(".chat-item.active").get_attribute("data-chat-id")
        page2.close()

        results["checks"]["A4_stale_and_deleted_fallback"] = {
            "passed": stale_fallback_id in valid_ids and deleted_fallback_id in {chat_a["id"], chat_b["id"]},
            "stale_fallback_id": stale_fallback_id,
            "deleted_fallback_id": deleted_fallback_id,
        }

        # --- CHECK E: Pending approval actionable -> Deny -> compact collapsed <details> in Everyday/Detailed, expanded in Forensic, distinct non-error styling, Copy All intact ---
        page1.click(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        wait_until(lambda: page1.locator(".chat-item.active").get_attribute("data-chat-id") == chat_b["id"])
        api(base, f"/api/chats/{chat_b['id']}/messages", "POST", {"text": "TRIGGER_DENY_APPROVAL", "mode": "async"})
        page1.wait_for_selector('.approval-card:not(.plan-settled) button[data-decision="deny"]')
        pending_tag = page1.locator('.approval-card:not(.plan-settled)').first.evaluate("el => el.tagName.toLowerCase()")

        # Click Deny on the pending card
        page1.click('.approval-card:not(.plan-settled) button[data-decision="deny"]')
        wait_until(lambda: page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').count() >= 1)
        time.sleep(0.25)

        denied_det = page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').first
        collapsed_in_everyday = denied_det.evaluate("el => el.open === false")
        denied_badge_color = denied_det.locator(".plan-status-badge.plan-denied").evaluate("el => getComputedStyle(el).color")
        # Compare against red --danger color token to confirm denial != failure visually!
        danger_color = page1.evaluate("() => { const d = document.createElement('span'); d.className='plan-status-badge plan-failed'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; }")

        page1.screenshot(path=f"{EVID}/f014_denied_compact_everyday.png")

        # Also confirm collapsed in Detailed disclosure mode!
        page1.click('.fb-disclosure-dial button[data-disclosure="detailed"]')
        time.sleep(0.15)
        collapsed_in_detailed = page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').first.evaluate("el => el.open === false")

        # Click summary to expand in Detailed!
        page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').first.locator("summary").click()
        expanded_on_click = page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').first.evaluate("el => el.open === true")

        # Switch disclosure dial to Forensic -> resolved record MUST open automatically with full preimage/digest audit!
        page1.click('.fb-disclosure-dial button[data-disclosure="forensic"]')
        time.sleep(0.2)
        forensic_det = page1.locator('details.approval-record-disclosure[data-plan-status="denied"]').first
        open_in_forensic = forensic_det.evaluate("el => el.open === true")
        forensic_has_audit = "Plan digest:" in forensic_det.inner_text() and "Expected preimage:" in forensic_det.inner_text()
        page1.screenshot(path=f"{EVID}/f014_denied_expanded_forensic.png")

        # Check horizontal overflow & Copy All export endpoint
        horiz_overflow = page1.evaluate("() => document.documentElement.scrollWidth > window.innerWidth + 1")
        exp_data = api(base, f"/api/chats/{chat_b['id']}/export")
        copy_all_ok = "denied_by_user" in exp_data.get("markdown", "") and "action_denied" in exp_data.get("markdown", "")

        results["checks"]["E_resolved_approval_disclosure_and_denial_distinction"] = {
            "passed": (
                pending_tag == "div"
                and collapsed_in_everyday
                and collapsed_in_detailed
                and expanded_on_click
                and open_in_forensic
                and forensic_has_audit
                and denied_badge_color != danger_color
                and not horiz_overflow
                and copy_all_ok
            ),
            "pending_tag": pending_tag,
            "collapsed_in_everyday": collapsed_in_everyday,
            "collapsed_in_detailed": collapsed_in_detailed,
            "expanded_on_click": expanded_on_click,
            "open_in_forensic": open_in_forensic,
            "forensic_has_audit": forensic_has_audit,
            "denied_badge_color": denied_badge_color,
            "failure_danger_color": danger_color,
            "denial_distinct_from_failure_color": denied_badge_color != danger_color,
            "horizontal_overflow": horiz_overflow,
            "copy_all_preserved": copy_all_ok,
        }

        browser.close()

    results["console_errors"] = console_errors
    results["page_errors"] = page_errors
    results["all_passed"] = (
        len(console_errors) == 0
        and len(page_errors) == 0
        and all(c.get("passed") for c in results["checks"].values())
    )
    with open(OUT_JSON, "w") as f:
        json.dump(results, f, indent=2)
    print(json.dumps(results, indent=2))
    assert results["all_passed"], "One or more F014 Chrome verification checks failed!"
finally:
    if srv_proc:
        srv_proc.terminate()
        srv_proc.wait(timeout=5)
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
