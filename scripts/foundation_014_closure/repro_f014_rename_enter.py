import os
#!/usr/bin/env python3
"""Reproduces the chat rename Enter-key bug on UNTOUCHED frozen FOUNDATION-014 code."""
import http.server, json, os, shutil, socketserver, subprocess, tempfile, threading, time, urllib.request
from playwright.sync_api import sync_playwright

F14C = os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-014-CLOSURE")
OUT_JSON = f"{F14C}/evidence/foundation_014_closure/repro_f014_rename_enter.json"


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
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"capabilities": ["completion"], "model_info": {"general.context_length": 32768}}).encode())


class ThreadedHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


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
    raise RuntimeError("Timeout")


def health_ok(base):
    try:
        return api(base, "/healthz").get("ok")
    except Exception:
        return False


ollama_srv = ThreadedHTTP(("127.0.0.1", 0), MockOllama)
ollama_port = ollama_srv.server_address[1]
threading.Thread(target=ollama_srv.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp(prefix="goblin-f014c-repro-rename-")
srv_proc = None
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
    })
    srv_proc = subprocess.Popen(["node", f"{F14C}/src/server.mjs"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    base = f"http://127.0.0.1:{app_port}"
    wait_until(lambda: health_ok(base))

    chat = api(base, "/api/chats", "POST", {"title": "Original Title", "selected_model": "mock-local:latest"})["chat"]

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.goto(base, wait_until="domcontentloaded")
        page.wait_for_selector(f'.chat-item[data-chat-id="{chat["id"]}"]')

        # Open rename dialog, type new title, press Enter
        page.click(f'.chat-item[data-chat-id="{chat["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector('#rename-dialog[open]')
        page.fill("#rename-input", "Renamed Via Enter")
        page.locator("#rename-input").press("Enter")
        time.sleep(0.3)
        title_after_enter = api(base, f"/api/chats/{chat['id']}")["chat"]["title"]

        # Now open again and click Save button
        page.click(f'.chat-item[data-chat-id="{chat["id"]}"] button[title="Rename chat"]')
        page.wait_for_selector('#rename-dialog[open]')
        page.fill("#rename-input", "Renamed Via Save Button")
        page.click('#rename-dialog button[value="save"]')
        wait_until(lambda: api(base, f"/api/chats/{chat['id']}")["chat"]["title"] == "Renamed Via Save Button")
        title_after_save = api(base, f"/api/chats/{chat['id']}")["chat"]["title"]
        browser.close()

    out = {
        "baseline_commit": "68d1d9d8ad5047c920aac3ca1502b6e247b995ca",
        "initial_title": "Original Title",
        "title_after_enter_key": title_after_enter,
        "title_after_save_button": title_after_save,
        "defect_reproduced_enter_failed_while_save_succeeded": (
            title_after_enter == "Original Title" and title_after_save == "Renamed Via Save Button"
        ),
        "root_cause": "In public/index.html #rename-form, <button value=\"cancel\" type=\"submit\" formnovalidate> precedes <button value=\"save\" type=\"submit\">; implicit HTML form submission on Enter invokes the first submit button (Cancel).",
    }
    with open(OUT_JSON, "w") as f:
        json.dump(out, f, indent=2)
    print(json.dumps(out, indent=2))
finally:
    if srv_proc:
        srv_proc.terminate()
        srv_proc.wait(timeout=5)
    ollama_srv.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
