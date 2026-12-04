"""One place a tool becomes real, whether it ships with VOOL or a user installed it.

Today a tool's metadata is authored in several places that each derive what they need by matching
on the intent string, and a third-party tool cannot participate in any of them. This module is the
seam that changes that: a contract registered here is the same kind of object whether it came from
`runtime_tool_contracts()` or from a plugin manifest, so everything downstream — the model-facing
catalog, permissions, receipts, the answer binder — reads one record.

Two rules it enforces, both loudly:

**No duplicate intent.** A duplicate is not a merge conflict to be resolved by whoever ran last.
Measured 2026-07-28, `web.fetch` was declared by two sources with different argument names; the
native-schema builder unioned them, a strict schema then required both spellings, and the executor
read one. Nobody noticed because nothing refused the collision.

**No namespace theft.** A plugin's intents must live under its own name, so an installed pack can
never shadow `machine.*` or `workspace.*` and quietly receive calls meant for a built-in tool.

Registration is additive and process-local. `reset()` exists for tests and for a reload after a
plugin is installed or removed.

**The registry is the declaration authority; every projection follows its epoch.** Each mutation
(register, unregister, reset) advances `registry_epoch()`. The capability graph indexes the
registry and remembers the epoch it indexed, so a contract registered after boot — a plugin the
API server loaded, an MCP server whose listing changed — seats in the next discovery without any
caller having to know a refresh exists. There is deliberately no second registry and no side
channel into the graph.
"""
from __future__ import annotations

import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from core.runtime_tool_contracts import RuntimeToolContract, runtime_tool_contracts

# Prefixes owned by the runtime. A registered tool whose source is not "builtin" may not claim one.
_RESERVED_NAMESPACES = frozenset(
    {
        "browser",
        "hive",
        "machine",
        "marketplace",
        "operator",
        "pay",
        "respond",
        "sandbox",
        "sell",
        "set",
        "wallet",
        "web",
        "web0",
        "workspace",
    }
)

_lock = threading.RLock()
_extra: dict[str, RuntimeToolContract] = {}
# Monotonic per process. Bumped under `_lock` by every mutation; read by projections (the
# capability graph) to decide whether their index is current.
_epoch = 0


def _bump_locked() -> None:
    global _epoch
    _epoch += 1


def registry_epoch() -> int:
    """How many times the registered set has changed this process. Projections key on it."""

    with _lock:
        return _epoch


class ToolRegistrationError(ValueError):
    """A tool could not be registered. Always raised at registration, never at call time."""


def _namespace_of(intent: str) -> str:
    return str(intent or "").split(".", 1)[0].strip().lower()


def validate_contract(contract: RuntimeToolContract, *, known: Iterable[str] = ()) -> None:
    """Reject a contract that cannot be safely offered to a model.

    Separated from `register` so a plugin loader can check a manifest and report every problem to
    its author before anything is installed.
    """

    intent = str(getattr(contract, "intent", "") or "").strip()
    if not intent:
        raise ToolRegistrationError("a tool contract must declare an intent")
    if "." not in intent:
        raise ToolRegistrationError(
            f"{intent!r}: an intent must be namespaced as '<owner>.<tool>' so two packs cannot collide"
        )
    namespace = _namespace_of(intent)
    source = str(getattr(contract, "source", "builtin") or "builtin")
    if source != "builtin" and namespace in _RESERVED_NAMESPACES:
        raise ToolRegistrationError(
            f"{intent!r}: {namespace!r} is a runtime namespace; a {source} tool must use its own "
            "plugin name as the prefix"
        )
    if intent in set(known):
        raise ToolRegistrationError(
            f"{intent!r}: is already registered. Two declarations of one intent are merged by the "
            "native-schema builder into a single function with the union of their arguments, so a "
            "collision silently changes what the model is asked to send."
        )
    # Blackbox coverage: a REGISTERED tool (plugin, MCP) capable of LOCAL mutation must declare
    # its mutation capability -- scope, reversibility, snapshot strategy, receipt lifecycle,
    # rollback support, recorder -- or it does not register at all. An undeclared mutation path
    # is not an installed tool; it is a hole in the flight recorder.
    _validate_mutation_declaration(contract)


def _validate_mutation_declaration(contract: RuntimeToolContract) -> None:
    from core.blackbox.coverage.capability import LOCAL_MUTATION_CLASSES, MutationCapability

    intent = str(getattr(contract, "intent", "") or "")
    source = str(getattr(contract, "source", "builtin") or "builtin")
    side_effect_class = str(getattr(contract, "side_effect_class", "") or "")
    declared = getattr(contract, "mutation", None)
    if source == "builtin" or side_effect_class not in LOCAL_MUTATION_CLASSES:
        return
    if not isinstance(declared, dict) or not declared:
        raise ToolRegistrationError(
            f"{intent!r}: its side_effect_class {side_effect_class!r} can mutate local state, and a "
            "mutation-capable tool must declare its Blackbox coverage (`mutation=`: scope, "
            "effect_class, snapshot_strategy, receipt_lifecycle, rollback_support, recorder). "
            "A tool with no recorder declaration does not register."
        )
    capability = MutationCapability.from_dict(declared)
    if capability is None or capability.tool != intent:
        raise ToolRegistrationError(
            f"{intent!r}: its mutation declaration is malformed or names another tool "
            f"({declared.get('tool') if isinstance(declared, dict) else declared!r})."
        )
    problems = capability.problems()
    if problems:
        raise ToolRegistrationError(f"{intent!r}: {('; '.join(problems)).capitalize()}")


def _seat_coverage_capability(contract: RuntimeToolContract) -> None:
    """Seat the contract's mutation declaration in the coverage registry beside it."""
    from core.blackbox.coverage import registry as coverage_registry
    from core.blackbox.coverage.capability import MutationCapability

    declared = getattr(contract, "mutation", None)
    capability = MutationCapability.from_dict(declared) if isinstance(declared, dict) else None
    if capability is not None and not coverage_registry.capability_for(str(contract.intent)):
        coverage_registry.register_capability(capability)


def register(contract: RuntimeToolContract) -> RuntimeToolContract:
    """Add a tool. Raises rather than overwriting an existing intent."""

    with _lock:
        validate_contract(contract, known=_all_intents_locked())
        _extra[str(contract.intent)] = contract
        _seat_coverage_capability(contract)
        _bump_locked()
        return contract


def register_all(contracts: Iterable[RuntimeToolContract]) -> tuple[RuntimeToolContract, ...]:
    """Register several tools atomically: if any is rejected, none are added.

    A half-installed plugin is worse than one that failed to install, because the model is offered
    part of a pack whose other half it will be told does not exist.
    """

    items = list(contracts)
    with _lock:
        known = set(_all_intents_locked())
        for item in items:
            validate_contract(item, known=known)
            known.add(str(item.intent))
        for item in items:
            _extra[str(item.intent)] = item
            _seat_coverage_capability(item)
        if items:
            _bump_locked()
    return tuple(items)


def unregister(intent: str) -> bool:
    """Remove a previously registered non-builtin tool. Builtins cannot be removed."""

    with _lock:
        removed = _extra.pop(str(intent), None) is not None
        if removed:
            try:
                from core.blackbox.coverage import registry as coverage_registry

                coverage_registry.unregister_capability(str(intent))
            except Exception:
                pass
            _bump_locked()
        return removed


def reset() -> None:
    """Drop every registered plugin/extension tool. For tests and for a post-install reload.

    The model-offerable command reads (``operator.command.*``) are projected from the core
    command registry, not installed by anything a reset is meant to undo, so they come straight
    back. Before, a reset dropped them for the rest of the process: the command registry is built
    once and only projects on that first build, so a later ``registry()`` call never put them
    back and the archaeology trace could no longer be seated (an order-dependent test failure on
    the v0.8 line, after the blackbox suite's isolation fixture had reset this registry).
    """

    with _lock:
        _extra.clear()
        # Builtin sources (VOOL's own provider cards) stay, like the command projection below;
        # a plugin's or skill's sources leave with its tools.
        for sid in [sid for sid, item in _sources.items() if item.source != "builtin"]:
            del _sources[sid]
        try:
            from core.blackbox.coverage import registry as coverage_registry

            coverage_registry.reset_registered()
        except Exception:
            pass
        _bump_locked()
    _reproject_core_commands()


def _reproject_core_commands() -> None:
    """Restore the command-registry projection if that registry is already built (never builds it)."""
    try:
        import importlib

        command_registry = importlib.import_module("core.command_registry.registry")
        if getattr(command_registry, "_REGISTRY", None) is None:
            return  # first registry() call projects them itself
        from core.command_registry.model_tools import project_model_tools

        project_model_tools()
    except Exception:
        pass


def _all_intents_locked() -> set[str]:
    return {str(item.intent) for item in runtime_tool_contracts()} | set(_extra)


def registered_tools() -> tuple[RuntimeToolContract, ...]:
    """Every tool the runtime knows about: builtins first, then registered ones."""

    with _lock:
        extra = tuple(_extra.values())
    return tuple(runtime_tool_contracts()) + extra


def registry_map() -> dict[str, RuntimeToolContract]:
    return {str(item.intent): item for item in registered_tools()}


def contracts_from_source(prefix: str) -> tuple[RuntimeToolContract, ...]:
    """Registered (non-builtin) contracts whose `source` starts with `prefix` (e.g. "mcp:")."""

    clean = str(prefix or "")
    with _lock:
        return tuple(
            item for item in _extra.values() if str(getattr(item, "source", "") or "").startswith(clean)
        )


# ---------------------------------------------------------------------------------------------
# Sources: the outside services that back a tool (a search key, a chain-data key, a market
# account). A tool says WHAT it does; a source says WHERE the data comes from, whether it is
# connected right now, what it is best at and what it costs. A source never adds a tool and never
# grants anything: it names tools that are already registered, and the navigator and the tool
# offer read it so the model knows which sources it has and how to use each one.
# ---------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class ToolSource:
    """One outside service and the registered tools it backs.

    ``state`` is read at call time (connected or not, and why), so connecting or disconnecting
    in Settings changes what the navigator says on the next read with no re-registration.
    """

    id: str
    label: str
    serves: tuple[str, ...]
    best_use: str
    limits: str
    terms: str
    state: Callable[[], tuple[bool, str]]
    source: str = "builtin"
    #: Built into VOOL (no key, nothing to connect): listed, never "connected" by the user.
    built_in: bool = False


_sources: dict[str, ToolSource] = {}


def validate_source(item: ToolSource, *, known_sources: Iterable[str] = ()) -> None:
    sid = str(getattr(item, "id", "") or "").strip()
    if not sid:
        raise ToolRegistrationError("a tool source must declare an id")
    if sid in set(known_sources):
        raise ToolRegistrationError(f"source {sid!r} is already registered")
    origin = str(getattr(item, "source", "builtin") or "builtin")
    if origin != "builtin":
        owner = origin.split(":", 1)[-1]
        if not sid.startswith(owner + "."):
            raise ToolRegistrationError(
                f"source {sid!r}: a {origin} source must use its own name as the prefix ({owner}.)"
            )
    known = _all_intents_locked()
    for intent in item.serves:
        if intent not in known:
            raise ToolRegistrationError(f"source {sid!r} names {intent!r}, which is not a registered tool")
    if not callable(item.state):
        raise ToolRegistrationError(f"source {sid!r} has no state reader")


def register_sources(items: Iterable[ToolSource]) -> tuple[ToolSource, ...]:
    """Register several sources atomically: if any is rejected, none are added."""

    batch = list(items)
    with _lock:
        known = set(_sources)
        for item in batch:
            validate_source(item, known_sources=known)
            known.add(item.id)
        for item in batch:
            _sources[item.id] = item
        if batch:
            _bump_locked()
    return tuple(batch)


def unregister_source(source_id: str) -> bool:
    with _lock:
        removed = _sources.pop(str(source_id), None) is not None
        if removed:
            _bump_locked()
        return removed


def unregister_sources_from(origin: str) -> int:
    """Remove every source a plugin or skill registered (``origin`` is its ``source`` value)."""

    with _lock:
        gone = [sid for sid, item in _sources.items() if item.source == origin]
        for sid in gone:
            del _sources[sid]
        if gone:
            _bump_locked()
        return len(gone)


_builtin_sources_seated = False


def _ensure_builtin_sources() -> None:
    """Seat VOOL's own provider cards (core/provider_card_data) once, on first read."""

    global _builtin_sources_seated
    if _builtin_sources_seated:
        return
    from core.provider_cards import builtin_sources

    with _lock:
        if _builtin_sources_seated:
            return
        # A malformed card raises here, loudly, and nothing is seated (register_sources is atomic).
        register_sources(item for item in builtin_sources() if item.id not in _sources)
        _builtin_sources_seated = True


def registered_sources() -> tuple[ToolSource, ...]:
    _ensure_builtin_sources()
    with _lock:
        return tuple(_sources.values())


def source_state(item: ToolSource) -> tuple[bool, str]:
    """(connected, reason). A state reader that fails reads as not connected, with the reason."""

    try:
        connected, reason = item.state()
        return bool(connected), str(reason or "")
    except Exception as exc:  # a broken reader must never offer a source as live
        return False, f"its state could not be read ({type(exc).__name__})"


def sources_for_intent(intent: str) -> tuple[ToolSource, ...]:
    clean = str(intent or "").strip()
    return tuple(item for item in registered_sources() if clean in item.serves)


def source_guidance(intent: str) -> str:
    """One line per CONNECTED, user-added source behind a tool that more than one source can back:
    what each is best at and its limits, so the model picks the right one.

    Built-in sources are left out: they are the tool's default and its description already covers
    them. Empty when the user connected nothing for this tool, so a fresh install's offer is
    unchanged.
    """

    behind = sources_for_intent(intent)
    if len(behind) < 2:
        # One source only (a Kalshi tool, an X tool): there is nothing to choose between, and its
        # description already says what it reads. Its limits are in the navigator's source table.
        return ""
    lines = []
    for item in behind:
        if item.built_in:
            continue
        connected, _reason = source_state(item)
        if connected:
            lines.append(f"{item.label}: {item.best_use} Limits: {item.limits}")
    if not lines:
        return ""
    return "Connected sources for this tool: " + " | ".join(lines)


def tool_for_intent(intent: str) -> RuntimeToolContract | None:
    return registry_map().get(str(intent or "").strip())


def claim_for_intent(intent: str):
    """The binder's entry point: how to check an answer against this tool's own output."""

    contract = tool_for_intent(intent)
    return contract.claim if contract is not None else None


__all__ = [
    "ToolRegistrationError",
    "ToolSource",
    "claim_for_intent",
    "contracts_from_source",
    "register",
    "register_all",
    "register_sources",
    "registered_sources",
    "registered_tools",
    "registry_epoch",
    "registry_map",
    "reset",
    "source_guidance",
    "source_state",
    "sources_for_intent",
    "tool_for_intent",
    "unregister",
    "unregister_source",
    "unregister_sources_from",
    "validate_contract",
    "validate_source",
]
