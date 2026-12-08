"""Plug-in seams for the clean local loop.

Research wins plug in here by registering, never by editing the loop:

* a **tool** is a short name the model may call, a one-line doc shown in the prompt, and a handler
  that returns a `ToolOutcome`. Every built-in handler crosses VOOL's authorized execution boundary;
  a registered tool must too (or, like `propose_change`, execute nothing at all).
* a **pre-step** runs before the first model call and may stage read-only evidence for the model
  (a future "tray"). It returns text or None.
* an **answer gate** sees the final answer and the loop trace and may rewrite the answer (a future
  receipt gate). It returns the answer to serve.

A `Registry` is a plain object, so a test or an experiment can build its own and hand it to the
loop; `default_registry()` is the one the runtime uses.
"""
from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

#: How much of one tool result the model is shown. A step's receipt records the same text as what the step observed:
#: the claim gates match an answer against the receipt, and a receipt cut shorter than what the model read made an
#: answer from the rest of it look made up (a figure on a CSV's later lines, withheld as "I didn't look anything up").
SHOWN_CHARS = 3000


@dataclass
class ToolOutcome:
    """What one tool call gave the model, and what it ran underneath."""

    text: str
    ok: bool = True
    status: str = "executed"
    intents: tuple[str, ...] = ()
    proposal: dict[str, Any] | None = None
    #: A search that came back with nothing to show (zero matches), as a structured fact.
    empty: bool = False


@dataclass
class ToolContext:
    """Per-turn state the handlers share. `source_context` is the runtime's own turn context."""

    home: Path
    source_context: dict[str, Any] = field(default_factory=dict)
    task_id: str = ""
    #: The owner's ask this turn, so a search can tell a distinguishing word from a kind word.
    ask: str = ""
    #: A folder (`~/Documents`) the owner moved the last ask to ("try the documents folder instead"): a search keeps to it.
    scope: str = ""
    proposals: list[dict[str, Any]] = field(default_factory=list)
    receipts: list[dict[str, Any]] = field(default_factory=list)
    # Changes rehearsed this turn (core.clean_loop.changes.Plan); the hook keeps the last one
    # for the owner's "yes".
    plans: list[Any] = field(default_factory=list)
    # A change card's steps: a call VOOL parks for its own approval is withdrawn at once, so a
    # change that was put back never runs later from a queue (review 2026-10-28, N2).
    withdraw_pending_approvals: bool = False
    #: Folder listings this turn's tools printed, as {"path": absolute folder, "text": the listing the model saw}.
    listings: list[dict[str, str]] = field(default_factory=list)
    # The authorized boundary; replaceable only so tests can observe calls without a runtime.
    execute: Callable[..., Any] | None = None


ToolHandler = Callable[[dict[str, Any], ToolContext], ToolOutcome]
PreStep = Callable[[str, ToolContext], "str | None"]
AnswerGate = Callable[[str, Any], str]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    doc: str
    run: ToolHandler
    #: The tool measures a place or the computer (a folder's entries, the biggest files, how full the disk is, what
    #: runs): what it returns describes where it was run, so the words of the ask that brought the model there are not
    #: expected in it. A search's matches and a document's text are not measurements.
    measures: bool = False


class Registry:
    def __init__(self) -> None:
        self._tools: dict[str, ToolSpec] = {}
        self._pre_steps: list[tuple[str, PreStep]] = []
        self._answer_gates: list[tuple[str, AnswerGate]] = []
        self._lock = threading.Lock()

    def register_tool(self, name: str, doc: str, run: ToolHandler, *, measures: bool = False) -> None:
        clean = str(name or "").strip()
        if not clean or clean == "answer":
            raise ValueError("a tool needs a name, and 'answer' is reserved")
        with self._lock:
            self._tools[clean] = ToolSpec(clean, str(doc or "").strip(), run, measures=bool(measures))

    def register_pre_step(self, name: str, step: PreStep) -> None:
        with self._lock:
            self._pre_steps = [item for item in self._pre_steps if item[0] != name] + [(name, step)]

    def register_answer_gate(self, name: str, gate: AnswerGate) -> None:
        with self._lock:
            self._answer_gates = [item for item in self._answer_gates if item[0] != name] + [(name, gate)]

    def tool(self, name: str) -> ToolSpec | None:
        return self._tools.get(str(name or "").strip())

    def tools(self) -> tuple[ToolSpec, ...]:
        return tuple(self._tools.values())

    def pre_steps(self) -> tuple[tuple[str, PreStep], ...]:
        return tuple(self._pre_steps)

    def answer_gates(self) -> tuple[tuple[str, AnswerGate], ...]:
        return tuple(self._answer_gates)


_DEFAULT: Registry | None = None
_DEFAULT_LOCK = threading.Lock()


def default_registry() -> Registry:
    """The runtime's registry, with the built-in tools installed once."""
    global _DEFAULT
    with _DEFAULT_LOCK:
        if _DEFAULT is None:
            from core.clean_loop.tools import install_builtin_tools

            registry = Registry()
            install_builtin_tools(registry)
            _DEFAULT = registry
        return _DEFAULT


__all__ = [
    "SHOWN_CHARS",
    "AnswerGate",
    "PreStep",
    "Registry",
    "ToolContext",
    "ToolHandler",
    "ToolOutcome",
    "ToolSpec",
    "default_registry",
]
