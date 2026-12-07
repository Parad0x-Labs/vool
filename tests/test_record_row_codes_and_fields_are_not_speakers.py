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
