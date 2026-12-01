"""A public lookup's search keeps its subject (Mac real-app check, 2026-11-30).

The search for a public lookup is built before the model is asked. It kept only the first six words of the whole
message, so the subject, which comes late in a sentence, was cut: "Search online for the current opening hours of
the Natural History Museum in London. Also, why is the sky blue?" searched "online for current opening hours of" and
found nothing. Letters outside a-z split words too ("Göteborg" became "g" and "teborg"). Now the query is the
lookup's own sentence, in the person's order, bounded only by what a search engine reads; words of any language
are words. Wordings, places and names are invented and fresh.
"""
from __future__ import annotations

import pytest

from core.execution.planner import _entity_lookup_query_variants, plan_tool_workflow


@pytest.mark.parametrize("message, subject", [
    ("Search online for the visiting hours of the botanical garden in Utrecht this weekend.", "utrecht"),
    ("Can you look up on the web when the Harbourside Rowing Club in Cork holds its open day?", "cork"),
    ("Google the founder of the Larkspur Tea Company and the year it opened.", "larkspur"),
])
def test_the_subject_late_in_a_long_sentence_is_searched(message, subject) -> None:
    primary, retry = _entity_lookup_query_variants(message)
    assert subject in primary.split(), primary
    assert subject in retry.split() or subject[:-1] in retry, retry


def test_only_the_lookup_sentence_is_searched_beside_another_request() -> None:
    message = (
        "Search online for the ferry timetable from Oban to Mull in March. "
        "Also, how many minutes are there in a week?"
    )
    primary, _retry = _entity_lookup_query_variants(message)
    assert {"oban", "mull", "march"} <= set(primary.split()), primary
    assert "minutes" not in primary.split() and "week" not in primary.split()


def test_letters_of_any_language_stay_whole_words() -> None:
    primary, _retry = _entity_lookup_query_variants("Etsi netistä Göteborgin satamaan liittyvät uutiset")
    assert "göteborgin" in primary.split(), primary


def test_a_short_handle_lookup_is_unchanged() -> None:
    assert _entity_lookup_query_variants("who is tolly on x solana") == ("tolly x solana", "toly x solana")


def test_the_planned_search_carries_the_subject() -> None:
    message = "Search online for the opening hours of the Fenwick Maritime Museum in Hull. Also, why do cats purr?"
    decision = plan_tool_workflow(user_text=message, task_class="research", executed_steps=[], source_context={})
    if decision.next_payload is None or decision.next_payload.get("intent") != "web.search":
        pytest.skip(f"this environment planned {decision.reason}")
    query = decision.next_payload["arguments"]["query"].lower()
    assert "fenwick" in query and "hull" in query, (decision.reason, query)


@pytest.mark.parametrize("message, kept", [
    ("Look up on the web the opening hours of St. Ives harbour museum. Then tell me a joke.", {"st", "ives", "harbour"}),
    ("Search online whether Dr. Amara Okafor still runs the Brixham clinic. Also, what is 12 times 7?",
     {"dr", "amara", "okafor", "brixham"}),
])
def test_a_shortened_name_is_not_the_end_of_a_sentence(message, kept) -> None:
    primary, _retry = _entity_lookup_query_variants(message)
    assert kept <= set(primary.split()), primary
    assert "joke" not in primary.split() and "12" not in primary.split()


def test_a_second_request_in_the_same_sentence_is_not_searched() -> None:
    # Mac check on main + #283 + #293: "..., and also tell me what 9 times 13 is" added "and" (offline: "and also
    # times 13") to the query. The request splitter the lanes share cuts the sentence; only the lookup is searched.
    message = "Look up who founded the company behind the Harrowgate ferry line, and also tell me what 6 times 14 is."
    primary, _retry = _entity_lookup_query_variants(message)
    assert {"founded", "harrowgate", "ferry"} <= set(primary.split()), primary
    assert not {"and", "also", "14"} & set(primary.split()), primary


def test_one_request_with_its_own_and_keeps_it() -> None:
    primary, _retry = _entity_lookup_query_variants("Google the founder of the Larkspur Tea Company and the year it opened.")
    assert {"larkspur", "year", "opened"} <= set(primary.split()), primary
