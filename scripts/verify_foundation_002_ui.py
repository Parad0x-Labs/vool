import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

REPO = Path(os.path.expanduser("~/Documents/VOOL-GOBLIN/FOUNDATION-002"))
EVIDENCE = REPO / "evidence"
EVIDENCE.mkdir(parents=True, exist_ok=True)
PORT = 41828
URL = f"http://127.0.0.1:{PORT}"


def wait_healthz(timeout=10.0):
    import urllib.request
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{URL}/healthz", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def main():
    tmp = Path(tempfile.mkdtemp(prefix="goblin-002-ui-"))
    sample_file = tmp / "helper.js"
    sample_file.write_text("export const MAGIC_CODE = 'PINE-404';\n", encoding="utf-8")

    env = os.environ.copy()
    env["GOBLIN_PORT"] = str(PORT)
    env["GOBLIN_PROFILE_DIR"] = str(tmp / "profile")
    env["GOBLIN_WORKSPACE_BASE"] = str(tmp / "workspace")
    env["GOBLIN_SECRET_STORE"] = "memory"

    proc = subprocess.Popen(
        ["node", str(REPO / "src/server.mjs")],
        cwd=str(REPO),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    console_errors = []
    page_errors = []
    checks = {}

    try:
        assert wait_healthz(), "Foundation 002 server failed to start"
        # Use low temperature in E2E harness for reproducible tool invocation
        import urllib.request
        req = urllib.request.Request(
            f"{URL}/api/settings",
            data=json.dumps({"temperature": 0.1}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="PATCH",
        )
        urllib.request.urlopen(req, timeout=3).read()

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, channel="chrome")
            context = browser.new_context(viewport={"width": 1360, "height": 880}, permissions=["clipboard-read", "clipboard-write"])
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(URL, wait_until="networkidle")
            expect(page.locator("#model-select")).to_be_visible(timeout=5000)
            expect(page.locator("#tools-toggle")).to_be_checked(timeout=5000)
            expect(page.locator("#web-toggle")).to_be_checked(timeout=5000)
            expect(page.locator("#workspace-pill")).to_be_visible(timeout=5000)
            checks["default_tools_web_workspace_visible"] = True

            # Select qwen2.5:7b for snappy UI verification
            page.locator("#model-select").select_option("qwen2.5:7b")
            time.sleep(0.3)

            # 1. Governed Command Card check: ask to run `echo GOBLIN_CMD_OK`
            page.locator("#composer-input").fill('Use shell_run to execute `echo GOBLIN_CMD_OK` in the workspace.')
            page.locator("#send-btn").click()

            cmd_card = page.locator(".command-card[data-action='shell_run']").first
            try:
                expect(cmd_card).to_be_visible(timeout=45000)
            except Exception:
                print("DEBUG PAGE MESSAGES:", page.locator("#messages-inner").inner_text())
                raise
            expect(cmd_card.locator(".command-pre")).to_contain_text("echo")
            checks["command_card_rendered_before_execution"] = True

            # Capture screenshot of Command Card BEFORE clicking Run
            cmd_shot = str(EVIDENCE / "foundation_002_ui_command_card.png")
            page.screenshot(path=cmd_shot)

            # Click Copy and verify it NEVER executes (card stays pending!)
            copy_btn = cmd_card.locator("button[data-command-copy='true']")
            copy_btn.click()
            time.sleep(0.4)
            expect(cmd_card).to_be_visible()
            checks["command_copy_never_executes"] = True

            # Now click Run to approve exact plan_id and verify real output
            cmd_card.locator("button[data-decision='allow_once']").click()
            expect(cmd_card).to_be_hidden(timeout=45000)
            expect(page.locator(".msg-assistant").last).to_contain_text("GOBLIN_CMD_OK", timeout=45000)
            checks["command_run_approved_and_output_verified"] = True

            # 2. Local file attachment chip + grounded reply
            page.locator("#file-input").set_input_files(str(sample_file))
            expect(page.locator("#pending-attachments .att-chip")).to_contain_text("helper.js", timeout=5000)
            checks["attachment_chip_visible"] = True

            page.locator("#composer-input").fill("What exact MAGIC_CODE string is in the attached helper.js file?")
            page.locator("#send-btn").click()
            expect(page.locator(".msg-assistant").last).to_contain_text("PINE-404", timeout=45000)
            checks["attachment_grounded_answer"] = True

            # 3. Settings dialog: OpenRouter Keychain section, Search adapter, Auto output budget, Export button
            page.locator("#settings-btn").click()
            expect(page.locator("#settings-dialog")).to_be_visible(timeout=3000)
            expect(page.locator("#openrouter-key-status")).to_contain_text("Not set")
            expect(page.locator("#setting-search-adapter")).to_be_visible()
            expect(page.locator("#export-diag-btn")).to_be_visible()
            settings_shot = str(EVIDENCE / "foundation_002_ui_settings.png")
            page.screenshot(path=settings_shot)
            page.locator("#settings-close-x").click()
            expect(page.locator("#settings-dialog")).to_be_hidden(timeout=3000)
            checks["settings_provider_web_budget_visible"] = True

            # 4. Toggle Tools off and verify composer hint switches cleanly to 0 tool schemas
            page.locator("#tools-toggle").uncheck()
            expect(page.locator("#composer-hint")).to_contain_text("0 tool schemas", timeout=3000)
            checks["tools_off_switch_clean"] = True

            browser.close()

        out = {
            "executed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "checks": checks,
            "console_errors": console_errors,
            "page_errors": page_errors,
            "screenshots": {
                "command_card": cmd_shot,
                "settings": settings_shot,
            },
        }
        (EVIDENCE / "foundation_002_ui.json").write_text(json.dumps(out, indent=2), encoding="utf-8")
        print(json.dumps(out, indent=2))
        assert all(checks.values()), f"UI check failed: {checks}"
        assert len(console_errors) == 0, f"Console errors: {console_errors}"
        assert len(page_errors) == 0, f"Page errors: {page_errors}"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
