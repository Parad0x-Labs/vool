"""Real browser E2E UI verification for Milestone A (Everyday local chat)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

REPO_ROOT = Path(__file__).resolve().parent.parent
EVIDENCE_DIR = REPO_ROOT / "evidence"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
PORT = 41827  # disposable isolated test port


def start_server(profile_dir: Path, workspace_dir: Path):
    env = os.environ.copy()
    env["GOBLIN_PORT"] = str(PORT)
    env["GOBLIN_PROFILE_DIR"] = str(profile_dir)
    env["GOBLIN_WORKSPACE_BASE"] = str(workspace_dir)
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "src" / "server.mjs")],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            import urllib.request
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/healthz", timeout=1) as r:
                if r.status == 200:
                    return proc
        except Exception:
            time.sleep(0.15)
    proc.terminate()
    raise RuntimeError("GOBLIN server did not start within 10s")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="goblin-ui-a-"))
    profile_dir = tmp / "profile"
    workspace_dir = tmp / "workspace"
    proc = None
    results = {
        "executed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "checks": {},
        "console_errors": [],
        "page_errors": [],
    }
    try:
        proc = start_server(profile_dir, workspace_dir)
        base_url = f"http://127.0.0.1:{PORT}"

        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="chrome",
                headless=True,
            )
            context = browser.new_context(
                viewport={"width": 1320, "height": 880},
                permissions=["clipboard-read", "clipboard-write"],
            )
            page = context.new_page()
            page.on("console", lambda m: results["console_errors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: results["page_errors"].append(str(e)))

            # 1. Default screen loads directly to a working chat with zero blocking modal
            page.goto(base_url, wait_until="networkidle")
            page.wait_for_selector("#model-select option", state="attached", timeout=10000)
            open_dialogs = page.locator("dialog[open]").count()
            assert open_dialogs == 0, f"Unexpected blocking modal on load: {open_dialogs}"
            results["checks"]["loads_directly_no_modal"] = True

            # Select qwen2.5:7b explicitly
            page.select_option("#model-select", "qwen2.5:7b")
            results["checks"]["model_selected"] = page.locator("#model-select").input_value()
            assert results["checks"]["model_selected"] == "qwen2.5:7b"

            # 2. Send a coding prompt -> real streaming -> fenced code block with Copy button
            page.fill("#composer-input", "Write a 2-line Python function `add(a, b)` inside a ```python fenced code block.")
            page.click("#send-btn")
            page.wait_for_selector("#stop-btn:not(.hidden)", timeout=5000)
            # Wait for stream completion (Send button returns)
            page.wait_for_selector("#send-btn:not(.hidden)", timeout=60000)
            page.wait_for_selector(".md-copy-btn", timeout=5000)
            copy_btn = page.locator(".md-copy-btn").first
            copy_btn.click()
            expect(copy_btn).to_have_text("Copied", timeout=3000)
            clip_text = page.evaluate("() => navigator.clipboard.readText()")
            assert "def add" in clip_text, f"Copied code unexpected: {clip_text!r}"
            results["checks"]["streaming_markdown_and_copy"] = True

            # Expand Activity disclosure to verify per-turn metrics render visibly
            act_summary = page.locator(".activity-box summary").first
            act_summary.click()
            act_text = page.locator(".activity-content").first.inner_text()
            assert "qwen2.5:7b" in act_text and "schemas=0" in act_text
            results["checks"]["activity_details_visible"] = True

            # Screenshot of clean working chat UI
            shot_path = EVIDENCE_DIR / "milestone_a_ui_chat.png"
            page.screenshot(path=str(shot_path))
            results["screenshot"] = str(shot_path)

            # 3. Create a second chat, test Rename dialog and Delete confirmation dialog
            page.click("#new-chat-btn")
            expect(page.locator(".chat-item")).to_have_count(2, timeout=5000)
            # Rename the new active chat
            page.locator(".chat-item.active .icon-btn[title='Rename chat']").click()
            page.wait_for_selector("#rename-dialog[open]", timeout=3000)
            page.fill("#rename-input", "Disposable Test Chat")
            page.click("#rename-dialog button[value='save']")
            expect(page.locator(".chat-item.active .chat-item-title")).to_have_text("Disposable Test Chat", timeout=3000)
            results["checks"]["rename_dialog"] = True

            # Test live Stop/Cancel in the disposable chat
            page.fill("#composer-input", "Count from 1 to 300 slowly, writing each number on its own line with a short word.")
            page.click("#send-btn")
            page.wait_for_selector("#stop-btn:not(.hidden)", timeout=5000)
            # Wait until streaming text actually appears on screen
            deadline = time.time() + 20
            while time.time() < deadline:
                txt = page.locator(".assistant-markdown").first.inner_text()
                if len(txt) > 12:
                    break
                time.sleep(0.1)
            assert len(page.locator(".assistant-markdown").first.inner_text()) > 12
            page.click("#stop-btn")
            page.wait_for_selector("#send-btn:not(.hidden)", timeout=10000)
            chip_text = page.locator(".status-chip.cancelled").first.inner_text()
            assert "Stopped" in chip_text
            results["checks"]["live_stop_button"] = True

            # Delete disposable chat via native confirmation dialog
            page.locator(".chat-item.active .icon-btn[title='Delete chat']").click()
            page.wait_for_selector("#delete-dialog[open]", timeout=3000)
            page.click("#delete-dialog button[value='confirm']")
            expect(page.locator(".chat-item")).to_have_count(1, timeout=5000)
            results["checks"]["delete_confirm_dialog"] = True

            # 4. Settings dialog opens and displays grouped sections + diagnostics
            page.click("#settings-btn")
            page.wait_for_selector("#settings-dialog[open]", timeout=3000)
            diag_text = page.locator("#settings-diagnostics").inner_text()
            assert "source_manifest_sha256" in diag_text
            page.click("#settings-cancel-btn")
            expect(page.locator("#settings-dialog")).to_be_hidden(timeout=3000)
            results["checks"]["settings_dialog"] = True

            # 5. Restart server AND reload browser -> verify full persistence
            proc.terminate()
            proc.wait(timeout=5)
            proc = start_server(profile_dir, workspace_dir)
            page.reload(wait_until="networkidle")
            page.wait_for_selector(".md-copy-btn", timeout=10000)
            assert page.locator(".chat-item").count() == 1
            assert page.locator("#model-select").input_value() == "qwen2.5:7b"
            results["checks"]["restart_and_reload_persistence"] = True

            browser.close()

        assert len(results["console_errors"]) == 0, f"Console errors: {results['console_errors']}"
        assert len(results["page_errors"]) == 0, f"Page errors: {results['page_errors']}"

        out_path = EVIDENCE_DIR / "milestone_a_ui.json"
        out_path.write_text(json.dumps(results, indent=2))
        print("Milestone A browser UI verification PASSED:", out_path)
        print(json.dumps(results, indent=2))
    finally:
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
