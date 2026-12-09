"""The read-files-first seam stays closed for an ask that names forgotten words.

Measured on the CI runner (a home folder with papers): after "Forget KX-5519", "Do you know KX-5519?" got the lane's
"I don't have that saved" and then the seam read the person's papers for it and called a model. The owner's law is
NO RECORD = REFUSE after a forget: the lane's reply is the answer, with no model call and no file read.
"""
from __future__ import annotations

from core.clean_loop import hook


def _eligible(monkeypatch, text: str, forgotten: tuple[str, ...]) -> str:
    from core.memory import revocation

    monkeypatch.setattr(revocation, "revoked_tokens", lambda *_a, **_k: forgotten)
    monkeypatch.setattr(hook.route, "flag_on", lambda: True)
    monkeypatch.setattr(hook.route, "is_red", lambda _text: False)
    monkeypatch.setattr(hook.route, "_owner_context_blocks", lambda _context, _session: "")
    return hook._fallback_eligible(None, text=text, effective_input=text, session_id="openclaw:chat",
                                   context={}, browser_turn=False)


def test_an_ask_that_carries_forgotten_words_keeps_the_seam_closed(monkeypatch):
    assert _eligible(monkeypatch, "Do you know PQ-4471?", ("pq-4471",)) == "forgotten_subject"


def test_an_ask_about_something_else_leaves_the_seam_open(monkeypatch):
    assert _eligible(monkeypatch, "When is the chimney sweep coming?", ("pq-4471",)) == ""
    assert _eligible(monkeypatch, "When is the chimney sweep coming?", ()) == ""


def test_an_unreadable_forget_list_keeps_the_seam_closed(monkeypatch):
    from core.memory import revocation

    def broken(*_a, **_k):
        raise RuntimeError("owner revocation authority is unavailable")

    monkeypatch.setattr(revocation, "revoked_tokens", broken)
    monkeypatch.setattr(hook.route, "flag_on", lambda: True)
    monkeypatch.setattr(hook.route, "is_red", lambda _text: False)
    monkeypatch.setattr(hook.route, "_owner_context_blocks", lambda _context, _session: "")
    assert hook._fallback_eligible(None, text="Do you know PQ-4471?", effective_input="", session_id="openclaw:chat",
                                   context={}, browser_turn=False) == "forgotten_subject"


def test_served_after_a_forget_only_the_forgotten_ask_keeps_the_seam_closed(tmp_path, monkeypatch):
    """SERVED, in a home with papers: the forgotten value is refused with no model call, and a question about
    something else still gets its papers read."""
    import json

    from tests._reader_served_rig import CapturingProvider, ServedDaemon, canonical_session

    papers = tmp_path / "owner-home"
    (papers / "Documents").mkdir(parents=True)
    (papers / "Documents" / "chimney.txt").write_text("The chimney sweep is booked for the ninth of March.\n")
    (papers / "Documents" / "garden.md").write_text("Tulip bulbs go in before the first frost.\n")
    monkeypatch.setenv("HOME", str(papers))

    def judge(body: dict) -> str | None:
        if "well-known referents" in json.dumps(body.get("messages") or []):
            return '{"ambiguous": false, "referents": [], "clarification": ""}'
        return None

    def reply(payload: dict) -> str:
        message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
        return str(message.get("content") or payload.get("response") or "")

    with CapturingProvider(default="A kettle hums on the stove.", reply_fn=judge) as provider, \
            ServedDaemon(tmp_path / "home", provider=provider) as daemon:
        assert daemon.certify().get("state") == "verified"

        def ask(text: str, chat: str) -> tuple[str, bool]:
            provider.reset()
            answer = reply(daemon.chat(text, session_id=canonical_session(chat)))
            return answer, bool(provider.payloads())

        assert "Locked in" in ask("Remember that the attic trunk's tag is PQ-4471", "trunk-chat")[0]
        assert ask("Forget PQ-4471", "trunk-chat")[0].startswith("Forget applied")
        answer, called = ask("Do you know PQ-4471?", "other-chat")
        assert answer.startswith("I don't have that saved") and "4471" not in answer and not called, answer
        _answer, called = ask("Do you know when the chimney sweep is coming?", "other-chat")
        assert called, "a question about something else still reads the papers"
