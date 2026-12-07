"""Served proof: a file the owner attaches goes to the cloud model they picked, with no stop, by default.

sls 2026-12-07: "we do privacy but we dont do jail rules": minimum friction by default. A new project lets
cloud models see the files attached in it, and with the file preview never chosen the request goes at once,
file included. The first cloud send of the profile makes one notice due (what went, to where, a link to
Settings > Privacy), never a stop, shared by every surface and gone once the owner answers it. The owner who turns the project's
switch off keeps its attachments on this computer: a cloud request from it leaves the attachment's own text
out and nothing else (the question and the chat still go), the preview says so and offers to allow it for
the project, and once allowed the same message goes with its file.
"""
from __future__ import annotations

from tests import _reader_served_rig as rig
from tests.disclosure.test_served_preview import _json
from tests.disclosure.test_served_rules import recording_daemon, reviewed_chat

SECRET = "GARDEN_NOTE_5521: the tomatoes went in on the third of May."


def _project_chat(daemon, tmp_path, name):
    folder = tmp_path / name
    folder.mkdir()
    project = _json(daemon.base_url + "/api/projects", {"name": name, "root": str(folder)})
    project_id = project.get("project", project).get("id")
    session = rig.canonical_session("attachments-switch-" + name)
    bound = _json(daemon.base_url + "/api/chat/session", {"session_id": session, "project_id": project_id})
    assert not bound.get("error"), bound
    return project_id, session


def _attach(daemon, session):
    attachment = daemon.upload(data=SECRET.encode(), name="garden.txt", declared_type="text/plain", session_id=session)
    return attachment.get("attachment_id") or attachment.get("id") or attachment.get("attachment", {}).get("id")


def test_by_default_a_file_goes_to_the_cloud_model_at_once_and_the_notice_comes_once(tmp_path):
    with recording_daemon(tmp_path, owner_preview=False) as (daemon, _provider, raw):
        settings = _json(daemon.base_url + "/api/disclosure/settings")
        assert settings["preview_enabled"] is False and settings["preview_chosen"] is False, settings
        assert settings["cloud_notice"] is None, settings
        project_id, session = _project_chat(daemon, tmp_path, "Orchard")
        state = next(p for p in _json(daemon.base_url + "/api/disclosure/projects")["projects"] if p["project_id"] == project_id)
        assert state["attachments"] == "allow" and state["rules"] == [], state

        raw.clear()
        # An API caller that cannot show previews (the Locker chat): nothing waits for a review.
        response = daemon.chat("When did the tomatoes go in, according to my note?", session_id=session,
                               attachments=[_attach(daemon, session)], turn_id="default-send", disclosure_review="")
        assert any(b"GARDEN_NOTE_5521" in body for body in raw), {"response": response, "log": daemon.log_tail()}
        assert [p for p in _json(daemon.base_url + "/api/disclosure/pending")["requests"] if p["state"] == "waiting"] == []
        assert "review before it goes to a cloud model" not in str(response)
        # The Locker's send made the profile's one notice due: what went and the host it went to.
        notice = _json(daemon.base_url + "/api/disclosure/settings")["cloud_notice"]
        assert notice and notice["what"] == "garden.txt" and notice["to"] == "127.0.0.1", notice

        # Whichever surface shows it marks it seen on OK or the link; it never comes back.
        seen = _json(daemon.base_url + "/api/disclosure/settings", {"cloud_notice_seen": True})
        assert seen["cloud_notice"] is None and seen["preview_enabled"] is False, seen
        raw.clear()
        again = daemon.chat("Summarize the attached note in one line.", session_id=session,
                    attachments=[_attach(daemon, session)], turn_id="default-again", disclosure_review="")
        assert any(b"GARDEN_NOTE_5521" in body for body in raw), (again.get("message") or {}).get("content")
        assert _json(daemon.base_url + "/api/disclosure/settings")["cloud_notice"] is None


def test_the_first_send_with_no_file_makes_the_notice_due_too(tmp_path):
    with recording_daemon(tmp_path, owner_preview=False) as (daemon, _provider, raw):
        session = rig.canonical_session("attachments-switch-plain")
        raw.clear()
        daemon.chat("Give me three names for a small orchard.", session_id=session, turn_id="plain-send", disclosure_review="")
        assert raw, daemon.log_tail()
        notice = _json(daemon.base_url + "/api/disclosure/settings")["cloud_notice"]
        assert notice == {"what": "", "to": "127.0.0.1"}, notice


def test_an_owner_who_chose_the_preview_keeps_it(tmp_path):
    with recording_daemon(tmp_path) as (daemon, _provider, raw):
        settings = _json(daemon.base_url + "/api/disclosure/settings")
        assert settings["preview_enabled"] is True and settings["preview_chosen"] is True, settings
        _project_id, session = _project_chat(daemon, tmp_path, "Meadow")
        raw.clear()
        response, previews = reviewed_chat(daemon, "When did the tomatoes go in, according to my note?", session_id=session,
                                           attachments=[_attach(daemon, session)], turn_id="chosen")
        assert previews, {"response": response, "log": daemon.log_tail()}
        assert _json(daemon.base_url + "/api/disclosure/settings")["cloud_notice"] is None


def test_a_project_switched_off_keeps_attachments_here_until_allowed(tmp_path):
    with recording_daemon(tmp_path) as (daemon, _provider, raw):
        project_id, session = _project_chat(daemon, tmp_path, "Garden")
        # The owner's own choice on the project's switch.
        assert _json(daemon.base_url + "/api/disclosure/attachments", {"project_id": project_id, "allow": False})["attachments"] == "local"
        state = next(p for p in _json(daemon.base_url + "/api/disclosure/projects")["projects"] if p["project_id"] == project_id)
        assert state["attachments"] == "local" and state["rules"] == [], state
        raw.clear()
        response, previews = reviewed_chat(daemon, "When did the tomatoes go in, according to my note?", session_id=session,
                                           attachments=[_attach(daemon, session)], turn_id="switch-off")
        assert raw, {"response": response, "log": daemon.log_tail()}
        assert all(b"GARDEN_NOTE_5521" not in body for body in raw), raw
        assert any(b"When did the tomatoes go in" in body for body in raw), raw
        assert previews and all(p["attachments_withheld"] > 0 and p["project_id"] == project_id for p in previews), previews

        # The preview's one-tap allow (and the Settings switch) write this.
        allowed = _json(daemon.base_url + "/api/disclosure/attachments", {"project_id": project_id, "allow": True})
        assert allowed["attachments"] == "allow", allowed
        raw.clear()
        response, previews = reviewed_chat(daemon, "When did the tomatoes go in, according to my note?", session_id=session,
                                           attachments=[_attach(daemon, session)], turn_id="switch-on")
        assert any(b"GARDEN_NOTE_5521" in body for body in raw), {"raw": raw, "response": response}
        assert all(p["attachments_withheld"] == 0 for p in previews), previews




def test_the_preview_allows_the_project_and_sends_the_same_message_with_its_file(tmp_path):
    """The person's own path on the chat page: attach, send, one press on "Allow for this project"."""
    from tests import served_browser

    with recording_daemon(tmp_path) as (daemon, _provider, raw):
        folder = tmp_path / "Allotment"
        folder.mkdir()
        project = _json(daemon.base_url + "/api/projects", {"name": "Allotment", "root": str(folder)})
        project_id = project.get("project", project)["id"]
        # The owner switched this project's attachments off (on by default since 2026-12-07).
        assert _json(daemon.base_url + "/api/disclosure/attachments", {"project_id": project_id, "allow": False})["attachments"] == "local"
        manager, browser = served_browser.launch_chromium()
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            errors: list[str] = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(daemon.base_url + "/chat", wait_until="networkidle")
            page.evaluate("(pid) => newChatInProject(pid)", project_id)
            page.evaluate("(id) => pinLocalModel(id, null)", daemon.model)
            page.locator("#attachInput").set_input_files([{"name": "garden.txt", "mimeType": "text/plain", "buffer": SECRET.encode()}])
            page.wait_for_function("() => Array.from(document.querySelectorAll('#attachStrip .att-chip')).some(c => c.dataset.state === 'ready')", timeout=60000)
            raw.clear()
            page.locator("#input").fill("When did the tomatoes go in, according to my note?")
            page.locator("#send").click()
            page.wait_for_function("() => document.getElementById('cloudDisclosure').open || Array.from(document.querySelectorAll('#vgActions .vg-confirm')).some(b => b.offsetParent !== null)", timeout=45000)
            if page.locator("#vgActions .vg-confirm").is_visible():
                page.locator("#vgActions .vg-confirm").click()
            page.wait_for_selector("#cloudDisclosure[open]", timeout=45000)
            offer = page.locator("#cloudDisclosureProjectFiles")
            assert offer.is_visible(), page.locator("#cloudDisclosure").inner_text()
            assert "GARDEN_NOTE_5521" not in page.locator("#cloudDisclosureBody").text_content()
            assert "Files attached in this project stay on this computer" in offer.inner_text()

            offer.get_by_role("button", name="Allow for this project").click()
            # The same message goes again, this time with its file: a new preview shows it.
            page.wait_for_function("() => document.getElementById('cloudDisclosure').open && document.getElementById('cloudDisclosureBody').textContent.includes('GARDEN_NOTE_5521')", timeout=60000)
            assert not page.locator("#cloudDisclosureProjectFiles").is_visible()
            page.locator("#cloudDisclosure [data-disclosure-action=send]").click()
            page.wait_for_function("() => view.run && view.run.released", timeout=60000)
            assert any(b"GARDEN_NOTE_5521" in body for body in raw), raw
            state = next(p for p in _json(daemon.base_url + "/api/disclosure/projects")["projects"] if p["project_id"] == project_id)
            assert state["attachments"] == "allow", state
            assert page.locator(".msg.user").count() == 1, "the message is sent again, never shown twice"
            assert errors == [], errors
        finally:
            browser.close()
            manager.stop()


def test_the_chat_page_shows_the_first_send_notice_once_with_its_link_and_ok(tmp_path):
    """The person's own path on a fresh profile: send, the reply comes, one notice names what went and where,
    with a link to Settings > Privacy and OK. Nothing waited. After OK it is gone, also after a reload, and a
    second send brings nothing back."""
    from tests import served_browser

    with recording_daemon(tmp_path, owner_preview=False) as (daemon, _provider, raw):
        manager, browser = served_browser.launch_chromium()
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            errors: list[str] = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(daemon.base_url + "/chat", wait_until="networkidle")
            assert page.locator("#cloudNotice").count() == 0
            page.evaluate("(id) => pinLocalModel(id, null)", daemon.model)
            page.locator("#attachInput").set_input_files([{"name": "garden.txt", "mimeType": "text/plain", "buffer": SECRET.encode()}])
            page.wait_for_function("() => Array.from(document.querySelectorAll('#attachStrip .att-chip')).some(c => c.dataset.state === 'ready')", timeout=60000)
            raw.clear()
            page.locator("#input").fill("When did the tomatoes go in, according to my note?")
            page.locator("#send").click()
            notice = page.locator("#cloudNotice")
            # The test model has no known price: the price check's own one-press answer, the person's ordinary step.
            page.get_by_role("button", name="Send without a known price").click(timeout=45000)
            notice.wait_for(timeout=60000)
            # Nothing was held for a review: the file went with the message.
            assert any(b"GARDEN_NOTE_5521" in body for body in raw), raw
            assert not page.locator("#cloudDisclosure").evaluate("d => d.open")
            text = notice.inner_text()
            assert "You're sending garden.txt to 127.0.0.1." in text, text
            link = notice.locator("a.cloud-notice-link")
            assert link.inner_text() == "Settings > Privacy"
            assert notice.get_by_role("button", name="OK").is_visible()

            notice.get_by_role("button", name="OK").click()
            assert page.locator("#cloudNotice").count() == 0
            page.wait_for_function("async () => (await (await fetch('/api/disclosure/settings', {cache: 'no-store'})).json()).cloud_notice === null", timeout=10000)

            page.reload(wait_until="networkidle")
            page.evaluate("(id) => pinLocalModel(id, null)", daemon.model)
            raw.clear()
            page.locator("#input").fill("And what should I plant beside them?")
            page.locator("#send").click()
            page.get_by_role("button", name="Send without a known price").click(timeout=45000)
            page.wait_for_function("() => view.run && view.run.ended", timeout=60000)
            assert raw, "the second message went to the cloud model too"
            page.wait_for_timeout(1500)
            assert page.locator("#cloudNotice").count() == 0
            assert errors == [], errors
        finally:
            browser.close()
            manager.stop()


def test_the_notice_link_opens_settings_privacy(tmp_path):
    """A notice the Locker's first send made due shows on the chat page when it opens; its link opens the Privacy
    switch in Settings and counts as the answer."""
    from tests import served_browser

    with recording_daemon(tmp_path, owner_preview=False) as (daemon, _provider, _raw):
        daemon.chat("Give me three names for a small orchard.", session_id=rig.canonical_session("locker-first"),
                    turn_id="locker-first", disclosure_review="")
        assert _json(daemon.base_url + "/api/disclosure/settings")["cloud_notice"] == {"what": "", "to": "127.0.0.1"}
        manager, browser = served_browser.launch_chromium()
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            errors: list[str] = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            opened: list[str] = []
            page.expose_function("_seenSettings", lambda section: opened.append(section))
            page.goto(daemon.base_url + "/chat", wait_until="networkidle")
            notice = page.locator("#cloudNotice")
            notice.wait_for(timeout=15000)
            assert "You're sending your message to 127.0.0.1." in notice.inner_text()
            page.evaluate("() => { const real = openSettings; window.openSettings = (s) => { window._seenSettings(s); }; openSettings = window.openSettings; }")
            notice.locator("a.cloud-notice-link").click()
            page.wait_for_function("async () => (await (await fetch('/api/disclosure/settings', {cache: 'no-store'})).json()).cloud_notice === null", timeout=10000)
            assert opened == ["permissions/privacy_main"], opened
            assert page.locator("#cloudNotice").count() == 0
            assert errors == [], errors
        finally:
            browser.close()
            manager.stop()
