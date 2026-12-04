"""
core/request_trust.py
=====================
Server-side "owner-local" trust signal for privileged runtime actions.

The runtime's ``/api/chat`` HTTP endpoint is unauthenticated and binds loopback by
default. The only place a caller can forge a trust label is the HTTP request body:
channels deliver a remote user's plain text (the adapter builds ``source_context`` in
trusted server code), and the CLI runs in-process, so neither crosses a forgery boundary.
An HTTP body, by contrast, can claim any ``surface`` ("openclaw", "cli", ...) or set any
field it likes.

So privileged, spend- or shutdown-touching gates must NOT trust the caller-supplied
``surface``. Instead the API dispatcher stamps a server-controlled ``_owner_local`` flag on
``source_context`` from the real TCP peer address (loopback == the machine owner's own
session) after stripping any caller-supplied copy, and every privileged gate consults THIS
flag via :func:`request_is_owner_local`.

Honest limit: on the default loopback bind, *any* local process is treated as the owner —
that is the accepted trust boundary for a local-first, single-user runtime, the same
boundary any local daemon draws. What this closes is the *remote* forgery path: a caller on
a non-loopback peer (an exposed ``--bind 0.0.0.0`` API, or a channel message) can no longer
present itself as owner-local by setting a body field.
"""
from __future__ import annotations

import contextlib
import contextvars
import ipaddress
from typing import Any

# Server-stamped key: True only when the request provably came from the owner's local
# session. Callers must never set it over the wire — the dispatcher strips and re-stamps it.
OWNER_LOCAL_KEY = "_owner_local"

# Server-stamped key: True on every turn that arrived through the HTTP service (core.web.api.runtime
# stamps it on each served turn). On such a turn an absent or unknown owner-local state is a remote
# turn: only an explicit ``_owner_local: True`` (a loopback peer) is the owner.
HTTP_INGRESS_KEY = "_http_ingress"

# Server-stamped key: the paired phone a remote turn came from, written by the chat door only while
# the mobile companion has the phone's sealed, signed request in hand (see
# :func:`trusted_remote_device`). It names the device and grants nothing by itself: what that phone
# may do is read live from its rights on the computer at every check, so a right switched off, an
# expired right, or an unpaired phone applies mid-turn and on a resumed turn too.
REMOTE_DEVICE_KEY = "_remote_device"

# source_context keys a caller must never supply; the server owns them. Stripped from every
# inbound body before the trusted values are stamped. "authorized_paid_call" is a server-built paid
# reservation (see ModelOrchestrator.authorize_paid) and participates in the spend decision, so a
# caller-supplied one is stripped here rather than relying on downstream structural checks to reject it.
RESERVED_TRUST_KEYS = (
    OWNER_LOCAL_KEY,
    HTTP_INGRESS_KEY,
    REMOTE_DEVICE_KEY,
    # The chat door sets this from an allowed approval's own record (core.web.api.service); a
    # caller-supplied one would bind its asks to another turn's approvals.
    "approval_turn_id",
    # core.conversation_state / the turn spine write these; a caller-supplied one would rewrite its own transcript row
    # or claim a recorded folder.
    "_typed_user_text",
    "_conversation_request",
    "_conversation_slots",
    "_conversation_kind_listing",
    "_conversation_changed",
    "unresolved_referent",
    "conversation_state_note",
    # M2: the typed turn contract is SERVER-authored at the run_once intake. An inbound
    # body carrying this key is stripped here; only core.turn_contract writes it.
    "turn_request",
    "turn_state",
    "turn_proposals",
    # The turn's RequestGraph projection is written by the turn door (core.semantic.turn_graph);
    # a caller-supplied one would let a client label its own slot set onto the receipt.
    "request_graph",
    "_semantic_shadow",
    # The root-cause diagnosis contract is core-authored (planner/finalizer
    # seams in core.root_cause_contract); a caller-supplied one would let a
    # client forge "Root cause repaired" status onto any turn.
    "root_cause_contract",
    "cloud_escalation_approved",
    "autopilot_allow_heavy_model",
    "authorized_paid_call",
    # Server-authored when the pin's reservation authority refuses with "free pin needs no
    # reservation" (core.paid_call_reservation): the stamp carries the provider id the authority
    # classified free, so the routing plan, the candidate filter and the invoke seam admit that
    # ONE manifest without a reservation. A caller-written stamp would let a body declare its own
    # paid pin reservation-free, so it is stripped here; only the router writes it, from the
    # authority's own refusal.
    "pin_reservation_free_provider",
    # Server-authored when an email tool has executed in this turn (the tool loop stamps it):
    # from that point the turn carries PRIVATE MAILBOX CONTENT and every model call stays on
    # local providers. A caller-written stamp would be meaningless without the plan fence
    # honoring it, but stripping it keeps the trust surface honest — only the runtime's own
    # tool executions may raise the privacy ceiling.
    "private_content_touch",
    # Server-authored by the tool loop on the one call that writes the answer after the loop
    # ended (core.agent_runtime.research_tool_loop_facade): that call's prompt says the actions
    # already ran and its reply is the final answer. A caller-written mark would tell every call
    # inside the loop to stop asking for tools.
    "tool_loop_terminal_synthesis",
    # Server-authored by the tool loop for the one round after the model asked again for a call that already ran
    # (core.prompt_normalizer.REPEATED_CALL_NOT_RUN_KEY): its names are written into that round's prompt.
    "tool_loop_repeated_call_not_run",
    # "Use the model's own tools" turn stamps (core.model_own_tools.STAMP_KEYS): server-written
    # at run_once; a caller copy would claim a provider search the owner's switch never granted.
    "model_own_tools_turn",
    "model_own_tools_search",
    "model_own_tools_search_receipt",
    "model_own_tools_search_admission",
    # The operator's Authorize Push is SERVER-stamped by the owner-local operator surface.
    # A request body carrying it would let a model author its own consent to move a remote ref.
    "repo_push_authorization",
    # The operator's forge-action authorization (draft PR create/update, comment) is minted the
    # same way, by the same owner-local surface. Reserved for the identical reason: a turn must
    # not be able to write its own consent to put content on a forge.
    "repo_forge_action_authorization",
    # Server-authored, redacted receipts for the bounded paid planner/conductor scope.  They do
    # not grant authority, but accepting caller-written rows would make the returned trace lie.
    "pinned_paid_helper_receipts",
    # Joined into model.call_* evidence by the provider boundary.  A caller must not be able to
    # label an ordinary answer as a bounded conductor generation.
    "model_call_role",
    # core.user_rules: the rules lane marks the turn it answered (the reply guard leaves that
    # answer unmasked), and the secret intake marks a remainder it carved a credential out of.
    # A caller-written marker would let a client switch the reply guard off.
    "_user_rules_command",
    "_secret_intake_consumed",
    # core.memory.keep_receipt: what the turn's keep step wrote and refused. A caller-written receipt would let a
    # client vouch for a save that never happened.
    "_memory_keep_receipt",
    "access_policy",
    "context_access_policy",
    "_context_access_policy",
    "context_grants",
    "grant_confirmed_profile",
    "trusted_private_local",
    "allow_project_context",
    "allow_user_profile_context",
    "allow_action_receipts",
    "allow_shared_context",
    "allow_cross_chat",
    "allow_archived_context",
    "allow_cold_context",
    "chat_archived",
    "chat_id",
    "project_id",
    "_trusted_project_id",
    # The concrete further calls one model reply asked for. The tool loop writes it from the
    # provider's own batch and the permission controller turns it into a bounded batch approval, so
    # a caller-supplied one would be a caller choosing what a single click authorizes.
    "pending_batch_calls",
    # A9 P0: the turn's routing plan is minted server-side BEFORE model spend (core.turn_routing)
    # and enforced at the broker seam. A caller-supplied one would be a client choosing its own
    # provider fences — exactly what the paid/locality ceilings exist to prevent.
    "turn_routing_plan",
    "turn_routing_retry",
    # VOOL School: the server-stamped school principal + resolved policy for a
    # school session. Stamped ONLY by the /api/chat ingress gate after the
    # signed session token verifies; a caller-supplied copy is stripped here.
    "school_policy",
)

#: The reserved keys that GRANT something (an authorization, a context or privacy grant, a paid
#: reservation, a routing plan). A turn from another device that resumes a stored checkpoint keeps
#: none of them unless its own door stamped them (core.agent_runtime.agent resume merge).
RESUME_GRANT_KEYS = tuple(
    key for key in RESERVED_TRUST_KEYS
    if key.startswith(("allow_", "model_own_tools", "repo_", "context_", "_context_", "turn_routing"))
    or key in {
        "authorized_paid_call", "cloud_escalation_approved", "autopilot_allow_heavy_model",
        "access_policy", "grant_confirmed_profile", "trusted_private_local", "school_policy",
        "pending_batch_calls", "_trusted_project_id",
    }
)

# In-process surfaces that identify the machine owner's own session. Only consulted as a
# fallback for callers that never crossed the HTTP boundary (the dispatcher always stamps
# ``_owner_local`` for HTTP requests, so this fallback is reached only in-process, where the
# surface is set by trusted local code and cannot be forged).
_OWNER_SURFACES = frozenset({"cli", "desktop", "local", ""})

def is_loopback_host(host: str) -> bool:
    """True when ``host`` is a loopback address (the machine owner's own session).

    ``host`` is a socket peer address. It is parsed as an IP address (IPv4, IPv6, an IPv6 zone or
    brackets, and an IPv4-mapped IPv6 address unwrapped to its IPv4 form), never matched by string
    prefix: ``127.evil.com`` or ``127.0.0.1.example`` is a name, not a loopback address, and fails.
    The one name accepted is ``localhost`` itself, which some in-process callers pass; a real
    socket peer is always an address, so no remote caller can present it.

    Empty/unknown -> False (fail closed): a request whose peer we cannot confirm as loopback
    is not treated as owner-local.
    """
    h = str(host or "").strip().lower()
    if not h:
        return False
    if h == "localhost":
        return True
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    h = h.split("%", 1)[0]
    try:
        address = ipaddress.ip_address(h)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return bool(address.is_loopback)


#: The peer a trusted in-process caller names when it forwards a request on the owner's behalf
#: AFTER doing its own authentication (for example the mobile companion, once a paired phone's
#: grant and device signature have both verified). Nothing on the wire can produce it: the
#: servers always pass the real socket peer.
IN_PROCESS_OWNER_PEER = "127.0.0.1"



def in_process_owner_extra() -> dict[str, str]:
    """``ExecutionContext.extra`` for a command the owner runs in their own process (the ``vool``
    terminal commands, the blackbox CLI). The call site names the owner explicitly; nothing infers
    it from a projection or from a missing peer."""

    return {"client_host": IN_PROCESS_OWNER_PEER}


def in_process_owner_source_context() -> dict[str, bool]:
    """The owner-local stamp an in-process turn (the terminal chat, the standing coordinator) carries
    explicitly. Its source context never comes from a request body, so no caller can forge it."""

    return {OWNER_LOCAL_KEY: True}


def owner_peer_for_turn(source_context: Any) -> str:
    """The peer a command run on behalf of a turn names: the owner's only when the turn carries the
    explicit owner-local stamp, otherwise ``""`` (unknown, which owner-local checks refuse)."""

    sc = source_context if isinstance(source_context, dict) else {}
    return IN_PROCESS_OWNER_PEER if sc.get(OWNER_LOCAL_KEY) is True else ""


def execution_peer_host(ctx: Any) -> str:
    """The transport peer of one command-registry execution, or ``""`` when it is unknown.

    Every projection (api, cli, model, chat, core) names its peer in ``extra["client_host"]``: the
    servers pass the real socket peer, in-process owner callers pass :func:`in_process_owner_extra`.
    A missing peer is unknown, and owner-local checks refuse it.
    """

    extra = getattr(ctx, "extra", None) or {}
    return str(extra.get("client_host") or "")


# Registry capabilities that change the owner's own settings, keys or providers. A command that
# declares one runs only for the owner's own session (a loopback peer), whatever its route or
# its own permission gate says, so a command added later with the same capability is covered
# without a route of its own being gated.
OWNER_LOCAL_CAPABILITIES = frozenset({"change_settings", "change_provider_configuration"})
_OWNER_LOCAL_CAPABILITY_PREFIXES = ("settings.",)


def capability_requires_owner_local(capability: str) -> bool:
    cap = str(capability or "").strip()
    return cap in OWNER_LOCAL_CAPABILITIES or cap.startswith(_OWNER_LOCAL_CAPABILITY_PREFIXES)


# What a turn that is NOT the owner's own session may still run: a paired phone, a channel, or any
# other device on the network "can chat and read; they can never inherit owner-gated privileges"
# (core.channel_gateway). Everything else -- files and folders on this computer, notes, calendar,
# mail, contacts, the profile, media projects, the browser profile, repositories, skills, the
# wallet, the owner's X account, and every lane that spends the owner's provider keys or money --
# is the owner's own. Fail closed: an intent is the owner's unless it is listed here. A paired phone
# the owner gave ``computer_tools`` or ``paid_services`` on the computer may also run the owner's tools
# in that class (see remote_turn_tool_refusal); money tools never run from another device's chat.
REMOTE_TURN_TOOL_INTENTS = frozenset({
    "respond.direct",
    "capability.expand_family",
    # One public page, unkeyed: core.remote_turn_fetch refuses this computer and its local network
    # and checks every redirect hop. It uses no key and no paid provider.
    "web.fetch",
    # NOT here, each because it would spend the owner's keys, money or network position:
    # web.search / web.research (keyed search providers), web.chain_lookup and token.* (chain-data
    # API keys), marketplace.search_listings and sell.quote (paid marketplace and quote services),
    # pay.* (payments), and browser.render (a browser follows redirects and loads sub-resources that
    # cannot be pinned to checked public addresses, so it could reach the owner's network).
})


#: What the person on the other device reads when a tool is refused for that reason.
REMOTE_TURN_REFUSAL_TEXT = (
    "I can't do that from another device. Opening files, using your accounts or changing anything "
    "on this computer only works in VOOL on the computer itself."
)

#: Per-phone rights the owner switches on in Settings on the computer (core.mobile_companion.policy).
#: ``computer_tools``: files, apps, commands, the browser and the owner's accounts on this computer.
#: ``paid_services``: web and live lookups that need none of the owner's keys (turn_may_spend_owner_keys is owner-only).
REMOTE_GRANT_COMPUTER = "computer_tools"
REMOTE_GRANT_PAID = "paid_services"

# Money never runs from a chat turn on another device, whatever that device's rights: a phone
# proposes payments through its Wallet tab, where the phone's own cap, the wallet's limits, the
# approval on the computer and the receipts apply (core.mobile_companion.payments). Each tool is
# classed from its own registered contract (surface, side effect, permission actions), so a tool
# added later lands in the right class; a name with no contract is refused (see _remote_intent_grant).
_MONEY_INTENT_PREFIXES = ("wallet.", "x402.", "pay.", "sell.", "null.", "marketplace.", "web0.", "ai.paid_ask")
_MONEY_SURFACES = frozenset({"wallet", "marketplace", "web0", "payment", "x402_market", "effect_budget"})
_MONEY_SIDE_EFFECTS = frozenset({"wallet_spend", "credit_spend"})
_MONEY_PERMISSIONS = frozenset({"spend_funds", "financial_or_paid_actions"})
# Changing VOOL itself (settings, skills, site permissions, push/PR authorization) stays the owner's.
_OWNER_SIDE_EFFECTS = frozenset({"runtime_capability_change"})
_OWNER_PERMISSIONS = frozenset({"change_settings"})
_OWNER_INTENTS = frozenset({"vool-browser.permission.grant", "vool-browser.profile.confirm"})
# A browser on this computer follows redirects and loads sub-resources it cannot pin to public
# addresses, so it can reach VOOL's own service and the owner's network: it stays the owner's.
_OWNER_INTENT_PREFIXES = ("vool-browser.", "browser.", "operator.command.")
# Only side effects VOOL itself declares and understands are classed for a phone; a plugin or MCP
# tool, or an effect class nobody listed, could do anything (a payments MCP), so it stays the owner's.
_KNOWN_SIDE_EFFECTS = frozenset({
    "read_only", "workspace_write", "creative_state", "builder_state", "network_send", "network_publish",
    "media_generation", "sandbox_command", "validation_command", "task_orchestration",
})
# Web lookups a phone's "paid services" opens. On a phone turn they run on free sources only: every
# key-backed search provider stands down for a remote turn (tools.web.web_research remote_turn_active).
# web.chain_lookup is NOT one of them: every chain-data lookup reads one of the owner's saved keys
# (core.chain_data has no free source), so it is classed by its "chain" surface as keyed below.
_PAID_INTENTS = frozenset({"web.search", "web.research"})
# Tools that spend the owner's own keys with no such stand-down: chain-data (web.chain_lookup, token.*)
# and X API providers, and media generation. MONEY RULE (security review 2026-10-29): no phone right opens them.
_KEYED_INTENT_PREFIXES = ("token.", "market.", "watch.", "x.")
_KEYED_SURFACES = frozenset({"chain", "market", "x"})
_KEYED_SIDE_EFFECTS = frozenset({"media_generation"})
_MONEY = "money"
_OWNER = "owner"
_KEYED = "keyed"

REMOTE_MONEY_REFUSAL_TEXT = (
    "Payments from your phone go through the Wallet tab in the VOOL app, where your phone limit and "
    "the approval on your computer apply. Chat on the phone can't send money."
)
REMOTE_OWNER_ONLY_TEXT = (
    "Changing VOOL's settings, skills or permissions only works in VOOL on the computer itself."
)
REMOTE_KEYED_TEXT = (
    "That uses your paid keys, so it only works in VOOL on the computer itself."
)
REMOTE_GRANT_REFUSAL_TEXT = {
    REMOTE_GRANT_COMPUTER: (
        "This phone can't use tools on your computer yet. Turn on \"Use tools on my computer\" for "
        "this phone in VOOL Settings on your computer."
    ),
    REMOTE_GRANT_PAID: (
        "This phone can't look things up online yet. Turn on \"Look things up online\" for this phone "
        "in VOOL Settings on your computer. Lookups use free web sources only."
    ),
}


def seal_remote_grant_refusal(result: Any, grant: str) -> Any:
    """Mark a turn result as REFUSED for a right the phone lacks, in its structured fields.

    The reply text alone told the chat's record nothing: "Try again, I fixed permissions" after this
    refusal had no refused request to rerun (measured on the phone, 2026-11-12). The status and the
    reason are what the per-chat record reads; the reply stays the same calm sentence.
    """
    if not isinstance(result, dict) or grant not in REMOTE_GRANT_REFUSAL_TEXT:
        return result
    details = result.get("details") if isinstance(result.get("details"), dict) else {}
    result["details"] = {**details, "reason": "permission_denied", "missing_right": grant, "refused_for": "paired_phone"}
    result["status"] = "refused"
    return result

#: A phone limited to chosen folders runs only these: file tools whose every path argument is checked
#: against the folders (core.runtime_execution_tools.phone_folder_refusal), and building a download
#: from text the model writes. Commands, apps, accounts and machine-wide searches cannot be held to
#: a folder, so they stay off for such a phone.
PHONE_PATH_TOOLS = {
    "workspace.list_files": "workspace", "workspace.list_tree": "workspace", "workspace.read_file": "workspace",
    "workspace.search_text": "workspace", "workspace.write_file": "workspace",
    "workspace.replace_in_file": "workspace", "workspace.ensure_directory": "workspace",
    "machine.list_directory": "machine", "machine.read_file": "machine", "machine.ensure_directory": "machine",
    "machine.write_file": "machine", "machine.send_to_phone": "machine", "pdf.extract_text": "absolute",
    "pdf.ocr": "absolute",
}
PHONE_FOLDER_TOOLS = frozenset({*PHONE_PATH_TOOLS, "file.deliver"})
PHONE_FOLDERS_ONLY = "phone_folders_only"
PHONE_FOLDERS_ONLY_TEXT = (
    "This phone can only open and change files in the folders you chose: {folders}. Apps, commands "
    "and accounts stay off. Change this in VOOL Settings on your computer."
)
PHONE_FILES_ONLY_TEXT = (
    "This phone can open and change your files, but apps, commands and accounts stay off. Change this "
    "in VOOL Settings on your computer."
)
PHONE_SYSTEM_AREA_TEXT = (
    "Your phone can't open the system's own folders or your home Library, where keychains, mail and "
    "app settings live. Everything else you allowed stays open to it."
)
CHAT_APP_SYSTEM_AREA_TEXT = (
    "This chat app can't open the system's own folders or your home Library, where keychains, mail "
    "and app settings live. Your other folders stay open to it."
)
PHONE_NO_FOLDERS_TEXT = (
    "This phone has no folders to use yet. Choose folders for it in VOOL Settings on your computer."
)

#: A chat app (Telegram or Discord) reaches files only in folders the owner chose for it, and nothing
#: else on the computer: no apps, commands, accounts, paid lookups or money (core.mobile_companion.bot_runtime).
CHAT_APP_COMPUTER_TEXT = (
    "This chat app can't use files on your computer yet. In VOOL Settings on your computer, open "
    "Phone and chat apps, pick this app's tab, turn on \"Files in chosen folders\" and add the folders."
)


def folder_name(path: Any) -> str:
    """A folder as a phone or chat app shows it: its own name, never the full path on the computer.

    sls, Telegram 2026-11-27: a refusal listed "/Users/<name>/Downloads, /Users/<name>/Documents, ..." in the
    chat app, so the computer's account name and layout left it. The home folder itself is "your home folder"."""
    from pathlib import Path, PurePath

    text = str(path or "").strip()
    if not text:
        return ""
    bare = text.rstrip("/\\")
    if bare in {"", "~"} or bare == str(Path.home()).rstrip("/\\"):
        return "your home folder" if bare else text
    return PurePath(bare.replace("\\", "/")).name or bare


def folder_names(paths: Any) -> str:
    """Chosen folders named for a phone or chat app; a name two folders share keeps its parent ("Work/Notes")."""
    from pathlib import PurePath

    items = [str(p) for p in (paths or ()) if str(p or "").strip()]
    names = [folder_name(p) for p in items]
    shown = []
    for path, name in zip(items, names, strict=True):
        if names.count(name) > 1:
            parent = PurePath(path.rstrip("/\\").replace("\\", "/")).parent.name
            name = f"{parent}/{name}" if parent else name
        shown.append(name)
    return ", ".join(shown)


CHAT_APP_FOLDERS_ONLY_TEXT = (
    "This chat app can only find and send files from the folders you chose: {folders}. Change this "
    "in VOOL Settings on your computer."
)

#: The owner's own organiser, which a chat app may use once the owner turns on "Reminders, calendar,
#: notes and contacts" for it (the ``everyday_tools`` right): every reminder, calendar, note and
#: contact tool VOOL registers, read and write. Each name is a registered tool, not a phrase. What
#: these tools cannot reach stays shut for a chat app: files outside the chosen folders, apps,
#: commands, accounts (email), paid lookups and money. Deleting a contact is classed as the owner's
#: own (its contract changes settings), so it is not here.
REMOTE_GRANT_EVERYDAY = "everyday_tools"
CHAT_APP_EVERYDAY_TOOLS = frozenset({
    "operator.schedule_reminder", "operator.list_reminders", "operator.cancel_reminder", "operator.move_reminder",
    "operator.show_agenda", "operator.check_availability", "operator.list_calendars",
    "operator.search_calendar_event", "operator.inspect_calendar_event", "operator.propose_calendar_event",
    "operator.schedule_calendar_event", "operator.update_calendar_event",
    "operator.save_note", "operator.show_note", "operator.find_notes", "operator.apple_note_read",
    "operator.apple_note_list",
    "contacts.search", "contacts.resolve", "contacts.save", "contacts.update",
})
CHAT_APP_EVERYDAY_TEXT = (
    "This chat app can't use your reminders, calendar, notes or contacts yet. In VOOL Settings on your "
    "computer, open Phone and chat apps, pick this app's tab and turn on \"Reminders, calendar, notes "
    "and contacts\"."
)
#: The owner's connected mail, which a chat app may use once the owner turns on "Read my mail" for it (the
#: ``mail`` right, the owner's choice 2026-11-27; off by default, 30 days at a time). The tools are the registered
#: ``email.*`` ones that a phone's computer right would open, read from their contracts, never from words. What
#: they read is shown in the chat app, so it passes through that service. A send or reply is opened by the right
#: but never covered by it: it asks on the computer (remote_standing_grant), and a draft's approval is the owner's
#: own act there, so no chat app may run it.
REMOTE_GRANT_MAIL = "mail"
CHAT_APP_MAIL_TEXT = (
    "This chat app can't use your mail yet. In VOOL Settings on your computer, open Phone and chat apps, "
    "pick this app's tab and turn on \"Read my mail\"."
)


def _chat_app_mail_tool(intent: str) -> bool:
    name = str(intent or "").strip()
    if not name.startswith("email.") or name.endswith(".approve"):
        return False
    contract = _registered_contract(name)
    return contract is not None and _class_from_contract(name, contract) == REMOTE_GRANT_COMPUTER


def chat_app_mail_allowed(source_context: Any, intent: str) -> bool:
    """Whether this chat-app turn may run the mail tool ``intent`` under the owner's ``mail`` right."""

    if not _chat_app_mail_tool(intent):
        return False
    bot = remote_turn_chat_app(source_context)
    if bot is None:
        return False
    try:
        from core.mobile_companion.policy import enabled

        return enabled(bot, REMOTE_GRANT_MAIL)
    except Exception:
        return False


def _reads_only(intent: str) -> bool:
    contract = _registered_contract(str(intent or "").strip())
    return contract is not None and str(getattr(contract, "side_effect_class", "") or "") == "read_only"


#: A tool no chat-app right opens (apps, commands, accounts, machine-wide searches): said as what it
#: is, never as a missing files switch the owner could turn on and still not get it.
_CHAT_APP_FILE_TOOL_PREFIXES = ("workspace.", "machine.", "pdf.", "file.")
CHAT_APP_COMPUTER_ONLY_TEXT = (
    "I can't do that from this chat app. Apps, commands and your accounts on this computer only work in "
    "VOOL on the computer itself."
)


def chat_app_everyday_allowed(source_context: Any, intent: str) -> bool:
    """Whether this chat-app turn may run ``intent`` under the owner's ``everyday_tools`` right."""

    if str(intent or "").strip() not in CHAT_APP_EVERYDAY_TOOLS:
        return False
    bot = remote_turn_chat_app(source_context)
    if bot is None:
        return False
    try:
        from core.mobile_companion.policy import enabled

        return enabled(bot, REMOTE_GRANT_EVERYDAY)
    except Exception:
        return False

_TRUSTED_REMOTE_DEVICE: contextvars.ContextVar[str] = contextvars.ContextVar("vool_trusted_remote_device", default="")


@contextlib.contextmanager
def trusted_remote_device(device_id: str):
    """Scope in which the chat door stamps ``REMOTE_DEVICE_KEY``. Only in-process code that has
    already verified the phone's sealed request and signature enters it; nothing on the wire can."""

    token = _TRUSTED_REMOTE_DEVICE.set(str(device_id or ""))
    try:
        yield
    finally:
        _TRUSTED_REMOTE_DEVICE.reset(token)


def trusted_remote_device_active() -> bool:
    """Whether a verified phone request (``trusted_remote_device``) is running its turn right now."""

    return bool(_TRUSTED_REMOTE_DEVICE.get())


def stamp_remote_device(source_context: dict[str, Any]) -> None:
    """Called by the chat door after the reserved keys were stripped and owner-local was derived."""

    device_id = _TRUSTED_REMOTE_DEVICE.get()
    if device_id and source_context.get(OWNER_LOCAL_KEY) is not True:
        source_context[REMOTE_DEVICE_KEY] = device_id


def remote_turn_device(source_context: Any) -> dict[str, Any] | None:
    """The live record of the paired phone this turn came from, or ``None``, failing closed."""

    sc = source_context if isinstance(source_context, dict) else {}
    device_id = sc.get(REMOTE_DEVICE_KEY)
    if not isinstance(device_id, str) or not device_id:
        return None
    try:
        from core.mobile_companion.listener import load_settings
        from core.web.api.mobile_companion_api import mobile_companion_service

        if not load_settings().get("enabled"):
            return None
        device = mobile_companion_service().store.device(device_id) or {}
        if device.get("status") != "active" or device.get("kind") == "bot" or not device.get("sealed_protocol"):
            return None
        return device
    except Exception:
        return None


def remote_turn_chat_app(source_context: Any) -> dict[str, Any] | None:
    """The live record of the paired chat app (Telegram or Discord bot) this turn came from, or ``None``.

    The bot worker stamps its own device only after the chat app named the owner's account as the
    sender (its binding). A chat app is never a phone: it holds no right but chat-level ones and, at
    most, files in folders the owner chose (``computer_tools`` with a folder scope).
    """

    sc = source_context if isinstance(source_context, dict) else {}
    device_id = sc.get(REMOTE_DEVICE_KEY)
    if not isinstance(device_id, str) or not device_id.startswith("bot:"):
        return None
    try:
        from core.web.api.mobile_companion_api import mobile_companion_service

        device = mobile_companion_service().store.device(device_id) or {}
        if (
            device.get("status") != "active"
            or device.get("kind") != "bot"
            or (device.get("binding") or {}).get("state") != "bound"
        ):
            return None
        return device
    except Exception:
        return None


def _chat_app_all_folders(device: dict[str, Any]) -> bool:
    """Whether the owner gave this chat app all folders (still files only, never the system's own)."""
    scope = device.get("file_scope")
    return isinstance(scope, dict) and scope.get("mode") == "all" and set(scope) == {"mode"}


def _chat_app_folders(device: dict[str, Any]) -> tuple[str, ...]:
    scope = device.get("file_scope")
    if not isinstance(scope, dict) or scope.get("mode") != "folders":
        return ()
    folders = scope.get("folders")
    if not isinstance(folders, list) or not all(isinstance(item, str) and item for item in folders):
        return ()
    return tuple(folders)


def remote_turn_has_grant(source_context: Any, grant: str) -> bool:
    """Whether the paired phone this turn came from currently holds ``grant``, failing closed.

    A chat app can hold only ``computer_tools``, and only with at least one chosen folder.
    """

    if grant not in REMOTE_GRANT_REFUSAL_TEXT:
        return False
    device = remote_turn_device(source_context)
    if device is None:
        bot = remote_turn_chat_app(source_context) if grant == REMOTE_GRANT_COMPUTER else None
        if bot is None or not (_chat_app_folders(bot) or _chat_app_all_folders(bot)):
            return False
        device = bot
    try:
        from core.mobile_companion.policy import enabled

        return enabled(device, grant)
    except Exception:
        return False


def remote_turn_folders(source_context: Any) -> tuple[str, ...] | None:
    """The folders a phone limited to chosen folders may use, or ``None`` when no folder limit applies.

    Only meaningful once ``computer_tools`` was granted. A record that cannot be read as a valid
    scope limits the phone to no folder at all, never to the whole computer.
    """

    device = remote_turn_device(source_context)
    if device is None:
        bot = remote_turn_chat_app(source_context)
        if bot is not None and _chat_app_all_folders(bot):
            return None
        return _chat_app_folders(bot) if bot is not None else ()
    scope = device.get("file_scope")
    if scope is None:
        return None
    if not isinstance(scope, dict) or scope.get("mode") not in {"all", "files", "folders"}:
        return ()
    if scope["mode"] in {"all", "files"}:
        return None
    folders = scope.get("folders")
    if not isinstance(folders, list) or not all(isinstance(item, str) and item for item in folders):
        return ()
    return tuple(folders)


def turn_may_spend_owner_keys(source_context: Any) -> bool:
    """Only the owner's own session spends the owner's model and search keys; never a phone.

    MONEY RULE (security review 2026-10-29): ``paid_services`` let a phone spend the owner's keys up
    to the computer's caps when the phone had no cap of its own. A phone's ``paid_services`` now
    opens only the web and live lookups that need no key of the owner's.
    """

    return request_is_owner_local(source_context)


#: A chat app's (Telegram, Discord) use of the owner's cloud models, which the owner switches on
#: for that app. Every paid call it makes is reserved against the owner's AI spending limits
#: (core.paid_call_reservation, the same caps the owner's own answers are held to) and booked to the
#: chat app; free cloud models need no reservation. Keyed lookups and money stay off for chat apps.
REMOTE_GRANT_CLOUD_MODELS = "cloud_models"


def chat_app_cloud_allowed(source_context: Any) -> bool:
    """Whether this turn is a chat app's whose owner turned on its cloud models, failing closed."""

    bot = remote_turn_chat_app(source_context)
    if bot is None:
        return False
    try:
        from core.mobile_companion.policy import enabled

        return enabled(bot, REMOTE_GRANT_CLOUD_MODELS)
    except Exception:
        return False


def turn_may_use_owner_models(source_context: Any) -> bool:
    """Whether this turn may send to the owner's cloud models (free, or paid within the spend caps).

    The owner's own session, or a chat app the owner allowed cloud models for. A phone never: its
    turns run on the computer's local models (``turn_may_spend_owner_keys``).
    """

    return request_is_owner_local(source_context) or chat_app_cloud_allowed(source_context)


def remote_turn_lacks(source_context: Any, grant: str) -> bool:
    """True when this turn is remote and its phone does not hold ``grant`` (bots never do)."""

    return turn_is_remote(source_context) and not remote_turn_has_grant(source_context, grant)


def _registered_contract(intent: str) -> Any:
    try:
        from core.capability_graph import ensure_registry_bootstrap
        from core.tool_registry import tool_for_intent

        ensure_registry_bootstrap()
        return tool_for_intent(intent)
    except Exception:
        return None


def _class_from_contract(name: str, contract: Any) -> str:
    surface = str(getattr(contract, "tool_surface", "") or "")
    effect = str(getattr(contract, "side_effect_class", "") or "")
    permissions = {str(item) for item in getattr(contract, "permission_actions", ()) or ()}
    if surface in _MONEY_SURFACES or effect in _MONEY_SIDE_EFFECTS or permissions & _MONEY_PERMISSIONS:
        return _MONEY
    source = str(getattr(contract, "source", "builtin") or "builtin")
    if (name in _OWNER_INTENTS or name.startswith(_OWNER_INTENT_PREFIXES) or effect in _OWNER_SIDE_EFFECTS
            or permissions & _OWNER_PERMISSIONS or source != "builtin" or effect not in _KNOWN_SIDE_EFFECTS):
        return _OWNER
    if name in _PAID_INTENTS:
        return REMOTE_GRANT_PAID
    if name.startswith(_KEYED_INTENT_PREFIXES) or surface in _KEYED_SURFACES or effect in _KEYED_SIDE_EFFECTS:
        return _KEYED
    return REMOTE_GRANT_COMPUTER


def _remote_intent_grant(intent: str) -> str:
    """The phone right that opens ``intent``, or ``_MONEY`` / ``_OWNER`` when no right does."""

    name = str(intent or "").strip()
    if name.startswith(_MONEY_INTENT_PREFIXES):
        return _MONEY
    contract = _registered_contract(name)
    if contract is not None:
        return _class_from_contract(name, contract)
    if name.startswith(_OWNER_INTENT_PREFIXES):
        return _OWNER
    if name.startswith("operator."):
        # The local operator lane (processes, disk, files, notes, calendar, reminders) names kinds
        # that have no contract of their own; the kinds that do are classed above.
        return REMOTE_GRANT_COMPUTER
    # No contract: nothing says what this tool touches, so no phone right opens it.
    return _OWNER


def remote_turn_refusal_text(intent: str, source_context: Any = None) -> str:
    """What the person on the other device reads when ``intent`` was refused for this turn."""

    sc = source_context if isinstance(source_context, dict) else {}
    if not sc.get(REMOTE_DEVICE_KEY):
        # Another device that is not a paired phone or chat app: no right can open this.
        return REMOTE_TURN_REFUSAL_TEXT
    grant = _remote_intent_grant(intent)
    if remote_turn_chat_app(sc) is not None:
        if str(intent or "").strip() in CHAT_APP_EVERYDAY_TOOLS:
            return CHAT_APP_EVERYDAY_TEXT
        if _chat_app_mail_tool(intent):
            return CHAT_APP_MAIL_TEXT
        if grant != REMOTE_GRANT_COMPUTER:
            return REMOTE_TURN_REFUSAL_TEXT
        return remote_grant_refusal_text(sc, grant, intent=intent)
    if grant == _MONEY:
        return REMOTE_MONEY_REFUSAL_TEXT
    if grant == _OWNER:
        return REMOTE_OWNER_ONLY_TEXT
    if grant == _KEYED:
        return REMOTE_KEYED_TEXT
    if (grant == REMOTE_GRANT_COMPUTER and remote_turn_has_grant(sc, grant)
            and _outside_folder_tools(intent, sc)):
        if _phone_scope_mode(sc) == "files":
            return PHONE_FILES_ONLY_TEXT
        return phone_folders_text(remote_turn_folders(sc) or ())
    return REMOTE_GRANT_REFUSAL_TEXT[grant]


def remote_grant_refusal_text(source_context: Any, grant: str, *, intent: str = "") -> str:
    """The words for a turn that lacks ``grant``: a chat app's own, or the phone's."""

    if remote_turn_chat_app(source_context) is not None:
        clean = str(intent or "").strip()
        if clean in CHAT_APP_EVERYDAY_TOOLS:
            return CHAT_APP_EVERYDAY_TEXT
        if _chat_app_mail_tool(clean):
            return CHAT_APP_MAIL_TEXT
        if grant == REMOTE_GRANT_COMPUTER and clean and not clean.startswith(_CHAT_APP_FILE_TOOL_PREFIXES):
            # Only file tools can ever open for a chat app; the files switch would not open this one.
            # Asked before the folders: "how many unread emails?" from a chat app with folders on was
            # told to change its folders (Telegram, 2026-11-27), which no folder choice would answer.
            return CHAT_APP_COMPUTER_ONLY_TEXT
        if remote_turn_has_grant(source_context, grant) and clean and _outside_folder_tools(clean, source_context):
            return CHAT_APP_FOLDERS_ONLY_TEXT.format(folders=folder_names(remote_turn_folders(source_context)))
        return CHAT_APP_COMPUTER_TEXT if grant == REMOTE_GRANT_COMPUTER else REMOTE_TURN_REFUSAL_TEXT
    return REMOTE_GRANT_REFUSAL_TEXT[grant]


def system_area_text(source_context: Any = None) -> str:
    """What the phone (or chat app) reads when a tool would reach the system's own folders."""

    if source_context is not None and remote_turn_chat_app(source_context) is not None:
        return CHAT_APP_SYSTEM_AREA_TEXT
    return PHONE_SYSTEM_AREA_TEXT


def phone_folders_text(folders: tuple[str, ...], source_context: Any = None) -> str:
    """What the phone (or chat app) reads when a tool would reach past the folders the owner chose."""

    if source_context is not None and remote_turn_chat_app(source_context) is not None:
        return CHAT_APP_FOLDERS_ONLY_TEXT.format(folders=folder_names(folders)) if folders else CHAT_APP_COMPUTER_TEXT
    if not folders:
        return PHONE_NO_FOLDERS_TEXT
    return PHONE_FOLDERS_ONLY_TEXT.format(folders=folder_names(folders))


def turn_is_remote(source_context: Any) -> bool:
    """Whether this turn is NOT the owner's own session, failing closed.

    A stamped owner-local state is authoritative, and only an explicit ``True`` is the owner. A turn
    that came through the HTTP service with no stamp (or any value other than ``True``) is remote.
    A context with neither key was built in-process and never crossed the HTTP boundary.
    """

    sc = source_context if isinstance(source_context, dict) else {}
    if OWNER_LOCAL_KEY in sc:
        return sc.get(OWNER_LOCAL_KEY) is not True
    return bool(sc.get(HTTP_INGRESS_KEY))


def remote_turn_tool_refusal(intent: str, source_context: Any) -> str:
    """``""`` when this tool may run for this turn; otherwise why it may not (see turn_is_remote)."""

    if not turn_is_remote(source_context):
        return ""
    if str(intent or "").strip() in REMOTE_TURN_TOOL_INTENTS:
        return ""
    if chat_app_everyday_allowed(source_context, intent) or chat_app_mail_allowed(source_context, intent):
        return ""
    grant = _remote_intent_grant(intent)
    if grant in REMOTE_GRANT_REFUSAL_TEXT and remote_turn_has_grant(source_context, grant):
        if grant == REMOTE_GRANT_COMPUTER and _outside_folder_tools(intent, source_context):
            return PHONE_FOLDERS_ONLY
        if (grant == REMOTE_GRANT_COMPUTER and remote_turn_chat_app(source_context) is not None
                and str(intent or "").strip() not in PHONE_FOLDER_TOOLS):
            # A chat app's files right opens file tools only, whatever folders it holds ("All" too):
            # apps, commands and accounts stay on the computer.
            return "owner_local_required"
        return ""
    return "owner_local_required"


#: What no standing phone or chat-app right covers: these always ask, on the computer (MONEY RULE,
#: secrets, VOOL's own settings and providers, and anything whose effect is not known).
REMOTE_COMPUTER_ONLY_ACTIONS = frozenset({
    "access_secrets", "financial_or_paid_actions", "change_settings", "change_security_settings",
    "change_provider_configuration", "unknown_side_effect",
})


def remote_standing_grant(intent: str, actions: Any, source_context: Any) -> str:
    """The right the owner already gave this phone or chat app that covers ``intent``, or ``""``.

    The owner switches a right on for a device in Settings (Phone and chat apps): "Use tools on my
    computer" with its files, or a chat app's "Reminders, calendar, notes and contacts". That switch
    is the owner's answer for what it covers, so a turn from that device is not asked again, action
    by action, on a computer screen the person on the phone cannot see (the owner, 2026-11-23: "once it is
    given for mobile or socials it should use those permissions instead of asking again on the
    desktop"). Money, secrets, VOOL's own settings and unknown effects are never covered.
    """

    sc = source_context if isinstance(source_context, dict) else {}
    if not turn_is_remote(sc) or not sc.get(REMOTE_DEVICE_KEY):
        return ""
    names = {str(getattr(action, "value", action) or "") for action in (actions or ())}
    if not names or names & REMOTE_COMPUTER_ONLY_ACTIONS:
        return ""
    clean = str(intent or "").strip()
    if remote_turn_tool_refusal(clean, sc):
        return ""
    if chat_app_everyday_allowed(sc, clean):
        return REMOTE_GRANT_EVERYDAY
    if chat_app_mail_allowed(sc, clean):
        # Reading and searching mail is what the switch said; a send or reply asks on the computer.
        return REMOTE_GRANT_MAIL if _reads_only(clean) else ""
    # "Use tools on my computer" (with its files) or "Look things up online": the right that opened
    # this tool for the device at all (remote_turn_tool_refusal above) is the one that answers it.
    grant = _remote_intent_grant(clean)
    if grant in REMOTE_GRANT_REFUSAL_TEXT and remote_turn_has_grant(sc, grant):
        return grant
    return ""


def _outside_folder_tools(intent: str, source_context: Any) -> bool:
    """A phone limited to files (chosen folders, or all its files) may run only the file tools whose
    paths are checked (core.runtime_execution_tools.phone_folder_refusal): apps, commands and accounts
    need "everything"."""

    files_only = remote_turn_folders(source_context) is not None or _phone_scope_mode(source_context) == "files"
    return files_only and str(intent or "").strip() not in PHONE_FOLDER_TOOLS


def _phone_scope_mode(source_context: Any) -> str:
    device = remote_turn_device(source_context)
    scope = (device or {}).get("file_scope")
    return str(scope.get("mode") or "") if isinstance(scope, dict) else ""


def strip_reserved_trust_keys(source_context: Any) -> dict[str, Any]:
    """Return a copy of ``source_context`` with every caller-forgeable trust key removed."""
    sc = dict(source_context) if isinstance(source_context, dict) else {}
    for key in RESERVED_TRUST_KEYS:
        sc.pop(key, None)
    return sc


def request_is_owner_local(source_context: Any) -> bool:
    """Whether this request is from the machine owner's own local session.

    Prefers the server-stamped ``_owner_local`` (authoritative for HTTP requests). When that
    key is absent the request never crossed the HTTP forgery boundary, so the in-process
    ``surface`` is trustworthy and used as the fallback.
    """
    sc = source_context if isinstance(source_context, dict) else {}
    if OWNER_LOCAL_KEY in sc:
        return bool(sc.get(OWNER_LOCAL_KEY))
    if sc.get(HTTP_INGRESS_KEY):
        return False
    surface = str(sc.get("surface") or "").strip().lower()
    return surface in _OWNER_SURFACES


#: Who wrote this turn's user message. A turn an agent sends (an agent team's agent session) carries
#: ``"agent"``: the words are an agent's brief, not the owner speaking, so they never become the owner's memory.
#: Deny-only: any value other than ``"owner"`` or absent counts as not the owner, and claiming ``"owner"``
#: grants nothing (owner-local trust stays the server-stamped flag).
TURN_AUTHOR_KEY = "turn_author"


def turn_author_from_request(body: Any, inbound_source_context: Any = None) -> str:
    """The turn author a request declares, normalised: ``"owner"`` unless the body says otherwise."""

    values = []
    for carrier in (body, inbound_source_context):
        if isinstance(carrier, dict):
            values.append(str(carrier.get(TURN_AUTHOR_KEY) or "").strip().lower())
    declared = [value for value in values if value]
    if any(value != "owner" for value in declared):
        return next(value for value in declared if value != "owner")[:40]
    return "owner"


def turn_is_owner_authored(source_context: Any) -> bool:
    """Whether this turn's user message is the owner's own words (and may become the owner's memory)."""

    sc = source_context if isinstance(source_context, dict) else {}
    return str(sc.get(TURN_AUTHOR_KEY) or "owner").strip().lower() == "owner"


def turn_speaks_for_owner(source_context: Any, session_id: str = "") -> bool:
    """Whether this turn's user message may teach the owner's memory anything.

    Not when the request says an agent wrote it (:func:`turn_is_owner_authored`), and not when an agent team
    holds the session right now (``core.agent_team.gate.is_agent_session``): either way the "user" side is the
    orchestrator's brief for one of the team's agents, and a brief is not the owner speaking. Each signal alone
    is enough, so a turn that lacks the request field is still caught by the binding, and the other way round."""

    if not turn_is_owner_authored(source_context):
        return False
    sc = source_context if isinstance(source_context, dict) else {}
    sid = str(session_id or sc.get("session_id") or sc.get("chat_id") or "").strip()
    if not sid:
        return True
    try:
        from core.agent_team.gate import is_agent_session

        return not is_agent_session(sid)
    except Exception:
        return True


__all__ = [
    "CHAT_APP_EVERYDAY_TOOLS",
    "CHAT_APP_MAIL_TEXT",
    "HTTP_INGRESS_KEY",
    "IN_PROCESS_OWNER_PEER",
    "OWNER_LOCAL_CAPABILITIES",
    "OWNER_LOCAL_KEY",
    "PHONE_FOLDERS_ONLY",
    "PHONE_FOLDER_TOOLS",
    "PHONE_PATH_TOOLS",
    "PHONE_SYSTEM_AREA_TEXT",
    "REMOTE_DEVICE_KEY",
    "REMOTE_GRANT_CLOUD_MODELS",
    "REMOTE_GRANT_COMPUTER",
    "REMOTE_GRANT_EVERYDAY",
    "REMOTE_GRANT_MAIL",
    "REMOTE_GRANT_PAID",
    "REMOTE_TURN_REFUSAL_TEXT",
    "REMOTE_TURN_TOOL_INTENTS",
    "RESERVED_TRUST_KEYS",
    "TURN_AUTHOR_KEY",
    "capability_requires_owner_local",
    "chat_app_cloud_allowed",
    "chat_app_everyday_allowed",
    "chat_app_mail_allowed",
    "execution_peer_host",
    "in_process_owner_extra",
    "in_process_owner_source_context",
    "is_loopback_host",
    "owner_peer_for_turn",
    "phone_folders_text",
    "remote_turn_device",
    "remote_turn_folders",
    "remote_turn_has_grant",
    "remote_turn_lacks",
    "remote_turn_refusal_text",
    "remote_turn_tool_refusal",
    "request_is_owner_local",
    "seal_remote_grant_refusal",
    "stamp_remote_device",
    "strip_reserved_trust_keys",
    "system_area_text",
    "trusted_remote_device",
    "trusted_remote_device_active",
    "turn_author_from_request",
    "turn_is_owner_authored",
    "turn_is_remote",
    "turn_may_spend_owner_keys",
    "turn_may_use_owner_models",
    "turn_speaks_for_owner",
]
