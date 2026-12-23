"""Real browser E2E UI verification for Milestone B (Governed local assistant)."""
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

REPO_ROOT = Path(__file__).resolve().parent.parent
EVIDENCE_DIR = REPO_ROOT / "evidence"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
PORT = 41828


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
    tmp = Path(tempfile.mkdtemp(prefix="goblin-ui-b-"))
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
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1360, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: results["console_errors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: results["page_errors"].append(str(e)))

            page.goto(base_url, wait_until="networkidle")
            page.wait_for_selector("#model-select option", state="attached", timeout=10000)
            page.select_option("#model-select", "qwen2.5:7b")

            # 1. Ordinary chat starts with Local tools OFF by default
            assert page.locator("#tools-toggle").is_checked() is False
            expect(page.locator("#workspace-pill")).to_be_hidden()
            results["checks"]["tools_off_by_default"] = True

            # 2. Enable Local tools -> Workspace pill becomes visible BEFORE file access
            page.click("#tools-toggle")
            expect(page.locator("#workspace-pill")).to_be_visible(timeout=3000)
            page.click("#workspace-pill")
            page.wait_for_selector("#workspace-dialog[open]", timeout=3000)
            page.fill("#workspace-folder-input", "demo-ws")
            page.click("#workspace-dialog button[type='submit']")
            expect(page.locator("#workspace-dialog")).to_be_hidden(timeout=3000)
            expect(page.locator("#workspace-pill")).to_contain_text("demo-ws", timeout=3000)
            results["checks"]["workspace_selected_visibly"] = True

            # 3. Ask model to create a file -> Approval Card appears with exact target & supported buttons!
            page.fill("#composer-input", 'Create a file at notes/hello.txt containing "Hello from GOBLIN UI".')
            page.click("#send-btn")
            page.wait_for_selector(".approval-card", timeout=45000)
            card = page.locator(".approval-card").first
            card_text = card.inner_text()
            assert "notes/hello.txt" in card_text, f"Approval card missing target: {card_text}"
            # Verify file does NOT exist on disk BEFORE approval!
            target_file = workspace_dir / "demo-ws" / "notes" / "hello.txt"
            assert not target_file.exists(), "File existed before user approval!"
            results["checks"]["approval_card_before_mutation"] = True

            # Screenshot of exact-target Approval Card!
            shot_approval = EVIDENCE_DIR / "milestone_b_ui_approval.png"
            page.screenshot(path=str(shot_approval))
            results["screenshot_approval"] = str(shot_approval)

            # Click Allow once -> executes, resumes, completes, verifies bytes on disk!
            card.locator("button[data-decision='allow_once']").click()
            page.wait_for_selector(".approval-card", state="detached", timeout=45000)
            page.wait_for_selector("#send-btn:not(.hidden)", timeout=45000)
            assert target_file.exists(), "File not created after Allow once!"
            actual_bytes = target_file.read_bytes()
            assert b"Hello from GOBLIN UI" in actual_bytes
            results["checks"]["approved_write_verified_on_disk"] = True
            results["disk_sha256"] = hashlib.sha256(actual_bytes).hexdigest()

            # Expand Activity disclosure to verify tool execution record is rendered
            page.locator(".activity-box summary").first.click()
            act_text = page.locator(".activity-content").first.inner_text()
            assert "fs_write" in act_text and "approved_allow_once" in act_text
            results["checks"]["activity_shows_tool_record"] = True

            # 4. Personal Memory UI: save explicit preference, verify visible, Forget without harming chat!
            page.click("#memory-btn")
            page.wait_for_selector("#memory-dialog[open]", timeout=3000)
            page.fill("#mem-key-input", "editor_theme")
            page.fill("#mem-value-input", "Nordic-Slate")
            page.click("#memory-dialog button[type='submit']")
            expect(page.locator("#memory-entries-list")).to_contain_text("Nordic-Slate", timeout=3000)
            results["checks"]["memory_ui_save"] = True

            shot_mem = EVIDENCE_DIR / "milestone_b_ui_memory.png"
            page.screenshot(path=str(shot_mem))
            results["screenshot_memory"] = str(shot_mem)

            # Forget preference via UI
            page.locator("#memory-entries-list button:has-text('Forget')").first.click()
            expect(page.locator("#memory-entries-list")).to_contain_text("No active personal preferences", timeout=3000)
            page.click("#memory-close-x")
            expect(page.locator("#memory-dialog")).to_be_hidden(timeout=3000)
            # Chat transcript and Activity remain completely intact!
            assert page.locator(".turn-group").count() == 1
            results["checks"]["memory_ui_forget_preserves_history"] = True

            browser.close()

        assert len(results["console_errors"]) == 0, f"Console errors: {results['console_errors']}"
        assert len(results["page_errors"]) == 0, f"Page errors: {results['page_errors']}"

        out_path = EVIDENCE_DIR / "milestone_b_ui.json"
        out_path.write_text(json.dumps(results, indent=2))
        print("Milestone B browser UI verification PASSED:", out_path)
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
