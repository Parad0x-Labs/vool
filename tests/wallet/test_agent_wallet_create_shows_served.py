"""Served: a new agent wallet shows at once after an allowance form was opened and left (sls, Nov 13).

Measured on 9c86f47b on the Mac: the owner made the assistant's wallet, pressed "Set an allowance" and saved it
empty (the door refused it and the form stayed open), then made the Skills & plugins wallet with the PIN and
"I have saved my backup". The page said the wallet was ready, but the Skills & plugins box still said it had none:
the section's refresh skips the agent list while any form is open in it, and nothing else read the list again.
Since the Crypto page redesign the allowance form is a sheet over the page, so the owner closes it (Escape) before
pressing another Create: this walks that real path, and still proves the open sheet keeps what is typed through a
section refresh, that Escape closes only the sheet (not Settings), and that the new wallet shows with no reload.
Real daemon, real Chromium, the owner's clicks only. No x402 extra and no chain are needed: creating an agent
wallet moves no money and reads no balance.
"""
from __future__ import annotations

import json
import os
import uuid
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

pytestmark = [pytest.mark.safety, pytest.mark.served]

PIN = "482913"
BASE_SEPOLIA = "eip155:84532"
EMPTY_SAVE = "Fill in the limits and at least one service address first. Nothing was saved."


def _door(base: str, path: str, body: dict) -> tuple[int, dict]:
    request = Request(base + path, data=json.dumps(body).encode(), method="POST", headers={"Origin": base, "Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=90) as response:
            return response.status, json.load(response)
    except HTTPError as exc:
        return exc.code, json.loads(exc.read() or b"{}")


def _agents(base: str) -> dict:
    with urlopen(base + "/api/wallet/agents", timeout=30) as response:
        return json.load(response)["agent_spending"]


def _owner_wallet(base: str) -> None:
    status, created = _door(base, "/api/wallet/setup/create", {"network": BASE_SEPOLIA, "method": "pin", "credential": PIN, "credential_confirmation": PIN,
                                                               "creation_key": f"owner-{uuid.uuid4().hex}", "label": "Main"})
    assert status == 200, created
    wallet_id = created["setup"]["wallet_id"]
    status, revealed = _door(base, "/api/wallet/setup/reveal", {"wallet_id": wallet_id, "credential": PIN})
    assert status == 200, revealed
    status, ready = _door(base, "/api/wallet/setup/acknowledge", {"wallet_id": wallet_id, "ack_token": revealed["backup"]["ack_token"]})
    assert status == 200 and ready["setup"]["setup_state"] == "ready", ready


def _until(page, ready, failure: str) -> None:
    for _ in range(100):
        if ready():
            return
        page.wait_for_timeout(50)
    raise AssertionError(failure)


def _create_agent_wallet(page, agent_id: str, *, asked: bool = False) -> None:
    if not asked:
        page.select_option(f"#vwAgentNet_{agent_id}", BASE_SEPOLIA)
        page.click(f"#vwAgentCreate_{agent_id}")
    page.wait_for_selector("#vwOwnerProofSecret", state="visible", timeout=20_000)
    page.fill("#vwOwnerProofSecret", PIN)
    page.click("#vwOwnerProofOk")
    page.wait_for_selector("#vwCxBackup", timeout=30_000)
    page.click("#vwCxBackupSaved")
    page.wait_for_selector("#vwCxBackup", state="detached", timeout=20_000)


@pytest.mark.timeout(600)
def test_a_new_skills_wallet_shows_after_an_allowance_form_was_left(tmp_path):
    import tests._reader_served_rig as rig
    from tests.served_browser import launch_chromium

    with rig.CapturingProvider(default="ok") as provider:
        daemon = rig.ServedDaemon(tmp_path / "home", provider=provider, env_extra={
            "VOOL_WALLET_ENABLED": "1", "VOOL_WALLET_NETWORK_ENVIRONMENT": "testnet",
            "PLAYWRIGHT_BROWSERS_PATH": os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
        })
        daemon.register_provider()
        try:
            daemon.start()
        except RuntimeError as exc:
            daemon.stop()
            pytest.skip(f"served daemon could not boot here: {exc}")
        try:
            manager, browser = launch_chromium()
        except BaseException:
            daemon.stop()
            raise
        try:
            base = daemon.base_url
            _owner_wallet(base)
            page = browser.new_page()
            page.set_viewport_size({"width": 1280, "height": 1600})
            errors: list[str] = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            allowance_posts: list[str] = []
            page.on("request", lambda r: allowance_posts.append(r.method) if r.url.endswith("/api/wallet/agents/allowance") else None)
            page.goto(f"{base}/settings#wallet", wait_until="networkidle")
            page.wait_for_selector("#vwAgentCreate_assistant", state="visible", timeout=30_000)
            # each Create button says whose wallet it makes (two of them sit one above the other)
            assert page.inner_text("#vwAgentCreate_assistant").strip() == "Create a wallet for VOOL assistant"
            assert page.inner_text("#vwAgentCreate_addons").strip() == "Create the Skills & plugins wallet"

            # --- the assistant's wallet: shown at once, and the answer sits under its own button and names it
            _create_agent_wallet(page, "assistant")
            assistant = page.locator('.vw-cx-agent[data-agent="assistant"]')
            assistant.locator("[data-agent-wallet]").wait_for(timeout=20_000)
            page.wait_for_function("() => (document.getElementById('vwAgentMsg_assistant') || {textContent: ''}).textContent.indexOf('Done: VOOL assistant has its own wallet now') === 0", timeout=20_000)
            wallet_id = assistant.locator("[data-agent-wallet]").get_attribute("data-agent-wallet")
            page.wait_for_load_state("networkidle")

            # --- "Set an allowance" saved empty: a plain answer inside the sheet, nothing sent, the sheet stays open
            assistant.locator("button", has_text="Set an allowance").click()
            form = assistant.locator("[data-agent-form]")
            form.wait_for(timeout=10_000)
            form.locator("button.primary").click()
            page.wait_for_function("(t) => (document.getElementById('vwAgentMsg_form_' + t[0]) || {textContent: ''}).textContent.trim() === t[1]", arg=[wallet_id, EMPTY_SAVE], timeout=10_000)
            assert allowance_posts == [], allowance_posts
            assert form.count() == 1, "the empty form stays open for the owner to fill in"
            assert form.get_attribute("role") == "dialog" and form.get_attribute("aria-modal") == "true", "the allowance opens as a sheet over the page"
            # while it is open it covers the page: the point under the Skills & plugins Create button is the sheet
            covered = page.evaluate("""() => { const b = document.getElementById('vwAgentCreate_addons'); b.scrollIntoView({block: 'center'});
                const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return !!top && !!top.closest('[data-agent-form]'); }""")
            assert covered, "the open sheet does not block the page"
            # the section reading its status again (its own refresh) keeps what is being typed in the open sheet
            page.fill(f"#vwAgPer_{wallet_id}", "0.05")
            page.evaluate("window.VoolWallet.refresh()")
            page.wait_for_timeout(1500)
            assert form.count() == 1 and page.input_value(f"#vwAgPer_{wallet_id}") == "0.05", "a refresh wiped the open sheet"

            # a re-read already on its way when the sheet opens lands after the person typed: it keeps the sheet too
            # (CI on #312: the background read started just before "Set an allowance" and emptied the field)
            page.keyboard.press("Escape")
            page.wait_for_selector("[data-agent-form]", state="detached", timeout=10_000)
            held = []
            page.route("**/api/wallet/agents", lambda route: held.append(route))
            page.evaluate("window.VoolWallet.refresh()")
            for _ in range(100):
                if held:
                    break
                page.wait_for_timeout(50)
            assert held, "the refresh did not read the agents again"
            assistant.locator("button", has_text="Set an allowance").click()
            form.wait_for(timeout=10_000)
            page.fill(f"#vwAgPer_{wallet_id}", "0.07")
            for route in held:
                route.continue_()
            page.unroute("**/api/wallet/agents")
            page.wait_for_load_state("networkidle")
            page.wait_for_timeout(500)
            assert form.count() == 1 and page.input_value(f"#vwAgPer_{wallet_id}") == "0.07", "a re-read that landed late wiped the open sheet"

            # --- Escape closes only the sheet: Settings stays open on Crypto
            page.keyboard.press("Escape")
            page.wait_for_selector("[data-agent-form]", state="detached", timeout=10_000)
            assert page.evaluate("location.hash") == "#wallet" and page.locator("#vwAddons").is_visible(), "Escape left Settings"

            # --- then the Skills & plugins wallet: the box shows it without a reload
            assert "no wallet yet" in page.inner_text("#vwAddons")
            page.evaluate("window.__sameDocument = true")
            # a background re-read that lands while Create's PIN question is on its way leaves the block alone, so the
            # PIN box opens where the owner can see it (CI: the block was drawn again under the ask and the box went
            # into the old, detached block, and the owner never saw it)
            reads, asks = [], []
            page.route("**/api/wallet/agents", lambda route: reads.append(route))
            page.route("**/api/wallet/agents/wallet", lambda route: asks.append(route))
            page.evaluate("window.VoolWallet.refresh()")
            _until(page, lambda: reads, "the refresh did not read the agents again")
            page.select_option("#vwAgentNet_addons", BASE_SEPOLIA)
            page.click("#vwAgentCreate_addons")
            _until(page, lambda: asks, "Create did not send its ask")
            for route in reads:
                route.continue_()
            page.unroute("**/api/wallet/agents")
            page.wait_for_timeout(500)
            for route in asks:
                route.continue_()
            page.unroute("**/api/wallet/agents/wallet")
            page.wait_for_selector("#vwOwnerProofSecret", state="visible", timeout=20_000)
            assert page.locator("#vwOwnerProofSecret").count() == 1
            _create_agent_wallet(page, "addons", asked=True)
            page.wait_for_function("() => { const x = document.getElementById('vwAddons'); return !!x && !/no wallet yet/.test(x.innerText) && !!x.querySelector('[data-agent-wallet]'); }", timeout=20_000)
            assert page.evaluate("window.__sameDocument === true"), "the page was reloaded"
            said = page.inner_text("#vwAgentMsg_addons")
            assert said.startswith("Done: Skills & plugins has its own wallet now, shown above."), said
            stored = _agents(base)
            assert [w["network"] for w in stored["addons"]["wallets"]] == [BASE_SEPOLIA], stored["addons"]
            shown = page.locator("#vwAddons [data-agent-wallet] .vw-cx-address").first.text_content()
            assert shown == stored["addons"]["wallets"][0]["address"], (shown, stored["addons"]["wallets"][0])
            assert [w["network"] for w in stored["agents"][0]["wallets"]] == [BASE_SEPOLIA], stored["agents"]
            assert errors == [], errors
        finally:
            browser.close()
            manager.stop()
            daemon.stop()
