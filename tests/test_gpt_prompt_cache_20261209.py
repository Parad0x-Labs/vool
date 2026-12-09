"""GPT models read VOOL's repeated prompt from the provider cache, and the wallet prices what was read.

Measured offline on the served daemon (scripted OpenAI-compatible provider, three tool-loop turns of
seven calls each, bodies captured as sent): the calls of one turn share 94-98% of their bytes, but
OpenAI's GPT-5.6-and-later caching reuses a prefix only where an earlier request WROTE an entry, and
with no marker a request writes once, at the end of its final user message. VOOL re-renders the
round's tool observations into a message in front of the current request, so no request's end was
ever a prefix of the next one: simulated under the documented rules, 0% of the prompt could be read
from the cache, and every call wrote its whole prompt at 1.25x. With breakpoints on the leading
system message and the last user messages before the final one, 64% could be read.

Settlement used to price a reported cache read at the full input rate and an OpenAI cache write at
the plain rate: the first overcharges, the second undercharged GPT-5.6+ (writes cost 1.25x).

NO REAL CALL IS MADE ANYWHERE HERE: ``requests.post`` inside the adapter is a recorder.
"""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest import mock

import pytest

from adapters.base_adapter import ModelRequest
from adapters.openai_compatible_adapter import OpenAICompatibleAdapter
from core.model_pricing import estimate_call_usd, lookup_model_price, settlement_usd
from core.openrouter_catalog import OpenRouterModel, parse_openrouter_catalog
from core.prompt_cache import unmarked_messages

LEAD = "You are VOOL. " + "Stable rules for every call. " * 200
EVIDENCE = "Relevant context and evidence:\nThe project has calc.py and test_calc.py."
QUESTION = "A unit test fails after my change. Diagnose the root cause."
PROMPT = 10_000


def _manifest(provider_name: str, *, base_url: str, model_name: str):
    return SimpleNamespace(
        provider_name=provider_name,
        provider_id=f"{provider_name}:{model_name}",
        model_name=model_name,
        adapter_type="openai_compatible",
        source_type="http",
        metadata={"cost_class": "paid_cloud", "runtime_family": "openai-compatible"},
        runtime_config={"base_url": base_url, "api_path": "/chat/completions", "timeout_seconds": 5.0},
    )


def _direct(model: str):
    return _manifest("openai-byok", base_url="https://api.openai.com/v1", model_name=model)


def _openrouter(model: str):
    return _manifest("openrouter-byok", base_url="https://openrouter.ai/api/v1", model_name=model)


def _round(observations: list[str]) -> list[dict]:
    """A tool round as VOOL lays it out: stable lead, per-turn context, evidence, observations, request."""
    messages = [
        {"role": "system", "content": LEAD},
        {"role": "system", "content": "Context for this turn:\nThe current date and time is 12:05."},
        {"role": "user", "content": EVIDENCE},
    ]
    if observations:
        messages.append({"role": "user", "content": "Real tool observations:\n" + "\n".join(observations)})
    messages.append({"role": "user", "content": QUESTION})
    return messages


def _send(manifest, messages: list[dict], *, usage: dict | None = None):
    body = {
        "choices": [{"message": {"content": "Answer."}, "finish_reason": "stop"}],
        "usage": usage or {"prompt_tokens": 10, "completion_tokens": 1},
    }
    response = mock.Mock(status_code=200, headers={})
    response.raise_for_status.return_value = None
    response.json.return_value = body
    request = ModelRequest(task_kind="chat", prompt=QUESTION, messages=messages)
    with mock.patch("adapters.openai_compatible_adapter.requests.post", return_value=response) as post:
        result = OpenAICompatibleAdapter(manifest).run_text_task(request)
    return post.call_args.kwargs["json"], result


def _marked(message: dict) -> dict | None:
    content = message.get("content")
    if isinstance(content, list) and len(content) == 1:
        return {k: v for k, v in content[0].items() if k not in {"type", "text"}} or None
    return None


def _catalog_row(model_id: str, *, prompt: float, cached: float | None, write: float | None) -> OpenRouterModel:
    return OpenRouterModel(
        model_id=model_id, name=model_id, context_length=400_000,
        prompt_usd_per_token=prompt, completion_usd_per_token=prompt * 5, request_usd=None,
        supported_parameters=("tools",), input_modalities=("text",), output_modalities=("text",),
        fetched_at="2026-12-09T00:00:00Z",
        input_cache_read_usd_per_token=cached, input_cache_write_usd_per_token=write,
    )


@pytest.fixture
def catalog(monkeypatch):
    rows = [
        _catalog_row("openai/gpt-6-luna", prompt=0.10e-6, cached=0.01e-6, write=0.125e-6),
        _catalog_row("openai/gpt-4.1", prompt=2.0e-6, cached=0.5e-6, write=None),
    ]
    monkeypatch.setattr("core.openrouter_catalog.safe_all_models", lambda **_: (tuple(rows), 0))
    return rows


# --- the wire ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("manifest", "marker"),
    [
        (_direct("gpt-6-luna"), {"prompt_cache_breakpoint": {"mode": "explicit"}}),
        (_openrouter("openai/gpt-6-luna"), {"cache_control": {"type": "ephemeral"}}),
    ],
    ids=["direct-openai", "openrouter"],
)
def test_consecutive_tool_rounds_share_a_marked_prefix_up_to_the_rewritten_observations(catalog, manifest, marker):
    first, _ = _send(manifest, _round(["- list_files: calc.py, test_calc.py"]))
    second, _ = _send(manifest, _round(["- list_files: calc.py, test_calc.py (2 entries)", "- read_file calc.py: ..."]))

    for sent in (first, second):
        messages = sent["messages"]
        # The leading system message and the evidence (the text fixed for the rest of the turn) carry
        # the breakpoint; the per-turn context and the final request never do.
        assert _marked(messages[0]) == marker
        assert _marked(messages[2]) == marker
        assert _marked(messages[1]) is None and _marked(messages[-1]) is None
        assert messages[-1]["content"] == QUESTION
    # The bytes through the evidence breakpoint are identical between the rounds, so the second
    # round's eligible ending there finds the first round's write.
    prefix = lambda sent: json.dumps(sent["messages"][:3], sort_keys=True)  # noqa: E731
    assert prefix(first) == prefix(second)
    # Everything after it is where the rounds differ.
    assert first["messages"][3] != second["messages"][3]


def test_marked_text_is_byte_identical_to_the_unmarked_request(catalog):
    messages = _round(["- list_files: calc.py"])
    sent, _ = _send(_direct("gpt-6-luna"), messages)
    restored = unmarked_messages(sent["messages"])
    assert [(m["role"], m["content"]) for m in restored] == [(m["role"], m["content"]) for m in messages]


@pytest.mark.parametrize(
    "manifest",
    [
        _direct("gpt-4.1"),  # caches any repeated prefix by itself; nothing to mark
        _direct("gpt-6-unreleased"),  # price unknown: never marked
        _openrouter("openai/gpt-4.1"),
        _openrouter("z-ai/glm-5.3-flashx"),
        _manifest("deepseek-byok", base_url="https://api.deepseek.com/v1", model_name="deepseek-chat"),
        _manifest("custom-byok", base_url="http://127.0.0.1:1234/v1", model_name="local-model"),
    ],
    ids=["gpt-4.1", "unpriced-openai", "openrouter-gpt-4.1", "openrouter-glm", "deepseek", "custom-loopback"],
)
def test_every_other_lane_and_model_is_sent_exactly_what_it_was(catalog, manifest):
    messages = _round(["- list_files: calc.py"])
    sent, _ = _send(manifest, messages)
    assert all(isinstance(m["content"], str) for m in sent["messages"])
    assert "prompt_cache_key" not in sent and "prompt_cache_options" not in sent


def test_an_openrouter_catalog_that_was_never_fetched_marks_nothing(monkeypatch):
    monkeypatch.setattr("core.openrouter_catalog.safe_all_models", lambda **_: ((), 0))
    sent, _ = _send(_openrouter("openai/gpt-6-luna"), _round([]))
    assert all(isinstance(m["content"], str) for m in sent["messages"])


# --- the catalog ---------------------------------------------------------------------------------


def test_the_catalog_reads_cache_prices_and_leaves_malformed_ones_unknown():
    payload = {"data": [
        {"id": "openai/gpt-6-luna", "pricing": {"prompt": "0.0000001", "completion": "0.0000005",
                                                 "input_cache_read": "0.00000001", "input_cache_write": "0.000000125"}},
        {"id": "openai/odd", "pricing": {"prompt": "0.000001", "completion": "0.000002",
                                          "input_cache_read": "-1", "input_cache_write": "n/a"}},
        {"id": "openai/none", "pricing": {"prompt": "0.000001", "completion": "0.000002"}},
    ]}
    luna, odd, none = parse_openrouter_catalog(payload, fetched_at="t")
    assert luna.input_cache_read_usd_per_token == pytest.approx(1e-8)
    assert luna.input_cache_write_usd_per_token == pytest.approx(1.25e-7)
    assert odd.input_cache_read_usd_per_token is None and odd.input_cache_write_usd_per_token is None
    assert none.input_cache_read_usd_per_token is None and none.input_cache_write_usd_per_token is None


# --- the money -----------------------------------------------------------------------------------


def _luna() -> tuple[float, float, float]:
    price = lookup_model_price("openai", "gpt-6-luna", prompt_tokens=PROMPT)
    return price.prompt_usd_per_token, price.cached_prompt_usd_per_token, price.cache_write_usd_per_token


def test_cached_tokens_settle_at_the_cached_price_and_writes_at_the_write_price():
    rate, cached_rate, write_rate = _luna()
    assert (rate, cached_rate, write_rate) == pytest.approx((0.10e-6, 0.01e-6, 0.125e-6))
    usage = {"prompt_tokens": PROMPT, "completion_tokens": 0,
             "prompt_tokens_details": {"cached_tokens": 8_000, "cache_write_tokens": 1_500}}
    charged = settlement_usd(provider_id="openai-byok:gpt-6-luna", model_id="gpt-6-luna", usage=usage).usd
    assert charged == pytest.approx(8_000 * cached_rate + 1_500 * write_rate + 500 * rate)


@pytest.mark.parametrize(
    "details",
    [
        None,  # no details at all
        {},  # a provider that reports no cached field
        {"cached_tokens": 0},
        {"cached_tokens": -5},
        {"cached_tokens": PROMPT + 1},  # more cached than the prompt: cannot be true
        {"cached_tokens": True},
        {"cached_tokens": "8000"},
    ],
    ids=["no-details", "no-field", "zero", "negative", "above-prompt", "bool", "string"],
)
def test_a_cached_count_that_is_missing_or_cannot_be_true_is_charged_the_full_input_price(details):
    rate, _cached, write_rate = _luna()
    usage = {"prompt_tokens": PROMPT, "completion_tokens": 0}
    if details is not None:
        usage["prompt_tokens_details"] = details
    charged = settlement_usd(provider_id="openai-byok:gpt-6-luna", model_id="gpt-6-luna", usage=usage).usd
    # No read discount, and with no write count reported every prompt token is held as written.
    assert charged == pytest.approx(PROMPT * write_rate)
    assert charged >= PROMPT * rate


def test_a_write_count_that_cannot_be_true_is_charged_the_worst_case():
    _rate, cached_rate, write_rate = _luna()
    usage = {"prompt_tokens": PROMPT, "completion_tokens": 0,
             "prompt_tokens_details": {"cached_tokens": 4_000, "cache_write_tokens": 9_000}}
    charged = settlement_usd(provider_id="openai-byok:gpt-6-luna", model_id="gpt-6-luna", usage=usage).usd
    assert charged == pytest.approx(4_000 * cached_rate + 6_000 * write_rate)


def test_a_model_that_writes_for_free_is_discounted_for_reads_and_never_surcharged():
    price = lookup_model_price("openai", "gpt-4.1")
    usage = {"prompt_tokens": PROMPT, "completion_tokens": 0,
             "prompt_tokens_details": {"cached_tokens": 6_000, "cache_write_tokens": 4_000}}
    charged = settlement_usd(provider_id="openai-byok:gpt-4.1", model_id="gpt-4.1", usage=usage).usd
    assert charged == pytest.approx(6_000 * 0.50e-6 + 4_000 * price.prompt_usd_per_token)


def test_the_real_settlement_path_prices_the_cached_read(catalog):
    from core.memory_first_router import _response_actual_usd

    rate, cached_rate, write_rate = _luna()
    usage = {"prompt_tokens": PROMPT, "completion_tokens": 0,
             "prompt_tokens_details": {"cached_tokens": 9_000, "cache_write_tokens": 1_000}}
    manifest = _direct("gpt-6-luna")
    _sent, result = _send(manifest, _round([]), usage=usage)
    assert _response_actual_usd(manifest, result) == pytest.approx(9_000 * cached_rate + 1_000 * write_rate)


@pytest.mark.parametrize(
    ("provider_id", "model_id"),
    [
        ("openai-byok:gpt-6-luna", "gpt-6-luna"),
        ("openai-byok:gpt-6-unreleased", "gpt-6-unreleased"),
        ("openrouter-byok:openai/gpt-6-luna", "openai/gpt-6-luna"),
        ("openrouter-byok:openai/gpt-6-unlisted", "openai/gpt-6-unlisted"),
    ],
)
def test_the_reservation_holds_at_least_what_any_settlement_of_the_call_can_charge(catalog, provider_id, model_id):
    held = estimate_call_usd(provider_id=provider_id, model_id=model_id, prompt_tokens=PROMPT, completion_tokens=100).usd
    worst = {"prompt_tokens": PROMPT, "completion_tokens": 100}  # nothing about the cache reported
    written = {"prompt_tokens": PROMPT, "completion_tokens": 100, "prompt_tokens_details": {"cache_write_tokens": PROMPT}}
    for usage in (worst, written):
        assert held >= settlement_usd(provider_id=provider_id, model_id=model_id, usage=usage).usd - 1e-12
    plain = estimate_call_usd(
        provider_id=provider_id, model_id=model_id, prompt_tokens=PROMPT, completion_tokens=100, include_cache_write=False
    ).usd
    assert held > plain
