"""Other model apps on this computer: LM Studio, llama.cpp's server, and any OpenAI-compatible one.

Ollama has its own door (``/api/models/local``). This module is the door for the rest: a person
who runs LM Studio, ``llama-server``, vLLM, Jan, KoboldCpp or text-generation-webui can have VOOL
find it and add its models, which then register through the same manifest path as every other
local OpenAI-compatible lane (``core.runtime_provider_defaults.register_local_server_model``) and
must pass the same tool check (``POST /api/model-tool-certification/run``) before they may write
an answer.

Rules this module keeps:

* Only this computer. A probe goes to a loopback address only (127.0.0.1, ::1, localhost). A typed
  address on another machine is refused BEFORE anything is sent: the tool check is restricted to
  loopback by construction, and a model the check cannot reach must not be added as if it had.
  A public address is refused outright and never contacted.
* Only when asked. Nothing here runs at boot, on a timer or on page load; the Settings button
  ("Find local servers") and the typed address are the only callers.
* One short request per port: ``GET {base}/v1/models``, 1.5 s timeout, no redirects, no proxy,
  bounded body.
* A server that asks for a key (LM Studio with "Require API key", ``llama-server --api-key``,
  ``vllm serve --api-key`` ...) gets the key the person typed, as ``Authorization: Bearer``, and
  only on this computer's loopback. The key is sealed in the credential store under one slot per
  port (``key_slot_for``); the added lane names that slot, so every later call (the tool check,
  answers, health) carries it, and a lane whose key is gone refuses before the wire. The server's kind is named only when its own reply says so (``owned_by`` in the
  rows, or llama.cpp's ``Server`` header); otherwise it is "a model app at 127.0.0.1:PORT".

The usual ports, each the documented default of the app named:

* 1234 -- LM Studio's local server (lmstudio.ai/docs/developer, "localhost:1234")
* 8080 -- llama.cpp ``llama-server`` (``--port`` default 8080, tools/server/README.md)
* 8000 -- vLLM ``vllm serve`` (``--port`` default 8000)
* 1337 -- Jan's Local API Server (jan.ai/docs/desktop/api-server, "127.0.0.1:1337")
* 5001 -- KoboldCpp (default port 5001, OpenAI-compatible under /v1)
* 5000 -- text-generation-webui with ``--api`` (OpenAI-compatible API on 5000)
"""

from __future__ import annotations

import ipaddress
import json
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

PROBE_TIMEOUT_SECONDS = 1.5
_MAX_BODY_BYTES = 2 * 1024 * 1024
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})

#: (port, the app whose documented default it is). Kept short on purpose; see the module docstring.
KNOWN_PORTS: tuple[tuple[int, str], ...] = (
    (1234, "lmstudio"),
    (8080, "llamacpp"),
    (8000, "vllm"),
    (1337, "jan"),
    (5001, "koboldcpp"),
    (5000, "text-generation-webui"),
)

#: ``owned_by`` values a server writes on its own /v1/models rows, mapped to the app it names.
_OWNED_BY_KIND = {
    "organization_owner": "lmstudio",
    "llamacpp": "llamacpp",
    "vllm": "vllm",
    "koboldcpp": "koboldcpp",
}

#: Display names: product names, the same in every language.
KIND_NAMES = {
    "lmstudio": "LM Studio",
    "llamacpp": "llama.cpp",
    "vllm": "vLLM",
    "koboldcpp": "KoboldCpp",
}

# Outcome codes. The page turns each into one plain sentence from the catalog.
FOUND = "found"
NOT_ANSWERING = "not_answering"
NOT_A_MODEL_SERVER = "not_a_model_server"
NEEDS_KEY = "needs_key"
KEY_REFUSED = "key_refused"
NO_MODELS = "no_models"
ONLY_NON_CHAT = "only_non_chat"
IS_OLLAMA = "is_ollama"
IS_VOOL = "is_vool"
OTHER_COMPUTER = "other_computer"
NOT_LOCAL = "not_local"
BAD_ADDRESS = "bad_address"


class AddressRefused(ValueError):
    """A typed address VOOL will not contact. ``code`` is one of the outcome codes above."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass
class ServerProbe:
    base_url: str
    address: str
    port: int
    status: str
    kind: str = ""
    models: list[str] = field(default_factory=list)
    skipped: int = 0  # listed models that are not for chat (embeddings, vision-only)
    #: A context length the server itself states it serves (vLLM's ``max_model_len``). A training
    #: length (llama.cpp's ``n_ctx_train``) is not what the server runs with, so it is not read.
    context_windows: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "base_url": self.base_url,
            "address": self.address,
            "port": self.port,
            "status": self.status,
            "kind": self.kind,
            "name": KIND_NAMES.get(self.kind, ""),
            "models": list(self.models),
            "skipped": self.skipped,
        }


def _is_loopback_name(host: str) -> bool:
    clean = str(host or "").strip().lower().strip("[]")
    if clean == "localhost":
        return True
    try:
        return ipaddress.ip_address(clean).is_loopback
    except ValueError:
        return False


def normalize_address(raw: str) -> str:
    """The base URL (ending in its API root, ``/v1`` unless the person typed another) for a typed address.

    Accepts ``127.0.0.1:1234``, ``localhost:8080/v1``, ``http://[::1]:1234/v1/models`` and the like.
    Refuses (``AddressRefused``) anything that is not this computer, before any network use: a
    private-network address is ``other_computer``, everything else ``not_local``. A name other than
    ``localhost`` is never looked up -- looking it up would itself be a question sent out.
    """
    text = str(raw or "").strip()
    if not text or any(ch.isspace() for ch in text):
        raise AddressRefused(BAD_ADDRESS)
    if "://" not in text:
        text = "http://" + text
    try:
        parts = urllib.parse.urlsplit(text)
        port = parts.port
    except ValueError as exc:
        raise AddressRefused(BAD_ADDRESS) from exc
    host = str(parts.hostname or "").strip().lower()
    if parts.scheme not in {"http", "https"} or not host or parts.username or parts.password:
        raise AddressRefused(BAD_ADDRESS)
    if parts.query or parts.fragment:
        raise AddressRefused(BAD_ADDRESS)
    if not _is_loopback_name(host):
        from core.private_web import url_stays_local

        # The existing egress guard's own reading of "this computer or its own network".
        if url_stays_local(text):
            raise AddressRefused(OTHER_COMPUTER)
        raise AddressRefused(NOT_LOCAL)
    if host in {"0.0.0.0", "::"}:
        raise AddressRefused(BAD_ADDRESS)
    path = "/" + parts.path.strip("/") if parts.path.strip("/") else ""
    if path.endswith("/models"):
        path = path[: -len("/models")]
    if not path:
        path = "/v1"
    netloc_host = f"[{host}]" if ":" in host else host
    netloc = f"{netloc_host}:{port}" if port else netloc_host
    return f"{parts.scheme}://{netloc}{path}"


def _address_of(base_url: str) -> tuple[str, int]:
    parts = urllib.parse.urlsplit(base_url)
    host = str(parts.hostname or "")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    shown = f"[{host}]" if ":" in host else host
    return f"{shown}:{port}", port


def _is_chat_model(model_id: str, row: dict[str, Any]) -> bool:
    declared = str(row.get("type") or "").strip().lower()
    if declared in {"embedding", "embeddings", "vlm-only"}:
        return False
    # The same name rule the Ollama door applies, so one model is a chat model on both doors.
    from core.local_ollama_inventory import is_text_generation_ollama_model

    return is_text_generation_ollama_model(model_id)


def _kind_from(rows: list[dict[str, Any]], server_header: str) -> str:
    owners = {str(row.get("owned_by") or "").strip().lower() for row in rows}
    for owner in owners:
        if owner in _OWNED_BY_KIND:
            return _OWNED_BY_KIND[owner]
    if "llama.cpp" in server_header.lower():
        return "llamacpp"
    return ""


def key_slot_for(base_url: str) -> str:
    """The credential-store name of the key for the model app at this address (one per port)."""
    _, port = _address_of(base_url)
    return f"local_server_{port}_key"


def saved_key_for(base_url: str) -> str:
    """The key saved for the model app at this address, or "" when none is saved or it can't be read."""
    try:
        from core import credential_store

        return str(credential_store.get_credential(key_slot_for(base_url)) or "")
    except Exception:
        return ""


def save_key_for(base_url: str, api_key: str) -> str:
    """Seal ``api_key`` for the model app at this address; returns the slot name. Raises on a store failure."""
    from core import credential_store

    slot = key_slot_for(base_url)
    address, _ = _address_of(base_url)
    credential_store.store_credential(slot, str(api_key), label=f"Model app at {address}")
    return slot


def lane_auth_headers(runtime_config: dict[str, Any] | None) -> dict[str, str]:
    """The Authorization header a local lane's own requests carry, from the slot its manifest names."""
    slot = str((runtime_config or {}).get("credential_key") or "").strip()
    if not slot:
        return {}
    try:
        from core import credential_store

        value = str(credential_store.get_credential(slot) or "")
    except Exception:
        value = ""
    return {"Authorization": f"Bearer {value}"} if value else {}


def _is_api_refusal(exc: urllib.error.HTTPError) -> bool:
    """A 401/403 that an HTTP API sent: it names an auth scheme or answers in JSON. Another program
    on the port (macOS AirPlay answers 403 on 5000 with an empty body) is not a model app asking
    for a key, and a key is never offered to it."""
    if exc.code not in {401, 403}:
        return False
    headers = exc.headers
    if headers is None:
        return False
    if str(headers.get("WWW-Authenticate") or "").strip():
        return True
    return "json" in str(headers.get("Content-Type") or "").lower()


def _chat_door_refuses(base_url: str, model: str, *, timeout: float, api_key: str) -> bool:
    """Whether the chat door answers this request with an API's 401/403.

    Many model apps keep their model list open and guard only the calls that run a model:
    llama.cpp's ``llama-server --api-key`` answers ``/v1/models`` to anyone. So the list alone
    cannot say whether a key is needed or whether a typed key is right. One POST asks the chat
    door itself, with a body no app can run: ``messages`` is not a list. The key check comes
    before the body is read, so a wrong or missing key is refused, and a right one gets the
    app's own "bad request" without any model loading or running. (An empty message list is not
    enough: llama-server answered it with one generated token on the Mac gate.) Anything but an
    API refusal (400, 422, 500, a timeout) says nothing about keys and reads as "no refusal"."""
    from core import provider_http

    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    body = json.dumps({"model": model, "messages": {}, "max_tokens": 1, "stream": False}).encode()
    request = urllib.request.Request(f"{base_url}/chat/completions", data=body, headers=headers, method="POST")
    try:
        with provider_http.urlopen(request, timeout=timeout, no_redirects=True, no_proxy=True) as response:
            response.read(_MAX_BODY_BYTES)
        return False
    except urllib.error.HTTPError as exc:
        return _is_api_refusal(exc)
    except Exception:
        return False


def probe_server(base_url: str, *, timeout: float = PROBE_TIMEOUT_SECONDS, api_key: str = "") -> ServerProbe:
    """One ``GET {base_url}/models`` to a loopback server, read into a ``ServerProbe``. Never raises.

    ``api_key`` (when given) travels as ``Authorization: Bearer`` -- loopback only, as the probe is.
    An API's 401/403 reads as ``needs_key`` without a key and ``key_refused`` with one. A server
    whose list is open is then asked once at its chat door (``_chat_door_refuses``), so a key
    the model calls need is asked for before the model is added, and a wrong key is never kept."""
    address, port = _address_of(base_url)
    probe = ServerProbe(base_url=base_url, address=address, port=port, status=NOT_ANSWERING)
    if not _is_loopback_name(urllib.parse.urlsplit(base_url).hostname or ""):
        probe.status = NOT_LOCAL
        return probe
    from core import provider_http

    request_headers = {"Accept": "application/json"}
    clean_key = str(api_key or "").strip()
    if clean_key:
        request_headers["Authorization"] = f"Bearer {clean_key}"
    request = urllib.request.Request(f"{base_url}/models", headers=request_headers, method="GET")
    try:
        with provider_http.urlopen(request, timeout=timeout, no_redirects=True, no_proxy=True) as response:
            server_header = str(response.headers.get("Server") or "")
            raw = response.read(_MAX_BODY_BYTES + 1)
    except urllib.error.HTTPError as exc:
        if _is_api_refusal(exc):
            probe.status = KEY_REFUSED if clean_key else NEEDS_KEY
        else:
            probe.status = NOT_A_MODEL_SERVER
        return probe
    except Exception:
        return probe
    if len(raw) > _MAX_BODY_BYTES:
        probe.status = NOT_A_MODEL_SERVER
        return probe
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        probe.status = NOT_A_MODEL_SERVER
        return probe
    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        probe.status = NOT_A_MODEL_SERVER
        return probe
    owners = {str(row.get("owned_by") or "").strip().lower() for row in rows}
    if "vool-runtime" in owners:
        probe.status = IS_VOOL
        return probe
    if owners and owners <= {"library"}:
        # Ollama's OpenAI-compatible layer marks its models owned by "library"; its models are
        # listed by the Ollama door already.
        probe.status = IS_OLLAMA
        return probe
    probe.kind = _kind_from(rows, server_header)
    seen: set[str] = set()
    for row in rows:
        model_id = str(row.get("id") or "").strip()
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        if _is_chat_model(model_id, row):
            probe.models.append(model_id)
            served = row.get("max_model_len")
            if isinstance(served, int) and not isinstance(served, bool) and 512 <= served <= 2_000_000:
                probe.context_windows[model_id] = served
        else:
            probe.skipped += 1
    if probe.models:
        probe.status = FOUND
        if _chat_door_refuses(base_url, probe.models[0], timeout=max(timeout, 3.0), api_key=clean_key):
            probe.status = KEY_REFUSED if clean_key else NEEDS_KEY
            probe.models = []
            probe.context_windows = {}
    elif probe.skipped:
        probe.status = ONLY_NON_CHAT
    else:
        probe.status = NO_MODELS
    return probe


def _excluded_ports(own_port: int | None) -> set[int]:
    excluded: set[int] = set()
    if own_port:
        excluded.add(int(own_port))
    try:
        from core.ollama_endpoint import ollama_base_url

        parts = urllib.parse.urlsplit(ollama_base_url())
        if _is_loopback_name(parts.hostname or "") and parts.port:
            excluded.add(int(parts.port))
    except Exception:
        pass
    return excluded


def find_local_servers(*, own_port: int | None = None, timeout: float = PROBE_TIMEOUT_SECONDS) -> list[ServerProbe]:
    """Probe the usual ports on 127.0.0.1, all at once; return the model servers that answered.

    A port nothing listens on, or a program there that is not a model server, is left out without
    a word: the person asked "what model apps are running", not "what is on port 5000". A model
    app that asks for a key IS listed, so the person can give it one; a key already saved for a
    port is sent with that port's probe. VOOL's own port and Ollama's are skipped (Ollama's
    models are listed by its own door).
    """
    excluded = _excluded_ports(own_port)
    ports = [port for port, _ in KNOWN_PORTS if port not in excluded]

    def _one(port: int) -> ServerProbe:
        base = f"http://127.0.0.1:{port}/v1"
        return probe_server(base, timeout=timeout, api_key=saved_key_for(base))

    with ThreadPoolExecutor(max_workers=max(1, len(ports))) as pool:
        probes = list(pool.map(_one, ports))
    return [probe for probe in probes if probe.status in {FOUND, ONLY_NON_CHAT, NO_MODELS, NEEDS_KEY, KEY_REFUSED}]


def check_address(
    raw: str, *, own_port: int | None = None, timeout: float = PROBE_TIMEOUT_SECONDS, api_key: str = ""
) -> ServerProbe:
    """Probe one typed address after ``normalize_address`` accepts it; refusals raise ``AddressRefused``.

    ``api_key`` is the key the person typed for it; without one, a key already saved for that port is used."""
    base_url = normalize_address(raw)
    _, port = _address_of(base_url)
    if own_port and port == int(own_port):
        raise AddressRefused(IS_VOOL)
    if port in _excluded_ports(None):
        raise AddressRefused(IS_OLLAMA)
    return probe_server(base_url, timeout=timeout, api_key=str(api_key or "").strip() or saved_key_for(base_url))


def provider_name_for(base_url: str) -> str:
    """The lane name of a server: one per port on this computer, so two apps never share a lane."""
    _, port = _address_of(base_url)
    return f"local-server-{port}"


def is_local_server_provider(provider_name: str) -> bool:
    return str(provider_name or "").startswith("local-server-")


def registered_server_models() -> list[dict[str, Any]]:
    """The models added from local servers, read from the stored manifests only (no network)."""
    from core.local_model_readiness import plain_readiness, plain_reason
    from core.local_model_tool_certification import certification_applies, certification_status
    from core.model_registry import ModelRegistry

    rows: list[dict[str, Any]] = []
    for manifest in ModelRegistry().list_manifests(enabled_only=True):
        meta = dict((manifest.metadata or {}).get("local_server") or {})
        if not is_local_server_provider(manifest.provider_name):
            # Any other lane that answers on this computer and is not Ollama -- a custom endpoint
            # typed in Keys as 127.0.0.1:8080, say -- takes the same check before it may answer,
            # so it gets the same row: Check, Check again, Use anyway. Without the row it was
            # refused with no way to check it.
            family = str((manifest.metadata or {}).get("runtime_family") or "").strip().lower()
            if family == "ollama" or str(manifest.provider_name).startswith("ollama") or not certification_applies(manifest):
                continue
            address = str((manifest.runtime_config or {}).get("base_url") or "")
            meta = {"address": address.split("://", 1)[-1].split("/", 1)[0]}
        entry: dict[str, Any] = {
            "provider_name": manifest.provider_name,
            "provider_id": manifest.provider_id,
            "model_name": manifest.model_name,
            "address": str(meta.get("address") or ""),
            "kind": str(meta.get("kind") or ""),
            "name": KIND_NAMES.get(str(meta.get("kind") or ""), ""),
            "readiness": plain_readiness(None),
        }
        try:
            status = certification_status(manifest)
            entry["certification_state"] = str(status.get("state") or "unknown")
            entry["readiness"] = plain_readiness(status)
            entry["reason"] = plain_reason(status)
        except Exception:
            pass
        try:
            from core.final_answer_authorship import owner_chose_use_anyway

            entry["use_anyway"] = owner_chose_use_anyway(manifest)
        except Exception:
            entry["use_anyway"] = False
        rows.append(entry)
    rows.sort(key=lambda row: (row["address"], row["model_name"].lower()))
    return rows


__all__ = [
    "KIND_NAMES",
    "KNOWN_PORTS",
    "PROBE_TIMEOUT_SECONDS",
    "AddressRefused",
    "ServerProbe",
    "check_address",
    "find_local_servers",
    "is_local_server_provider",
    "key_slot_for",
    "lane_auth_headers",
    "normalize_address",
    "probe_server",
    "provider_name_for",
    "registered_server_models",
    "save_key_for",
    "saved_key_for",
]
