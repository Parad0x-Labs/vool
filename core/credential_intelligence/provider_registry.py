"""The typed provider registry for credential intelligence — where a key may be SENT, and how.

One descriptor fully describes one provider for the credential-intelligence flow: the PINNED
verification endpoint (the only place a pasted key may ever be sent for verification), where the
key rides that request (the provider's documented auth placement), what a genuine answer looks
like, the credential slot the verified key persists into, the key prefixes that hint at the
provider, and the capability family a verified binding switches on.

The registry is DATA, injected everywhere: the verifier, store, shortlist and intake all take
it as a parameter and never resolve an endpoint from anywhere else — that is what makes
env-var redirect attacks structurally impossible (there is no env read to subvert).
``default_registry()`` builds the production registry from the two existing provider tables
(``core.cloud_providers`` for LLM clouds, ``core.search_providers`` for web search) so there is
one source of truth for provider facts, per those tables' own law.
"""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace

#: The verification search: a stable, boring query that returns results on every engine and carries
#: nothing from the conversation (the same choice ``core/search_connection_state.py`` makes).
VERIFY_SEARCH_QUERY = "example"


@dataclass(frozen=True)
class ProviderDescriptor:
    provider_id: str
    label: str
    #: "llm_cloud" | "search_web" | "security_scan" | "chain_data" | "market_data" | "sports_data" — selects the
    #: availability lane a verified binding activates.
    kind: str
    credential_slot: str
    #: The pinned, absolute verification URL. The ONLY endpoint a key may be verified against.
    verify_endpoint: str
    verify_method: str = "GET"
    #: Where the key rides the verification request, as the provider documents it: "bearer"
    #: (``Authorization: Bearer …``), "header" (``auth_name: key``, e.g. Brave's
    #: ``X-Subscription-Token``), "body" (JSON field ``auth_name`` of a POST) or "query_token" (query
    #: parameter ``auth_name``, for a fixed-origin provider that documents no other placement: Helius,
    #: Etherscan). A query token is handled like a URL-path token: registered as an exact secret before
    #: the request is built, never redirected, never proxied. For a user endpoint only, "none" (an open
    #: server the operator says takes no key: nothing is ever sent). The verifier refuses anything else.
    auth_style: str = "bearer"
    auth_name: str = ""
    #: Extra query params merged into the verification URL (e.g. a minimal search query).
    verify_query: dict[str, str] = field(default_factory=dict)
    #: The JSON body of a POST verification (e.g. a minimal search for a POST search API).
    verify_body: dict[str, object] = field(default_factory=dict)
    extra_headers: dict[str, str] = field(default_factory=dict)
    #: Prefixes that HIGH-confidence identify this provider's keys.
    key_prefixes: tuple[str, ...] = ()
    #: Providers sharing one ambiguous key format (the bare ``sk-`` set); the shortlist
    #: offers every member and the operator picks.
    ambiguous_group: str = ""
    capability_family: str = ""
    #: Whether using this provider beyond verification costs money (surfaces in intake UI).
    paid: bool = True
    #: What a genuine 2xx answer holds: the JSON path walked from the body (then the fallback path)
    #: must reach a "list" or an "object". An empty path accepts any JSON object or list. A 2xx that
    #: is not JSON, or JSON of another shape, never verifies a key.
    response_path: tuple[str, ...] = ()
    fallback_response_path: tuple[str, ...] = ()
    response_kind: str = ""
    #: Optional existing provider-contract validator, applied in addition to the path shape.
    response_validator: Callable[[object], bool] | None = None
    #: Optional reader of a 2xx JSON body that names a key verdict the HTTP status does not (Etherscan
    #: answers a rejected key with HTTP 200 and ``{"status": "0", "result": "Invalid API Key"}``).
    #: Returns one of the verifier's status words, or "" when the body names none.
    body_verdict: Callable[[object], str] | None = None
    #: Error codes in the provider's JSON error body that name a rejected credential. Any other
    #: code stays an unidentified provider error — never "invalid".
    invalid_error_codes: tuple[str, ...] = ()
    #: Public billing metadata in a verified answer: name → JSON path. Never a secret.
    account_fields: dict[str, tuple[str, ...]] = field(default_factory=dict)
    #: A numeric field whose value <= 0 means the key is valid but its account has no credit left.
    exhausted_when_zero: tuple[str, ...] = ()
    #: True for an endpoint whose base URL the operator supplies (the custom OpenAI-compatible
    #: endpoint); ``verify_path`` is appended to that base URL.
    user_endpoint: bool = False
    verify_path: str = ""
    #: The credential slot holding the endpoint this key commits WITH, when key and endpoint are ONE
    #: pair (the custom endpoint's base URL). The store journals, writes and reads
    #: back both halves in one transaction; empty for a key whose destination is fixed.
    endpoint_slot: str = ""
    #: The endpoint a paired key binds to when the operator names none (the provider's documented origin).
    #: Empty for a user endpoint, whose base URL must always be named.
    default_endpoint: str = ""
    #: The models-list dialect the provider's ordinary API documents (first-party contract,
    # not inferred from row keys).
    models_protocol: str = "openai_models_list"
    #: HTTP status → outcome refinements; every outcome stays distinct by construction.
    invalid_statuses: tuple[int, ...] = (401,)
    unauthorized_statuses: tuple[int, ...] = (403,)
    exhausted_statuses: tuple[int, ...] = (402,)
    rate_limit_statuses: tuple[int, ...] = (429,)
    not_found_statuses: tuple[int, ...] = (404,)
    unavailable_statuses: tuple[int, ...] = (408, 500, 502, 503, 504)
    #: JSON paths (tuples of keys) tried in order to read the account/owner id from a 200 body.
    account_paths: tuple[tuple[str, ...], ...] = (("account", "id"), ("id",), ("owner", "id"))

    def with_base_url(self, base_url: str) -> ProviderDescriptor:
        """This descriptor verified at an operator-supplied base URL (user endpoints only)."""
        return replace(self, verify_endpoint=f"{str(base_url or '').strip().rstrip('/')}{self.verify_path}")

    def with_custom_auth(self, placement: str) -> ProviderDescriptor:
        """This user endpoint with the key placement its operator chose (``core.cloud_providers``
        vocabulary: bearer, header:<Name>, none). A fixed provider's documented placement is never
        overridden: only a user endpoint documents nothing about its own auth."""
        if not self.user_endpoint:
            return self
        from core.cloud_providers import custom_auth_parts

        style, name = custom_auth_parts(placement)
        return replace(self, auth_style=style, auth_name=name)

    @property
    def custom_auth(self) -> str:
        """The placement this descriptor carries, in ``core.cloud_providers`` vocabulary."""
        style = str(self.auth_style or "bearer").strip().lower()
        if style == "none":
            return "none"
        if style == "header" and self.auth_name:
            return f"header:{self.auth_name}"
        return "bearer"


class ProviderRegistry:
    """An immutable provider_id → descriptor mapping."""

    def __init__(self, descriptors: Mapping[str, ProviderDescriptor]):
        self._descriptors: dict[str, ProviderDescriptor] = {
            str(pid).strip().lower(): desc for pid, desc in descriptors.items()
        }

    def get(self, provider_id: str) -> ProviderDescriptor | None:
        return self._descriptors.get(str(provider_id or "").strip().lower())

    def __contains__(self, provider_id: object) -> bool:
        return isinstance(provider_id, str) and provider_id.strip().lower() in self._descriptors

    def providers(self) -> tuple[ProviderDescriptor, ...]:
        return tuple(self._descriptors.values())

    def known_key_prefixes(self) -> tuple[str, ...]:
        """Every documented key prefix in the registry, longest first — local recognition hints."""
        prefixes = {prefix for d in self._descriptors.values() for prefix in d.key_prefixes if prefix}
        return tuple(sorted(prefixes, key=lambda prefix: (-len(prefix), prefix)))

    def __iter__(self):
        return iter(self._descriptors)

    def __len__(self) -> int:
        return len(self._descriptors)


def default_registry() -> ProviderRegistry:
    """The production registry, derived from the existing provider tables.

    LLM clouds verify against their catalog-pinned ``base_url + probe_path`` (OpenRouter's
    ``/key``, the direct providers' auth-gated ``/models``), with the documented answer shape from
    the same table. Web-search providers verify with a one-result search sent exactly the way the
    search client sends it: the key in the provider's own header (or Bearer), the query as a
    query-string parameter for GET APIs and as a JSON body for POST APIs, and the results list
    expected where the search client reads it. The ``custom`` OpenAI-compatible endpoint is the one
    entry whose URL is user-supplied by design, resolved through the existing ``custom_base_url()``.
    """
    from core.cloud_providers import PROVIDERS as CLOUD
    from core.cloud_providers import custom_base_url
    from core.search_providers import SEARCH_PROVIDERS

    descriptors: dict[str, ProviderDescriptor] = {}

    for pid, cfg in CLOUD.items():
        path_token = getattr(cfg, "auth_placement", "") == "url_path_token"
        if cfg.user_base_url:
            base = custom_base_url()
            from core.cloud_providers import committed_custom_auth, custom_auth_parts

            # The placement the operator chose WITH this endpoint and key (their binding row), so
            # Test, discovery and refresh send the key exactly where the chat lane does.
            custom_style, custom_name = custom_auth_parts(committed_custom_auth(base))
        elif getattr(cfg, "endpoint_slot", ""):
            # The endpoint committed beside this provider's key, else its documented one.
            from core.cloud_providers import resolved_base_url

            base = resolved_base_url(pid)
        else:
            base = cfg.base_url.rstrip("/")
        if path_token:
            # The credential is a URL path segment, not a header. The verification path is a
            # TEMPLATE the verifier fills with the pasted token at request time (never stored with a
            # token in it); a Bearer probe of base_url + probe_path would send the token to the wrong
            # path and verify nothing.
            template = str(getattr(cfg, "credential_path_template", "") or "")
            verify_path = f"{template}{cfg.probe_path}" if "{credential}" in template else ""
            auth_style = "url_path_token"
            auth_name = ""
        else:
            verify_path = cfg.probe_path
            # The key placement each provider's ordinary API documents: a named header (Anthropic's
            # Models API takes X-Api-Key) or the default Bearer. The verifier refuses to send a key
            # any other way, so this is the one fact that decides whether a real key verifies.
            auth_style = "header" if cfg.auth_header else "bearer"
            auth_name = cfg.auth_header
            if cfg.user_base_url:
                auth_style, auth_name = custom_style, custom_name
        extra_headers = dict(cfg.extra_headers)
        if pid == "openrouter":
            # The attribution headers the probe always sent (X-Title et al.): one policy means
            # Save, Test and refresh now all carry them identically.
            from core.runtime_provider_defaults import apply_openrouter_attribution_headers

            extra_headers = dict(apply_openrouter_attribution_headers(extra_headers))
        endpoint_slot = str(getattr(cfg, "endpoint_slot", "") or "")
        descriptors[pid] = ProviderDescriptor(
            provider_id=pid,
            label=cfg.label,
            kind="llm_cloud",
            credential_slot=cfg.credential_slot,
            verify_endpoint=f"{base}{verify_path}" if verify_path else "",
            verify_method="GET",
            auth_style=auth_style,
            auth_name=auth_name,
            extra_headers=extra_headers,
            key_prefixes=tuple(cfg.key_prefixes),
            ambiguous_group="bare_sk" if pid in ("openai", "deepseek", "moonshot") else "",
            capability_family="cloud_chat",
            paid=True,
            response_path=tuple(cfg.probe_response_path),
            response_kind=str(cfg.probe_response_kind),
            account_fields=dict(cfg.probe_account_fields),
            exhausted_when_zero=tuple(cfg.probe_exhausted_when_zero),
            user_endpoint=bool(cfg.user_base_url),
            verify_path=verify_path,
            models_protocol=str(cfg.model_list_protocol or "openai_models_list"),
            endpoint_slot=endpoint_slot,
            # A paired key with a documented endpoint binds to it when the operator
            # names none; a user endpoint has no default and must always be named.
            default_endpoint="" if cfg.user_base_url or not endpoint_slot else cfg.base_url.rstrip("/"),
        )

    for pid, cfg in SEARCH_PROVIDERS.items():
        verify_query: dict[str, str] = {}
        verify_body: dict[str, object] = {}
        if cfg.method == "POST":
            verify_body = {**dict(cfg.extra_body), cfg.query_field: VERIFY_SEARCH_QUERY}
            if cfg.count_param:
                verify_body[cfg.count_param] = 1
        else:
            verify_query = {**dict(cfg.extra_params), cfg.query_param: VERIFY_SEARCH_QUERY}
            if cfg.count_param:
                verify_query[cfg.count_param] = "1"
        descriptors[f"search.{pid}"] = ProviderDescriptor(
            provider_id=f"search.{pid}",
            label=cfg.label,
            kind="search_web",
            credential_slot=cfg.credential_slot,
            verify_endpoint=cfg.search_url,
            verify_method=cfg.method,
            auth_style=cfg.auth_style,
            auth_name=cfg.auth_name,
            verify_query=verify_query,
            verify_body=verify_body,
            extra_headers=dict(cfg.extra_headers),
            key_prefixes=tuple(cfg.key_prefixes),
            capability_family="web_search",
            paid=True,
            response_path=tuple(cfg.results_path),
            fallback_response_path=tuple(cfg.fallback_results_path),
            response_kind="list",
            invalid_error_codes=tuple(cfg.invalid_key_error_codes),
        )

    descriptors.update(chain_data_descriptors())

    # CoinGecko market data (core.coingecko_auth): each plan verifies on its own root's /ping with the
    # key in that plan's documented header; a good key answers {"gecko_says": ...}, a bad one 401.
    from core.coingecko_auth import KEY_PREFIX
    from core.coingecko_auth import PLANS as COINGECKO_PLANS

    for plan in COINGECKO_PLANS.values():
        descriptors[f"market.{plan.provider_id}"] = ProviderDescriptor(
            provider_id=f"market.{plan.provider_id}", label=plan.label, kind="market_data",
            credential_slot=plan.credential_slot, verify_endpoint=plan.base_url + "/ping",
            auth_style="header", auth_name=plan.key_header, key_prefixes=(KEY_PREFIX,),
            capability_family="market_data", paid=plan.provider_id != "coingecko",
            response_path=("gecko_says",), response_kind="value",
            # 400 on /ping (no parameters) is CoinGecko's answer to a key of the other plan
            # (error 10010, "change your root URL"): a refusal of THIS key for THIS plan.
            invalid_statuses=(400, 401),
        )
    descriptors.update(sports_data_descriptors())
    return ProviderRegistry(descriptors)


def chain_data_descriptors() -> dict[str, ProviderDescriptor]:
    """Blockchain-data providers (``core.chain_providers``), verified with one cheap read each."""
    from core.chain_providers import CHAIN_PROVIDERS

    out: dict[str, ProviderDescriptor] = {}
    for cfg in CHAIN_PROVIDERS.values():
        out[cfg.registry_id] = ProviderDescriptor(
            provider_id=cfg.registry_id,
            label=cfg.label,
            kind="chain_data",
            credential_slot=cfg.credential_slot,
            verify_endpoint=cfg.verify_url,
            verify_method=cfg.verify_method,
            auth_style=cfg.auth_style,
            auth_name=cfg.auth_name,
            verify_query=dict(cfg.verify_query),
            verify_body=dict(cfg.verify_body),
            capability_family="chain_data",
            paid=False,
            response_path=tuple(cfg.verify_response_path),
            response_kind="object",
            body_verdict=cfg.body_verdict,
            account_paths=(),
        )
    return out


def sports_descriptor(cfg) -> ProviderDescriptor:
    """One sports data service (``core.sports_providers``) as the verifier reads it. An open service
    gets a descriptor too, so its check answer is judged by the same rules; only keyed ones are
    registered, because only they have a key to verify and a slot to store it in."""
    return ProviderDescriptor(
        provider_id=cfg.registry_id,
        label=cfg.label,
        kind="sports_data",
        credential_slot=cfg.credential_slot,
        verify_endpoint=cfg.check_url,
        auth_style=cfg.auth_style,
        auth_name=cfg.auth_name,
        verify_query=dict(cfg.check_query),
        capability_family="sports_data",
        paid=cfg.paid,
        response_path=tuple(cfg.response_path),
        response_kind=cfg.response_kind,
        body_verdict=cfg.body_verdict,
        invalid_statuses=tuple(cfg.invalid_statuses),
        unauthorized_statuses=tuple(cfg.unauthorized_statuses),
        account_paths=(),
    )


def sports_data_descriptors() -> dict[str, ProviderDescriptor]:
    """Keyed sports data providers, each verified with its one cheap check read."""
    from core.sports_providers import keyed_providers

    return {cfg.registry_id: sports_descriptor(cfg) for cfg in keyed_providers()}


__all__ = [
    "VERIFY_SEARCH_QUERY",
    "ProviderDescriptor",
    "ProviderRegistry",
    "chain_data_descriptors",
    "default_registry",
    "sports_data_descriptors",
    "sports_descriptor",
]
