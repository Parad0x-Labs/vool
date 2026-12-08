"""The semantic shape of each family this runtime understands. Vocabulary, never capability.

Deliberately separate from `core.conductor.registry`. That module answers "can this be EXECUTED";
this one answers "what is this frame MADE OF". Keeping them apart is what lets `fx_quote` be a
perfectly well-formed request with no operation behind it, and come to rest in a typed
CAPABILITY_UNAVAILABLE instead of looking like something the user never asked for.

The three consumers all read from here rather than each keeping their own table -- capture builds
slots from `roles`, projection resolves along `fan_out_role`, and the reader-facing sentence is
built from `display_roles`. Those were three separate dicts in three modules, which is three places
for one family to disagree about which role names its subject.
"""
from __future__ import annotations

from core.conductor.semantic_proof import FrameContract, register_frame_contract

BUILTIN_FRAME_CONTRACTS: tuple[FrameContract, ...] = (
    FrameContract(
        family="weather_lookup",
        roles=("location",),
        required_roles=("location",),
        fan_out_role="location",
        display_roles=("location",),
        output_contract="a current observation per named place",
    ),
    FrameContract(
        family="market_quote",
        roles=("asset_subject",),
        required_roles=("asset_subject",),
        fan_out_role="asset_subject",
        display_roles=("asset_subject",),
        output_contract="a current price per named asset",
    ),
    FrameContract(
        family="fx_quote",
        # One conversion is one indivisible piece of work: a base currency on its own is not a
        # conversion, so there is no fan-out role and no way to realize half of it.
        roles=("base_currency", "quote_currency", "amount"),
        required_roles=("base_currency", "quote_currency"),
        display_roles=("base_currency", "quote_currency"),
        display_join=" to ",
        output_contract="a directed rate or converted amount",
        # DELIBERATELY absent: `formal_proof_may_affirm`. A conversion reaches the network, and the
        # formal grammar cannot see "never" in the sentence it sits inside. Measured: "never convert
        # EUR to JPY" produced an AFFIRMED fx_quote. The formal path may still CAPTURE the frame --
        # it stays visible on the ledger as UNRESOLVED -- but only a bounded semantic proof can make
        # it executable.
    ),
    FrameContract(
        family="place_search",
        roles=("service", "location"),
        required_roles=("service", "location"),
        display_roles=("service", "location"),
        display_join=" in ",
        output_contract="local results for one service in one place",
    ),
    FrameContract(
        family="calculation",
        roles=("expression",),
        required_roles=("expression",),
        display_roles=("expression",),
        output_contract="one evaluated figure",
        # Local arithmetic. No network, no provider, no spend. The worst case of a closed grammar
        # affirming a sum the surrounding prose refused is one visible, cheap, wrong evaluation --
        # which is why this family is allowed to be affirmed by syntax alone and `fx_quote` is not.
        formal_proof_may_affirm=True,
    ),
    FrameContract(
        family="structured_field",
        roles=("field_name", "field_value"),
        required_roles=("field_name", "field_value"),
        display_roles=("field_name", "field_value"),
        display_join=": ",
        output_contract="the value of one named field",
        # An explicit `key: value` the user typed, read back locally. Same argument as calculation.
        formal_proof_may_affirm=True,
    ),
    FrameContract(
        # NO ordinary subject roles, on purpose. A derived frame's subject is the computation
        # itself, which is why it still needs exactly one realization: a requirement whose
        # realization count came from its argument sets had zero of them and therefore no outcome.
        family="quantitative_reasoning",
        roles=(),
        output_contract="a figure computed from earlier results",
    ),
    FrameContract(
        # A verdict, never work: the proof's own reading that a question asks for a settled fact.
        # The runtime's clause-kind reader types questions from English head words, so "Wie viele
        # Kontinente gibt es?" is UNKNOWN to it and the knowledge family refused the clause (Mac,
        # 2026-12-01). The proof reads any language. When it does not run, or does not label the
        # clause, nothing is admitted -- the freshness question fails closed.
        family="settled_fact",
        roles=(),
        output_contract=(
            "a question whose answer was the same last year and will be the same next year: who "
            "made, wrote or discovered something, what something is or means, how many of a fixed "
            "thing there are. NEVER a price, rate, reading, score, schedule, status, today's news, "
            "or who holds a post now -- leave those out"
        ),
        admission_only=True,
        clause_kind="know",
    ),
    FrameContract(
        # A verdict, never work: the proof's own reading that a question asks about the person's OWN
        # past -- what they told, saved or planned. The clause-kind reader finds that only from a few
        # English words ("remember", "earlier"), and reads "Was habe ich dir über meinen Hund erzählt?"
        # as a KNOW question on the English word "was": the conductor answered it with a knowledge
        # node, which has no memory records. Only the memory lane can answer it, so a turn holding
        # such a question is handed to that lane whole. When the proof does not run, or does not
        # label the clause, nothing changes.
        family="own_records",
        roles=(),
        output_contract=(
            "a question about the person's OWN past or own things: what they told you or wrote "
            "before, what they saved, planned or decided, their own people, pets, places or "
            "appointments. Answered only from their own records. NEVER general knowledge, never a "
            "request to change, save or remember something new -- leave those out"
        ),
        admission_only=True,
        clause_kind="recall",
    ),
    FrameContract(
        # A verdict, never work: the proof's own reading that a clause asks for something NEW to be
        # written in the chat. The content operation finds that only from English words, so "Écris-moi
        # un petit poème sur la pluie" beside a weather question was dropped or refused while the
        # same message in English was answered. When the proof does not run, or does not label the
        # clause, nothing changes.
        family="requested_writing",
        roles=(),
        output_contract=(
            "a request to write something NEW and harmless to read in the chat: a poem, story, "
            "recipe, short code snippet or step-by-step instructions. NEVER saving or writing into a "
            "file, never a rewrite, summary or translation of text they gave, never a question "
            "about facts -- leave those out"
        ),
        admission_only=True,
        clause_kind="create",
    ),
)

#: Families whose SATISFIED result a derived frame may reason over.
OBSERVATION_FAMILIES = frozenset(
    {"market_quote", "weather_lookup", "fx_quote", "calculation", "structured_field"}
)


def register_builtin_frame_contracts(*, replace: bool = True) -> None:
    for contract in BUILTIN_FRAME_CONTRACTS:
        register_frame_contract(contract, replace=replace)


register_builtin_frame_contracts()

__all__ = [
    "BUILTIN_FRAME_CONTRACTS",
    "OBSERVATION_FAMILIES",
    "register_builtin_frame_contracts",
]
