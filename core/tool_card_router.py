"""Words -> tools, read from the tools' own cards instead of per-tool regex.

Every registered tool that carries a card (`core.tool_cards`) is indexed here: builtins from
``core/tool_card_data/``, plugins and MCP tools from their manifests. A turn's words are scored
against each card's ``examples``; a ``not_for`` ask that fits better than any example vetoes the
card. The result is a ranked list of intents the turn may need.

Two seams read it, the same two the owner live-source recognizer already feeds:

- `core.execution_requirements` releases the plain chat lane when a card match is strong, so a turn
  that needs a tool is not answered tool-less from the model's weights;
- `core.capability_graph.model_visible_specs` seats the matched intents (inside the existing seat
  cap), so the model sees the tool. The model still decides whether to call it.

Neither seam changes who may do what. A matched write tool is only offered; its approval gate,
the wallet, caps and receipts are untouched, and an owner-only tool is matched only on the owner's
own local turn: a turn that is not owner-local gets no card seats at all (the caller passes that
fact in, read from `core.request_trust`).

Scoring is local, deterministic and model-free: stemmed content words weighted by how rare they are
across all cards (so "find" or "show", which every card has, counts for little and "disk" or
"reminder" for a lot), plus character trigrams for typos and word forms the stemmer misses. The
index follows `core.tool_registry.registry_epoch()`, so a plugin installed while VOOL runs is
routable on its next turn with no restart and no router edit.

On by default since the 2026-10-30 tool-use kit A/B (quarter 0, qwen3:8b: the right tool ran on 8/18
needs-a-tool asks with cards against 3/18 without; no-tool asks 0/6 both). The policy flag
``tools.card_routing`` (or VOOL_TOOL_CARD_ROUTING=0) turns it off; `match_cards` itself
is pure and always available to tests and the measuring harness.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import tempfile
import threading
import unicodedata
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

#: A card whose best example scores at least this is SEATED (offered to the model).
SEAT_SCORE = 0.42
#: A card whose best example scores at least this also RELEASES a tool-less chat lane, when the
#: score could use meaning (the local embedder was up).
RELEASE_SCORE = 0.50
#: Word overlap alone releases only a near-verbatim fit: measured on the tool-use dev asks
#: (2026-10-29, 39 seed cards), words alone at 0.42 fired on 4 of 12 no-tool asks ("what is 17
#: times 23" met "my time zone"), so below this it only seats beside a lane another arm released.
WORDS_ONLY_RELEASE_SCORE = 0.75
#: At most this many card intents are seated from one turn.
MAX_CARD_SEATS = 4
#: A runner-up within this fraction of the top score is seated too (the ask fits both).
_NEAR_TOP = 0.85
_STEM_WEIGHT = 0.7
_TRIGRAM_WEIGHT = 0.3

POLICY_FLAG = "tools.card_routing"
#: The plain answer with no tool (the first seat of every offer, core.capability_graph._ALWAYS_VISIBLE_ORDER).
ANSWER_WITHOUT_A_TOOL = "respond.direct"


@dataclass(frozen=True)
class CardMatch:
    intent: str
    score: float
    example: str
    family: str
    # Whether meaning (the local embedder) took part in the score, or word overlap alone.
    by_meaning: bool = False


@dataclass(frozen=True)
class _Ask:
    text: str
    stems: frozenset[str]
    grams: frozenset[str]


@dataclass(frozen=True)
class _Entry:
    intent: str
    family: str
    examples: tuple[_Ask, ...]
    not_for: tuple[_Ask, ...]
    surfaces: tuple[str, ...]


@dataclass(frozen=True)
class _Index:
    key: tuple[int, int]
    entries: tuple[_Entry, ...]
    idf: dict[str, float]
    vocab: frozenset[str]


def _fold(text: str) -> str:
    """Lowercase, accents off (descargas/descárgas, išsaugok/issaugok meet), apostrophes joined."""

    decomposed = unicodedata.normalize("NFKD", str(text or "").lower())
    plain = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"['’]", "", plain)


# Function words of the other app languages. The shared stemmer (core.plugin_skills) knows only
# English ones, so "welche ... sind" counted as two content words: "Welche Dateien sind auf dem
# Desktop" shared welch/dateien/sind with find_largest's "welche Dateien sind am größten" and
# matched it at 0.62, while the listing card it meant shared nothing. A question word, an article
# or a pronoun says nothing about which tool an ask needs. Accents are already folded off here.
_OTHER_LANGUAGE_FUNCTION_WORDS = frozenset(
    {
        # de
        "welche", "welcher", "welches", "welchen", "was", "wo", "wie", "sind", "ist", "bin", "habe",
        "hast", "hat", "haben", "ich", "du", "mir", "mich", "mein", "meine", "meinem", "meinen",
        "meiner", "dein", "deine", "die", "der", "das", "dem", "den", "des", "ein", "eine", "einem",
        "einen", "einer", "auf", "im", "am", "zu", "zum", "zur", "mit", "von", "vom", "und", "oder",
        "es", "gibt", "bitte", "mal", "da", "dort",
        # es / pt
        "que", "cual", "cuales", "donde", "hay", "mis", "el", "la", "los", "las", "una", "en", "del",
        "al", "me", "tengo", "son", "esta", "estan", "por", "para", "con", "quais", "qual",
        "tenho", "meu", "minha", "meus", "minhas", "os", "um", "uma", "no", "na", "nos", "nas", "em",
        "do", "ou",
        # fr
        "quel", "quels", "quelle", "quelles", "qu", "est", "sont", "ai", "mon", "ma", "mes", "le",
        "les", "une", "sur", "dans", "et", "il", "moi", "je", "ya",
        # pl / lt / tr / vi
        "jakie", "jaki", "co", "mam", "moj", "moim", "moje", "jest", "sa", "kokie", "koks", "kas",
        "yra", "mano", "ant", "ir", "hangi", "ne", "var", "benim", "bende", "ve", "mi", "bir",
        "nhung", "gi", "cua", "toi", "trong", "tren", "nao",
    }
)


def _stems(text: str) -> list[str]:
    from core.plugin_skills import _content_stems
    from core.safe_folder_names import canonical_folder_words

    # The three safe folders in any app language become one word ("Schreibtisch", "pulpicie",
    # "桌面" -> "desktop"), from the same table the tools resolve the folder by, so a listing ask
    # in German meets the listing card's "desktop" examples instead of nothing.
    folded = _fold(canonical_folder_words(text))
    words = " ".join(w for w in re.split(r"[^a-z0-9]+", folded) if w and w not in _OTHER_LANGUAGE_FUNCTION_WORDS)
    return _content_stems(words)


def _grams(stems: list[str]) -> frozenset[str]:
    out: set[str] = set()
    for word in stems:
        padded = f" {word} "
        out.update(padded[i : i + 3] for i in range(len(padded) - 2))
    return frozenset(out)


def _ask(text: str) -> _Ask:
    stems = _stems(text)
    return _Ask(text=text, stems=frozenset(stems), grams=_grams(stems))


def _family_of(intent: str) -> str:
    return str(intent or "").split(".", 1)[0].strip().lower()


_lock = threading.Lock()
_cached: _Index | None = None


def _build_index(contracts: Any) -> tuple[_Entry, ...]:
    from core.tool_cards import card_for

    entries: list[_Entry] = []
    for contract in contracts:
        card = card_for(contract)
        if card is None:
            continue
        intent = str(getattr(contract, "intent", "") or "")
        entries.append(
            _Entry(
                intent=intent,
                family=_family_of(intent),
                examples=tuple(_ask(e) for e in card.examples),
                not_for=tuple(_ask(n) for n in card.not_for),
                surfaces=tuple(card.surfaces),
            )
        )
    return tuple(entries)


def _idf(entries: tuple[_Entry, ...]) -> dict[str, float]:
    """Document frequency per CARD (not per example), so a word every card uses weighs little."""

    df: Counter[str] = Counter()
    for entry in entries:
        df.update({stem for ask in entry.examples for stem in ask.stems})
    total = max(1, len(entries))
    return {stem: math.log(1.0 + total / count) for stem, count in df.items()}


def _index(contracts: Any = None) -> _Index:
    """The current index. Rebuilt when the registry or the builtin card files change."""

    global _cached
    from core import tool_cards
    from core.tool_registry import registered_tools, registry_epoch

    if contracts is not None:
        entries = _build_index(contracts)
        idf = _idf(entries)
        return _Index(key=(-1, -1), entries=entries, idf=idf, vocab=frozenset(idf))
    key = (registry_epoch(), id(tool_cards._builtin))
    with _lock:
        if _cached is not None and _cached.key == key:
            return _cached
    entries = _build_index(registered_tools())
    idf = _idf(entries)
    built = _Index(key=(registry_epoch(), id(tool_cards._builtin)), entries=entries, idf=idf, vocab=frozenset(idf))
    with _lock:
        _cached = built
    return built


def reset() -> None:
    global _cached
    with _lock:
        _cached = None


def _score(query: _Ask, ask: _Ask, idf: dict[str, float], vocab: frozenset[str]) -> float:
    if not ask.stems or not query.stems:
        return 0.0
    shared = query.stems & ask.stems
    # One shared word is coincidence ("write" in a haiku request and in "what did I write down"),
    # unless the example or the ask is itself a single word's worth of meaning.
    if not shared or (len(shared) < 2 and min(len(ask.stems), len(query.stems)) > 1):
        return 0.0
    # Query words no card knows (a file name, a person's name, a place) neither help nor hurt:
    # they are the ask's subject, not a sign of which tool it needs.
    known_query = query.stems & vocab
    weight = lambda stems: sum(idf.get(s, 0.0) for s in stems)  # noqa: E731
    denominator = weight(ask.stems) + weight(known_query)
    stem_part = (2.0 * weight(shared) / denominator) if denominator else 0.0
    gram_union = len(query.grams) + len(ask.grams)
    gram_part = (2.0 * len(query.grams & ask.grams) / gram_union) if gram_union else 0.0
    return _STEM_WEIGHT * stem_part + _TRIGRAM_WEIGHT * gram_part


# -- meaning, when a real local embedder is up ---------------------------------------------------
#
# Word overlap only finds asks phrased like an example. When the local embedding model VOOL already
# provisions for memory (core.embedding_service, nomic-embed-text through Ollama) answers, each ask
# is also compared by meaning. A cosine is mapped onto the word score's 0..1 scale so one set of
# thresholds serves both. The example vectors build once per index in the background: until they
# are ready, and whenever the embedder is down (the hash fallback is not a meaning space), matching
# is word overlap alone.
#
# The band releases (RELEASE_SCORE 0.50) at cosine ~0.725: the band the 2026-10-30 frozen-kit A/B
# measured. `python -m tools.tool_card_calibrate` on the tool-use dev asks (nomic-embed-text,
# 39 cards; asks that would be released by meaning, per kind):
#
#     cosine   needs_tool   no_tool   missing_connection
#     0.75     15/26        2/12      2/2
#     0.70     18/26        4/12      2/2
#     0.65     21/26        7/12      2/2
#
# 0.70 would find more needs-a-tool asks but doubles the no-tool asks handed tools on the dev set;
# loosen only when the frozen kit shows the gain without that cost.
SEM_ZERO = 0.55
SEM_ONE = 0.90

_vectors_lock = threading.Lock()
_vectors: dict[str, Any] = {"key": None, "backend": "", "by_text": {}, "building": False}


def _semantic_backend() -> str:
    try:
        from core.embedding_service import NEURAL_BACKEND_PREFIX, embedding_backend

        backend = embedding_backend()
        return backend if backend.startswith(NEURAL_BACKEND_PREFIX) else ""
    except Exception:
        return ""


def _embed_ask(text: str) -> tuple[list[float], str]:
    from core.embedding_service import embed_stamped, embedding_query

    # Asks are compared with asks, so both sides take the query role.
    with embedding_query():
        return embed_stamped(text)


#: Example texts sent to the embedder per request while the vectors build.
_BUILD_BATCH = 64


def _embed_asks(texts: list[str]) -> tuple[list[list[float]], str] | None:
    from core.embedding_service import embed_texts_neural

    # Same query role and same vector space as `_embed_ask`, several asks per request.
    return embed_texts_neural(texts, query=True)


def _vector_cache_path(backend: str, texts: list[str]) -> tuple[Path, str] | None:
    if str(os.environ.get("VOOL_TOOL_CARD_VECTOR_CACHE") or "").strip().lower() in {"0", "false", "no", "off"}:
        return None
    try:
        from core.runtime_paths import data_path

        hasher = hashlib.sha256()
        hasher.update(backend.encode("utf-8"))
        hasher.update(b"\0")
        for text in texts:
            hasher.update(text.encode("utf-8"))
            hasher.update(b"\0")
        digest = hasher.hexdigest()
        return data_path("cache", "tool_card_vectors", f"{digest}.json"), digest
    except Exception:
        return None


def _load_cached_vectors(backend: str, texts: list[str]) -> dict[str, list[float]] | None:
    located = _vector_cache_path(backend, texts)
    if located is None:
        return None
    path, digest = located
    try:
        if not path.is_file():
            return None
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if (
        not isinstance(payload, dict)
        or payload.get("schema") != "vool.tool_card_vectors.v1"
        or payload.get("backend") != backend
        or payload.get("digest") != digest
    ):
        return None
    raw = payload.get("vectors")
    if not isinstance(raw, dict) or len(raw) != len(texts):
        return None
    by_text: dict[str, list[float]] = {}
    for text in texts:
        vec = raw.get(text)
        if not isinstance(vec, list) or not vec or not all(isinstance(v, (int, float)) for v in vec):
            return None
        by_text[text] = [float(v) for v in vec]
    return by_text


def _save_cached_vectors(backend: str, texts: list[str], by_text: dict[str, list[float]]) -> None:
    located = _vector_cache_path(backend, texts)
    if located is None:
        return
    path, digest = located
    tmp_path: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        body = json.dumps(
            {
                "schema": "vool.tool_card_vectors.v1",
                "backend": backend,
                "digest": digest,
                "vectors": by_text,
            },
            separators=(",", ":"),
            ensure_ascii=False,
        )
        fd, tmp_name = tempfile.mkstemp(prefix=".vec-", suffix=".tmp", dir=str(path.parent))
        tmp_path = Path(tmp_name)
        try:
            os.write(fd, body.encode("utf-8"))
        finally:
            os.close(fd)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path is not None:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)


_FOREGROUND_LOCK = threading.Condition()
_FOREGROUND_ACTIVE = 0


@contextlib.contextmanager
def foreground_turn_scope():
    """Mark a foreground user turn in flight so background vector builds yield Ollama to it."""
    global _FOREGROUND_ACTIVE
    with _FOREGROUND_LOCK:
        _FOREGROUND_ACTIVE += 1
    try:
        yield
    finally:
        with _FOREGROUND_LOCK:
            _FOREGROUND_ACTIVE = max(0, _FOREGROUND_ACTIVE - 1)
            if _FOREGROUND_ACTIVE == 0:
                _FOREGROUND_LOCK.notify_all()


def _wait_for_foreground_idle(timeout_s: float = 120.0) -> None:
    with _FOREGROUND_LOCK:
        if _FOREGROUND_ACTIVE > 0:
            _FOREGROUND_LOCK.wait_for(lambda: _FOREGROUND_ACTIVE == 0, timeout=timeout_s)


def _build_vectors(index: _Index, backend: str, *, yield_to_foreground: bool = False) -> None:
    # Many examples per request, not one: on the Mac (0.8 install, 2026-11-21) the one-at-a-time
    # build sent ~2,600 embedding requests at every launch, each sealed and receipted as its own
    # provider call, for 95 s; the first chat after that launch waited the same 95 s.
    texts = sorted({a.text for e in index.entries for a in (*e.examples, *e.not_for)})
    by_text: dict[str, list[float]] = {}
    try:
        for start in range(0, len(texts), _BUILD_BATCH):
            if yield_to_foreground:
                _wait_for_foreground_idle()
            group = texts[start:start + _BUILD_BATCH]
            embedded = _embed_asks(group)
            if embedded is None or not embedded[1].startswith(backend.split("#", 1)[0]):
                return  # the embedder fell over mid-build: never mix spaces, try again later
            vectors, _stamp = embedded
            if len(vectors) != len(group):
                return
            by_text.update(zip(group, vectors, strict=True))
    finally:
        with _vectors_lock:
            _vectors["building"] = False
    _save_cached_vectors(backend, texts, by_text)
    with _vectors_lock:
        _vectors.update(key=index.key, backend=backend, by_text=by_text)


def _semantic_vectors(index: _Index, *, wait: bool) -> dict[str, list[float]]:
    """The example vectors for this index, or {} while they build or with no real embedder."""

    backend = _semantic_backend()
    if not backend:
        return {}
    with _vectors_lock:
        if _vectors["key"] == index.key and _vectors["backend"] == backend:
            return _vectors["by_text"]
        if _vectors["building"]:
            return {}
        _vectors["building"] = True
    texts = sorted({a.text for e in index.entries for a in (*e.examples, *e.not_for)})
    cached = _load_cached_vectors(backend, texts)
    if cached is not None:
        with _vectors_lock:
            _vectors.update(key=index.key, backend=backend, by_text=cached, building=False)
            return _vectors["by_text"]
    if wait:
        _build_vectors(index, backend)
        with _vectors_lock:
            return _vectors["by_text"] if _vectors["key"] == index.key else {}
    threading.Thread(
        target=_build_vectors,
        args=(index, backend),
        kwargs={"yield_to_foreground": True},
        daemon=True,
        name="tool-card-vectors",
    ).start()
    return {}


def _semantic_band() -> tuple[float, float]:
    """(SEM_ZERO, SEM_ONE), or a measuring run's own band from VOOL_TOOL_CARD_SEMANTIC_BAND="lo,hi"."""

    import os

    raw = str(os.environ.get("VOOL_TOOL_CARD_SEMANTIC_BAND") or "").strip()
    if raw:
        try:
            lo, hi = (float(x) for x in raw.split(",", 1))
            if 0.0 <= lo < hi <= 1.0:
                return lo, hi
        except ValueError:
            pass
    return SEM_ZERO, SEM_ONE


def _sem_scaled(cosine: float) -> float:
    lo, hi = _semantic_band()
    return max(0.0, min(1.0, (cosine - lo) / (hi - lo)))


def semantic_score(cosine: float) -> float:
    """The match score a meaning cosine maps to under the current band (for floors set in cosine)."""
    return _sem_scaled(float(cosine))


def match_cards(
    text: str,
    *,
    surface: str = "",
    contracts: Any = None,
    limit: int = MAX_CARD_SEATS,
    floor: float = SEAT_SCORE,
    semantic: str = "auto",
) -> tuple[CardMatch, ...]:
    """Cards whose examples fit these words, best first. Reads no policy and no trust.

    ``contracts`` (tests, the measuring harness) indexes exactly those contracts instead of the
    live registry. ``surface`` drops cards that narrowed themselves to other surfaces.
    ``semantic``: "auto" adds meaning once the example vectors are ready, "wait" builds them first
    (the measuring harness), "off" is word overlap alone.
    """

    cleaned = " ".join(str(text or "").split())
    if not cleaned:
        return ()
    index = _index(contracts)
    if not index.entries:
        return ()
    query = _ask(cleaned)
    vectors = {} if semantic == "off" else _semantic_vectors(index, wait=semantic == "wait")
    query_vector: list[float] | None = None
    if vectors:
        try:
            query_vector, stamp = _embed_ask(cleaned)
            if not stamp.startswith(_vectors["backend"].split("#", 1)[0]):
                query_vector = None
        except Exception:
            query_vector = None
    if not query.stems and query_vector is None:
        return ()

    def fit(ask: _Ask) -> float:
        value = _score(query, ask, index.idf, index.vocab)
        if query_vector is not None and ask.text in vectors:
            from core.embedding_service import cosine_similarity

            value = max(value, _sem_scaled(cosine_similarity(query_vector, vectors[ask.text])))
        return value

    scored: list[CardMatch] = []
    for entry in index.entries:
        if surface and entry.surfaces and surface not in entry.surfaces:
            continue
        best, best_text = 0.0, ""
        for ask in entry.examples:
            value = fit(ask)
            if value > best:
                best, best_text = value, ask.text
        if best < floor:
            continue
        veto = max((fit(ask) for ask in entry.not_for), default=0.0)
        if veto >= best:
            continue
        scored.append(
            CardMatch(
                intent=entry.intent,
                score=round(best, 4),
                example=best_text,
                family=entry.family,
                by_meaning=query_vector is not None,
            )
        )
    if not scored:
        return ()
    scored.sort(key=lambda m: (-m.score, m.intent))
    # The card of the plain answer is choice 0: it says when a person needs no tool. When it fits the words best, the
    # cards' reading is "no tool", and no other card is matched for them; it is never a match of its own either (a
    # plain answer is seated on every round already). Read as a tool's card, it released the tool lane for a greeting
    # or a thank-you ("thanks!" and "hi, how are you?" are its own examples), the round then demanded a tool call, and
    # qwen3:8b called operator.list_tools: an 86 s tool round on the iMac to say hello back.
    if scored[0].intent == ANSWER_WITHOUT_A_TOOL:
        return ()
    scored = [m for m in scored if m.intent != ANSWER_WITHOUT_A_TOOL]
    if not scored:
        return ()
    top = scored[0].score
    kept = [m for m in scored if m.score >= top * _NEAR_TOP]
    return tuple(kept[: max(1, int(limit))])


def card_routing_enabled() -> bool:
    try:
        from core import policy_engine

        return bool(policy_engine.get(POLICY_FLAG, True))
    except Exception:
        return False


def _usable(intent: str) -> bool:
    """Whether a matched intent may be offered at all: registered, supported, model-visible."""

    from core.tool_registry import tool_for_intent

    contract = tool_for_intent(intent)
    if contract is None or not bool(getattr(contract, "supported", False)):
        return False
    return bool(getattr(contract, "model_visible", True))


def routed_intents(
    text: str,
    *,
    owner_local: bool,
    surface: str = "",
    floor: float = SEAT_SCORE,
) -> tuple[CardMatch, ...]:
    """The card matches this turn may be offered: flag on, owner-local turn, tool available.

    Owner-local only, the same law as the owner live-source recognizer: a remote session (a chat
    app, a shared link) never gains a seat from card words. Whatever a remote lane is offered today
    it keeps; the phone reaches this through the owner-local stamp its pairing grants, if any.
    """

    if not owner_local or not card_routing_enabled():
        return ()
    # A pasted mail or message is material, not the ask: its words ("your cleaning is booked for Tuesday at 14:15")
    # fit cards the person asked nothing of. iMac gate25 on cbcb090a4: "Waar gaat deze mail over?" over a dental
    # clinic's mail was offered the calendar and process tools, and the model proposed a calendar event instead of
    # saying what the mail is about. The person's own words in front of it are what the cards are read against.
    try:
        from core import plugin_ask

        own = plugin_ask.own_words_over_a_paste(text)
        # Over a paste the turn's judge read the person's words with the paste shown as material, in any language; when
        # it picked nothing, they ask nothing of a tool, and no card reading of a few of them seats one. iMac gate29 on
        # 9ea86d1a4: "De quoi parle ce mail ?" over a gym's mail was judged no tool, and the cards seated Contacts
        # by "mail": the model looked the gym up as a contact instead of saying what the mail is about.
        if own is not None and plugin_ask.judged_at_all(text) and not (
                plugin_ask.judged_builtins(text) or plugin_ask.judged_plugins(text)):
            return ()
    except Exception:
        own = None
    # The turn's judge read the whole message against the descriptions of VOOL's own tools (reminders, calendar, notes,
    # the web ...), in any language. A tool it was shown and did not pick is not asked for, and a card's nearness by
    # words or meaning does not overrule that reading for the same tool. iMac on a6a5f29b7 (qwen3:8b, Manual mode):
    # "morning! hope your weekend was a good one" met the agenda card by meaning, released the tool lane, and the
    # round raised an approval card for a calendar read. A tool no choice names keeps its card: the judge never
    # said anything about it.
    try:
        from core import plugin_ask

        not_asked = plugin_ask.judged_not_asked(text)
    except Exception:
        not_asked = frozenset()
    if own is not None:
        text = own
    if not str(text or "").strip():
        return ()
    try:
        matches = match_cards(text, surface=surface, floor=floor)
    except Exception:
        return ()
    out: list[CardMatch] = []
    for match in matches:
        if match.intent in not_asked:
            continue
        if not match.by_meaning and match.score < WORDS_ONLY_RELEASE_SCORE:
            # Word overlap alone is not evidence of an ask: "what are the notes of a C major chord?"
            # shares "notes" with save_note at 0.45 and "any events in Berlin this weekend?" shares
            # "weekend" with show_agenda at 0.67. Without meaning, only a near-verbatim fit seats.
            continue
        try:
            if _usable(match.intent):
                out.append(match)
        except Exception:
            continue
    return tuple(out)


def releases_lane(text: str, *, owner_local: bool, surface: str = "") -> tuple[CardMatch, ...]:
    """The matches strong enough to give a tool-less chat turn its tools.

    Never for a request for instructions: asking how is asking for knowledge
    (core.instructional_request), the rule the owner live-source recognizer already follows. Card
    words alone gave "how do I make a note in the iPhone notes app?" the note list at 0.80 by
    words, and the prose retry then insisted on that tool for a how-to question (measured
    2026-11-12 on a00dc760, the card chain's own head).
    """

    try:
        from core.instructional_request import asks_for_instructions_not_execution

        if asks_for_instructions_not_execution(" ".join(str(text or "").split())):
            return ()
    except Exception:
        pass
    return tuple(
        m
        for m in routed_intents(text, owner_local=owner_local, surface=surface, floor=RELEASE_SCORE)
        if m.by_meaning or m.score >= WORDS_ONLY_RELEASE_SCORE
    )


__all__ = [
    "ANSWER_WITHOUT_A_TOOL",
    "MAX_CARD_SEATS",
    "POLICY_FLAG",
    "RELEASE_SCORE",
    "SEAT_SCORE",
    "CardMatch",
    "card_routing_enabled",
    "match_cards",
    "releases_lane",
    "reset",
    "routed_intents",
    "semantic_score",
]
