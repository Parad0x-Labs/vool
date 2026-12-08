"""A lane's own typed statement that its reply holds no evidence for the ask.

A lane that builds a reply meaning "I hold nothing that answers this" (EMPTY) or "this source cannot run now"
(CANNOT_RUN: web lookups off, no mailbox, no calendar chosen) marks it where it builds it. The mark rides on the
turn's result as ``result["evidence_outcome"]``; the turn's one fallback seam (core.clean_loop.hook.TurnFallback)
reads only that field, never the reply's words. A reply nobody marked is not covered and keeps its old path.

A reply that is returned as text before a result exists carries the mark on the text itself (``marked``). Any
change to the text (a join, a rewrite) returns a plain string without it: the mark is lost, the old behaviour
stands (fail closed). The one step that gives a lane's reply in the language of the ask (agent._fast_path_result)
keeps the mark, since the outcome is about what the lane held, not its words.
"""
from __future__ import annotations

from typing import Any

KEY = "evidence_outcome"
EMPTY = "empty"
CANNOT_RUN = "cannot_run"
OUTCOMES = frozenset({EMPTY, CANNOT_RUN})


class OutcomeText(str):
    """A reply text that carries its lane's evidence outcome."""

    evidence_outcome: str = ""


def marked(text: str, outcome: str) -> str:
    """``text`` carrying ``outcome``; an unknown outcome returns the text unmarked."""
    if outcome not in OUTCOMES:
        return text
    value = OutcomeText(text)
    value.evidence_outcome = outcome
    return value


def of(value: Any) -> str:
    """The evidence outcome a result dict or a marked text carries, or ""."""
    if isinstance(value, dict):
        outcome = value.get(KEY)
    else:
        outcome = getattr(value, KEY, "")
    return outcome if isinstance(outcome, str) and outcome in OUTCOMES else ""


def stamp(result: Any, outcome: str) -> Any:
    """Put ``outcome`` on a result dict (nothing for an unknown outcome or a non-dict)."""
    if isinstance(result, dict) and outcome in OUTCOMES:
        result[KEY] = outcome
    return result


#: Where the turn's context keeps what its memory recall found for the ask, when the recall hands the turn on instead of
#: replying: EMPTY when it held nothing the ask names. Read by the seam with the turn's evidence receipts
#: (core.clean_loop.hook), never with the reply's words.
RECALL_KEY = "_recall_evidence_outcome"


def note_recall(context: Any, outcome: str) -> None:
    """Note on the turn's context that its recall ended with ``outcome`` (nothing for an unknown outcome)."""
    if isinstance(context, dict) and outcome in OUTCOMES:
        context[RECALL_KEY] = outcome


def recall_of(context: Any) -> str:
    """The outcome the turn's recall noted (`note_recall`), or ""."""
    outcome = context.get(RECALL_KEY) if isinstance(context, dict) else ""
    return outcome if isinstance(outcome, str) and outcome in OUTCOMES else ""


__all__ = [
    "CANNOT_RUN", "EMPTY", "KEY", "OUTCOMES", "RECALL_KEY", "OutcomeText", "marked", "note_recall", "of", "recall_of",
    "stamp",
]
