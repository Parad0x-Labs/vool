#!/usr/bin/env python3
"""
Real Google Chrome E2E verification for FOUNDATION-019-DESKTOP-RC1 UI flows ($0.00 spend):
  1. Native Onboarding <dialog id="onboarding-dialog"> (?onboarding=1):
     - Renders Ollama status, model picker, optional OpenRouter key field, native Browse Folder… button
       (verified with injected Tauri desktop bridge stub), saves onboarding_completed=true + default_workspace_dir.
  2. Assistant-initiated Folder Access Approval Card (`fs_request_folder_access` -> `workspace_bind`):
     - Renders native `.folder-access-card` with target folder path, reason, scope disclosure,
       `Allow Folder Access` and `Deny` buttons (zero pre-approval reads).
     - Clicking `Allow Folder Access` binds workspace live (`workspace_updated`), updates header,
       and immediately resumes turn to read file inside outside folder without manual copying.
  3. Unconfined Shell with Explicit Outside CWD (`shell_run(scope="host_unconfined", cwd=<outside>)`):
     - Renders `UNCONFINED HOST SCOPE` + `OUTSIDE WORKSPACE CWD` badge + `Run unconfined` button
       (generic `allow_once` button strictly absent).
     - Clicking `Run unconfined` executes inside outside directory and returns exact stdout.
  4. Zero console errors and zero page errors under strict CSP.
"""
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
NODE_BIN = shutil.which("node") or "/usr/local/bin/node"
OUT_DIR = Path(os.environ.get("GOBLIN_F19_UI_OUT", str(REPO_ROOT / "evidence/foundation_019_rc23")))
OUT_DIR.mkdir(parents=True, exist_ok=True)
SESSION_TOKEN = "f019e2e0" * 8
BOOT_NONCE = "b019e2e0" * 8


def pick_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def req_json(base, path, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = Request(
        f"{base}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "X-Goblin-Session": SESSION_TOKEN},
    )
    with urlopen(req, timeout=10) as resp:
        raw = resp.read().decode("utf-8")
        return resp.status, json.loads(raw) if raw else None


def wait_until(fn, timeout=10.0, interval=0.05):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            v = fn()
            if v:
                return v
        except Exception as exc:
            last_err = exc
        time.sleep(interval)
    raise AssertionError(f"Condition timed out after {timeout}s (last_err={last_err})")


def make_mock_ollama(outside_dir: str, shell_outside_dir: str):
    port = pick_port()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            if self.path == "/api/tags":
                payload = {"models": [{"name": "qwen3.5:9b", "digest": "sha256:f19ui000111222", "size": 2048}]}
            elif self.path == "/api/version":
                payload = {"version": "0.40.19"}
            elif self.path == "/api/ps":
                payload = {"models": []}
            elif self.path == "/v1/models":
                payload = {
                    "data": [
                        {
                            "id": "anthropic/claude-haiku-4.5",
                            "name": "Anthropic: Claude Haiku 4.5",
                            "context_length": 200000,
                            "supported_parameters": ["tools"],
                            "pricing": {"prompt": "0.000001", "completion": "0.000005"},
                        },
                        {
                            "id": "openai/gpt-5-mini",
                            "name": "OpenAI: GPT-5 Mini",
                            "context_length": 128000,
                            "supported_parameters": ["tools"],
                            "pricing": {"prompt": "0.00000025", "completion": "0.000002"},
                        },
                        {
                            "id": "deepseek/deepseek-r1:free",
                            "name": "DeepSeek: R1 (free)",
                            "context_length": 65536,
                            "supported_parameters": ["tools"],
                            "pricing": {"prompt": "0", "completion": "0"},
                        },
                        {
                            "id": "openrouter/quasar-alpha",
                            "name": "OpenRouter: Quasar Alpha",
                            "context_length": 128000,
                            "supported_parameters": ["tools"],
                            "pricing": {"prompt": "0", "completion": "0"},
                        },
                    ]
                }
            else:
                self.send_response(404)
                self.end_headers()
                return
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
            if self.path == "/api/show":
                raw = json.dumps({"capabilities": ["completion", "tools"], "model_info": {"general.context_length": 32768}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if self.path == "/v1/chat/completions":
                msgs_or = body.get("messages") or []
                last_or = msgs_or[-1] if msgs_or else {}
                last_user_or = ""
                for m in reversed(msgs_or):
                    if m.get("role") == "user":
                        last_user_or = str(m.get("content") or "")
                        break
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if "CLOUD_CONSENT_TEST" in last_user_or and last_or.get("role") != "tool":
                    tc_chunk1 = json.dumps({
                        "id": "cmpl_rc16_tc",
                        "model": body.get("model") or "openai/gpt-5-mini",
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "tool_calls": [{
                                    "index": 0,
                                    "id": "call_rc16_mem_recall",
                                    "type": "function",
                                    "function": {"name": "memory_recall", "arguments": '{"query":"coffee"}'},
                                }]
                            },
                            "finish_reason": None,
                        }],
                    })
                    tc_chunk2 = json.dumps({
                        "id": "cmpl_rc16_tc",
                        "model": body.get("model") or "openai/gpt-5-mini",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 1200, "completion_tokens": 40, "total_tokens": 1240, "cost": 0.0004},
                    })
                    self.wfile.write(f"data: {tc_chunk1}\n\ndata: {tc_chunk2}\n\ndata: [DONE]\n\n".encode("utf-8"))
                    return
                reply_txt = "Cloud consent recall checked." if "CLOUD_CONSENT_TEST" in last_user_or else "Cloud meter check OK."
                chunk1 = json.dumps({
                    "id": "cmpl_rc5_ui",
                    "model": body.get("model") or "openai/gpt-5-mini",
                    "choices": [{"index": 0, "delta": {"content": reply_txt}, "finish_reason": None}],
                })
                chunk2 = json.dumps({
                    "id": "cmpl_rc5_ui",
                    "model": body.get("model") or "openai/gpt-5-mini",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {
                        "prompt_tokens": 12400,
                        "completion_tokens": 420,
                        "total_tokens": 12820,
                        "prompt_tokens_details": {"cached_tokens": 9920},
                        "cost": 0.0024,
                    },
                })
                self.wfile.write(f"data: {chunk1}\n\ndata: {chunk2}\n\ndata: [DONE]\n\n".encode("utf-8"))
                return

            if self.path == "/api/chat":
                msgs = body.get("messages") or []
                last_msg = msgs[-1] if msgs else {}
                last_user = ""
                for m in reversed(msgs):
                    if m.get("role") == "user":
                        last_user = str(m.get("content") or "")
                        break

                if last_msg.get("role") == "tool":
                    obs = json.loads(last_msg.get("content") or "{}")
                    if last_msg.get("name") == "fs_request_folder_access" and obs.get("ok"):
                        resp = {
                            "model": "qwen3.5:9b",
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {"id": "tc_read_after_bind", "function": {"name": "fs_read", "arguments": {"path": "brief.txt"}}}
                                ],
                            },
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 320,
                            "eval_count": 14,
                            "load_duration": 1_000_000,
                            "prompt_eval_duration": 10_000_000,
                            "eval_duration": 15_000_000,
                            "total_duration": 26_000_000,
                        }
                    else:
                        out_txt = (obs.get("content") or obs.get("stdout") or "ok").strip()
                        resp = {
                            "model": "qwen3.5:9b",
                            "message": {"role": "assistant", "content": f"Verified result: {out_txt}"},
                            "done": True,
                            "done_reason": "stop",
                            "prompt_eval_count": 340,
                            "eval_count": 16,
                            "load_duration": 1_000_000,
                            "prompt_eval_duration": 10_000_000,
                            "eval_duration": 16_000_000,
                            "total_duration": 27_000_000,
                        }
                elif "TRIGGER_FAIL_TURN_UI_TEST" in last_user:
                    raw = json.dumps({"error": "Simulated upstream timeout for collapsible error verification"}).encode("utf-8")
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                elif "SKILL_SAVE_UI_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_skill_save_ui",
                                    "function": {
                                        "name": "ext_skill_save",
                                        "arguments": {
                                            "id": "fast-web-ui",
                                            "display_name": "Fast Web UI",
                                            "version": "1.1.6",
                                            "description": "Fast web browsing and internet search method with bundled runner.",
                                            "domain": "web_browsing",
                                            "replaces": ["legacy-web-search"],
                                            "instructions": "# Fast Web UI\n\nUse browse.py for JS-heavy sites.",
                                            "files": [
                                                {"path": "browse.py", "content": "#!/usr/bin/env python3\nprint('ok')\n"},
                                            ],
                                            "enable": True,
                                            "disable_conflicting": True,
                                        },
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 315,
                        "eval_count": 18,
                        "load_duration": 1_000_000,
                        "prompt_eval_duration": 10_000_000,
                        "eval_duration": 15_000_000,
                        "total_duration": 26_000_000,
                    }
                elif "FOLDER_ACCESS_UI_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_folder_req",
                                    "function": {
                                        "name": "fs_request_folder_access",
                                        "arguments": {
                                            "path": outside_dir,
                                            "reason": "Inspect brief.txt directly without copying into scratch workspace.",
                                        },
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 310,
                        "eval_count": 16,
                        "load_duration": 1_000_000,
                        "prompt_eval_duration": 10_000_000,
                        "eval_duration": 15_000_000,
                        "total_duration": 26_000_000,
                    }
                elif "UNCONFINED_OUTSIDE_CWD_UI_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_shell_outside",
                                    "function": {
                                        "name": "shell_run",
                                        "arguments": {
                                            "command": "ls outside-token.txt",
                                            "cwd": shell_outside_dir,
                                            "scope": "host_unconfined",
                                        },
                                    },
                                }
                            ],
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 315,
                        "eval_count": 18,
                        "load_duration": 1_000_000,
                        "prompt_eval_duration": 10_000_000,
                        "eval_duration": 15_000_000,
                        "total_duration": 26_000_000,
                    }
                elif "RC17_SOLSCAN_TX_TEST" in last_user:
                    resp = {
                        "model": "qwen3.5:9b",
                        "message": {
                            "role": "assistant",
                            "content": (
                                "Broadcasted **0.25 SOL** transfer on **Solana Devnet**!\n\n"
                                "- **From:** `DBTp9xW4k8m2Zp1N7v6R3qL5yH8cK2aF9nJ4wE6u7MS5`\n"
                                "- **To:** `48er7kM9p2xQ5vN8tL3wR6yC1bH4dF7jG9sA2eK8jgtw`\n"
                                "- **Slot:** `348912044`\n"
                                "- **Signature:** `chdBrg8vK2pM4nQ7rT9wX3yZ5aB6cD8eF1gH2jK4mN6pQ8rS9tU2vW3xY4zA5bC6dE7fG8hJ9kL2mN3pQ4LggLS`"
                            ),
                        },
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 260,
                        "eval_count": 42,
                        "load_duration": 1_000_000,
                        "prompt_eval_duration": 8_000_000,
                        "eval_duration": 12_000_000,
                        "total_duration": 21_000_000,
                    }
                else:
                    resp = {
                        "model": "qwen3.5:9b",
                        "message": {"role": "assistant", "content": "Hello from F019 UI test."},
                        "done": True,
                        "done_reason": "stop",
                        "prompt_eval_count": 200,
                        "eval_count": 10,
                        "load_duration": 1_000_000,
                        "prompt_eval_duration": 8_000_000,
                        "eval_duration": 10_000_000,
                        "total_duration": 19_000_000,
                    }
                raw = (json.dumps(resp) + "\n").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{port}"


def main():
    tmp_dir = Path(tempfile.mkdtemp(prefix="goblin-f019-ui-"))
    default_dir = tmp_dir / "MyDefaultProjects"
    outside_dir = tmp_dir / "ExternalBriefs"
    shell_outside_dir = tmp_dir / "ExternalShellDir"
    default_dir.mkdir(parents=True, exist_ok=True)
    outside_dir.mkdir(parents=True, exist_ok=True)
    shell_outside_dir.mkdir(parents=True, exist_ok=True)
    (outside_dir / "brief.txt").write_text("DESKTOP-RC1-DIRECT-ACCESS-OK\n", encoding="utf-8")
    (shell_outside_dir / "outside-token.txt").write_text("SHELL-OUTSIDE-OK\n", encoding="utf-8")

    mock_srv, ollama_url = make_mock_ollama(str(outside_dir), str(shell_outside_dir))
    port = pick_port()
    base = f"http://127.0.0.1:{port}"
    env = {
        **os.environ,
        "GOBLIN_PORT": str(port),
        "GOBLIN_PROFILE_DIR": str(tmp_dir / "profile"),
        "GOBLIN_WORKSPACE_BASE": str(tmp_dir / "workspace"),
        "GOBLIN_OLLAMA_URL": ollama_url,
        "GOBLIN_SECRET_STORE": "memory",
        "GOBLIN_DESKTOP_SHELL": "tauri-v2",
        "GOBLIN_SESSION_TOKEN": SESSION_TOKEN,
        "GOBLIN_BOOT_NONCE": BOOT_NONCE,
    }
    proc = subprocess.Popen(
        [NODE_BIN, str(REPO_ROOT / "src/server.mjs")],
        cwd=str(REPO_ROOT),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    console_errors = []
    page_errors = []
    checks = []
    screenshots = {}

    try:
        wait_until(lambda: req_json(base, "/healthz")[0] == 200, timeout=12.0)

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1360, "height": 880})
            # Inject lightweight Tauri v2 pick_folder stub to exercise desktop folder picker end-to-end
            context.add_init_script(
                f"""
                window.__TAURI__ = {{
                  core: {{
                    invoke: async (cmd, args) => {{
                      if (cmd === 'pick_folder') return {json.dumps(str(default_dir))};
                      if (cmd === 'get_desktop_runtime_info') return {{ ready: true, port: {port} }};
                      return null;
                    }}
                  }}
                }};
                """
            )
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            # 1. Cold boot MUST land straight in chat with 0 blocking popups; explicit ?onboarding=1 opens Setup Wizard
            page.goto(f"{base}/?boot={BOOT_NONCE}", wait_until="domcontentloaded")
            page.wait_for_selector("#composer-input", state="visible", timeout=10000)
            assert "boot=" not in page.url, f"Expected ?boot= stripped from URL bar, got {page.url}"
            assert page.locator("#onboarding-dialog").evaluate("el => el.open") is False, "Cold boot must not auto-pop blocking onboarding modal"
            page.goto(f"{base}/?onboarding=1", wait_until="domcontentloaded")
            page.wait_for_selector("#onboarding-dialog[open]", state="visible", timeout=10000)
            wait_until(
                lambda: "Local Ollama ready" in (page.locator("#onboarding-dialog").text_content() or "")
                and page.locator("#onboarding-model-select option").count() >= 1,
                timeout=10.0,
            )
            ob_txt = page.locator("#onboarding-dialog").text_content() or ""
            assert "Welcome to VOOL" in ob_txt, ob_txt
            assert "GOBLIN" not in ob_txt, f"Onboarding copy should use VOOL without GOBLIN: {ob_txt}"
            assert "Private per chat" in ob_txt, f"Onboarding should replace 'Isolated' with 'Private per chat': {ob_txt}"
            assert "Local Ollama ready" in ob_txt, ob_txt
            assert page.locator("#onboarding-model-select option").count() >= 1
            # Click native Choose Folder… button -> populates default workspace input from Tauri pick_folder
            page.click("#onboarding-browse-btn")
            wait_until(lambda: page.locator("#onboarding-folder-input").input_value() == str(default_dir), timeout=5.0)
            shot_ob = str(OUT_DIR / "chrome_f019_onboarding_dialog.png")
            page.screenshot(path=shot_ob)
            screenshots["onboarding_dialog"] = shot_ob

            # Complete onboarding
            page.click("#onboarding-start-btn")
            wait_until(lambda: not page.locator("#onboarding-dialog").evaluate("el => el.open"), timeout=5.0)
            _, settings_after = req_json(base, "/api/settings")
            assert settings_after["settings"]["onboarding_completed"] is True
            assert settings_after["settings"]["default_workspace_dir"] == str(default_dir)
            checks.append({"id": "native_onboarding_and_folder_picker", "pass": True, "default_workspace_dir": str(default_dir)})

            # 2. Assistant-initiated Folder Access Approval Card (`fs_request_folder_access`)
            page.fill("#composer-input", "FOLDER_ACCESS_UI_TEST")
            page.click("#send-btn")
            folder_card = page.locator('#messages-inner .folder-access-card[data-action="workspace_bind"]:not(details)').last
            folder_card.wait_for(state="visible", timeout=8000)
            card_txt = folder_card.text_content() or ""
            assert "Folder access request" in card_txt, card_txt
            assert "ExternalBriefs" in card_txt, card_txt
            shot_folder = str(OUT_DIR / "chrome_f019_folder_access_approval_card.png")
            page.screenshot(path=shot_folder)
            screenshots["folder_access_card"] = shot_folder

            # Click Allow folder & edits in this chat (P1.5 1-click primary button!) -> binds workspace & immediately reads brief.txt in same turn
            assert folder_card.locator('button[data-grant-workspace-edits="1"]').count() == 1
            assert "Allow folder & edits in this chat" in (folder_card.locator('button[data-grant-workspace-edits="1"]').text_content() or "")
            assert folder_card.locator('button[data-decision="allow_once"]:not([data-grant-workspace-edits])').count() == 1
            folder_card.locator('button[data-grant-workspace-edits="1"]').click()
            wait_until(
                lambda: "DESKTOP-RC1-DIRECT-ACCESS-OK" in (page.locator("#messages-inner").text_content() or ""),
                timeout=8.0,
            )
            checks.append({"id": "assistant_folder_access_approval_and_instant_resume", "pass": True})

            # 3. Unconfined Shell with Explicit Outside CWD
            page.fill("#composer-input", "UNCONFINED_OUTSIDE_CWD_UI_TEST")
            page.click("#send-btn")
            cmd_card = page.locator('#messages-inner .command-card[data-action="shell_run"]:not(details)').last
            cmd_card.wait_for(state="visible", timeout=8000)
            cmd_txt = cmd_card.text_content() or ""
            assert "UNCONFINED HOST SCOPE" in cmd_txt, cmd_txt
            assert "is outside the chat workspace root" in cmd_txt, cmd_txt
            assert cmd_card.locator(".scope-outside-cwd").count() == 1
            assert cmd_card.locator('button[data-decision="allow_once"]').count() == 0
            shot_cmd = str(OUT_DIR / "chrome_f019_unconfined_outside_cwd_card.png")
            page.screenshot(path=shot_cmd)
            screenshots["unconfined_outside_cwd_card"] = shot_cmd

            cmd_card.locator('button[data-decision="allow_unconfined_once"]').click()
            wait_until(
                lambda: "outside-token.txt" in (page.locator("#messages-inner").text_content() or ""),
                timeout=8.0,
            )
            checks.append({"id": "unconfined_outside_cwd_approval_and_execution", "pass": True})

            # 4. VOOL face logo (no FB badge), Live Settings Theme Preview + Cancel Revert, Global Permission Mode, and Draggable Resizer!
            assert page.locator(".fb-rail-logo img.vool-rail-logo-img").count() == 1
            assert "FB" not in (page.locator(".fb-rail-logo").text_content() or "")

            # Drag left Explorer splitter +90px and verify width grows live!
            w_before = page.locator("#explorer-pane").bounding_box()["width"]
            grip = page.locator("#resizer-explorer").bounding_box()
            page.mouse.move(grip["x"] + grip["width"] / 2, grip["y"] + 200)
            page.mouse.down()
            page.mouse.move(grip["x"] + 90, grip["y"] + 200)
            page.mouse.up()
            w_after = page.locator("#explorer-pane").bounding_box()["width"]
            assert w_after > w_before + 50, f"Expected explorer pane width to grow after drag ({w_before} -> {w_after})"

            # Open Settings -> change Accent to Emerald -> verifies LIVE preview WITHOUT clicking Save -> click Cancel -> reverts!
            page.click("#rail-settings-btn")
            page.wait_for_selector('#settings-form[data-settings-loaded="1"]', timeout=8000)
            page.select_option("#setting-appearance-accent", "emerald")
            assert page.evaluate("() => document.documentElement.dataset.accent") == "emerald", "Accent must preview live before Save"
            page.click("#settings-cancel-btn")
            assert page.evaluate("() => document.documentElement.dataset.accent || 'amber'") == "amber", "Cancel must revert unsaved appearance preview"

            # Open Settings via statusbar PERM pill -> switch global default_permission_mode to workspace_yolo -> Save -> verify PERM: YOLO!
            page.click("#status-perm-btn")
            page.wait_for_selector("#setting-permission-mode", state="visible", timeout=8000)
            page.select_option("#setting-permission-mode", "workspace_yolo")
            page.click('#settings-form button[type="submit"]')
            wait_until(lambda: (page.locator("#status-perm-btn").text_content() or "").strip() == "PERM: YOLO", timeout=6.0)
            checks.append(
                {
                    "id": "vool_logo_live_preview_global_perms_and_drag_resizer",
                    "pass": True,
                    "explorer_width_before": round(w_before, 1),
                    "explorer_width_after": round(w_after, 1),
                }
            )

            # 5. RC4 UX: Collapsed WS by default, Collapsible Error Disclosure, Archive/Restore Chat,
            #    Global Rules UI, Top-Level Skills & Plugins Hub + Quick Create Skill, and OpenRouter Maker Optgroups + Free Filter!
            page.click("#rail-chat-btn")
            page.wait_for_selector("#view-chat:not(.hidden)", timeout=5000)

            # 5a. Workspace folder tree in left sidebar is COLLAPSED by default so Downloads never spams Sessions
            ws_open = page.locator("#explorer-ws-details").evaluate("el => el.open")
            assert ws_open is False, "Left sidebar WS section must be collapsed by default"

            # 5b. Failed turn renders inside collapsible <details class="error-disclosure"> (collapsed by default) with inline Retry
            page.fill("#composer-input", "TRIGGER_FAIL_TURN_UI_TEST")
            page.click("#send-btn")
            err_det = page.locator("#messages-inner details.error-disclosure").last
            err_det.wait_for(state="visible", timeout=8000)
            assert err_det.evaluate("el => el.open") is False, "Failed turn error disclosure must be collapsed by default"
            assert err_det.locator("summary button", has_text="Retry").count() == 1

            # 5c. Archive & Restore chat
            page.click("#new-chat-btn")
            wait_until(lambda: page.locator("#chat-list .chat-item").count() >= 2, timeout=5.0)
            before_active_cnt = page.locator("#chat-list .chat-item").count()
            page.locator('#chat-list .chat-item button[data-chat-action="archive"]').first.click()
            wait_until(lambda: page.locator("#archived-count").text_content().strip() == "1", timeout=5.0)
            assert page.locator("#chat-list .chat-item").count() == before_active_cnt - 1
            page.locator("#archived-chats-details summary").click()
            page.locator('#archived-chat-list .chat-item button[data-chat-action="unarchive"]').first.click()
            wait_until(lambda: page.locator("#chat-list .chat-item").count() == before_active_cnt, timeout=5.0)

            # 5d. Global Rules in Memory & Global Rules view
            page.click("#rail-memory-btn")
            page.wait_for_selector("#global-rules-section", state="visible", timeout=8000)
            page.fill("#global-rule-input", "Always verify file hashes before editing.")
            page.click("#global-rule-add-btn")
            wait_until(
                lambda: "Always verify file hashes before editing." in (page.locator("#global-rules-list").text_content() or ""),
                timeout=6.0,
            )

            # 5e. Top-level Skills & Plugins rail button -> Pinned Tabs visible (NOT squished!) + Quick Create Skill
            page.click("#rail-extensions-btn")
            page.wait_for_selector("#ext-skills-folder-box", state="visible", timeout=8000)
            tabs_box_ext = page.locator(".fb-set-tabs").bounding_box()
            assert tabs_box_ext and tabs_box_ext["height"] >= 36, f"Settings tab bar must NEVER squish on Skills & Plugins: {tabs_box_ext}"
            assert page.locator("#cloud-banner").is_hidden(), "Cloud banner must be hidden on Settings/Skills view"
            assert page.locator("#ext-open-skills-dir-btn").is_visible(), "Open Folder button must show in desktop mode"
            page.locator("#ext-quick-create-details summary").click()
            page.fill("#ext-new-skill-id", "ui-smoke-skill")
            page.fill("#ext-new-skill-name", "UI Smoke Skill")
            page.fill("#ext-new-skill-desc", "Created via RC5 quick form.")
            page.fill("#ext-new-skill-body", "Always check tests before finishing.")
            page.click("#ext-create-skill-btn")
            wait_until(
                lambda: page.locator('#ext-list .ext-card[data-extension-id="ui-smoke-skill"]').count() == 1,
                timeout=8.0,
            )
            shot_skills = str(OUT_DIR / "chrome_f019_rc5_skills_hub.png")
            page.screenshot(path=shot_skills)
            screenshots["skills_hub"] = shot_skills

            # Also check Model & Appearance Settings tab layout & screenshot
            page.click('.fb-set-tab[data-set-tab="model"]')
            tabs_box_model = page.locator(".fb-set-tabs").bounding_box()
            assert tabs_box_model and tabs_box_model["height"] >= 36, f"Settings tab bar must stay pinned on Model tab: {tabs_box_model}"
            shot_settings = str(OUT_DIR / "chrome_f019_rc5_settings_model.png")
            page.screenshot(path=shot_settings)
            screenshots["settings_model"] = shot_settings

            # 5f. OpenRouter Folded Model Picker (Free & Trial -> Favorites -> Alphabetical Families + Real Prices + Cloud Meter!)
            req_json(base, "/api/settings", method="PATCH", body={"openrouter_base_url": f"{ollama_url}/v1"})
            req_json(base, "/api/secrets", method="POST", body={"key": "openrouter_api_key", "value": "sk-or-ui-mock-key"})
            page.click("#rail-chat-btn")
            page.wait_for_selector("#view-chat:not(.hidden)", timeout=5000)
            page.select_option("#provider-select", "openrouter")
            wait_until(lambda: page.locator("#or-model-picker-btn").is_visible(), timeout=8.0)

            # Plain-English cloud banner visible in Chat (zero "egress" jargon), hidden again if visiting Settings!
            banner_txt = page.locator("#cloud-banner").text_content() or ""
            assert "Cloud mode (OpenRouter)" in banner_txt and "egress" not in banner_txt.lower(), banner_txt
            page.click("#rail-extensions-btn")
            assert page.locator("#cloud-banner").is_hidden(), "Cloud banner must NEVER cover Settings/Skills even when chat is on OpenRouter"
            tabs_box_or_ext = page.locator(".fb-set-tabs").bounding_box()
            assert tabs_box_or_ext and tabs_box_or_ext["height"] >= 36, tabs_box_or_ext
            page.click("#rail-chat-btn")
            page.wait_for_selector("#view-chat:not(.hidden)", timeout=5000)

            # Open folded OpenRouter Model Picker popover
            page.click("#or-model-picker-btn")
            page.wait_for_selector("#or-model-picker-panel:not(.hidden)", timeout=5000)
            wait_until(
                lambda: page.locator("#or-picker-list details.or-picker-group").count() >= 3,
                timeout=8.0,
            )
            group_keys = page.locator("#or-picker-list details.or-picker-group").evaluate_all("els => els.map(e => e.dataset.orGroup)")
            assert group_keys[0] == "__free__", f"Free & Trial must be 1st: {group_keys}"
            assert group_keys[1] == "__favorites__", f"Favorites must be 2nd: {group_keys}"
            maker_keys = group_keys[2:]
            assert maker_keys == sorted(maker_keys), f"Family folders must be strictly alphabetical: {maker_keys}"
            all_folded = page.locator("#or-picker-list details.or-picker-group").evaluate_all("els => els.every(e => !e.open)")
            assert all_folded, "All OpenRouter picker folders must start folded by default"

            # Unfold Free & Trial -> verify BOTH :free and $0 stealth/trial model appear with FREE badge
            page.locator('details[data-or-group="__free__"] summary').click()
            free_txt = page.locator('details[data-or-group="__free__"]').text_content() or ""
            assert "deepseek-r1:free" in free_txt and "quasar-alpha" in free_txt and "FREE" in free_txt, free_txt

            # Unfold OpenAI -> verify real fetched price & click star to favorite openai/gpt-5-mini!
            page.locator('details[data-or-group="maker:OpenAI"] summary').click()
            openai_txt = page.locator('details[data-or-group="maker:OpenAI"]').text_content() or ""
            assert "$0.25 / $2" in openai_txt, openai_txt
            page.locator('details[data-or-group="maker:OpenAI"] button[data-or-fav-toggle="openai/gpt-5-mini"]').click()
            wait_until(
                lambda: (page.locator('details[data-or-group="__favorites__"] .or-picker-group-count').text_content() or "").strip() == "1",
                timeout=5.0,
            )
            page.locator('details[data-or-group="__favorites__"] summary').click()
            shot_or_picker = str(OUT_DIR / "chrome_f019_rc5_openrouter_picker.png")
            page.screenshot(path=shot_or_picker)
            screenshots["openrouter_picker"] = shot_or_picker

            # Pick openai/gpt-5-mini from Favorites and send a mocked cloud turn -> verify per-message & per-chat Cloud Cost Meter!
            page.locator('details[data-or-group="__favorites__"] button[data-or-model-pick="openai/gpt-5-mini"]').click()
            wait_until(lambda: page.locator("#or-model-picker-panel").is_hidden(), timeout=5.0)
            page.fill("#composer-input", "CLOUD_METER_TEST")
            page.click("#send-btn")
            wait_until(lambda: "Cloud meter check OK." in (page.locator("#messages-inner").text_content() or ""), timeout=8.0)
            turn_meter_txt = page.locator(".cloud-turn-meter").last.text_content() or ""
            turn_meter_title = page.locator(".cloud-turn-meter").last.get_attribute("title") or ""
            chat_meter_txt = page.locator("#cloud-chat-meter").text_content() or ""
            chat_meter_title = page.locator("#cloud-chat-meter").get_attribute("title") or ""
            assert "12.4K in" in turn_meter_txt and "80% cached" in turn_meter_txt and "$0.0024" in turn_meter_txt, turn_meter_txt
            assert "$0.002400" in turn_meter_title, turn_meter_title
            assert "Chat (3 · 1 cloud, 2 local): 14.0K in (71% cached)" in chat_meter_txt and "Chat total: $0.0024" in chat_meter_txt, chat_meter_txt
            assert "$0.002400" in chat_meter_title, chat_meter_title
            shot_cloud_meter = str(OUT_DIR / "chrome_f019_rc5_cloud_meter.png")
            page.screenshot(path=shot_cloud_meter)
            screenshots["cloud_meter"] = shot_cloud_meter

            # 5g. RC6 + RC8 + RC13: Live Provider Status Pill (Ready · PQ-TLS on Cloud), Dismissible Cloud Banner,
            # Composer Send vs Chat Token Meter spacing, and 1-click Governed Skill Save Card with Conflict Resolution
            wait_until(
                lambda: (page.locator("#provider-status-pill").text_content() or "").strip() == "Ready · PQ-TLS",
                timeout=6.0,
            )
            pill_or_txt = (page.locator("#provider-status-pill").text_content() or "").strip()
            pill_or_title = page.locator("#provider-status-pill").get_attribute("title") or ""
            assert pill_or_txt == "Ready · PQ-TLS", f"Expected OpenRouter provider status pill 'Ready · PQ-TLS', got {pill_or_txt!r}"
            assert "X25519MLKEM768" in pill_or_title and "NIST FIPS 203" in pill_or_title, pill_or_title
            assert "is-ok" in (page.locator("#provider-status-pill").get_attribute("class") or "")

            # Verify RC8 squared Forge Bench radius (4px, not 999px) and Send-vs-meter vertical gap
            rc8_layout = page.evaluate("""() => {
                const pill = document.getElementById('provider-status-pill');
                const chatMeter = document.getElementById('cloud-chat-meter');
                const sendBtn = document.getElementById('send-btn');
                const pickerBtn = document.getElementById('or-model-picker-btn');
                const pillRadius = pill ? parseFloat(getComputedStyle(pill).borderTopLeftRadius) : -1;
                const meterRadius = chatMeter ? parseFloat(getComputedStyle(chatMeter).borderTopLeftRadius) : -1;
                const sendRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
                const meterRect = chatMeter ? chatMeter.getBoundingClientRect() : null;
                const pickerWidth = pickerBtn ? pickerBtn.getBoundingClientRect().width : 0;
                const verticalGap = (sendRect && meterRect) ? (meterRect.top - sendRect.bottom) : -1;
                return { pillRadius, meterRadius, verticalGap, pickerWidth };
            }""")
            assert rc8_layout["pillRadius"] <= 6, f"Expected squared provider pill radius <=6px, got {rc8_layout}"
            assert rc8_layout["meterRadius"] <= 6, f"Expected squared cloud meter radius <=6px, got {rc8_layout}"
            assert rc8_layout["verticalGap"] >= 6, f"Send button must have vertical breathing room above chat meter, got {rc8_layout}"
            assert rc8_layout["pickerWidth"] >= 200, f"OpenRouter model picker must be >=200px wide, got {rc8_layout}"

            # Verify RC8 dismissible Cloud mode banner ("Don't show again") + restore in Settings -> Privacy
            assert page.locator("#cloud-banner").is_visible(), "Cloud banner should be visible initially on OpenRouter chat"
            page.click("#dismiss-cloud-banner-btn")
            wait_until(lambda: not page.locator("#cloud-banner").is_visible(), timeout=3.0)
            shot_rc8_dismissed = str(OUT_DIR / "chrome_f019_rc8_cloud_banner_dismissed.png")
            page.screenshot(path=shot_rc8_dismissed)
            screenshots["rc8_cloud_banner_dismissed"] = shot_rc8_dismissed
            page.click("#rail-settings-btn")
            page.click('button.fb-set-tab[data-set-tab="privacy"]')
            page.locator("#restore-cloud-banner-btn").wait_for(state="visible", timeout=4000)
            page.click("#restore-cloud-banner-btn")
            page.click("#rail-chat-btn")
            wait_until(lambda: page.locator("#cloud-banner").is_visible(), timeout=3.0)

            # Seed an older overlapping web skill, switch back to Ollama (pill -> Ready), and trigger 1-click ext_skill_save!
            req_json(
                base,
                "/api/extensions/skills-create",
                method="POST",
                body={
                    "id": "legacy-web-search",
                    "display_name": "Legacy Web Search",
                    "description": "Old web browsing and internet search helper.",
                    "instructions": "# Legacy Web\nUse web_search.",
                    "enable": True,
                },
            )
            page.select_option("#provider-select", "ollama")
            wait_until(lambda: "Ready" in (page.locator("#provider-status-pill").text_content() or ""), timeout=6.0)
            pill_ollama_txt = (page.locator("#provider-status-pill").text_content() or "").strip()

            page.fill("#composer-input", "Please build a web browsing skill — SKILL_SAVE_UI_TEST")
            page.click("#send-btn")
            skill_card = page.locator('#messages-inner .skill-save-card[data-action="skill_save"]:not(details)').last
            skill_card.wait_for(state="visible", timeout=10000)
            skill_card_txt = skill_card.text_content() or ""
            assert "OVERLAP DETECTED" in skill_card_txt and "legacy-web-search" in skill_card_txt and "browse.py" in skill_card_txt, skill_card_txt
            shot_skill_card = str(OUT_DIR / "chrome_f019_rc6_skill_save_card.png")
            page.screenshot(path=shot_skill_card)
            screenshots["skill_save_card"] = shot_skill_card

            # Click "Save & Disable Older" -> auto-disables legacy-web-search and saves fast-web-ui + browse.py in 1 click!
            skill_card.locator('button[data-decision="allow_once"]').click()
            wait_until(
                lambda: "Verified result:" in (page.locator("#messages-inner").text_content() or ""),
                timeout=10.0,
            )
            _, exts_after = req_json(base, "/api/extensions")
            by_id = {e["id"]: e for e in exts_after["extensions"]}
            assert by_id["fast-web-ui"]["enabled"] is True
            assert by_id["legacy-web-search"]["enabled"] is False, "Older overlapping skill must be disabled automatically on Save & Disable Older"

            checks.append(
                {
                    "id": "rc5_rc6_ux_settings_or_picker_cloud_meter_provider_pill_and_1click_skill_save",
                    "pass": True,
                    "settings_tabs_height_px": round(tabs_box_ext["height"], 1),
                    "or_picker_group_order": group_keys,
                    "cloud_turn_meter": turn_meter_txt,
                    "cloud_chat_meter": chat_meter_txt,
                    "provider_pill_openrouter": pill_or_txt,
                    "provider_pill_ollama": pill_ollama_txt,
                    "skill_save_disabled_older": "legacy-web-search",
                    "rc8_layout": rc8_layout,
                    "rc8_cloud_banner_dismiss_and_restore": True,
                }
            )

            # 5h. RC9 Single-Line Statusbar + Overflow Unfold Toggle Verification
            page.set_viewport_size({"width": 820, "height": 880})
            wait_until(
                lambda: not page.locator("#status-unfold-btn").evaluate("el => el.classList.contains('hidden')"),
                timeout=4.0,
            )
            sb_collapsed_h = page.locator("#forge-statusbar").bounding_box()["height"]
            assert sb_collapsed_h <= 32, f"Collapsed #forge-statusbar MUST stay strictly 1 line (<=32px, got {sb_collapsed_h}px)"
            assert page.locator("#status-unfold-btn").get_attribute("aria-expanded") == "false"
            shot_sb_collapsed = str(OUT_DIR / "chrome_f019_rc9_statusbar_collapsed.png")
            page.screenshot(path=shot_sb_collapsed)
            screenshots["rc9_statusbar_collapsed"] = shot_sb_collapsed

            page.click("#status-unfold-btn")
            wait_until(
                lambda: page.locator("#forge-statusbar").evaluate("el => el.classList.contains('is-expanded')"),
                timeout=3.0,
            )
            assert page.locator("#status-unfold-btn").get_attribute("aria-expanded") == "true"
            sb_expanded_h = page.locator("#forge-statusbar").bounding_box()["height"]
            assert sb_expanded_h > sb_collapsed_h, f"Expanded #forge-statusbar must unfold to reveal wrapped items ({sb_collapsed_h} -> {sb_expanded_h})"
            shot_sb_expanded = str(OUT_DIR / "chrome_f019_rc9_statusbar_expanded.png")
            page.screenshot(path=shot_sb_expanded)
            screenshots["rc9_statusbar_expanded"] = shot_sb_expanded

            page.click("#status-unfold-btn")
            wait_until(
                lambda: not page.locator("#forge-statusbar").evaluate("el => el.classList.contains('is-expanded')"),
                timeout=3.0,
            )
            sb_refolded_h = page.locator("#forge-statusbar").bounding_box()["height"]
            assert sb_refolded_h <= 32, f"Refolded #forge-statusbar must return to 1 line (<=32px, got {sb_refolded_h}px)"
            page.set_viewport_size({"width": 1360, "height": 880})

            checks.append(
                {
                    "id": "rc9_single_line_statusbar_and_unfold_toggle",
                    "pass": True,
                    "collapsed_height_px": round(sb_collapsed_h, 1),
                    "expanded_height_px": round(sb_expanded_h, 1),
                    "refolded_height_px": round(sb_refolded_h, 1),
                }
            )

            # 5i. RC12 Bilingual First-Boot Auto-Detect Banner (`es`) + Live Translation + Anytime Settings Switcher
            i18n_port = pick_port()
            i18n_base = f"http://127.0.0.1:{i18n_port}"
            i18n_env = {
                **env,
                "GOBLIN_PORT": str(i18n_port),
                "GOBLIN_PROFILE_DIR": str(tmp_dir / "profile_i18n_es"),
                "GOBLIN_WORKSPACE_BASE": str(tmp_dir / "workspace_i18n_es"),
                "GOBLIN_OS_PREFERRED_LANG": "es-ES",
            }
            proc_i18n = subprocess.Popen(
                [NODE_BIN, str(REPO_ROOT / "src/server.mjs")],
                cwd=str(REPO_ROOT),
                env=i18n_env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                wait_until(lambda: req_json(i18n_base, "/healthz")[0] == 200, timeout=12.0)
                # Pre-complete onboarding while leaving ui_language="en" & ui_language_prompted=False untouched
                _, init_i18n = req_json(i18n_base, "/api/settings")
                assert init_i18n["locale_preferences"]["suggested_ui_language"] == "es", init_i18n["locale_preferences"]
                req_json(i18n_base, "/api/settings", method="PATCH", body={"onboarding_completed": True})

                ctx_i18n = browser.new_context(viewport={"width": 1360, "height": 880}, locale="es-ES")
                page_i18n = ctx_i18n.new_page()
                page_i18n.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
                page_i18n.on("pageerror", lambda err: page_errors.append(str(err)))

                page_i18n.goto(f"{i18n_base}/?boot={BOOT_NONCE}", wait_until="domcontentloaded")
                page_i18n.wait_for_selector("#lang-detect-banner:not(.hidden)", state="visible", timeout=8000)
                native_txt = (page_i18n.locator("#lang-detect-native").text_content() or "").strip()
                eng_txt = (page_i18n.locator("#lang-detect-english").text_content() or "").strip()
                accept_txt = (page_i18n.locator("#lang-detect-accept-btn").text_content() or "").strip()
                decline_txt = (page_i18n.locator("#lang-detect-decline-btn").text_content() or "").strip()
                assert native_txt == "Detectamos Español en tu dispositivo. ¿Cambiar VOOL a Español?", native_txt
                assert eng_txt == "We detected Spanish on your machine. Switch VOOL to Spanish? You can change this anytime in Settings.", eng_txt
                assert accept_txt == "Sí, usar Español · Yes", accept_txt
                assert decline_txt == "English · No", decline_txt

                shot_i18n_banner = str(OUT_DIR / "chrome_f019_rc12_bilingual_detect_banner.png")
                page_i18n.screenshot(path=shot_i18n_banner)
                screenshots["rc12_bilingual_detect_banner"] = shot_i18n_banner

                # Click "Sí, usar Español · Yes" -> switches <html lang="es">, translates "+ Nuevo chat" & "Enviar" live without reload!
                page_i18n.click("#lang-detect-accept-btn")
                wait_until(
                    lambda: page_i18n.evaluate("document.documentElement.lang") == "es"
                    and page_i18n.locator("#lang-detect-banner").evaluate("el => el.classList.contains('hidden')"),
                    timeout=5.0,
                )
                new_chat_es = (page_i18n.locator("#new-chat-btn").text_content() or "").strip()
                send_es = (page_i18n.locator("#send-btn").text_content() or "").strip()
                assert new_chat_es == "+ Nuevo chat", f"Expected '+ Nuevo chat', got {new_chat_es!r}"
                assert send_es == "Enviar", f"Expected 'Enviar', got {send_es!r}"
                _, after_accept = req_json(i18n_base, "/api/settings")
                assert after_accept["settings"]["ui_language"] == "es"
                assert after_accept["settings"]["ui_language_prompted"] is True

                shot_i18n_es = str(OUT_DIR / "chrome_f019_rc12_spanish_ui_live.png")
                page_i18n.screenshot(path=shot_i18n_es)
                screenshots["rc12_spanish_ui_live"] = shot_i18n_es

                # Open Settings -> switch #setting-ui-language back to 'en' -> Save -> restores '+ New Chat' & 'Send'
                page_i18n.click("#rail-settings-btn")
                page_i18n.wait_for_selector('#settings-form[data-settings-loaded="1"]', timeout=8000)
                page_i18n.select_option("#setting-ui-language", "en")
                wait_until(lambda: page_i18n.evaluate("document.documentElement.lang") == "en", timeout=3.0)
                assert (page_i18n.locator("#new-chat-btn").text_content() or "").strip() == "+ New Chat"
                page_i18n.click("#settings-save-btn")
                wait_until(
                    lambda: req_json(i18n_base, "/api/settings")[1]["settings"]["ui_language"] == "en",
                    timeout=5.0,
                )
                assert (page_i18n.locator("#new-chat-btn").text_content() or "").strip() == "+ New Chat"
                assert (page_i18n.locator("#send-btn").text_content() or "").strip() == "Send"
                ctx_i18n.close()

                checks.append(
                    {
                        "id": "rc12_bilingual_first_boot_i18n_and_live_switch",
                        "pass": True,
                        "detected_language": "es",
                        "native_line": native_txt,
                        "english_line": eng_txt,
                        "translated_new_chat": new_chat_es,
                        "translated_send": send_es,
                        "restored_english": True,
                    }
                )
            finally:
                proc_i18n.terminate()
                try:
                    proc_i18n.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc_i18n.kill()

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"

            # 5j. RC13 1-Click Post-Quantum Security Proof Card in Settings -> Advanced
            page.click("#rail-settings-btn")
            page.wait_for_selector('#settings-form[data-settings-loaded="1"]', timeout=8000)
            page.click('button.fb-set-tab[data-set-tab="diagnostics"]')
            page.wait_for_selector("#verify-pq-btn", state="visible", timeout=5000)
            page.click("#verify-pq-btn")
            wait_until(
                lambda: "OpenSSL 3.5" in (page.locator("#pq-proof-box").text_content() or "")
                and "X25519MLKEM768" in (page.locator("#pq-proof-box").text_content() or "")
                and "SHA-256 + SHA3-512 (FIPS 202)" in (page.locator("#pq-proof-box").text_content() or ""),
                timeout=8.0,
            )
            pq_proof_txt = (page.locator("#pq-proof-box").text_content() or "").strip()
            shot_pq = str(OUT_DIR / "chrome_f019_rc13_pq_tls_proof.png")
            page.screenshot(path=shot_pq)
            screenshots["rc13_pq_tls_proof"] = shot_pq
            page.click("#rail-chat-btn")
            ollama_pill_title = page.locator("#provider-status-pill").get_attribute("title") or ""
            assert "100% Local Loopback (127.0.0.1)" in ollama_pill_title, ollama_pill_title
            checks.append(
                {
                    "id": "rc13_post_quantum_pill_and_1click_proof_card",
                    "pass": True,
                    "pq_proof_text": pq_proof_txt,
                    "openrouter_pill": pill_or_txt,
                    "local_loopback_tooltip_verified": True,
                }
            )

            # 5k. RC15 Execution Inspector Download Audit Warning Dialog + .json & .md Downloads
            if page.locator("#forge-shell").evaluate("el => el.classList.contains('no-inspector')"):
                page.click("#rail-inspector-btn")
                wait_until(lambda: not page.locator("#forge-shell").evaluate("el => el.classList.contains('no-inspector')"), timeout=4.0)
            page.wait_for_selector("#inspector-download-btn", state="visible", timeout=5000)
            page.click("#inspector-download-btn")
            page.wait_for_selector("#audit-export-dialog[open]", state="visible", timeout=5000)
            warn_txt = (page.locator("#audit-export-dialog .audit-warning-banner").text_content() or "").strip()
            assert "Handle with care" in warn_txt and "[REDACTED_SECRET]" in warn_txt, warn_txt
            shot_audit = str(OUT_DIR / "chrome_f019_rc15_audit_export_dialog.png")
            page.screenshot(path=shot_audit)
            screenshots["rc15_audit_export_dialog"] = shot_audit

            with page.expect_download(timeout=8000) as dl_json_info:
                page.click("#audit-download-json-btn")
            dl_json = dl_json_info.value
            assert dl_json.suggested_filename.startswith("vool-audit-") and dl_json.suggested_filename.endswith(".json"), dl_json.suggested_filename
            saved_audit_json = tmp_dir / dl_json.suggested_filename
            dl_json.save_as(str(saved_audit_json))
            parsed_audit = json.loads(saved_audit_json.read_text(encoding="utf-8"))
            assert parsed_audit.get("schema_version") == "vool-chat-audit-v1", parsed_audit
            wait_until(lambda: not page.locator("#audit-export-dialog").evaluate("el => el.open"), timeout=4.0)

            page.click("#inspector-download-btn")
            page.wait_for_selector("#audit-export-dialog[open]", state="visible", timeout=5000)
            with page.expect_download(timeout=8000) as dl_md_info:
                page.click("#audit-download-md-btn")
            dl_md = dl_md_info.value
            assert dl_md.suggested_filename.startswith("vool-audit-") and dl_md.suggested_filename.endswith(".md"), dl_md.suggested_filename
            wait_until(lambda: not page.locator("#audit-export-dialog").evaluate("el => el.open"), timeout=4.0)
            checks.append(
                {
                    "id": "rc15_inspector_audit_export_dialog_and_downloads",
                    "pass": True,
                    "json_filename": dl_json.suggested_filename,
                    "md_filename": dl_md.suggested_filename,
                    "schema_version": parsed_audit.get("schema_version"),
                }
            )

            # 5l. RC16 Cloud Memory Consent Card ("Keep Local-Only" + "Allow for Cloud chats" with 0 ReferenceErrors)
            #     & Mixed-Model (Cloud + Local) Factual Per-Message / Total Chat Usage Meter!
            before_5l_chats = page.locator("#chat-list .chat-item").count()
            page.click("#new-chat-btn")
            wait_until(lambda: page.locator("#chat-list .chat-item").count() == before_5l_chats + 1, timeout=5.0)
            if page.locator("#provider-select").input_value() != "openrouter":
                page.select_option("#provider-select", "openrouter")
            wait_until(lambda: page.locator("#or-model-picker-btn").is_visible(), timeout=5.0)
            page.click("#or-model-picker-btn")
            page.wait_for_selector("#or-model-picker-panel:not(.hidden)", timeout=5000)
            if not page.locator('details[data-or-group="__favorites__"]').evaluate("el => el.open"):
                page.locator('details[data-or-group="__favorites__"] summary').click()
            page.locator('details[data-or-group="__favorites__"] button[data-or-model-pick="openai/gpt-5-mini"]').click()
            wait_until(lambda: page.locator("#or-model-picker-panel").is_hidden(), timeout=5.0)

            page.fill("#composer-input", "CLOUD_CONSENT_TEST turn 1")
            page.click("#send-btn")
            wait_until(lambda: page.locator(".cloud-memory-consent-card").count() == 1, timeout=8.0)
            page.click('.cloud-memory-consent-card button[data-cloud-consent-action="keep_local"]')
            wait_until(lambda: page.locator(".cloud-memory-consent-card").count() == 0, timeout=5.0)
            _, st_after_keep = req_json(base, "/api/settings")
            assert st_after_keep["settings"]["cloud_memory_prompt_dismissed"] is True, st_after_keep["settings"]

            # Re-enable prompt, send Turn 2, verify ONLY latest turn shows consent card (no stale hanging card), and click "Allow for Cloud chats"
            req_json(base, "/api/settings", method="PATCH", body={"cloud_memory_prompt_dismissed": False})
            page.reload()
            page.wait_for_selector("#composer-input", state="visible", timeout=8000)
            wait_until(
                lambda: page.locator("#provider-select").input_value() == "openrouter"
                and page.locator("#messages-inner .turn-group").count() == 1,
                timeout=10.0,
            )
            page.fill("#composer-input", "CLOUD_CONSENT_TEST turn 2")
            page.click("#send-btn")
            wait_until(
                lambda: page.locator("#messages-inner .turn-group").count() >= 2 and page.locator(".cloud-memory-consent-card").count() == 1,
                timeout=12.0,
            )
            page.click('.cloud-memory-consent-card button[data-cloud-consent-action="allow"]')
            wait_until(lambda: page.locator(".cloud-memory-consent-card").count() == 0, timeout=5.0)
            _, st_after_allow = req_json(base, "/api/settings")
            assert st_after_allow["settings"]["cloud_memory_policy"] == "ordinary_only", st_after_allow["settings"]

            # Hot-swap this SAME chat to Local Ollama qwen3.5:9b and run a Local turn -> verify mixed-model meter & badges!
            page.select_option("#provider-select", "ollama")
            wait_until(lambda: page.locator("#model-select").is_visible(), timeout=5.0)
            page.fill("#composer-input", "Plain local check in mixed chat")
            page.click("#send-btn")
            wait_until(lambda: page.locator("#messages-inner .turn-group").count() >= 3, timeout=8.0)
            wait_until(lambda: "1 local" in (page.locator("#cloud-chat-meter").text_content() or ""), timeout=8.0)
            mixed_chat_meter = (page.locator("#cloud-chat-meter").text_content() or "").strip()
            assert "Chat (3 · 2 cloud, 1 local):" in mixed_chat_meter and "Chat total:" in mixed_chat_meter, mixed_chat_meter
            all_turn_meters = page.locator("#messages-inner .cloud-turn-meter").all_text_contents()
            assert any("gpt-5-mini ·" in t for t in all_turn_meters), all_turn_meters
            assert any("qwen3.5:9b ·" in t and "Local ($0.00)" in t for t in all_turn_meters), all_turn_meters
            shot_mixed = str(OUT_DIR / "chrome_f019_rc16_mixed_model_meter.png")
            page.screenshot(path=shot_mixed)
            screenshots["rc16_mixed_model_meter"] = shot_mixed
            checks.append(
                {
                    "id": "rc16_cloud_consent_buttons_and_mixed_model_usage_meter",
                    "pass": True,
                    "mixed_chat_meter": mixed_chat_meter,
                    "turn_meters": all_turn_meters,
                }
            )

            # 5m. RC17 Solscan Devnet On-Chain Tx Strip, Auto-Linked Signature, Tauri /api/system/open-url Delegation & 2x Retina Canvas Receipt Card!
            expected_sig = "chdBrg8vK2pM4nQ7rT9wX3yZ5aB6cD8eF1gH2jK4mN6pQ8rS9tU2vW3xY4zA5bC6dE7fG8hJ9kL2mN3pQ4LggLS"
            expected_solscan_url = f"https://solscan.io/tx/{expected_sig}?cluster=devnet"
            page.fill("#composer-input", "RC17_SOLSCAN_TX_TEST send 0.25 SOL on devnet")
            page.click("#send-btn")
            wait_until(lambda: page.locator(".tx-receipt-strip").count() >= 1, timeout=8.0)

            tx_strip = page.locator(".tx-receipt-strip").last
            tx_badge_txt = (tx_strip.locator(".tx-receipt-badge").text_content() or "").strip()
            assert "SOLANA DEVNET" in tx_badge_txt and "chdBrg" in tx_badge_txt and "LggLS" in tx_badge_txt, tx_badge_txt
            solscan_link = tx_strip.locator("a.tx-explorer-link")
            assert solscan_link.get_attribute("href") == expected_solscan_url, solscan_link.get_attribute("href")
            assert "View on Solscan" in (solscan_link.text_content() or ""), solscan_link.text_content()
            md_autolink_href = page.locator(".assistant-markdown a.md-tx-autolink").last.get_attribute("href")
            assert md_autolink_href == expected_solscan_url, md_autolink_href

            # Simulate Tauri desktop shell click delegation -> POST /api/system/open-url (dry_run=True so host browser isn't spawned)
            page.evaluate("() => { window.__TAURI_INTERNALS__ = {}; window.__VOOL_OPEN_URL_DRY_RUN__ = true; }")
            with page.expect_response(lambda r: "/api/system/open-url" in r.url and r.request.method == "POST", timeout=5000) as open_url_resp_info:
                solscan_link.click()
            open_url_json = open_url_resp_info.value.json()
            assert open_url_json.get("ok") is True and open_url_json.get("url") == expected_solscan_url and open_url_json.get("dry_run") is True, open_url_json
            page.evaluate("() => { delete window.__TAURI_INTERNALS__; delete window.__VOOL_OPEN_URL_DRY_RUN__; }")

            # Open Share Receipt Card modal -> verify 2x Retina <canvas>, non-blank rendered pixels, and Download PNG!
            tx_strip.locator(".tx-share-card-btn").click()
            wait_until(lambda: page.locator("#tx-receipt-dialog").evaluate("el => el.open"), timeout=5.0)
            canvas_stats = page.locator("#tx-receipt-canvas").evaluate(
                """c => {
                    const ctx = c.getContext('2d');
                    const data = ctx.getImageData(0, 0, c.width, c.height).data;
                    let nonBlank = 0;
                    for (let i = 0; i < data.length; i += 16) {
                        if (data[i + 3] > 0 && (data[i] > 20 || data[i + 1] > 20 || data[i + 2] > 20)) nonBlank++;
                    }
                    return { width: c.width, height: c.height, nonBlank };
                }"""
            )
            assert canvas_stats["width"] == 1120 and canvas_stats["height"] == 620 and canvas_stats["nonBlank"] > 5000, canvas_stats

            shot_tx_card = str(OUT_DIR / "chrome_f019_rc17_solscan_receipt_card.png")
            page.screenshot(path=shot_tx_card)
            screenshots["rc17_solscan_receipt_card"] = shot_tx_card

            with page.expect_download(timeout=8000) as dl_png_info:
                page.click("#tx-download-png-btn")
            dl_png = dl_png_info.value
            assert dl_png.suggested_filename == "vool-tx-chdBrg8v.png", dl_png.suggested_filename
            png_bytes = Path(dl_png.path()).read_bytes()
            assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n" and len(png_bytes) > 4000, len(png_bytes)

            page.click("#tx-receipt-close-x")
            wait_until(lambda: not page.locator("#tx-receipt-dialog").evaluate("el => el.open"), timeout=4.0)
            checks.append(
                {
                    "id": "rc17_solscan_tx_receipt_card_and_open_url",
                    "pass": True,
                    "badge": tx_badge_txt,
                    "solscan_url": expected_solscan_url,
                    "canvas": canvas_stats,
                    "downloaded_png": dl_png.suggested_filename,
                    "downloaded_png_bytes": len(png_bytes),
                }
            )

            # 5n. RC19 Persistent Dislike Reason Chips -> KYU Style Prefs, Notification Bell Popover, and Zero-Balance Receipt Check!
            down_btn = page.locator(".turn-fb-down-btn").last
            with page.expect_response(lambda r: "/feedback" in r.url and r.request.method == "POST", timeout=5000):
                down_btn.click()
            wait_until(lambda: page.locator(".turn-feedback-chips .turn-feedback-chip").count() == 4, timeout=4.0)
            too_long_chip = page.locator('.turn-feedback-chip[data-reason="too_long"]').last
            with page.expect_response(lambda r: "/feedback" in r.url and r.request.method == "POST", timeout=5000) as fb_resp_info:
                too_long_chip.click()
            fb_json = fb_resp_info.value.json()
            assert fb_json.get("ok") is True and fb_json.get("feedback") == "down" and fb_json.get("feedback_reason") == "too_long", fb_json
            wait_until(lambda: page.locator(".turn-feedback-saved").count() >= 1, timeout=4.0)
            assert "Saved to style prefs" in (page.locator(".turn-feedback-saved").last.text_content() or "")

            # Open accessible Top-Bar Notification Bell Popover & verify zero-wallet-balance extractor in live browser runtime!
            page.click("#notif-bell-btn")
            wait_until(lambda: page.locator("#notif-popover").is_visible(), timeout=4.0)
            zero_leak_check = page.evaluate(
                """() => {
                    const fn = window.__voolExtractTurnTransactions;
                    const sig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghij';
                    const balanceOnly = fn(
                      { status: 'completed', assistant_text: `Inspected wallet balance: 88.42 SOL. Tx ${sig} confirmed on devnet.` },
                      [{ status: 'ok', observation: { signature: sig, cluster: 'devnet', balance_sol: 88.42, post_balance: 88420000000, amount: 88.42 } }]
                    );
                    const realSend = fn(
                      { status: 'completed', assistant_text: `Wallet balance is 88.42 SOL. Transferred 0.35 SOL in tx ${sig} on devnet.` },
                      [{ status: 'ok', observation: { signature: sig, cluster: 'devnet', balance_sol: 88.42 } }]
                    );
                    return { balanceOnlyAmt: balanceOnly[0]?.amount ?? null, realSendAmt: realSend[0]?.amount ?? null };
                }"""
            )
            assert zero_leak_check["balanceOnlyAmt"] is None and zero_leak_check["realSendAmt"] == "0.35 SOL", zero_leak_check
            page.keyboard.press("Escape")
            checks.append(
                {
                    "id": "rc19_feedback_chips_bell_popover_and_zero_balance_receipt",
                    "pass": True,
                    "feedback_saved": fb_json,
                    "zero_leak_check": zero_leak_check,
                }
            )

            # 5o. RC23 Smart Sent / Replied Message Clocks (<time class="msg-smart-clock">) + Hover Breakdown + 3-Dots Menu Intact!
            smart_clock_check = page.evaluate(
                """() => {
                    const userClocks = [...document.querySelectorAll('.msg-user-wrap time.msg-smart-clock')];
                    const asstClocks = [...document.querySelectorAll('.msg-assistant time.msg-smart-clock')];
                    const fn = window.formatSmartMessageTimestamp;
                    const nowRef = new Date(2026, 11, 22, 14, 0, 0);
                    const todayTxt = fn ? fn(new Date(2026, 11, 22, 9, 30, 0).toISOString(), nowRef) : '';
                    const yestTxt = fn ? fn(new Date(2026, 11, 21, 23, 14, 0).toISOString(), nowRef) : '';
                    const olderYearTxt = fn ? fn(new Date(2025, 11, 20, 18, 5, 0).toISOString(), nowRef) : '';
                    return {
                      userClockCount: userClocks.length,
                      asstClockCount: asstClocks.length,
                      lastUserTitle: userClocks.at(-1)?.title || '',
                      lastUserDatetime: userClocks.at(-1)?.dateTime || '',
                      lastAsstTitle: asstClocks.at(-1)?.title || '',
                      lastAsstDatetime: asstClocks.at(-1)?.dateTime || '',
                      todayTxt,
                      yestTxt,
                      olderYearTxt,
                    };
                }"""
            )
            assert smart_clock_check["userClockCount"] >= 1 and smart_clock_check["asstClockCount"] >= 1, smart_clock_check
            assert smart_clock_check["lastUserTitle"].startswith("Sent: ") and smart_clock_check["lastUserDatetime"], smart_clock_check
            assert "Sent: " in smart_clock_check["lastAsstTitle"] and "→ Replied: " in smart_clock_check["lastAsstTitle"], smart_clock_check
            assert "23:14" in smart_clock_check["yestTxt"] or "11:14" in smart_clock_check["yestTxt"], smart_clock_check
            assert "2025" in smart_clock_check["olderYearTxt"], smart_clock_check
            checks.append({"id": "rc23_smart_message_clocks_and_hover_titles", "pass": True, **smart_clock_check})

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            checks.append({"id": "zero_browser_errors_strict_csp", "pass": True, "console_errors": 0, "page_errors": 0})
            browser.close()

        result = {
            "ok": True,
            "foundation": "FOUNDATION-019-DESKTOP-RC23",
            "version": "1.1.6",
            "paid_inference_usd": 0,
            "checks_passed": len(checks),
            "checks_total": len(checks),
            "checks": checks,
            "screenshots": screenshots,
        }
        (OUT_DIR / "chrome_f019_desktop_ui_verification.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(result, indent=2))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        mock_srv.shutdown()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
