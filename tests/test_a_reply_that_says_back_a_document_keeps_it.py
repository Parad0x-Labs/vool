"""A reply that says back what a document of the owner's read this turn says is not a booking VOOL claims.

iMac gate70 on 591cb3fde (packaged, qwen3:8b): "when do I have to get my teeth looked at again?" read the owner's
dentist note in Documents ("Next check-up: Tuesday 19 January 2027 at 14:40"); the answer's done form ("booked") read
as a calendar change only a calendar tool could back, and the person was told "No calendar is configured" in place of
the date. A day or time the document never showed, and VOOL saying it did the booking, stay claims. Wordings fresh.
"""
from __future__ import annotations

import pytest

from tests.test_a_reply_that_says_back_a_read_keeps_it import _gate_after
from tests.test_tool_cards_use import fresh_turns

DOCUMENT = "Local file `~/Documents/Pets/vet.md`:\n1: # Larchfield Vets\n2: Booster jab booked: Thursday 11 March 2027 at 09:20\n"


@pytest.mark.parametrize("reply", [
    "The booster jab is booked for Thursday 11 March 2027 at 09:20.",
    "Larchfield Vets has the booster scheduled for Thursday 11 March 2027 at 09:20.",
])
@pytest.mark.parametrize("tool", ["machine.read_file", "pdf.extract_text"])
def test_a_reply_saying_back_the_document_is_kept(reply, tool, fresh_turns) -> None:
    published, record = _gate_after("when is the cat's next jab?", reply, f"req:doc-back:{tool}:{len(reply)}",
                                    tool=tool, returned=DOCUMENT)
    assert published == reply, (reply, record)


def test_a_clean_loop_read_on_the_turns_receipts_backs_it_too(fresh_turns) -> None:
    from core.action_claim_gate import gate_action_claims
    from core.grounding_lifecycle import record_model_authorship, register_required
    from core.semantic.semantic_admissions import bound_request_context
    from core.turn_model_call_ledger import begin_turn, record_tool_execution

    reply = "The booster jab is booked for Thursday 11 March 2027 at 09:20."
    with bound_request_context("req:doc-receipt"):
        context = {"session_id": "s-doc", "request_id": "req:doc-receipt", "turn_id": "req:doc-receipt"}
        register_required(context, request_text="when is the cat's next jab?", reason_codes=("test",))
        record_model_authorship(context)
        begin_turn(context)
        record_tool_execution(context, "machine.read_file")
        context["tool_receipts"] = [{"tool_name": "machine.read_file", "execution": {"ok": True},
                                     "lane": "clean_local_loop", "response_preview": DOCUMENT}]
        published, record = gate_action_claims(reply, turn_id="req:doc-receipt", source_context=context,
                                               connected=lambda _n: False)
    assert published == reply, record


@pytest.mark.parametrize("reply", [
    "The booster jab is booked for Friday 12 March 2027 at 10:00.",   # a day and time the document never showed
    "I've booked the booster jab for Thursday 11 March 2027 at 09:20.",  # VOOL saying it did it
])
def test_what_the_document_never_said_is_still_a_claim(reply, fresh_turns) -> None:
    published, record = _gate_after("when is the cat's next jab?", reply, f"req:doc-new:{len(reply)}",
                                    tool="machine.read_file", returned=DOCUMENT)
    assert record.get("publication") == "action_claims_corrected", (reply, record)
    assert reply not in published


# iMac gate72 on 5a77c9176 (packaged, qwen3:8b): the loop read Documents/Health/dentist.md through its document pick
# and said it back ("Your dentist appointment is booked for Wednesday, 16 December 2026."). The transport finalizes
# with its own copy of the context, which carries only the turn's ledger stamp; the loop's reads were never on that
# ledger, so the gate saw no run at all and published "No calendar is configured" in place of the date.
DENTIST = ("Local file `~/Documents/Health/dentist.md`:\n1: # Smilecare Dental\n"
           "2: Check-up and clean booked: Wednesday 16 December 2026 at 08:40\n3: Dr Alvarez, room 3")


def _loop_turn_then_gate(reply: str, request_id: str, *, recorded: bool):
    from core.action_claim_gate import gate_action_claims
    from core.clean_loop.hook import _record_on_ledger
    from core.grounding_lifecycle import record_model_authorship, register_required
    from core.semantic.semantic_admissions import bound_request_context
    from core.turn_model_call_ledger import begin_turn, carry_turn_ledger

    receipts = [{"tool_name": "machine.read_file", "lane": "clean_local_loop", "response_preview": DENTIST,
                 "execution": {"executed": True, "ok": True, "status": "executed"}}]
    with bound_request_context(request_id):
        runtime_context = {"session_id": "s-dentist", "request_id": request_id, "turn_id": request_id}
        register_required(runtime_context, request_text="when do I have to get my teeth looked at?",
                          reason_codes=("test",))
        record_model_authorship(runtime_context)
        begin_turn(runtime_context)
        runtime_context["tool_receipts"] = receipts
        if recorded:
            _record_on_ledger(runtime_context, receipts)
        transport_context = {"session_id": "s-dentist"}
        carry_turn_ledger(runtime_context, transport_context)
        return gate_action_claims(reply, turn_id=request_id, source_context=transport_context,
                                  connected=lambda _n: False)


@pytest.mark.parametrize("reply", [
    "Your dentist appointment is booked for Wednesday, 16 December 2026.",
    "Your check-up with Dr Alvarez is booked for Wednesday 16 December 2026 at 08:40.",
])
def test_a_loop_read_reaches_the_gate_through_the_turns_ledger(reply, fresh_turns) -> None:
    published, record = _loop_turn_then_gate(reply, f"req:dentist:{len(reply)}", recorded=True)
    assert published == reply, record


def test_a_reply_the_loop_read_never_showed_is_still_a_claim(fresh_turns) -> None:
    reply = "Your dentist appointment is booked for Thursday 17 December 2026 at 09:00."
    published, record = _loop_turn_then_gate(reply, "req:dentist-new", recorded=True)
    assert record.get("publication") == "action_claims_corrected", record


def test_without_the_ledger_the_gate_sees_no_read(fresh_turns) -> None:
    # The failure gate72 measured, kept as the reason the loop puts its reads on the ledger.
    reply = "Your dentist appointment is booked for Wednesday, 16 December 2026."
    published, record = _loop_turn_then_gate(reply, "req:dentist-none", recorded=False)
    assert published != reply, record
