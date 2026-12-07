"""A data row's all-capitals codes and field names are not people (past-time support check).

Measured 2026-12-07 on an attached status file: a settled-bet row "recent finished: lost BTC above $46,999.99 YES at
0.22, P/L -$1.62 (2026-12-06 19:09)" did not support "it finished at 19:09". The field name "finished:" was read as a
speaker label and "BTC" as a person's name, so the row's event word went to an actor and the stated time was
withdrawn as unsupported.
"""
from core.model_output_guard import replace_unsupported_past_time_claims

ROW = "recent finished: lost BTC above $46,999.99 YES at 0.22, P/L -$1.62 (2026-12-06 19:09)"
WITHDRAWN = "I don't have that time"


def guard(answer, question, evidence):
    return replace_unsupported_past_time_claims(answer, question=question, evidence_texts=evidence)


def test_a_field_name_inside_a_row_is_not_a_speaker():
    answer = "The last bet finished at 19:09 on 2026-12-06."
    assert guard(answer, "the last bet that settled, what time on my clock did it finish?", [ROW]) == answer
    assert guard("It finished at 19:09.", "what time did the BTC one finish yesterday?", [ROW]) == "It finished at 19:09."


def test_an_all_capitals_code_is_not_a_person():
    answer = "The last bet settled at 19:09 on 2026-12-06."
    assert guard(answer, "When did my last bet settle?", ["bet BTC settled 2026-12-06 19:09"]) == answer
    assert guard(answer, "When did my last bet settle?", ["bet NBA-LAL settled 2026-12-06 19:09"]) == answer


def test_a_time_the_row_does_not_state_is_still_withdrawn():
    assert guard("The last bet finished at 18:42 on 2026-12-06.", "what time did my last bet finish?", [ROW]).startswith(WITHDRAWN)


def test_a_named_person_is_still_somebody_else():
    evidence = ["Dana settled the invoice on 2026-12-06 at 19:09."]
    assert guard("You settled it at 19:09 on 2026-12-06.", "When did I settle the invoice?", evidence).startswith(WITHDRAWN)
    assert guard("Dana settled it at 19:09 on 2026-12-06.", "When did Dana settle the invoice?", evidence) == "Dana settled it at 19:09 on 2026-12-06."


def test_a_lower_case_speaker_label_that_opens_its_line_is_still_a_speaker():
    evidence = ["lena: I finished the kiln rebuild on 19 May 2025.\norin: I finished the kiln rebuild on 21 May 2025."]
    assert guard("It finished on 21 May 2025.", "When did orin finish the kiln rebuild?", evidence) == "It finished on 21 May 2025."
    assert guard("It finished on 19 May 2025.", "When did orin finish the kiln rebuild?", evidence).startswith(WITHDRAWN)


# -- the asked event in other words or another language: the turn's judge reads the record (2026-12-07) -------------
from core.model_output_guard import EVENT_MEANING_ASKS, judging_event_meaning


def judged(answer, question, evidence, verdict):
    calls = []

    def judge(q, record):
        calls.append(record)
        return verdict(q, record) if callable(verdict) else verdict
    with judging_event_meaning(judge):
        return guard(answer, question, evidence), calls


def test_a_record_in_other_words_supports_its_time_when_the_judge_reads_it_as_the_asked_event():
    for question, answer in [("When was my last loss?", "Your last loss was at 19:09 on Dec 6."),
                             ("Kiedy rozliczył się mój ostatni zakład?", "Twój ostatni zakład rozliczył się o 19:09."),
                             ("at what hour did the last trade resolve?", "The last trade resolved at 7:09 PM on December 6.")]:
        assert guard(answer, question, [ROW]) != answer  # by words alone: no word of the asked event in the row
        out, calls = judged(answer, question, [ROW], "yes")
        assert out == answer and calls


def test_the_judge_never_supplies_a_time_no_record_states():
    out, calls = judged("Your last loss was at 18:42 on Dec 6.", "When was my last loss?", [ROW], "yes")
    assert "18:42" not in out and all("18:42" not in c for c in calls)


def test_a_no_or_no_judge_keeps_the_word_law():
    assert judged("Your last loss was at 19:09 on Dec 6.", "When was my last loss?", [ROW], "no")[0].startswith(WITHDRAWN)
    assert judged("Your last loss was at 19:09 on Dec 6.", "When was my last loss?", [ROW], None)[0].startswith(WITHDRAWN)


def test_the_judge_cannot_move_a_time_to_another_person():
    evidence = ["lena: I wrapped up the kiln rebuild at 19:09 on 21 May 2025."]
    out, _ = judged("It was done at 19:09 on 21 May 2025.", "When did orin complete the kiln job?", evidence, "yes")
    assert out.startswith(WITHDRAWN)


def test_the_judge_is_asked_about_a_bounded_number_of_records():
    rows = ["recent finished: lost ETH-%d (2026-12-06 19:09)" % i for i in range(12)]
    _, calls = judged("Your last loss was at 19:09 on Dec 6.", "When was my last loss?", rows, "no")
    assert 0 < len(calls) <= EVENT_MEANING_ASKS
