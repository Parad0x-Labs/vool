import os
#!/usr/bin/env python3
"""Reproduces Workstream A (selected-chat reload restoration defect) on untouched FOUNDATION-013 code."""
import http.server, json, os, shutil, socketserver, subprocess, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

F14 = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-014")
OUT_JSON = f"{F14}/evidence/foundation_014/repro_f013_ui_selection.json"
OUT_PNG = f"{F14}/evidence/foundation_014/repro_f013_reload_snapped_back.png"


class MockOllama(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api/tags":
            body = json.dumps({"models": [{"name": "mock-local:latest", "digest": "sha256:m1", "size": 100}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if self.path == "/api/show":
            body = json.dumps({"capabilities": ["completion", "tools"], "model_info": {"general.context_length": 32768}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        line = json.dumps({
            "model": "mock-local:latest",
            "message": {"role": "assistant", "content": "Hello from mock local"},
            "done": True,
            "done_reason": "stop",
        }) + "\n"
        self.wfile.write(line.encode())


def api(base, path, method="GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"{base}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def wait_until(fn, timeout=10.0, step=0.05):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    raise RuntimeError("Timeout waiting for condition")


def _health(base):
    try:
        return api(base, "/healthz").get("ok")
    except Exception:
        return False


class ThreadedHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


ollama_srv = ThreadedHTTP(("127.0.0.1", 0), MockOllama)
ollama_port = ollama_srv.server_address[1]
import threading
threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp(prefix="goblin-f014-repro-ui-")
srv_proc = None
try:
    port_sock = socketserver.TCPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler)
    app_port = port_sock.server_address[1]
    port_sock.server_close()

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
    wait_until(lambda: _health(base))

    chat_b = api(base, "/api/chats", "POST", {"title": "Chat B Viewed", "selected_model": "mock-local:latest", "tools_enabled": False})["chat"]
    time.sleep(0.05)
    chat_a = api(base, "/api/chats", "POST", {"title": "Chat A Last Interacted", "selected_model": "mock-local:latest", "tools_enabled": False})["chat"]
    # Interact in Chat A so Chat A is strictly newest (chats[0])
    api(base, f"/api/chats/{chat_a['id']}/messages", "POST", {"text": "Ping A", "mode": "async"})
    wait_until(lambda: len(api(base, f"/api/chats/{chat_a['id']}")["turns"]) == 1 and api(base, f"/api/chats/{chat_a['id']}")["turns"][0]["status"] == "completed")

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.goto(base, wait_until="domcontentloaded")
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        # User explicitly selects Chat B
        page.click(f'.chat-item[data-chat-id="{chat_b["id"]}"]')
        wait_until(lambda: page.locator(".chat-item.active").get_attribute("data-chat-id") == chat_b["id"])
        active_before_reload = page.locator(".chat-item.active").get_attribute("data-chat-id")

        # Reload page WITHOUT any corrective click!
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(".chat-item.active")
        time.sleep(0.3)
        active_after_reload = page.locator(".chat-item.active").get_attribute("data-chat-id")
        page.screenshot(path=OUT_PNG)
        browser.close()

    res = {
        "baseline_commit": "d71d6bade4c4ea4587f1c98b00281b6f8ccc1c3a",
        "chat_a_last_interacted": chat_a["id"],
        "chat_b_explicitly_selected": chat_b["id"],
        "active_before_reload": active_before_reload,
        "active_after_reload_without_click": active_after_reload,
        "defect_reproduced_snapped_back_to_chat_a": active_after_reload == chat_a["id"] and active_before_reload == chat_b["id"],
    }
    with open(OUT_JSON, "w") as f:
        json.dump(res, f, indent=2)
    print(json.dumps(res, indent=2))
finally:
    if srv_proc:
        srv_proc.terminate()
        srv_proc.wait(timeout=5)
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
