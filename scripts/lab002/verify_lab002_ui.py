import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = REPO / "evidence" / "lab002"
EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_json(url: str, method: str = "GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def wait_health(base: str, timeout: float = 15.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            st, data = http_json(f"{base}/healthz")
            if st == 200 and data.get("ok"):
                return data
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("Server did not become healthy in time")


def main():
    tmp = Path(tempfile.mkdtemp(prefix="goblin-lab002-ui-"))
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env.update(
        {
            "GOBLIN_HOST": "127.0.0.1",
            "GOBLIN_PORT": str(port),
            "GOBLIN_PROFILE_DIR": str(tmp / "profile"),
            "GOBLIN_WORKSPACE_BASE": str(tmp / "workspace"),
            "GOBLIN_SECRET_STORE": "memory",
            "GOBLIN_LAB_CONTINUITY": "1",
            "GOBLIN_LAB_SELF_AWARENESS": "1",
            "GOBLIN_LAB_EVIDENCE_LEDGER": "1",
            "GOBLIN_LAB_ALLOW_TEST_CLOCK": "1",
        }
    )

    proc = subprocess.Popen(
        ["node", "src/server.mjs"],
        cwd=str(REPO),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    results = {"passed": [], "failed": []}

    try:
        health = wait_health(base)
        assert health["lab_flags"] == {
            "continuity": True,
            "selfAwareness": True,
            "evidenceLedger": True,
        }, f"Unexpected flags: {health.get('lab_flags')}"

        # Seed realistic profile entries + opted-in follow-up + suppression
        http_json(
            f"{base}/api/continuity/memory",
            "POST",
            {"key": "user_name", "value": "Alex", "category": "core_preference"},
        )
        http_json(
            f"{base}/api/continuity/memory",
            "POST",
            {
                "key": "project_obsidian",
                "value": "Migration deadline 2027-03-19 on shard kappa-9",
                "category": "project",
            },
        )
        http_json(
            f"{base}/api/continuity/followups",
            "POST",
            {
                "subject": "PC thermal paste repair check-in",
                "due_after": "2026-12-19T10:00:00.000Z",
                "authorized": True,
            },
        )
        http_json(
            f"{base}/api/continuity/suppressions",
            "POST",
            {"topic_label": "Old tax filing"},
        )

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()

            console_errors = []
            page_errors = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(base, wait_until="networkidle")
            page.wait_for_selector(".brand-tag")
            brand = page.locator(".brand-tag").inner_text().strip().lower()
            assert "goblin lab-002" in brand, f"Unexpected brand: {brand}"
            overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
            assert not overflow, "Horizontal overflow on main shell"
            results["passed"].append("1_shell_and_brand_zero_overflow")

            # 2. Open Personal Memory / O(1) Continuity Profile + Self-Awareness view
            page.click("#rail-memory-btn")
            page.wait_for_selector("#o1-scaling-section")
            page.wait_for_selector("#self-awareness-section")

            t1_text = page.locator("#o1-tile-tier1").inner_text().lower()
            t2_text = page.locator("#o1-tile-tier2").inner_text().lower()
            total_before = page.locator("#o1-tile-total").inner_text().lower()
            assert "<= 5" in t1_text, f"Missing Tier-1 cap: {t1_text}"
            assert "<= 3" in t2_text, f"Missing Tier-2 cap: {t2_text}"
            assert "2" in total_before, f"Expected 2 active entries: {total_before}"

            self_json = page.locator("#self-awareness-pre").inner_text()
            assert "0.9.0-goblin.009" in self_json, "Missing live version in Self-Awareness card"
            assert "live_runtime_introspection" in self_json

            # Add entry via UI form
            page.fill("#mem-key-input", "preferred_editor")
            page.fill("#mem-value-input", "Neovim with LSP")
            page.select_option("#mem-cat-select", "preference")
            page.click("#mem-save-btn")
            page.wait_for_selector('[data-memory-key="preferred_editor"]')
            results["passed"].append("2_profile_o1_and_self_awareness_ui")

            # Screenshot Profile + O(1) Scaling + Self-Awareness view
            page.screenshot(path=str(EVIDENCE_DIR / "lab002_profile_o1.png"), full_page=False)

            # 3. Safe Cosmetic Appearance Customization + Safety Chrome Immutability + Reload + Reset
            page.click("#rail-settings-btn")
            page.wait_for_selector('#settings-form[data-settings-loaded="1"]')
            page.select_option("#setting-theme", "dark")
            page.select_option("#setting-appearance-accent", "emerald")
            page.select_option("#setting-appearance-density", "compact")
            page.select_option("#setting-appearance-font-scale", "110")
            page.click('#settings-form button[type="submit"]')
            page.wait_for_selector("#view-chat:not(.hidden)")

            # Reload and verify persistence!
            page.reload(wait_until="networkidle")
            page.wait_for_function("document.documentElement.dataset.accent === 'emerald'")
            attrs = page.evaluate(
                """() => ({
                  theme: document.documentElement.dataset.theme || null,
                  accent: document.documentElement.dataset.accent || null,
                  density: document.documentElement.dataset.density || null,
                  fontScale: document.documentElement.dataset.fontScale || null,
                  bodyFontPx: parseFloat(getComputedStyle(document.body).fontSize),
                  dangerBtnFontPx: parseFloat(getComputedStyle(document.getElementById('stop-btn')).fontSize),
                  cloudBannerFontPx: parseFloat(getComputedStyle(document.getElementById('cloud-banner')).fontSize),
                })"""
            )
            assert attrs["theme"] == "dark", f"Theme did not persist: {attrs}"
            assert attrs["accent"] == "emerald", f"Accent did not persist: {attrs}"
            assert attrs["density"] == "compact", f"Density did not persist: {attrs}"
            assert attrs["fontScale"] == "110", f"Font scale did not persist: {attrs}"
            assert attrs["bodyFontPx"] > 14.0, f"Expected scaled body font >14px: {attrs}"
            assert attrs["dangerBtnFontPx"] <= 13.0, f"Safety button font scaled unexpectedly: {attrs}"
            assert attrs["cloudBannerFontPx"] <= 13.0, f"Cloud safety banner font scaled unexpectedly: {attrs}"
            results["passed"].append("3_appearance_persistence_and_safety_chrome_immutable")

            # Capture screenshot of customized dark Emerald + Compact + 110% Settings view
            page.click("#rail-settings-btn")
            page.wait_for_selector('#settings-form[data-settings-loaded="1"]')
            page.screenshot(path=str(EVIDENCE_DIR / "lab002_appearance_and_safety.png"), full_page=False)

            # One-click Reset Appearance + reload verification
            page.click("#reset-appearance-btn")
            page.wait_for_timeout(300)
            page.reload(wait_until="networkidle")
            reset_attrs = page.evaluate(
                """() => ({
                  theme: document.documentElement.dataset.theme || null,
                  accent: document.documentElement.dataset.accent || null,
                  density: document.documentElement.dataset.density || null,
                  fontScale: document.documentElement.dataset.fontScale || null,
                })"""
            )
            assert reset_attrs == {"theme": None, "accent": None, "density": None, "fontScale": None}, (
                f"Reset appearance failed: {reset_attrs}"
            )
            results["passed"].append("4_reset_appearance_persisted")

            # 4. Selective Forget & Profile Reset in UI
            page.click("#rail-memory-btn")
            page.wait_for_selector('[data-memory-key="preferred_editor"]')
            page.locator('[data-memory-key="preferred_editor"] button:has-text("Forget")').click()
            page.wait_for_timeout(300)
            assert page.locator('[data-memory-key="preferred_editor"]').count() == 0
            assert page.locator('[data-memory-key="user_name"]').count() == 1

            page.click("#reset-profile-btn")
            page.wait_for_timeout(300)
            total_after = page.locator("#o1-tile-total").inner_text().lower()
            assert "0" in total_after, f"Expected 0 after reset: {total_after}"
            results["passed"].append("5_selective_forget_and_reset_profile_ui")

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            results["passed"].append("6_zero_console_and_page_errors")

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)

    out_path = EVIDENCE_DIR / "ui_verify_result.json"
    out_path.write_text(json.dumps(results, indent=2))
    print(json.dumps(results, indent=2))
    if results["failed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
