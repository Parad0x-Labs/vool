"""Single source of truth for the sports data services VOOL can connect to.

The sports twin of ``core/search_providers.py`` and ``core/chain_providers.py``: one row fully describes
one service for Settings → Connections. Where its one cheap check request goes, how a key rides that
request (when the service takes one), what a genuine answer looks like, and how the service words a
refused key. The provider card (``core/provider_card_data/sports.json``) carries what a person reads:
what the service gives, whether it is free, and its licence or terms line.

Two kinds of row:

* **Keyed** (``credential_slot`` set): the person brings their own key. It is saved only through the
  verified intake flow (``/api/intake/*``), which asks the service once at the row's check address and
  stores the key only when the service accepts it. The stored key is never returned by any endpoint.
* **Open** (no slot): the service answers without a key. Nothing is stored; the check is one plain read.

Every address, header and query name below was read from the service's own documentation or measured
against the live service with no key and with a made-up value on 2026-12-08:

* API-Football answers a wrong key with HTTP 200 and ``errors.token`` (a missing key with 403); ``/status``
  is the account read its documentation names as free of the daily quota.
* football-data.org answers a wrong token with HTTP 400 ``Your API token is invalid`` on every resource;
  the competition list itself is open to anonymous clients.
* The Odds API takes the key as ``apiKey`` in the query or as the ``x-api-key`` header; the header is used
  so the key never sits in a URL. ``/v4/sports`` costs no credits. A wrong key is 401 ``INVALID_KEY``.
* CricketData.org and API-Tennis answer a wrong key with HTTP 200 and an error body; DataGolf with 403.
* balldontlie takes the bare key in ``Authorization`` (no ``Bearer``); PandaScore takes ``Bearer``.

Nothing here is a chat tool yet: this table is what Settings connects, stores a key for and checks.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

_SLOT_PREFIX = "sports.data."
#: The registry namespace of a keyed sports provider (``sports.<id>``), like ``search.`` and ``chain.``.
REGISTRY_PREFIX = "sports."

#: The credit line OpenLigaDB's ODbL 1.0 licence asks for wherever its data is shown. Never translated.
OPENLIGADB_CREDIT = "Daten von OpenLigaDB (www.openligadb.de), lizenziert unter ODbL 1.0"


def _api_football_verdict(payload: object) -> str:
    """API-Football reports every refusal in ``errors`` with HTTP 200 (measured 2026-12-08)."""
    errors = payload.get("errors") if isinstance(payload, dict) else None
    if not errors:
        return ""
    names = {str(k).lower() for k in errors} if isinstance(errors, dict) else set()
    if "token" in names:
        return "invalid"
    if "ratelimit" in names:
        return "rate_limited"
    if "requests" in names:
        return "exhausted"
    return "unauthorized"


def _cricketdata_verdict(payload: object) -> str:
    """CricketData.org answers ``{"status": "failure", "reason": ...}`` with HTTP 200."""
    if not isinstance(payload, dict) or str(payload.get("status") or "").lower() == "success":
        return ""
    reason = str(payload.get("reason") or "").lower()
    if "invalid" in reason:
        return "invalid"
    if "limit" in reason or "hits" in reason or "blocked" in reason:
        return "exhausted"
    return "unauthorized"


def _api_tennis_verdict(payload: object) -> str:
    """API-Tennis answers ``{"error": "1", "result": [{"cod": 1004, ...}]}`` with HTTP 200."""
    if not isinstance(payload, dict) or str(payload.get("error") or "0") in {"0", ""}:
        return ""
    rows = payload.get("result")
    codes = {str(row.get("cod")) for row in rows if isinstance(row, dict)} if isinstance(rows, list) else set()
    return "invalid" if codes & {"1004", "1005"} else "unauthorized"


@dataclass(frozen=True)
class SportsProviderConfig:
    provider_id: str
    label: str
    #: The one cheap read the check makes. Absolute and pinned; never taken from anywhere else.
    check_url: str
    #: Where a person gets a key, or the service's own page for an open one.
    site_url: str
    #: Empty for an open service: nothing is stored for it.
    credential_slot: str = ""
    #: "header" (``auth_name: key``), "bearer" or "query_token" (query parameter ``auth_name``, for a
    #: service that documents no header). "none" for an open service.
    auth_style: str = "none"
    auth_name: str = ""
    check_query: dict[str, str] = field(default_factory=dict)
    #: "json" answers must parse as JSON; "any" is a file download (CSV, zip, text) where a 2xx is the answer.
    answer: str = "json"
    response_path: tuple[str, ...] = ()
    response_kind: str = ""
    body_verdict: Callable[[object], str] | None = None
    invalid_statuses: tuple[int, ...] = (401,)
    unauthorized_statuses: tuple[int, ...] = (403,)
    #: A response header that carries how many requests the plan has left, when the service sends one.
    remaining_header: str = ""
    #: Whether using the service beyond its check needs a paid plan.
    paid: bool = False

    @property
    def keyed(self) -> bool:
        return bool(self.credential_slot)

    @property
    def registry_id(self) -> str:
        return f"{REGISTRY_PREFIX}{self.provider_id}"


def _keyed(provider_id: str, label: str, check_url: str, site_url: str, **fields) -> SportsProviderConfig:
    return SportsProviderConfig(provider_id=provider_id, label=label, check_url=check_url, site_url=site_url,
                                credential_slot=f"{_SLOT_PREFIX}{provider_id}", **fields)


SPORTS_PROVIDERS: dict[str, SportsProviderConfig] = {cfg.provider_id: cfg for cfg in (
    _keyed("api_football", "API-Football", "https://v3.football.api-sports.io/status",
           "https://dashboard.api-football.com/register", auth_style="header", auth_name="x-apisports-key",
           response_path=("response",), response_kind="object", body_verdict=_api_football_verdict),
    _keyed("football_data", "football-data.org", "https://api.football-data.org/v4/competitions",
           "https://www.football-data.org/client/register", auth_style="header", auth_name="X-Auth-Token",
           response_path=("competitions",), response_kind="list", invalid_statuses=(400, 401)),
    _keyed("the_odds_api", "The Odds API", "https://api.the-odds-api.com/v4/sports",
           "https://the-odds-api.com/", auth_style="header", auth_name="x-api-key",
           remaining_header="x-requests-remaining"),
    _keyed("api_tennis", "API-Tennis", "https://api.api-tennis.com/tennis/", "https://api-tennis.com/register",
           auth_style="query_token", auth_name="APIkey", check_query={"method": "get_events"},
           response_path=("result",), response_kind="list", body_verdict=_api_tennis_verdict, paid=True),
    _keyed("datagolf", "DataGolf", "https://feeds.datagolf.com/get-player-list", "https://datagolf.com/api-access",
           auth_style="query_token", auth_name="key", check_query={"file_format": "json"},
           invalid_statuses=(401, 403), unauthorized_statuses=(), paid=True),
    _keyed("cricketdata", "CricketData.org", "https://api.cricapi.com/v1/countries",
           "https://cricketdata.org/member.aspx", auth_style="query_token", auth_name="apikey",
           check_query={"offset": "0"}, response_path=("data",), response_kind="list",
           body_verdict=_cricketdata_verdict),
    _keyed("balldontlie", "balldontlie", "https://api.balldontlie.io/v1/teams", "https://app.balldontlie.io/signup",
           auth_style="header", auth_name="Authorization", response_path=("data",), response_kind="list"),
    _keyed("pandascore", "PandaScore", "https://api.pandascore.co/videogames", "https://app.pandascore.co/signup",
           auth_style="bearer", remaining_header="X-Rate-Limit-Remaining"),
    SportsProviderConfig("openligadb", "OpenLigaDB", "https://api.openligadb.de/getavailableleagues",
                         "https://www.openligadb.de/"),
    SportsProviderConfig("nflverse", "nflverse",
                         "https://github.com/nflverse/nflverse-data/releases/download/players/timestamp.txt",
                         "https://github.com/nflverse/nflverse-data", answer="any"),
    SportsProviderConfig("nhl", "NHL", "https://api-web.nhle.com/v1/standings/now", "https://www.nhl.com/"),
    SportsProviderConfig("mlb", "MLB", "https://statsapi.mlb.com/api/v1/sports", "https://www.mlb.com/"),
    SportsProviderConfig("clubelo", "ClubElo", "http://api.clubelo.com/2024-01-01", "http://clubelo.com/API",
                         answer="any"),
    SportsProviderConfig("openfootball", "openfootball",
                         "https://raw.githubusercontent.com/openfootball/football.json/master/2015-16/en.1.json",
                         "https://github.com/openfootball/football.json"),
    SportsProviderConfig("statsbomb", "StatsBomb open data",
                         "https://raw.githubusercontent.com/statsbomb/open-data/master/data/competitions.json",
                         "https://github.com/statsbomb/open-data"),
    SportsProviderConfig("cricsheet", "Cricsheet", "https://cricsheet.org/downloads/recently_added_2_male_json.zip",
                         "https://cricsheet.org/", answer="any"),
    SportsProviderConfig("opendota", "OpenDota", "https://api.opendota.com/api/constants/game_mode",
                         "https://www.opendota.com/api-keys"),
)}


def config_for(provider_id: str) -> SportsProviderConfig | None:
    """The row for ``api_football`` or ``sports.api_football``."""
    name = str(provider_id or "").strip().lower().removeprefix(REGISTRY_PREFIX)
    return SPORTS_PROVIDERS.get(name)


def keyed_providers() -> tuple[SportsProviderConfig, ...]:
    return tuple(cfg for cfg in SPORTS_PROVIDERS.values() if cfg.keyed)


def all_slots() -> frozenset[str]:
    return frozenset(cfg.credential_slot for cfg in keyed_providers())


def provider_for_slot(slot: str) -> str:
    name = str(slot or "").strip()
    return next((cfg.provider_id for cfg in keyed_providers() if cfg.credential_slot == name), "")


__all__ = [
    "OPENLIGADB_CREDIT",
    "REGISTRY_PREFIX",
    "SPORTS_PROVIDERS",
    "SportsProviderConfig",
    "all_slots",
    "config_for",
    "keyed_providers",
    "provider_for_slot",
]
