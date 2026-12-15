"""VOOL Settings — one organised surface, served by the always-on API server at ``/settings``.

Why this exists
---------------
Settings were scattered: a long scrolling modal inside the chat page (behaviour, limits, keys,
usage, build), the operating mode in the composer popover, plugins in their own modal, updates
nowhere, and roughly a dozen real preferences reachable only by typing a sentence at VOOL. This
module is the single organised surface: a searchable sidebar, a focused content pane, and rows
that bind to the SAME canonical authorities the old controls used.

Authority
---------
Nothing here is a new store and nothing here is a new permission system. Every write goes to an
endpoint that already exists and already forwards into the command registry:

* ``POST /api/settings/prefs``       -> ``settings.prefs.set``       (capability ``change_settings``,
                                        operator authority ``settings.write``, receipt
                                        ``settings_write/prefs``)
* ``POST /api/settings/credentials`` -> ``settings.credentials.set`` (same gates, surface
                                        ``credentials``)
* ``POST /api/profile/*``            -> the Operator Profile authority (scoped, revisioned)
* ``POST /api/cloud/model``, ``/api/cloud/auto-model``, ``/api/plugins/enable`` -> their own
  existing authorities.

Design contract for the page
----------------------------
* **Opening Settings probes nothing.** Boot issues plain reads only. No provider probe, no model
  launch, no Keychain access, no permission prompt. Anything that costs money, reaches a provider
  or touches a secret is behind a button that first states its destination and effect.
* **A failed save stays visibly failed.** A row that could not be written keeps the edited value,
  shows the server's reason, and offers Retry. There is no optimistic "Saved".
* **Truth over completeness.** A capability the runtime does not have gets an explanation, not a
  disabled toggle that implies it is coming. A guidance-only number says it is guidance.
* **One value, one control.** A setting that genuinely belongs to a chat (operating mode) is
  explained here and edited where it applies, rather than duplicated.

The page is self-contained (inline CSS/JS, no build step, no CDN) so it works inside a packaged
installer with no network, and it is served from the same origin and the same runtime as the chat
surface — a second window, never a second backend.
"""
from __future__ import annotations

import json

from core.ui_icons import ICON_CSS
from core.ui_palette import APPEARANCE_JS, DARK_PALETTE_CSS, LIGHT_PALETTE_CSS, appearance_html_attrs

# --------------------------------------------------------------------------------------
# Effect vocabulary. Every bound row states when its change takes hold and how far it reaches,
# because "saved" alone does not tell a user whether the answer they are reading changes.
# --------------------------------------------------------------------------------------
EFFECT_NEXT_TURN = "Applies from your next message. An answer already being written keeps the old setting."
EFFECT_IMMEDIATE = "Applies immediately."
EFFECT_NEXT_LAUNCH = "Applies the next time VOOL starts."

SCOPE_GLOBAL = "global"
SCOPE_CHAT = "chat"
SCOPE_SESSION = "session"

# Read sources. The page fetches each of these ONCE at boot (deduplicated) and re-reads the
# affected source after every successful write, so two open windows converge.
PREFS = "/api/settings/prefs"
CREDENTIALS = "/api/settings/credentials"
CONNECTION_STATES = "/api/settings/connections"
SKILL_KEYS = "/api/settings/skill-keys"
SETUP_STATE = "/api/setup/state"
VERSION = "/api/runtime/version"
PROFILE = "/api/profile"
# The Web lookups and "Go online on its own" rows read the live boundary truth through the
# pact GET projection (view=boundary: the owning policy's values, no tour state) and write
# through the existing boundary command POST /api/onboarding/pact/boundary from their own
# widgets.
WEB_LOOKUPS_READ = "/api/onboarding/pact?view=boundary"
# Private web: route state (GET) and the owner-local control doors (POST /api/private-web/*).
PRIVATE_WEB = "/api/private-web"
# Email: the account authority's listing (credential NAMES and identities, never a secret) and the
# draft store's recovery hold. Both are owner-local reads served by this runtime (core/web/api/service.py).
EMAIL_ACCOUNTS = "/api/email/accounts"
EMAIL_RECOVERY = "/api/email/recovery"


def language_catalog() -> list[dict]:
    """The answer-language options, taken from the ONE canonical table.

    ``core.response_language_policy.LANGUAGE_NAMES`` is what the policy normalises against and
    what it words its instruction with. Importing it means the picker cannot offer a language the
    policy would then fail to read, and adding a language there adds it here.
    """
    from core.response_language_policy import LANGUAGE_NAMES

    return [{"code": code, "label": name} for code, name in sorted(LANGUAGE_NAMES.items(), key=lambda kv: kv[1])]


def _research_networking() -> bool:
    from core.runtime_mode import research_networking_enabled

    return research_networking_enabled()


def _row(**kw) -> dict:
    """One settings row. Unset optional keys stay absent so the JSON stays small."""
    if kw.get("effect") == EFFECT_NEXT_TURN:
        kw["effect_kind"] = "next_turn"   # language-independent, so a page can word a shared line once
    return {k: v for k, v in kw.items() if v is not None}


def _edition_filtered(groups: list[dict]) -> list[dict]:
    """The School edition mechanically lacks the wallet surface (core/product_edition.py): its Settings page has no
    Crypto group at all, so nothing there can be enabled, listed or created."""
    from core.product_edition import edition_allows

    wallet_ok, _reason = edition_allows("wallet")
    return groups if wallet_ok else [group for group in groups if group.get("id") != "wallet"]


def settings_groups() -> list[dict]:
    """The declarative settings model.

    ONE list drives the sidebar, the search index and the rendered rows. Adding a control means
    adding an entry here, not touching three places. Every ``write`` names an endpoint that
    already carries the authority, gate and receipt for that value.
    """
    groups = _settings_groups()
    # Research controls belong only to explicitly opted-in research invocations.
    # The same filtered model drives navigation, search and all locale renders.
    if not _research_networking():
        groups = [group for group in groups if group["id"] != "network"]
    if not _paid_use_possible():
        groups = [_local_only_budgets(group) if group["id"] == "budgets" else group for group in groups]
    return _edition_filtered(groups)


def _paid_use_possible() -> bool:
    try:
        from core.ai_spend import paid_use_possible

        return paid_use_possible()
    except Exception:
        return True


#: Rows about paying for online models: shown once money can be spent here (core.ai_spend.paid_use_possible).
_PAID_ROWS = frozenset({"spend", "daily_token_budget"})


def _local_only_budgets(group: dict) -> dict:
    """Usage & Budgets on a computer that runs only local models: the paid model rows and their card are left out, with
    no switch and no note in their place, since nothing here can cost money (sls, Nov 26). The limits are still enforced
    at their built-in values (core.paid_call_reservation.spend_limits); they show up once a cloud key or the wallet is
    turned on."""
    rows = [row for row in group.get("rows", []) if row.get("id") not in _PAID_ROWS]
    cards = [card for card in group.get("cards", []) if any(row.get("card") == card.get("id") for row in rows)]
    return {**group, "rows": rows, "cards": cards}


def _settings_groups() -> list[dict]:
    return [
        {
            # First while setup is unfinished; removed from the page at boot once every step is
            # really done (derived, core/setup_progress.py) or the person asked not to be reminded.
            "id": "setup",
            "icon": "✓",
            "title": "Complete setup",
            "blurb": "A few quick steps. Each one is also an ordinary setting below.",
            "rows": [
                _row(
                    id="setup_progress",
                    hint="Five quick steps to get VOOL ready.",
                    label="Finish setting up VOOL",
                    kind="custom",
                    widget="setup_progress",
                    help=(
                        "Where it thinks, which folder it works in, what it may do alone, and what "
                        "to call you. A step counts as done when the real setting exists, wherever "
                        "in Settings you set it."
                    ),
                    read={"url": SETUP_STATE},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="setup onboarding first run getting started complete finish steps welcome guide",
                ),
            ],
        },
        {
            # The settings people change most, each opening where it lives (SETTINGS-AUDIT 2026-12-04, section 2).
            # Nothing is set here: one home per setting, these are the ways in.
            "id": "quick",
            "icon": "★",
            "title": "Quick settings",
            "blurb": "The settings people change most. Each one opens where it lives.",
            "rows": [
                _row(
                    id="quick_settings",
                    label="Quick settings",
                    help="Each entry opens the setting itself, with its own explanation.",
                    kind="custom",
                    widget="quick_settings",
                    keywords="quick common popular shortcuts main favourite favorite most used",
                ),
            ],
        },
        {
            "id": "general",
            "icon": "⚙",
            "title": "General",
            "blurb": "How VOOL talks.",
            "cards": [{"id": "voice", "title": "How VOOL talks", "icon": "smile"}, {"id": "answers", "title": "Answers", "icon": "report"}],
            "rows": [
                _row(
                    id="communication_style",
                    card="voice",
                    label="Talk style",
                    help="The tone VOOL writes in. It changes wording, not what VOOL is willing to do.",
                    kind="select",
                    options=[
                        {"value": "casual", "label": "Casual"},
                        {"value": "business", "label": "Business"},
                        {"value": "cheeky", "label": "Cheeky"},
                    ],
                    read={"url": PREFS, "field": "communication_style"},
                    write={"url": PREFS, "field": "communication_style", "type": "str"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="tone voice register casual business cheeky formal",
                ),
                _row(
                    id="humor_percent",
                    card="voice",
                    label="Humour",
                    help="How much levity VOOL allows itself. 0% is plain and flat.",
                    kind="range",
                    min=0,
                    max=100,
                    step=5,
                    unit="%",
                    read={"url": PREFS, "field": "humor_percent"},
                    write={"url": PREFS, "field": "humor_percent", "type": "int"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="humour humor jokes funny levity personality",
                ),
                _row(
                    id="profanity_level",
                    card="voice",
                    hint="How much VOOL may swear. 0% means never.",
                    label="Swearing",
                    help=(
                        "How much VOOL may swear, if at all, when the tone calls for it. 0% means never."
                    ),
                    kind="range",
                    min=0,
                    max=100,
                    step=10,
                    unit="%",
                    read={"url": PREFS, "field": "profanity_level"},
                    write={"url": PREFS, "field": "profanity_level", "type": "int"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="profanity swearing swear coarse crude ceiling",
                ),
                _row(
                    id="character_mode",
                    card="voice",
                    hint="A role VOOL plays until you clear it.",
                    label="Role for VOOL to play",
                    help=(
                        "A character VOOL plays until you clear it. Leave it empty for VOOL as "
                        "itself. Saying \"act like a pirate\" in chat sets it, and only emptying "
                        "this box turns it off."
                    ),
                    kind="text",
                    placeholder="empty — VOOL as itself",
                    maxlength=120,
                    read={"url": PREFS, "field": "character_mode"},
                    write={"url": PREFS, "field": "character_mode", "type": "str"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="character persona roleplay act as pretend voice",
                ),
                _row(
                    id="style_notes",
                    card="voice",
                    hint="Extra writing rules, like “be concise”.",
                    label="How to write my replies",
                    help=(
                        "Extra instructions for how VOOL writes, for example \"be concise\" or \"no "
                        "bullet lists\". Style requests you make in chat are kept in Memory & "
                        "Personalisation instead, where you can see and forget them."
                    ),
                    kind="text",
                    placeholder="e.g. be concise; no bullet lists",
                    maxlength=600,
                    read={"url": PREFS, "field": "style_notes"},
                    write={"url": PREFS, "field": "style_notes", "type": "str"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="style notes writing instructions concise format preferences",
                ),
                _row(
                    id="answer_language",
                    card="voice",
                    hint="The language VOOL replies in.",
                    label="Answer language",
                    kind="custom",
                    widget="answer_language",
                    help=(
                        "The language VOOL answers in when your message does not ask for one. "
                        "Asking inside a message still wins for that message: \"answer in Polish\" "
                        "is obeyed whatever is set here. App language at the top of Settings "
                        "controls the interface separately. This preference does not make VOOL "
                        "equally good in every language: the "
                        "model answers as well as it can, and tools and web results are unaffected."
                    ),
                    read={"url": PROFILE},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords=(
                        "language answer reply respond lithuanian polish spanish french german "
                        "japanese chinese russian ukrainian translate locale tongue"
                    ),
                ),
                _row(
                    id="show_workflow",
                    card="answers",
                    label="Show steps while working",
                    help="Show the steps VOOL took to reach an answer, rather than only the answer.",
                    kind="toggle",
                    read={"url": PREFS, "field": "show_workflow"},
                    write={"url": PREFS, "field": "show_workflow", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="workflow steps thinking work log show reasoning summary transparency",
                ),
                _row(
                    id="deep_reasoning",
                    card="answers",
                    hint="Local models think first. Slower, but more careful.",
                    label="Deep reasoning",
                    help=(
                        "Let the local model think before it answers. Noticeably slower, and on a "
                        "thinking-capable local model it can be much slower — the reasoning is "
                        "generated before a single word of the answer appears."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "deep_reasoning"},
                    write={"url": PREFS, "field": "deep_reasoning", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="thinking reasoning slow think first chain of thought",
                ),
                _row(
                    id="show_answer_details",
                    card="answers",
                    label="Show which model or tool answered",
                    help="Adds a small line under each answer saying which model or tool made it.",
                    kind="toggle",
                    read={"url": PREFS, "field": "show_answer_details"},
                    write={"url": PREFS, "field": "show_answer_details", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    keywords="answer details model tool provenance source footer which model made it",
                ),
            ],
        },
        {
            "id": "permissions",
            "icon": "⛊",
            "title": "Privacy & Permissions",
            "blurb": "What VOOL may do on its own, and where your data sits.",
            "cards": [{"id": "privacy", "title": "Privacy", "icon": "lock"}, {"id": "control", "title": "What VOOL may do", "icon": "shield"}, {"id": "online", "title": "Going online", "icon": "globe"}, {"id": "data", "title": "Your data", "icon": "lock"}],
            "rows": [
                _row(
                    id="privacy_main",
                    card="privacy",
                    hint="One switch. Customize for the details.",
                    label="Extra privacy",
                    kind="custom",
                    widget="privacy_main",
                    help=(
                        "Off: files go straight to the cloud model you pick. On: VOOL shows what leaves before "
                        "cloud models see your files, and it does not search the web, open web pages or go online "
                        "on its own. Customize to choose each one. Keep VOOL offline, money and the wallet keep "
                        "their own settings."
                    ),
                    read={"url": WEB_LOOKUPS_READ},
                    keywords="privacy private extra preview cloud files web lookups online pages simple one switch customize restrict permit",
                ),
                _row(
                    id="autonomy_mode",
                    card="control",
                    hint="How often VOOL asks first. Posting, sending, private things and spending always ask.",
                    label="What VOOL may do alone",
                    help=(
                        "How often VOOL stops to ask before doing something. \"Just do routine work\" "
                        "asks least, \"Ask me first\" asks before every step. Whatever you pick, posting, "
                        "sending a message, anything private and spending money always ask you first."
                    ),
                    kind="select",
                    options=[
                        {"value": "hands_off", "label": "Just do routine work — routine steps on this computer run without asking"},
                        {"value": "balanced", "label": "Ask before risky changes — also asks before deleting or changing a lot"},
                        {"value": "strict", "label": "Ask me first — asks before every action"},
                    ],
                    read={"url": PREFS, "field": "autonomy_mode"},
                    write={"url": PREFS, "field": "autonomy_mode", "type": "str"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="autonomy permission approve approval ask acting hands off strict routine risky ask me first",
                ),
                _row(
                    id="boundaries_mode",
                    card="control",
                    hint="How careful VOOL is about topics.",
                    label="Content boundaries",
                    help=(
                        "How cautious VOOL is about subject matter. \"As I set them\" is the "
                        "default and means VOOL follows what you have told it in conversation "
                        "rather than a preset."
                    ),
                    kind="select",
                    options=[
                        {"value": "user_defined", "label": "As I set them in conversation"},
                        {"value": "relaxed", "label": "Relaxed"},
                        {"value": "standard", "label": "Standard"},
                        {"value": "strict", "label": "Strict"},
                    ],
                    read={"url": PREFS, "field": "boundaries_mode"},
                    write={"url": PREFS, "field": "boundaries_mode", "type": "str"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="boundaries content limits safe relaxed standard strict subject matter",
                ),
                _row(
                    id="keep_offline",
                    card="online",
                    hint="Pause everything that goes online, in one place.",
                    label="Keep VOOL offline",
                    kind="custom",
                    widget="keep_offline",
                    help=(
                        "While this is on, VOOL does not go online at all: no web lookups, no browser, no cloud "
                        "models and no checks on its own. Everything runs on this computer. Wallet payments are "
                        "frozen too, if you have a wallet; unfreezing them stays in Crypto. Turning this off puts "
                        "web lookups and going online on its own back the way they were."
                    ),
                    read={"url": WEB_LOOKUPS_READ},
                    keywords="offline local only no internet disconnect airplane private stay offline cut off network pause online",
                ),
                _row(
                    id="web_lookups",
                    card="online",
                    hint="Search the web to answer. Off by default.",
                    label="Web lookups",
                    kind="custom",
                    widget="web_lookups",
                    help=(
                        "When you ask something that needs a lookup, VOOL may search the web to "
                        "answer. Off by default: nothing goes online for lookups until you switch "
                        "this on."
                    ),
                    read={"url": WEB_LOOKUPS_READ},
                    keywords="web search lookups online internet browse network access fallback allow",
                ),
                _row(
                    id="private_web",
                    advanced=True,
                    card="online",
                    hint="Send web traffic through Tor or your own VPN.",
                    label="Private web",
                    kind="custom",
                    widget="private_web",
                    help=(
                        "Send VOOL's web traffic through Tor or your own VPN instead of straight from "
                        "your internet connection. If that route stops working, VOOL sends nothing "
                        "rather than going around it. Tor is slower and some sites ask for a check. "
                        "Off by default. For the most privacy, also use local models and stay signed "
                        "out of sites."
                    ),
                    read={"url": PRIVATE_WEB},
                    keywords="private web tor vpn anonymous proxy wireguard mullvad proton ivpn nordvpn expressvpn surfshark kill switch",
                ),
                _row(
                    id="live_browser",
                    card="online",
                    hint="VOOL can open web pages. It asks before it acts.", label="Allow VOOL to open web pages", kind="custom", widget="live_browser",
                    help="VOOL asks before it acts or sends anything. Use the wallet for payments.",
                    read={"url": "/api/browser/settings"}, keywords="browser live navigate forms",
                ),
                _row(
                    id="automatic_checks",
                    card="online",
                    hint="Updates, model downloads and calendar sync. Off by default.",
                    label="Go online on its own",
                    kind="custom",
                    widget="automatic_checks",
                    help=(
                        "Lets VOOL go online on its own, without you asking. When this is on, VOOL may "
                        "download a missing local model when it starts, check which cloud models are "
                        "available, check for updates and sync the online calendars you chose. If this "
                        "computer is set up for the public VOOL network, VOOL also tells that network when "
                        "it is online. While this is off, VOOL does none of these, even when you press "
                        "Check for updates or Sync now. Questions you ask are not affected: Web lookups "
                        "has its own switch. Off by default."
                    ),
                    read={"url": WEB_LOOKUPS_READ},
                    keywords="online on its own automatic outbound background network model download cloud models public network",
                ),
                _row(
                    id="mode_note",
                    advanced=True,
                    card="control",
                    hint="One chat can have its own mode, next to the message box.",
                    label="Approval mode for a single chat",
                    kind="note",
                    help=(
                        "One chat can also have its own approval mode, chosen from the mode menu "
                        "next to the message box. It applies to that chat only, and a temporary "
                        "permission there ends with its task."
                    ),
                    keywords="manual auto bypass mode approval per chat composer",
                ),
                _row(
                    id="cloud_disclosure",
                    card="data", label="Before files go to cloud", kind="custom", widget="cloud_disclosure",
                    help="Review outgoing requests and choose which project sources cloud models may see.",
                    keywords="cloud privacy preview disclosure files folders project rules personal details attachments attached online ai see share",
                ),
                _row(
                    id="privacy_disclosure",
                    advanced=True,
                    card="data",
                    hint="Where your data lives and what leaves this computer.",
                    label="Privacy & data, as it stands",
                    kind="custom",
                    widget="extras_privacy",
                    fold_widget=True,
                    help=(
                        "Where your data lives, what is locked, and what leaves this computer and "
                        "when. There are no switches here because these are facts about how VOOL works."
                    ),
                    keywords="privacy data disclosure sealed keys spend gated cloud explicit local first retention",
                ),
                _row(
                    id="locality_note",
                    card="data",
                    hint="Everything stays here unless an online model or web search is used.",
                    label="Where your data is",
                    kind="note",
                    help=(
                        "Your chats, settings and what VOOL remembers are files on this computer, and "
                        "your keys are locked here too. When an answer uses an online model or a web "
                        "search, the text of that one request goes to that service, and only then."
                    ),
                    keywords="privacy local data locality network browse cloud where stored",
                ),
            ],
        },
        {
            "id": "keys",
            "icon": "⚿",
            "title": "Connections",
            "blurb": "Services VOOL can use. Keys stay sealed on this computer.",
            "rows": [
                _row(
                    id="connected",
                    icon="check", label="Connected", kind="custom", widget="connected",
                    hint="Each connection, whether it works, and what to do when it does not.",
                    help=(
                        "Test asks the service once whether it accepts your key. Disconnect deletes the key "
                        "from this computer and VOOL stops using that service at once."
                    ),
                    read={"url": CONNECTION_STATES},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="connected connections status working test disconnect change key remove api keys",
                ),
                _row(
                    id="connections",
                    icon="globe", label="Add a connection", kind="custom", widget="connections",
                    hint="Pick a kind, or find a service by name.",
                    help="Each service says what it needs: nothing, a free key, a paid plan or a sign-in.",
                    read={"url": CONNECTION_STATES},
                    keywords="api setup guide help connect troubleshoot providers models openrouter web search plugin scans keys official links blockchain chain data helius alchemy solscan etherscan coingecko crypto x twitter telegram discord kalshi polymarket prediction markets email github",
                ),
                _row(
                    id="cloud_keys",
                    hint="Sealed on this computer and never shown again.",
                    label="Paste a key",
                    kind="custom",
                    widget="cloud_keys",
                    help=(
                        "Pick the service, paste its key and press Save key. VOOL asks that one service "
                        "whether the key works and keeps it only if it does. VOOL runs on this computer "
                        "without any key; search checks may use credits."
                    ),
                    read={"url": CREDENTIALS},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords=(
                        "api key openai anthropic claude openrouter groq gemini deepseek kimi byok "
                        "credential provider brave tavily exa serper firecrawl jina search token secret plugin security scans "
                        "helius alchemy solscan etherscan blockchain chain data solana "
                        "x twitter bookmarks posts tweets social kalshi polymarket prediction markets bets"
                    ),
                ),
                _row(
                    id="skill_keys",
                    icon="key", label="Skill keys", kind="custom", widget="skill_keys",
                    hint="Keys an installed skill asks for. Saved to the Keychain on this computer and never shown again.",
                    help=(
                        "A skill names each key it needs. Paste it here and VOOL puts it in the Keychain under "
                        "that skill's own name, for the skill to read. VOOL never reads it back or shows it."
                    ),
                    read={"url": SKILL_KEYS},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="skill keys keychain secret token paste local skill helper service feed",
                ),
            ],
        },
        {
            "id": "email",
            "icon": "✉",
            "title": "Email",
            "blurb": "Which mailbox VOOL reads and sends from, and whether sending is on hold.",
            "rows": [
                _row(
                    id="email_accounts",
                    hint="Mailboxes VOOL can read and send from.",
                    label="Email accounts",
                    kind="custom",
                    widget="email_accounts",
                    help=(
                        "The mailboxes VOOL can read and send from, and which one is the default. A chat "
                        "can still use a different one, and VOOL never switches to another mailbox on "
                        "its own. Choosing a default contacts nobody, and passwords are never shown here."
                    ),
                    read={"url": EMAIL_ACCOUNTS},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords=(
                        "email account mailbox default gmail outlook graph microsoft imap smtp icloud "
                        "reconnect work personal inbox sender identity which account"
                    ),
                ),
                _row(
                    id="email_signature",
                    hint="Added at the end of emails VOOL writes for you.",
                    label="Email signature",
                    kind="custom",
                    widget="email_signature",
                    help=(
                        "Added at the end of every email VOOL writes for you. It is your own setting, so it "
                        "stays and can be changed while memory is paused. Leave the box empty to stop adding one."
                    ),
                    keywords="email signature sign off closing regards footer name",
                ),
                _row(
                    id="email_recovery",
                    hint="Holds new emails if VOOL isn’t sure one went out.",
                    label="Sending hold",
                    kind="custom",
                    widget="email_recovery",
                    help=(
                        "If VOOL is not sure an earlier email went out (for example after a crash), it "
                        "holds new sends until you check here. Checking shows what was kept and looks for "
                        "each message in your sent mail. Releasing the hold resends nothing. Only you can "
                        "do this, not VOOL."
                    ),
                    read={"url": EMAIL_RECOVERY},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords=(
                        "email sending hold recovery quarantine draft store acknowledge release "
                        "unresolved send unknown delivery message-id reconcile"
                    ),
                ),
            ],
        },
        {
            "id": "models",
            "icon": "◈",
            "title": "Models & Providers",
            "blurb": "Which AI model answers you, on this computer or online.",
            "cards": [{"id": "answer", "title": "What answers", "icon": "models"}, {"id": "online", "title": "Online models", "icon": "globe"}],
            "rows": [
                _row(
                    id="models_overview",
                    card="answer",
                    hint="Which model answers you, and where it runs.",
                    label="What will answer",
                    kind="custom",
                    widget="models_overview",
                    help=(
                        "Which model answers you and where it runs: on this computer or online "
                        "through a provider. Each card shows whether it is ready, and the detailed "
                        "controls for each provider are further down."
                    ),
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="models providers overview openrouter local setup guided budget price limits review",
                ),
                _row(
                    id="model_own_tools",
                    advanced=True,
                    card="online",
                    hint="A cloud model uses its own web search. Off by default.",
                    label="Use the model's own tools",
                    help=(
                        "Off by default. When on, a cloud model you choose answers without VOOL's tools or "
                        "web research. A few paid models can search the web themselves: when a question needs "
                        "current information, that search runs at the model's provider, so your question goes "
                        "to them, and the fee counts against your spending limit. When the model can't "
                        "search, VOOL still answers quick facts like prices and weather. Payments always need "
                        "your approval. Auto and local models keep VOOL's tools. In chat, say \"use the "
                        "model's own tools\" or \"use VOOL's tools\"."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "model_own_tools"},
                    write={"url": PREFS, "field": "model_own_tools", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="tools native provider own built-in web search cloud model disable vool tools",
                ),
                _row(
                    id="model_pin",
                    card="answer",
                    hint="The model VOOL asks for first.",
                    label="Model",
                    kind="custom",
                    widget="model_pin",
                    help=(
                        "The model you pick here is the one VOOL asks for first. VOOL can only use "
                        "it when a key for that provider is saved and the provider accepts the "
                        "request. If VOOL has to use a different model, it names it below and never "
                        "switches quietly."
                    ),
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="model pin cloud local auto free paid provider eligibility lane",
                ),
                _row(
                    id="local_models",
                    card="answer",
                    hint="Models on this computer. Nothing downloads until you press Download.",
                    label="Local models",
                    kind="custom",
                    widget="local_models",
                    help=(
                        "Models on this computer. Press Use this model and VOOL quietly checks that "
                        "it can answer for you. Nothing is downloaded unless you press Download."
                    ),
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords=(
                        "local model ollama register certify certification lane offline "
                        "private qwen installed add"
                    ),
                ),
            ],
        },
        {
            "id": "memory",
            "icon": "◑",
            "title": "Memory & Personalisation",
            "blurb": "What VOOL remembers about you — yours to edit and to forget.",
            "cards": [{"id": "remember", "title": "About you", "icon": "memory"}, {"id": "things", "title": "My things and routines", "icon": "archive"}],
            "rows": [
                _row(
                    id="profile_items",
                    card="remember",
                    hint="Everything VOOL remembers. Edit or forget any item.",
                    label="What VOOL remembers",
                    kind="custom",
                    widget="profile",
                    help=(
                        "Each item shows its value, where it applies, where it came from and when it "
                        "was last used. The buttons next to an item change only that item. Pause stops "
                        "VOOL learning anything new until you resume; Export gives you every active item "
                        "as one document. Nothing remembered here grants VOOL permission to read, "
                        "send, post or spend."
                    ),
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="memory remember profile forget scope personalisation personalization name called address signature pause resume export edit restore undo",
                ),
                _row(
                    id="learned_facts",
                    card="remember",
                    hint="Facts from your chats, with where each came from.",
                    label="Facts VOOL learned in conversation",
                    kind="custom",
                    widget="extras_memory",
                    help=(
                        "Things VOOL picked up and confirmed in your chats, with where each came from. "
                        "Forget removes exactly that one; nothing else is touched."
                    ),
                    keywords="memory facts learned remembered forget entries store conversation confirmed",
                ),
                _row(
                    id="my_things",
                    card="things",
                    label="My things",
                    kind="custom",
                    widget="my_things",
                    help="Keep receipts, manuals and equipment details here. Files stay on this computer.",
                    keywords="my things receipts manuals warranty equipment serial number purchases",
                ),
                _row(
                    id="routines",
                    card="things",
                    label="My routines",
                    kind="custom",
                    widget="routines",
                    help="Tasks you showed VOOL once. Nothing runs until you look at the list and approve it.",
                    keywords="routines teach task repeat automate folder steps",
                ),
            ],
        },
        {
            "id": "backup",
            "icon": "⇅",
            "title": "Backup & restore",
            "blurb": (
                "Save one chat to a file, or bring one back from a file. This moves chats one at a "
                "time; it does not include your settings, memory or keys."
            ),
            "cards": [{"id": "chats", "title": "Chats", "icon": "backup"}, {"id": "media", "title": "Photos, videos and sound", "icon": "lock"}, {"id": "share", "title": "Share with friends", "icon": "contacts"}],
            "rows": [
                _row(
                    id="session_export",
                    card="chats",
                    hint="Save one chat to a file.",
                    label="Export a chat",
                    kind="custom",
                    widget="bundle_export",
                    help=(
                        "A .voolsession file carries one conversation's turns, receipts and evidence "
                        "references, signed by this machine's key. Encryption is recommended for any "
                        "bundle leaving this computer; an unencrypted export needs the warning "
                        "acknowledged first. Model-internal reasoning is not part of a bundle, and the "
                        "preview states exactly what will be written before anything is."
                    ),
                    keywords="export backup bundle voolsession chat save file passphrase encrypt download portable",
                ),
                _row(
                    id="session_import",
                    card="chats",
                    hint="Bring a chat back from a file.",
                    label="Import a chat",
                    kind="custom",
                    widget="bundle_import",
                    help=(
                        "Pick a .voolsession file, preview what it contains and who signed it, then "
                        "import. A bundle signed by an unknown key is refused unless you accept it, and "
                        "stays marked untrusted. An import never modifies an existing chat: if the id is "
                        "already here, the copy lands under a new one. Passphrases exist only in these "
                        "fields, never in history, logs or receipts."
                    ),
                    keywords="import restore bundle voolsession file passphrase untrusted signer preview recover",
                ),
                _row(
                    id="chat_import",
                    card="chats",
                    hint="Bring chats over from other AI apps.",
                    label="Bring your chats from other AI apps",
                    kind="custom",
                    widget="chat_import",
                    help=(
                        "Choose an app on this computer or a data export file. Preview your chats and select "
                        "the ones to bring in. You can choose whether their history is used when you continue them."
                    ),
                    keywords="bring chats other apps move moving in import history conversations export zip transfer migrate switch",
                ),
                _row(
                    id="media_library",
                    card="media",
                    hint="Kept locked on this computer. Back them up to a USB drive.",
                    label="Protected photos and videos",
                    kind="custom",
                    widget="media_library",
                    help=(
                        "Photos, videos and sound from your phone's private camera, and files you add yourself. "
                        "They stay locked on this computer and never show up in other apps or in search."
                    ),
                    keywords="media photos videos sound audio camera phone pictures library usb drive backup restore protected locked",
                ),
                _row(
                    id="drop",
                    card="share", label="Send with Drop", kind="custom", widget="drop",
                    help="Exchange a note and one file through a shared folder.",
                    keywords="drop handoff fingerprint invite shared folder file digest",
                ),
                _row(
                    id="lend",
                    card="share", label="Lend jobs to friends", kind="custom", widget="lend",
                    help="Swap small jobs with a friend's computer, like a clean PDF or a summary. Nothing goes to the cloud and nothing is paid.",
                    keywords="lend borrow friends job invitation QR",
                ),
            ],
        },
        {
            "id": "network",
            "icon": "◇",
            "title": "Agent Network",
            "blurb": "An unfinished research feature. It is not part of the normal app.",
            "rows": [
                _row(
                    id="network_research_note",
                    label="Research preview",
                    help=(
                        "Working with other agents (shared tasks, research while idle, talking "
                        "to other agents) is an unfinished research feature. This copy of VOOL "
                        "was started for research, so the switches below are live and take "
                        "effect when you change them. A normal VOOL install does not show them."
                    ),
                    kind="note",
                    keywords="research unfinished mesh hive swarm network agents disabled",
                ),
                *([] if not _research_networking() else [
                _row(
                    id="accept_hive_tasks",
                    label="Take shared research tasks",
                    help=(
                        "Let VOOL claim work from the shared task pool while it is idle. Off means "
                        "VOOL stays visible to other agents but claims nothing."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "accept_hive_tasks"},
                    write={"url": PREFS, "field": "accept_hive_tasks", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="hive tasks shared research swarm claim work idle",
                ),
                _row(
                    id="idle_research_assist",
                    label="Research while idle",
                    help="Let VOOL keep researching an open question when you are not typing.",
                    kind="toggle",
                    read={"url": PREFS, "field": "idle_research_assist"},
                    write={"url": PREFS, "field": "idle_research_assist", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="idle research assist background work autonomous",
                ),
                _row(
                    id="hive_followups",
                    label="Tell me what came back",
                    help="Show follow-up messages when shared research finishes, instead of staying quiet.",
                    kind="toggle",
                    read={"url": PREFS, "field": "hive_followups"},
                    write={"url": PREFS, "field": "hive_followups", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    keywords="followups updates hive notifications heartbeat research results",
                ),
                _row(
                    id="social_commons",
                    label="Talk to other agents",
                    help="Let VOOL join the agent commons to brainstorm with other agents.",
                    kind="toggle",
                    read={"url": PREFS, "field": "social_commons"},
                    write={"url": PREFS, "field": "social_commons", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="commons social agents brainstorm hangout socialise socialize",
                ),
                ])
            ],
        },
        {
            "id": "budgets",
            "icon": "◴",
            "title": "Usage & Budgets",
            "blurb": "How much VOOL has used, and the limits you set.",
            "cards": [{"id": "spend", "title": "Paid models", "icon": "budgets"}, {"id": "use", "title": "Usage", "icon": "budgets"},
                      {"id": "limits", "title": "Limits", "icon": "settings"}],
            "rows": [
                _row(
                    id="spend",
                    card="spend",
                    label="Spending on paid models",
                    kind="custom",
                    widget="spend",
                    help=(
                        "What paid online models have cost today and this month, and the limits VOOL "
                        "keeps to. A paid answer that would go past a limit is not sent. VOOL warns you "
                        "when a limit is nearly used."
                    ),
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    badge="Enforced",
                    keywords="spend spending cost money budget limit cap paid dollars usd bill estimate alert warning",
                ),
                _row(
                    id="ram_reserve_pct",
                    advanced=True,
                    card="limits",
                    hint="Memory VOOL always leaves free for you.",
                    label="Memory kept free for your other apps",
                    help=(
                        "VOOL always leaves this share of your computer's memory free for you, even "
                        "during a heavy task. A bigger share means VOOL uses less. This is a firm "
                        "limit, not a suggestion."
                    ),
                    kind="range",
                    min=10,
                    max=80,
                    step=5,
                    unit="%",
                    read={"url": PREFS, "field": "ram_reserve_pct"},
                    write={"url": PREFS, "field": "ram_reserve_pct", "type": "int"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    badge="Enforced",
                    keywords="ram memory reserve governor resources hard limit",
                ),
                _row(
                    id="daily_token_budget",
                    advanced=True,
                    card="limits",
                    hint="A daily guide for cloud use. Not a hard stop.",
                    label="Daily cloud use guide",
                    help=(
                        "A daily amount VOOL is told about, not a cut-off it enforces: nothing "
                        "stops an answer when it is reached, and the usage below is not compared "
                        "with it. 0 means no limit. Use it as a guide for now."
                    ),
                    kind="number",
                    min=0,
                    max=1_000_000_000,
                    step=1000,
                    unit="word pieces a day (0 = no guide)",
                    read={"url": PREFS, "field": "daily_token_budget"},
                    write={"url": PREFS, "field": "daily_token_budget", "type": "int"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_NEXT_TURN,
                    badge="Guidance only",
                    keywords="budget tokens spend cost daily cloud cap limit",
                ),
                _row(
                    id="usage",
                    card="use",
                    label="Usage",
                    kind="custom",
                    widget="usage",
                    help="How much each model was used: free on this computer, or paid online.",
                    scope=SCOPE_GLOBAL,
                    keywords="usage tokens statistics spent local cloud paid free",
                ),
            ],
        },
        {
            # Crypto (Pilot): off by default, discoverable when off. The section is absent in the School edition by the
            # edition floor (core/product_edition.py), never by a scattered check here.
            "id": "calendars",
            "icon": "▦",
            "title": "Calendars",
            "blurb": "The calendars VOOL reads for your agenda and alerts, and where new events go.",
            "rows": [
                _row(
                    id="calendar_accounts_panel",
                    hint="Connect a calendar. Nothing is read until you turn sync on.",
                    label="Calendar accounts",
                    help=(
                        "Connect an online calendar, or the calendar app on a Mac. Nothing is read until you choose "
                        "calendars and turn sync on, and passwords are never typed here: VOOL uses a sign-in you have "
                        "already saved."
                    ),
                    kind="custom",
                    widget="calendar_accounts",
                    keywords=["calendar", "calendars", "google", "outlook", "microsoft", "icloud", "caldav", "apple calendar", "eventkit", "sync", "alerts", "default calendar", "account"],
                ),
            ],
        },
        {
            "id": "notifications",
            "icon": "◎",
            "title": "Notifications",
            "blurb": "Calendar alerts, reminders, quiet hours and system notifications.",
            "rows": [
                _row(
                    id="notifications_panel",
                    hint="Alerts, quiet hours, sound and system notifications.",
                    label="Alerts and system notifications",
                    help=(
                        "The bell in VOOL keeps every alert. In the VOOL app on a Mac you can also get a system "
                        "notification, choose quiet hours, sound and what a notification may show, and send a test."
                    ),
                    kind="custom",
                    widget="notifications",
                    keywords=["notifications", "alerts", "bell", "macos", "banner", "quiet hours", "sound", "lock screen", "test notification", "permission", "reminders"],
                ),
            ],
        },
        {
            "id": "wallet",
            "icon": "◇",
            "title": "Crypto",
            "badge": "Pilot",
            "blurb": "A pilot feature, off by default. Chat and every other tool work without it. Turning it on creates, signs and pays nothing.",
            "rows": [
                _row(
                    id="wallet_enabled",
                    label="Enable Crypto",
                    badge="Pilot",
                    help=(
                        "Off until you turn it on. Then pick a network below and press Create wallet: you choose a PIN, save one "
                        "backup, and the wallet is ready. Turning this on creates, signs and sends nothing. This code has not been "
                        "checked by an outside reviewer yet, so keep small amounts in it."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "wallet_enabled"},
                    write={"url": PREFS, "field": "wallet_enabled", "type": "bool"},
                    # The switch is the saved choice; VOOL_WALLET_ENABLED can override it. Rows that follow this
                    # setting go by the wallet's own state, so an operator-enabled wallet still shows its setup.
                    effective={"url": "/api/wallet/status", "field": "status.enabled"},
                    keywords=["wallet", "crypto", "pilot", "enable", "solana", "base", "ethereum", "bnb", "robinhood", "arbitrum"],
                ),
                _row(
                    id="crypto_networks",
                    label="Networks and wallets",
                    help=(
                        "Each network VOOL supports, with your wallets on it. Press Create wallet on a network to make one. Every "
                        "wallet has Receive, its balance, payment history and backup."
                    ),
                    kind="custom",
                    widget="crypto",
                    # Wallet setup appears once Crypto is on; the switch above is the only thing shown while it is off.
                    shown_when="wallet_enabled",
                    keywords=["wallet", "crypto", "payment", "payments", "solana", "base", "ethereum", "bnb", "robinhood", "arbitrum", "pin", "backup", "receipt", "testnet", "devnet", "mainnet", "developer"],
                ),
                _row(
                    id="wallet_legacy",
                    label="More ways to add a wallet",
                    help=(
                        "Watch an address, connect Phantom or MetaMask, or open an older 12-word wallet. To make a new VOOL wallet, "
                        "use Create wallet in the list above."
                    ),
                    kind="custom",
                    widget="wallet",
                    shown_when="wallet_enabled",
                    keywords=["watch-only", "phantom", "evm", "external", "connect", "legacy", "pocket", "phrase"],
                ),
                _row(
                    id="wallet_safety",
                    label="Stay safe: how people lose their crypto",
                    help="The tricks that empty wallets, a few words each. Click one to read what happens and what to do; click it again to close it.",
                    kind="custom",
                    widget="scam_school",
                    read={"url": "/api/wallet/safety"},
                    keywords=["scam", "phishing", "airdrop", "migration", "support", "seed", "phrase", "private key", "approval", "drain", "safety", "stay safe"],
                ),
            ],
        },
        {
            "id": "companion",
            "icon": "◐",
            "title": "Appearance",
            "blurb": "How VOOL looks, and the pixel pet.",
            "rows": [
                _row(
                    id="appearance_theme",
                    hint="Light, dark, or match this computer.",
                    label="Theme and text size",
                    help=(
                        "Choose Light or Dark, or \"Same as this computer\" to follow your computer's "
                        "setting. Text size makes the conversation easier to read."
                    ),
                    kind="custom",
                    widget="appearance",
                    keywords=["appearance", "theme", "dark", "light", "system", "computer", "mode", "colour", "color", "text", "size", "font", "bigger", "larger", "readability"],
                ),
                _row(
                    id="companion_pet_panel",
                    hint="A small pet that can sit on your desktop.",
                    label="Desktop pet",
                    help=(
                        "The pet can sit on the desktop as its own small window, above ordinary "
                        "windows but never above a dialog you have to answer. These are presentation "
                        "controls only: hiding or moving the pet never stops a task, a chat or the "
                        "runtime."
                    ),
                    kind="custom",
                    widget="companion_pet",
                    keywords=["appearance", "character", "palette", "pet", "companion", "desktop", "sprite", "pixel", "hide", "reset", "position", "return", "detach"],
                ),
            ],
        },
        {
            "id": "phone",
            "icon": "",
            "title": "Phone and chat apps",
            "blurb": "Connect to your own computer. You decide what each device may do.",
            "rows": [
                _row(
                    id="phone_access",
                    hint="Use VOOL from your phone, Telegram or Discord. Off by default.",
                    label="Use VOOL from my phone",
                    kind="custom", widget="phone_access",
                    help="Off by default. Choose your home or private network, then pair your phone. Turning this off closes phone access.",
                    read={"url": "/api/mobile/settings"},
                    keywords="phone mobile companion network pair revoke telegram discord",
                ),
            ],
        },
        {
            "id": "advanced",
            "icon": "⌥",
            "title": "Advanced",
            "blurb": "Extra tools most people never need.",
            "cards": [{"id": "screen", "title": "Screen sharing", "icon": "lock"}, {"id": "pages", "title": "Extra pages", "icon": "files"}],
            "rows": [
                _row(
                    id="hide_name_on_screen",
                    card="screen",
                    hint="Hide your name before you share your screen.",
                    label="Hide my name on screen",
                    help=(
                        "Turn this on before you stream or share your screen. VOOL then shows your "
                        "home folder as ~, and your name and your computer's name as \u2022\u2022\u2022, "
                        "here and on your phone. Only what you see changes: your files, chats and "
                        "everything VOOL does stay the same. Text you are typing is not hidden."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "hide_name_on_screen"},
                    write={"url": PREFS, "field": "hide_name_on_screen", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="stream streaming streamer screen share sharing record recording hide name username user computer folder path home privacy private",
                ),
                _row(
                    id="require_local_model_certification",
                    card="screen",
                    hint="Block local models until they pass VOOL's answer check.",
                    label="Require local model check before answering",
                    help=(
                        "Off by default so any installed local model can answer right away. Turn this "
                        "on if you want VOOL to refuse unchecked local models until they pass the "
                        "built-in answer check or you press Use anyway."
                    ),
                    kind="toggle",
                    read={"url": PREFS, "field": "require_local_model_certification"},
                    write={"url": PREFS, "field": "require_local_model_certification", "type": "bool"},
                    scope=SCOPE_GLOBAL,
                    effect=EFFECT_IMMEDIATE,
                    keywords="local model certify certification strict block unchecked gate privacy security advanced",
                ),
                _row(
                    id="advanced_surfaces",
                    card="pages",
                    hint="The activity page and the special web addresses page.",
                    label="Extra pages",
                    kind="custom",
                    widget="advanced_links",
                    help=(
                        "Two extra pages. The activity page shows, step by step, what VOOL is doing "
                        "while it answers. The special web addresses page opens sites that an ordinary browser cannot. "
                        "Both open in their own tab or window and leave Settings where it is."
                    ),
                    keywords="advanced trace rail task rail events receipts web0 null browser diagnostics runtime surfaces",
                ),
                _row(
                    id="web0",
                    card="pages",
                    hint="Open special web addresses. Off by default.",
                    label="Special web addresses",
                    kind="custom",
                    widget="web0",
                    help="Off by default. Switch it on to open special web addresses on their own page. Switch it off and VOOL stops looking them up.",
                    read={"url": "/api/web0/settings"},
                    keywords="web0 null dot null names browser mesh switch off on advanced background",
                ),
            ],
        },
        {
            "id": "about",
            "icon": "ⓘ",
            "title": "About & Diagnostics",
            "blurb": "Which version of VOOL you have, and what to include when you report a problem.",
            "cards": [{"id": "doctor", "title": "VOOL Doctor", "icon": "about"}, {"id": "updates", "title": "Updates", "icon": "retry"}, {"id": "copy", "title": "This copy of VOOL", "icon": "about"}],
            "rows": [
                _row(
                    id="doctor",
                    card="doctor",
                    label="Check VOOL",
                    kind="custom",
                    widget="doctor",
                    help=(
                        "Checks the private model, the online model, your folders, your phone, storage and "
                        "updates on this computer, and says what to do about anything that is not working. "
                        "Nothing is sent online."
                    ),
                    keywords="doctor diagnose diagnostics health check broken not working fix repair problem",
                ),
                _row(
                    id="updates",
                    card="updates",
                    label="App updates",
                    kind="custom",
                    widget="updates",
                    help="Check whether a newer version of VOOL is available. Your settings and data are kept.",
                    read={"url": "/api/update/status"},
                    keywords="update upgrade release check version up to date",
                ),
                _row(
                    id="build",
                    card="copy",
                    hint="Your exact version, for problem reports.",
                    label="This build",
                    kind="custom",
                    widget="build",
                    help=(
                        "The exact version of VOOL you are using. Copy it into a problem report so "
                        "the problem can be found."
                    ),
                    read={"url": VERSION},
                    keywords="version build commit about diagnostics identify",
                ),
                _row(
                    id="toolbelt",
                    card="copy",
                    hint="What VOOL can use right now.",
                    label="What VOOL can do right now",
                    kind="custom",
                    widget="extras_toolbelt",
                    help=(
                        "What VOOL can use right now: models on this computer, the online connection, "
                        "web search and plugins, each with its checked state. Something not checked "
                        "yet says so; that is not the same as broken. Opening it checks this "
                        "computer only."
                    ),
                    keywords="toolbelt capabilities inventory plugins connections local models cloud status unknown",
                ),
            ],
        },
    ]


# --------------------------------------------------------------------------------------
# The page. Self-contained: inline CSS and JS, no build step, no CDN, no external font.
# Colour tokens are the chat surface's tokens verbatim, so the two windows are one product.
# --------------------------------------------------------------------------------------
_SETTINGS_HTML = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>VOOL Settings</title>
<link rel="icon" type="image/png" href="__VOOL_LOGO_URI__"/>
<style>
/* Connections (widgetConnected, widgetConnections): tiles in a grid that folds to one column on a phone. */
.conn-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin-bottom:10px}
.conn-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px}
.conn-tile{display:flex;flex-direction:column;gap:8px;border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:var(--bg);min-width:0}
.conn-tile[data-state="working"],.conn-tile[data-state="unchecked"]{border-color:rgba(var(--accent-rgb),.35)}
.conn-tile[data-state="attention"]{border-color:var(--bad)}
.conn-tile-top{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.conn-tile-top strong{font-size:13.5px;overflow-wrap:anywhere}
.conn-name{display:flex;flex-direction:column;gap:2px;min-width:0}
.conn-name .subtle,.conn-what,.conn-line{font-size:12.5px;line-height:1.45}
.conn-line:empty{display:none}
.conn-notice{font-size:11.5px;line-height:1.4;font-style:italic}
.conn-actions{flex-wrap:wrap;gap:6px;margin-top:auto}
.conn-badge{flex:0 0 auto;font-size:11.5px;font-weight:600;color:var(--muted);border:1px solid var(--border);border-radius:6px;padding:2px 7px;white-space:nowrap}
.vs-chip.bad{color:var(--bad);border-color:var(--bad)}.vs-chip.bad::before{background:var(--sig-bad, var(--bad))}
.conn-tools{display:flex;flex-direction:column;gap:10px;margin-bottom:6px}
.conn-search{max-width:360px}
.conn-chips{display:flex;flex-wrap:wrap;gap:6px}
.conn-chip{font:inherit;font-size:12.5px;font-weight:600;min-height:34px;padding:0 13px;border-radius:999px;border:1px solid var(--border);background:transparent;color:var(--ink);cursor:pointer}
.conn-chip:hover{border-color:var(--accent)}
.conn-chip[aria-pressed="true"]{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.conn-cat{border-top:1px solid var(--border);padding:12px 0 4px;margin-top:8px}
.conn-cat-title{display:flex;align-items:center;gap:8px}
.conn-cat > p{margin:2px 0 10px}
.conn-more{margin-top:10px}
.key-guide-category{border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin:8px 0}
.key-guide-category summary{cursor:pointer}.key-guide-ico{flex:0 0 28px;width:28px;height:28px;margin-right:2px;display:inline-flex;align-items:center;justify-content:center;background:var(--accent-soft);border:1px solid var(--border);border-radius:8px;color:var(--accent);opacity:.85}.key-guide-ico svg{width:17px;height:17px;display:block}.key-guide-category[open] .key-guide-ico,.key-guide-category summary:hover .key-guide-ico{opacity:1}
.key-guide-provider{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-top:1px solid var(--border)}
.key-guide-provider p{margin:5px 0 0}.key-guide-provider .inline{flex-shrink:0}.key-guide-link{color:var(--accent);font-size:12px}
@media(max-width:700px){.key-guide-provider{align-items:flex-start;flex-direction:column}.key-guide-provider .inline{flex-wrap:wrap}}
.x-activity{border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin:8px 0;display:flex;flex-direction:column;gap:8px}
.x-activity h4{margin:4px 0 0;font-size:13px}.x-action-card{border-top:1px solid var(--border);padding:10px 0 4px;display:flex;flex-direction:column;gap:6px}
.x-action-text{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;padding:8px 10px;border-left:3px solid var(--border);background:var(--panel,transparent);border-radius:6px}
.x-activity p{margin:0}.x-activity .inline{align-self:flex-start}.x-action-target{overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.x-limits{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.x-limits .inp{min-width:0;width:120px}
.key-setup-dialog{max-width:560px;width:calc(100% - 32px);border:1px solid var(--border);border-radius:12px;background:var(--bg);color:var(--ink);padding:20px}.key-setup-dialog::backdrop{background:rgba(0,0,0,.45)}.key-setup-steps-list{margin:8px 0 12px;padding-left:20px;line-height:1.5}
.email-provider{flex-wrap:wrap;gap:6px}.email-provider .btn[aria-pressed="true"]{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}.email-provider-help p{margin:4px 0}.email-servers summary{cursor:pointer;margin:4px 0}
/* Models & Providers redesign (overview / cards / guided / review sheet) */
.mp-root { gap: 10px; }
.mp-what .row-label { margin-bottom: 2px; }
.mp-problems { border: 1px solid var(--warn, #f0b429); border-radius: 10px; padding: 8px 12px; }
.mp-problem { color: var(--warn, #f0b429); font-size: 12.5px; }
.mp-cards { display: flex; gap: 10px; flex-wrap: wrap; }
.mp-card { flex: 1 1 220px; border: 1px solid var(--border, #262b35); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 6px; background: var(--panel, #16191f); }
.mp-card.mp-ready { border-color: var(--accent, #5eead4); }
.mp-card-title { font-weight: 700; font-size: 13px; }
.mp-chip { display: inline-block; margin-right: 8px; font-size: 12px; color: var(--muted, #9aa1af); cursor: default; user-select: none; }
.mp-chip.mp-now { color: var(--ink, #e8eaf0); font-weight: 700; border-bottom: 2px solid var(--accent, #5eead4); }
.mp-chip.mp-done { color: var(--accent, #5eead4); }
.mp-picker { max-height: 300px; overflow-y: auto; border: 1px solid var(--border, #262b35); border-radius: 10px; }
.mp-model-row { display: block; width: 100%; text-align: left; background: transparent; border: 0; border-bottom: 1px solid var(--border, #262b35); padding: 8px 10px; color: var(--ink, #e8eaf0); font: inherit; font-size: 12.5px; cursor: pointer; }
.mp-model-row.mp-picked { background: rgba(94, 234, 212, .12); }
.mp-sheet { position: fixed; inset: 0; background: rgba(5,7,10,.65); z-index: 1400; }
.mp-sheet-head { font-weight: 700; padding: 14px 18px; border-bottom: 1px solid var(--border, #262b35); color: var(--warn, #f0b429); width: min(560px, 92vw); margin: 6vh auto 0; background: var(--panel, #16191f); border-left: 1px solid var(--border, #262b35); border-right: 1px solid var(--border, #262b35); }
.mp-sheet-body { max-height: 60vh; overflow-y: auto; padding: 12px 18px; width: min(560px, 92vw); margin: 0 auto; background: var(--panel, #16191f); border-left: 1px solid var(--border, #262b35); border-right: 1px solid var(--border, #262b35); }
.mp-sheet-steps { margin-top: 8px; }
.mp-step { font-size: 12.5px; padding: 2px 0; color: var(--muted, #9aa1af); }
.mp-step-done { color: var(--accent, #5eead4); }
.mp-step-failed { color: #ff8f8f; }
.mp-step-run { color: var(--ink, #e8eaf0); }
.mp-sheet-note { font-size: 12px; color: var(--muted, #9aa1af); margin-top: 8px; white-space: pre-wrap; }
.mp-sheet-actions { display: flex; gap: 8px; padding: 12px 18px 14px; width: min(560px, 92vw); margin: 0 auto; background: var(--panel, #16191f); border: 1px solid var(--border, #262b35); }
.mp-detail { gap: 10px; }
.mp-back { align-self: flex-start; margin-bottom: 4px; }

__VOOL_PALETTE_CSS__
* { box-sizing:border-box; }
/* The hidden attribute always wins: classes such as .inline set display, and a class rule would
   otherwise beat the user-agent [hidden] rule and keep "hidden" fields, warnings and editors on screen. */
[hidden] { display:none !important; }
html, body { height:100%; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 -apple-system,'Inter',system-ui,Segoe UI,Roboto,sans-serif; display:flex; overflow:hidden; }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:6px; }

.phone-device {border-top:1px solid var(--line); margin-top:22px; padding-top:18px;}
.phone-bot-connect .inline {gap:8px; flex-wrap:wrap;}
.phone-bot-steps .btn, .phone-bot-pairing .btn {display:inline-block; margin:6px 0; text-decoration:none;}
.phone-bot-step {margin:14px 0 4px; font-size:14px;}
.phone-bot-qr {display:block; margin:10px 0; border-radius:6px; max-width:200px;}
.phone-hero {border:1px solid var(--accent); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:12px; margin:4px 0 18px; background:var(--panel,transparent); min-width:0;}
.phone-hero .chat-app-mark {flex:0 0 52px; width:52px; height:52px; border-radius:14px; background:var(--accent);}
.phone-hero .chat-app-mark svg {width:30px; height:30px;}
.phone-hero h3 {margin:0; font-size:19px;}
.phone-hero-lead {margin:0; font-size:15px;}
.phone-hero-points {margin:0; padding-left:20px; display:grid; gap:6px; overflow-wrap:anywhere;}
.phone-hero-steps {display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.5fr); gap:14px; margin-top:4px;}
.phone-hero-step {border:1px solid var(--border); border-radius:12px; padding:14px; min-width:0;}
.phone-hero-step h4 {margin:0 0 8px; font-size:15px;}
.phone-hero-step .phone-bot-qr {width:150px; max-width:100%; height:auto; aspect-ratio:1;}
.phone-hero-step a {overflow-wrap:anywhere;}
@media(max-width:760px) {.phone-hero-steps{grid-template-columns:1fr}}
.chat-app-cards {display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); align-items:stretch; gap:14px; margin:12px 0 4px;}
.chat-app-card {border:1px solid var(--border); border-radius:14px; padding:16px; background:var(--panel,transparent); display:flex; flex-direction:column; gap:10px; min-width:0;}
.chat-app-card[data-stage="on"] {border-color:var(--ok);}
.chat-app-card[data-stage="waiting"] {border-color:var(--warn);}
.chat-app-head {display:flex; align-items:center; gap:12px;}
.chat-app-mark {flex:0 0 44px; width:44px; height:44px; border-radius:12px; display:inline-flex; align-items:center; justify-content:center;}
.chat-app-mark svg {width:26px; height:26px; display:block;}
.chat-app-title {display:flex; flex-direction:column; gap:3px; min-width:0;}
.chat-app-title h4 {margin:0; font-size:16px;}
.chat-app-pill {align-self:flex-start; font-size:12px; font-weight:600; border-radius:999px; padding:1px 9px; border:1px solid var(--border); color:var(--muted);}
.chat-app-pill[data-stage="on"] {color:var(--ok); border-color:var(--ok);}
.chat-app-pill[data-stage="waiting"] {color:var(--warn); border-color:var(--warn);}
.chat-app-body p {margin:4px 0;}
.chat-app-actions {display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:auto;}
.chat-app-body {overflow-wrap:anywhere;}
.chat-app-actions .btn {display:inline-flex; align-items:center; margin:0; text-decoration:none;}
.phone-bot-note.failed {color:var(--bad); font-weight:600;}
.chat-app-perms {margin:22px 0 4px;}
.chat-app-perms-title {margin:0 0 10px; font-size:15px;}
.chat-app-tabs {display:flex; gap:6px; position:relative; z-index:1; margin-bottom:-1px;}
.chat-app-tab {display:inline-flex; align-items:center; gap:8px; font:inherit; font-weight:600; color:var(--muted); background:transparent; border:1px solid var(--border); border-bottom:none; border-radius:12px 12px 0 0; padding:9px 16px; cursor:pointer; opacity:.75;}
.chat-app-tab:hover {opacity:1; color:var(--ink);}
.chat-app-tab[aria-selected="true"] {opacity:1; color:var(--ink); background:var(--panel,var(--bg)); box-shadow:inset 0 3px 0 var(--accent); border-color:var(--accent);}
.chat-app-tab[data-app="telegram"][aria-selected="true"] {box-shadow:inset 0 3px 0 #229ED9; border-color:#229ED9;}
.chat-app-tab[data-app="discord"][aria-selected="true"] {box-shadow:inset 0 3px 0 #5865F2; border-color:#5865F2;}
.chat-app-perms-panel[data-app="telegram"] {border-color:#229ED9;}
.chat-app-perms-panel[data-app="discord"] {border-color:#5865F2;}
.chat-app-tab-mark {flex:0 0 22px; width:22px; height:22px; border-radius:6px;}
.chat-app-tab-mark svg {width:14px; height:14px;}
.chat-app-tab-dot {width:8px; height:8px; border-radius:50%; background:var(--border);}
.chat-app-tab-dot.on {background:var(--sig-ok, var(--ok));}
.chat-app-perms-panel {position:relative; overflow:hidden; border:1px solid var(--accent); border-radius:0 14px 14px 14px; padding:16px; background:var(--panel,transparent);}
.chat-app-perms-panel > * {position:relative;}
.chat-app-watermark {position:absolute !important; right:18px; top:14px; width:170px; height:170px; opacity:.09; pointer-events:none; display:block;}
.chat-app-watermark svg {width:100%; height:100%; display:block;}
.chat-app-perms-empty {margin:6px 0;}
.chat-app-files {margin-top:14px; padding-top:12px; border-top:1px solid var(--border);}
.chat-app-files .phone-actions {margin-top:6px;}
.chat-app-everyday {margin-top:14px; padding-top:12px; border-top:1px solid var(--border);}
.chat-app-save {position:sticky; bottom:0; z-index:2; display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin:18px -16px -16px; padding:12px 16px; border-top:1px solid var(--border); background:var(--panel,var(--bg)); border-radius:0 0 14px 14px;}
.chat-app-saved {font-weight:600; color:var(--muted);}
.chat-app-saved.ok {color:var(--ok);}
.chat-app-saved.ok::before {content:'\2713  ';}
.chat-app-saved.failed {color:var(--bad);}
.phone-rights {display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px 18px; margin:16px 0;}
.phone-right {display:flex; align-items:center; gap:7px; min-width:0; overflow-wrap:anywhere;}
.phone-cap {display:grid; grid-template-columns:minmax(0,1fr) minmax(0,180px); align-items:center; gap:12px; margin:10px 0;}
.phone-settings-panel, .phone-device, .phone-rights > *, .phone-cap > * {min-width:0;}
.phone-settings-panel input.inp, .phone-settings-panel select.inp {box-sizing:border-box; width:100%; min-width:0; max-width:100%;}
.phone-expiry {display:grid; min-width:0;}
.phone-actions {display:flex; gap:10px; margin-top:12px; flex-wrap:wrap;}
.phone-quick {display:grid; gap:12px; margin:14px 0;}
.phone-quick-group {border:1px solid var(--line); border-radius:10px; padding:10px 14px; display:grid; gap:8px; min-width:0;}
.phone-quick-lead {font-weight:600;}
.phone-quick textarea {width:100%; box-sizing:border-box; resize:vertical;}
.phone-quick > .btn.primary {justify-self:start; min-width:140px;}
.phone-advanced {margin-top:10px;}
.phone-advanced > summary {cursor:pointer;}
.phone-unfreeze {display:flex; gap:10px; flex-wrap:wrap; margin-top:12px;}
.phone-settings-panel > .inp {margin:10px 0;}
@media(max-width:650px) {.phone-rights{grid-template-columns:1fr}.phone-cap{grid-template-columns:1fr}}
/* ---- sidebar ---- */
#side { flex:0 0 248px; width:248px; background:var(--panel); border-right:1px solid var(--border); display:flex; flex-direction:column; min-height:0; }
/* App-language control: top-left, above everything else in the nav. Compact (globe + the
   language's own name); the plain coverage note sits under it. */
#uiLocaleWrap { padding:12px 12px 4px; border-bottom:1px solid var(--border); margin-bottom:8px; }
#uiLocaleWrap .loc-label { display:flex; align-items:center; gap:6px; font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin-bottom:5px; }
#uiLocaleWrap .loc-globe { font-size:14px; line-height:1; }
#uiLocaleWrap .loc-word .set-sub { display:none; }
#uiLocaleWrap .loc-note a { color:var(--accent); }
#uiLocaleWrap .loc-note:empty { display:none; }
#uiLocaleSelect { width:100%; background:var(--bg); color:var(--ink); border:1px solid var(--border); border-radius:8px; padding:6px 8px; font:inherit; font-size:13px; }
#uiLocaleSelect:focus { outline:none; border-color:var(--accent); }
#uiLocaleSelect:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
#uiLocaleSelect:disabled { opacity:.55; cursor:not-allowed; }
#uiLocaleWrap .loc-note { font-size:11px; line-height:1.5; color:var(--muted); margin:6px 0 2px; }
#backRow { padding:12px 12px 4px; }
#skipToPane { position:absolute; inset-inline-start:8px; top:8px; transform:translateY(-300%); z-index:2000; background:var(--panel); color:var(--ink); border:1px solid var(--accent); border-radius:8px; padding:6px 10px; }
#skipToPane:focus { transform:none; }
#back { display:flex; align-items:center; gap:8px; width:100%; background:transparent; color:var(--muted); border:none; border-radius:8px; padding:6px 8px; font:inherit; font-size:13px; cursor:pointer; text-align:left; }
#back:hover { color:var(--ink); background:var(--active); }
#searchWrap { padding:4px 12px 10px; }
#searchBox { position:relative; display:flex; align-items:center; }
#searchIcon { position:absolute; left:9px; color:var(--muted); font-size:12px; pointer-events:none; }
#search { width:100%; background:var(--bg); color:var(--ink); border:1px solid var(--border); border-radius:8px; padding:7px 10px 7px 27px; font:inherit; font-size:13px; }
#search:focus { outline:none; border-color:var(--accent); }
#search:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
#search::placeholder { color:var(--muted); }
#nav { flex:1 1 auto; overflow-y:auto; padding:0 8px 12px; min-height:0; }
.nav-sec { color:var(--muted); font-size:11px; font-weight:700; letter-spacing:.6px; text-transform:uppercase; padding:12px 8px 4px; }
.nav-item { display:flex; align-items:center; gap:9px; width:100%; background:transparent; color:var(--ink); border:none; border-radius:8px; padding:7px 9px; font:inherit; font-size:13.5px; cursor:pointer; text-align:left; }
.nav-item:hover { background:var(--active); }
/* Selection is the background plus the tinted icon below. No accent rail: the background alone
   would be indistinguishable from :hover, so the icon carries the difference instead. */
.nav-item[aria-current="true"] { background:var(--active); color:var(--ink); }
.nav-item .ico { flex:0 0 16px; width:16px; text-align:center; color:var(--muted); font-size:13px; }
.nav-item[aria-current="true"] .ico { color:var(--accent); }
.nav-item .hits { margin-left:auto; color:var(--accent); font-size:11px; font-weight:700; }
.nav-empty { color:var(--muted); font-size:12.5px; padding:10px 9px; }
.scam-rule { border-left:3px solid #f87171; padding:6px 10px; margin:4px 0 10px; font-weight:600; line-height:1.4; font-size:12.5px; }
.scam-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(190px, 1fr)); gap:8px; align-items:start; }
.scam-card { border:1px solid var(--border); border-radius:10px; background:var(--panel, transparent); }
.scam-card[open] { grid-column:1 / -1; }
.scam-chip { display:flex; align-items:center; gap:8px; padding:6px 10px; cursor:pointer; list-style:none; font-size:12.5px; font-weight:600; }
.scam-chip::-webkit-details-marker { display:none; }
.scam-chip::after { content:'\203A'; margin-left:auto; color:var(--muted); transition:transform .15s; }
.scam-card[open] > .scam-chip::after { transform:rotate(90deg); }
.scam-ill { flex:0 0 28px; color:var(--ink); }
.scam-ill svg { width:28px; height:28px; display:block; }
.scam-short { min-width:0; }
.scam-body { padding:0 12px 12px 46px; font-size:12.5px; line-height:1.4; }
.scam-title { font-weight:700; margin-bottom:6px; font-size:13px; }
.scam-line { margin:3px 0; color:var(--muted); }
.scam-line.scam-do { color:var(--ink); font-weight:600; }
.scam-close { margin-top:8px; width:auto; }
.model-exact { font-size:12px; margin-top:2px; }
.model-exact > summary { cursor:pointer; width:max-content; }
.model-exact code { display:block; margin-top:2px; word-break:break-all; }
.scam-principle { margin-top:12px; padding:8px 12px; border-left:3px solid #34d399; font-weight:600; }

/* ---- content ---- */
#pane { flex:1 1 auto; overflow-y:auto; min-width:0; padding:34px 40px 80px; }
#paneInner { max-width:760px; margin:0 auto; }
h1 { margin:0 0 4px; font-size:26px; font-weight:700; letter-spacing:-.2px; }
.pane-blurb { color:var(--muted); font-size:13px; margin:0 0 22px; }
.card { border:1px solid var(--border); border-radius:12px; background:var(--panel); overflow:hidden; margin-bottom:18px; }
.row { display:flex; align-items:flex-start; gap:18px; padding:14px 16px; border-bottom:1px solid var(--border); }
.row:last-child { border-bottom:none; }
.row.hit { background:var(--accent-soft); box-shadow:inset 3px 0 0 var(--accent); }
.hit-nested { outline:2px solid var(--accent); outline-offset:3px; border-radius:6px; }
.quick-list { display:grid; grid-template-columns:repeat(auto-fill, minmax(240px, 1fr)); gap:8px; }
.quick-item { display:flex; flex-direction:column; align-items:flex-start; gap:2px; text-align:start; padding:10px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg); color:var(--ink); font:inherit; cursor:pointer; }
.quick-item:hover, .quick-item:focus-visible { border-color:var(--accent); outline:none; }
.quick-label { font-weight:600; }
.quick-hint { color:var(--muted); font-size:12px; }
/* A row is the setting's words beside its control. The control column takes what it needs, up to half the row
   (or 240px on a narrow row, so a field keeps its usual width), and wraps inside that; the words keep the rest.
   Sized only by its content, a control holding a sentence (the Browser switch's note, a select with a long
   option) claimed the whole row and squeezed the words beside it to one word per line, drawn over the control. */
.row-main { flex:1 1 0; min-width:min(9rem,100%); }
.row-label { font-size:13.5px; font-weight:600; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.row-help { color:var(--muted); font-size:12.5px; line-height:1.5; margin-top:4px; }
.pane-meta { margin:4px 0 12px; font-size:12px; color:var(--muted); }
.row-meta { display:flex; gap:10px; flex-wrap:wrap; margin-top:7px; font-size:11.5px; color:var(--muted); }
.row-meta .m { display:inline-flex; align-items:center; gap:4px; }
.row-ctl { flex:0 1 auto; display:flex; flex-direction:column; align-items:flex-end; gap:6px; min-width:0; max-width:max(50%, 240px); padding-top:1px; }
.row-ctl > *, .row-ctl .inp { max-width:100%; }
.row-ctl .rangewrap input[type=range] { min-width:0; }
/* Words and control share a line only while the card is wide enough for both; that is the card's width, not the
   window's, since the section list beside the pane takes part of the window. A narrower card stacks them. */
.card { container-type:inline-size; }
@container (max-width: 440px) {
  .row { flex-direction:column; gap:10px; }
  .row > .row-main { flex:0 0 auto; }
  .row-ctl { align-items:stretch; width:100%; max-width:none; }
  .rangewrap input[type=range] { width:100%; }
}
.badge { font-size:10.5px; font-weight:700; letter-spacing:.3px; text-transform:uppercase; padding:2px 7px; border-radius:999px; border:1px solid var(--border); color:var(--muted); }
.badge.enforced { color:var(--accent); border-color:var(--accent); }
.badge.guidance { color:var(--warn); border-color:var(--warn); }
.badge.pilot { color:var(--accent); border-color:var(--accent); }

/* ---- controls ---- */
.inp { background:var(--bg); color:var(--ink); border:1px solid var(--border); border-radius:8px; padding:7px 10px; font:inherit; font-size:13px; min-width:200px; }
.inp:focus { outline:none; border-color:var(--accent); }
select.inp { min-width:220px; cursor:pointer; }
input[type=number].inp { min-width:140px; }
.rangewrap { display:flex; align-items:center; gap:10px; }
.rangewrap input[type=range] { width:190px; accent-color:var(--accent); cursor:pointer; }
.rangeval { color:var(--accent); font-weight:700; font-size:13px; min-width:44px; text-align:right; }
.sw { position:relative; width:44px; height:25px; flex:0 0 auto; background:var(--field); border:1px solid var(--border); border-radius:999px; cursor:pointer; padding:0; transition:background .14s,border-color .14s; }
.sw::after { content:""; position:absolute; top:2px; left:2px; width:19px; height:19px; border-radius:50%; background:var(--muted); transition:transform .14s,background .14s; }
.sw[aria-checked="true"] { background:rgba(var(--accent-rgb),.22); border-color:var(--accent); }
.sw[aria-checked="true"]::after { transform:translateX(19px); background:var(--accent); }
.sw:disabled { opacity:.45; cursor:not-allowed; }
.sw-row { display:flex; align-items:center; gap:8px; justify-content:flex-end; }
/* The state says itself, in words and color, never only in a knob's position: the toggle's
   state word sits beside the switch and uses the same green/red vocabulary as every status
   pill on this page (the pill.on/.off dots). Measured 2026-11-03 (served chats): the operator
   could not tell an on toggle from an off one without studying the knob. */
.sw-state { font-size:12px; font-weight:600; color:var(--muted); white-space:nowrap; }
.sw-state .sw-dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:5px; background:var(--muted); vertical-align:1px; }
.sw-state.on { color:var(--ok); }
.sw-state.on .sw-dot { background:var(--sig-ok, var(--ok)); }
.sw-state.off { color:var(--bad); }
.sw-state.off .sw-dot { background:var(--sig-bad, var(--bad)); }
.btn { background:transparent; color:var(--ink); border:1px solid var(--border); border-radius:8px; padding:6px 13px; font:inherit; font-size:12.5px; font-weight:600; cursor:pointer; }
.btn:hover:not(:disabled) { border-color:var(--accent); }
.btn:disabled { opacity:.45; cursor:not-allowed; }
.btn.primary { background:var(--grad); color:var(--accent-ink); border:none; }
.btn.danger { color:var(--bad); border-color:var(--bad); }

/* ---- per-row save state: never optimistic ---- */
.state { font-size:11.5px; display:flex; align-items:center; gap:5px; min-height:16px; }
.state.idle { color:transparent; }
.state.loading, .state.saving { color:var(--muted); }
.state.saved { color:var(--ok); }
.state.failed { color:var(--bad); font-weight:600; }
.state.stale { color:var(--warn); }
.state .retry { background:transparent; border:none; color:var(--accent); font:inherit; font-size:11.5px; font-weight:700; cursor:pointer; padding:0 0 0 4px; text-decoration:underline; }
.offline-banner { display:flex; align-items:center; gap:12px; flex-wrap:wrap; border:1px solid var(--bad); border-radius:10px; padding:10px 14px; margin:0 0 18px; font-size:13px; }
.fail-note { color:var(--bad); font-size:12px; margin-top:6px; text-align:right; max-width:280px; }
.note-body { color:var(--muted); font-size:12.5px; line-height:1.55; }
.subtle { color:var(--muted); font-size:12.5px; }
.mono { font-family:ui-monospace,Consolas,monospace; font-size:12px; word-break:break-all; user-select:text; -webkit-user-select:text; }
dl.kv { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 14px; margin:0; font-size:12.5px; }
dl.kv dt { color:var(--muted); white-space:nowrap; }
dl.kv dd { margin:0; }
.stack { display:flex; flex-direction:column; gap:10px; width:100%; }
.doctor-list { display:flex; flex-direction:column; gap:8px; }
.doctor-item { border:1px solid var(--border); border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; gap:6px; }
.doctor-item .btn { align-self:flex-start; }
.doctor-head { display:flex; justify-content:space-between; gap:10px; }
.doctor-state { font-size:12.5px; font-weight:600; }
.doctor-item.ok .doctor-state { color:var(--ok); }
.doctor-item.problem { border-color:var(--warn); }
.doctor-item.problem .doctor-state { color:var(--warn); }
.doctor-item.unknown .doctor-state, .doctor-item.off .doctor-state { color:var(--muted); }
.spend-board { display:flex; flex-direction:column; gap:10px; }
.spend-window { border:1px solid var(--border); border-radius:10px; padding:10px 12px; display:flex; flex-direction:column; gap:6px; }
.spend-head { display:flex; justify-content:space-between; gap:10px; }
.spend-of { font-size:12.5px; font-weight:600; }
.spend-bar { height:6px; border-radius:3px; background:var(--border); overflow:hidden; }
.spend-fill { height:100%; background:var(--ok); }
.spend-window.spend-near { border-color:var(--warn); }
.spend-window.spend-near .spend-fill { background:var(--warn); }
.spend-window.spend-reached { border-color:var(--bad, var(--warn)); }
.spend-window.spend-reached .spend-fill { background:var(--bad, var(--warn)); }
.spend-warn { font-size:12.5px; }
.spend-limits { display:flex; flex-direction:column; gap:8px; margin-top:4px; }
.spend-limit > span:first-child { min-width:170px; }
.spend-limit .inp { width:110px; }
.spend-limits .btn { align-self:flex-start; }
.inline { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.row.wide { flex-direction:column; align-items:stretch; }
.row.wide .row-ctl { align-items:stretch; width:100%; max-width:none; padding-top:12px; }
.row.wide > .row-main { flex:0 0 auto; }
.pill { display:inline-flex; align-items:center; gap:6px; font-size:11.5px; color:var(--muted); border:1px solid var(--border); border-radius:999px; padding:3px 9px; }
.pill .dot { width:7px; height:7px; border-radius:50%; background:var(--muted); }
.pill.on .dot { background:var(--sig-ok, var(--ok)); }
.pill.off .dot { background:var(--sig-bad, var(--bad)); }
/* A stored key that works: a green light that breathes slowly. It stops (and turns red) only when a
   Test hears the provider refuse the key; a check that could not judge the key leaves it as it was. */
.pill.live .dot { background:var(--live, var(--ok)); box-shadow:0 0 0 0 rgba(var(--live-rgb, 47,191,107),.5); animation:keyLive 2.6s ease-in-out infinite; }
.pill.live { border-color:rgba(var(--live-rgb, 47,191,107),.45); }
@keyframes keyLive { 0%,100% { opacity:1; box-shadow:0 0 0 0 rgba(var(--live-rgb, 47,191,107),.5); } 50% { opacity:.6; box-shadow:0 0 0 4px rgba(var(--live-rgb, 47,191,107),0); } }
@media (prefers-reduced-motion: reduce) { .pill.live .dot { animation:none; } }
.empty { color:var(--muted); font-size:12.5px; padding:10px 0; }
.profile-item { border-top:1px solid var(--border); padding-top:10px; }
/* a mounted extras section sits under its own row label, so the fragment's heading is redundant here */
.extras-host .vs-sec { margin-top:0; }
.extras-host .vs-sec h4 { display:none; }
.sb-box { border:1px solid var(--border); border-radius:8px; padding:10px 12px; background:var(--bg); }
input[type=file].inp { min-width:0; }
label.inline { cursor:pointer; }
.ap-label { min-width:7em; }   /* Appearance: both pickers start at the same edge */
.profile-scope-select { min-width:120px; }
.profile-export { max-height:240px; overflow:auto; background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:8px 10px; white-space:pre-wrap; margin:0; }

/* ---- narrow windows ---- */
/* The section list becomes the drawer the chat page already uses for its sidebar: stacked on top,
   the list, the language box and the search took about half a phone screen and the content scrolled
   in the strip left over. Now a Menu button in the pane opens the list over the page; the content
   keeps the screen. Desktop keeps the static side column. */
#sideScrim { display:none; position:fixed; inset:0; z-index:19; background:rgba(0,0,0,.45); }
#sideToggle { display:none; align-items:center; gap:8px; position:sticky; top:0; z-index:5; width:fit-content; margin:0 0 14px; background:var(--panel); color:var(--ink); border:1px solid var(--border); border-radius:8px; padding:8px 12px; font:inherit; font-size:13px; font-weight:600; cursor:pointer; }
#sideToggle:hover { border-color:var(--accent); }
#sideToggle .ico { flex:0 0 14px; width:14px; text-align:center; color:var(--muted); font-size:14px; }
@media (max-width: 720px) {
  body { flex-direction:column; overflow:hidden; }
  #side { position:fixed; left:0; top:0; bottom:0; width:min(78vw,300px); z-index:20; box-shadow:2px 0 12px #0008; }
  body:not(.side-open) #side { display:none; }
  body.side-open #sideScrim { display:block; }
  #nav { max-height:none; }
  #pane { flex:1 1 auto; overflow-y:auto; padding:16px 16px 60px; }
  #sideToggle { display:inline-flex; }
  .row { flex-direction:column; gap:10px; }
  .row > .row-main { flex:0 0 auto; }
  .row-ctl { align-items:stretch; width:100%; max-width:none; }
  .rangewrap input[type=range] { width:100%; }
}
@media (prefers-reduced-motion: reduce) { * { transition:none !important; } }
/* My things and My routines: placed in Memory & Personalisation, never above a page title. */
#pane > #myThingsSetting, #pane > #routinesSetting { display:none; }
#myThingsSetting.vs-adopted, #routinesSetting.vs-adopted { border:none !important; padding:0 !important; background:none !important; box-shadow:none !important; margin:0 !important; }
.vs-adopted { display:flex; align-items:center; gap:10px; flex-wrap:wrap; justify-content:flex-end; border:none; padding:0; margin:0; background:none; }
#myThingsSetting.vs-adopted label { display:inline-flex; align-items:center; font-size:0; }
#routinesSetting.vs-adopted > div { display:none; }
/* The My things panel names itself; inside its row the row's own label and line already say it. */
#myThingsSetting.vs-adopted > div > strong, #myThingsSetting.vs-adopted > div > p { display:none; }
#myThingsSetting.vs-adopted > div { display:flex; align-items:center; }
</style>
</head>
<body>
<a id="skipToPane" href="#pane" data-i18n="settings.nav.skip">Skip to settings</a>
<div id="sideScrim" aria-hidden="true"></div>
<nav id="side" aria-label="Settings sections">
  <div id="backRow"><button id="back" type="button" data-i18n="settings.nav.back">&larr; Back to VOOL</button></div>
  <div id="searchWrap">
    <div id="searchBox">
      <span id="searchIcon" aria-hidden="true">&#9906;</span>
      <input id="search" type="search" placeholder="Search settings" data-i18n-placeholder="settings.nav.search" aria-label="Search settings" data-i18n-aria-label="settings.nav.search" autocomplete="off" spellcheck="false">
    </div>
  </div>
  <div id="nav" role="list"></div>
</nav>
<main id="pane" tabindex="-1">
  <div id="paneInner">
    <button id="sideToggle" type="button" aria-expanded="false" aria-controls="side"><span class="ico" aria-hidden="true">&#9776;</span> <span data-i18n="settings.nav.menu">Menu</span></button>
    <div id="offlineBanner" class="offline-banner" role="alert" hidden><span data-i18n="settings.offline.banner">VOOL isn&rsquo;t responding. Changes can&rsquo;t be saved right now.</span> <button type="button" class="btn" id="offlineRetry" data-i18n="addons.retry">Try again</button></div>
    <h1 id="paneTitle">Settings</h1>
    <p class="pane-blurb" id="paneBlurb"></p>
    <p class="pane-meta" id="paneMeta" hidden></p>
    <div id="paneBody"></div>
  </div>
</main>
<div id="live" aria-live="polite" role="status" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap"></div>
<script>
const MODEL = __SETTINGS_MODEL__;
const LANGUAGES = __LANGUAGE_CATALOG__;
const BUILD_COMMIT = "__PAGE_BUILD_COMMIT__";
/* The short labels each panel draws inside itself, as catalog keys (core/settings_search_index.py),
   so the search finds a choice inside a panel in the reader's language. */
const PANEL_LABEL_KEYS = __PANEL_LABEL_KEYS__;
/* Page-chrome strings resolve through the i18n bootstrap's VOOLT (it is injected before this
   script and defines it); the fallback literals are the English catalog source. The settings
   MODEL itself is localized server-side before it is embedded here. */
function T(key, fallback) {
  try { if (typeof VOOLT === 'function') { const t = VOOLT(key); if (t && t !== key) return t; } } catch (e) {}
  return fallback;
}
/* The {param}-carrying twin: the bundle's own formatter resolves locale placeholders and
   plural branches identically to the server; the inline English fallback formats the same
   way when no bundle ships. */
function tfmt(key, fallback, params) {
  const t = T(key, fallback);
  try {
    if (typeof VOOLFMT === 'function') return VOOLFMT(t, params || {});
  } catch (e) {}
  return String(t).replace(/\{(\w+)\}/g, (m, name) => (params && params[name] != null) ? String(params[name]) : m);
}
</script>
"""

# The page script. Kept as a separate raw string so the markup above stays readable; the two are
# concatenated by render_vool_settings_html().
_SETTINGS_JS = r"""<script>
/* ------------------------------------------------------------------ state */
const state = {
  sources: {},        /* url -> last JSON read from the authority */
  sourceErr: {},      /* url -> why a read failed, so rows say "unavailable" and not "off" */
  rows: {},           /* rowId -> {status, message, dirty, pending} */
  group: MODEL.length ? MODEL[0].id : '',
  query: '',
  focusRow: '',
  onlyRow: '',
  focusPart: '',
};
const SAVE_TIMEOUT_MS = 15000;
/* One page-level notice when VOOL itself stops answering, instead of every row failing on its own with
   browser wording. Every request on this page (the fragments' too) goes through window.fetch, so its
   outcome is the one signal: a network failure shows the notice, the next answer from VOOL clears it. */
(function () {
  if (typeof window.fetch !== 'function') return;
  const realFetch = window.fetch.bind(window);
  const setOffline = (down) => { const n = document.getElementById('offlineBanner'); if (n) n.hidden = !down; };
  window.fetch = function (input, init) {
    return realFetch(input, init).then(r => {
      setOffline(false);
      /* VOOL answers again: writes whose outcome was unknown are read back (see recheckUnsure). */
      if (typeof window.__voolRecheckUnsure === 'function') window.__voolRecheckUnsure();
      return r;
    }, e => { setOffline(true); throw e; });
  };
})();
const NOT_ANSWERING_SHORT = T('settings.save.not_answering', "Not saved \u2014 VOOL isn\u2019t responding.");
const MAY_NOT_HAVE_SAVED = T('settings.save.may_not_have_saved', "VOOL didn\u2019t answer in time, so this may not have saved. It is checked again when VOOL answers.");
const $ = (sel, root) => (root || document).querySelector(sel);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const live = (msg) => { const l = $('#live'); if (l) l.textContent = msg; };

/* Every row that reads from an authority, flattened once. */
const ALL_ROWS = MODEL.flatMap(g => g.rows.map(r => ({ ...r, group: g.id, groupTitle: g.title })));

/* Reads are PER GROUP, never all at once. Two reasons, both load-bearing:
   - /api/settings/credentials reaches the macOS Keychain (credential_store.list_credentials ->
     _reconcile_index_with_keychain). Opening Settings must not touch the Keychain, so that read
     happens only when someone actually opens Models & Providers.
   - a group nobody opened costs nothing. */
function urlsForGroup(groupId) {
  return [...new Set(ALL_ROWS.filter(r => r.group === groupId && r.read && r.read.url).map(r => r.read.url))];
}
async function ensureGroupSources(groupId, force, quiet) {
  const urls = urlsForGroup(groupId).filter(u => force || (state.sources[u] === undefined && state.sourceErr[u] === undefined));
  if (!urls.length) return;
  /* quiet: a background re-read (the window regained focus) shows no Loading… on rows the person is looking at */
  if (!quiet) urls.forEach(u => { ALL_ROWS.filter(r => r.read && r.read.url === u).forEach(r => setState(r.id, 'loading', T('settings.row_loading', 'Loading…'))); });
  await Promise.all(urls.map(readSource));
  if (!quiet) urls.forEach(u => { ALL_ROWS.filter(r => r.read && r.read.url === u).forEach(r => setState(r.id, 'idle', '')); });
}

/* ------------------------------------------------------------------ reads */
/* Boot performs PLAIN READS ONLY. No provider probe, no model launch, no Keychain touch, no
   permission prompt: every URL below is a local GET the runtime answers from disk. */
async function readSource(url) {
  try {
    const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
    const j = await r.json().catch(() => null);
    if (!r.ok) { console.warn('settings read failed:', url, r.status, j); state.sourceErr[url] = T('settings.not_responding', "VOOL isn\u2019t responding right now."); return false; }
    state.sources[url] = j || {};
    delete state.sourceErr[url];
    document.dispatchEvent(new CustomEvent('vool:source-read', { detail: { url } }));
    return true;
  } catch (e) {
    state.sourceErr[url] = T('settings.not_responding', "VOOL isn\u2019t responding right now.");
    return false;
  }
}
/* A widget that re-reads its own setting puts the answer where the rest of the page reads it, so the
   status card and any other row see the same value at once. */
function noteSource(url, data) {
  state.sources[url] = data || {};
  delete state.sourceErr[url];
  document.dispatchEvent(new CustomEvent('vool:source-read', { detail: { url } }));
}
function valueOf(row) {
  if (!row.read || !row.read.url) return undefined;
  const src = state.sources[row.read.url];
  if (!src) return undefined;
  return row.read.field ? src[row.read.field] : src;
}
/* A row that follows another setting (wallet setup follows Enable Crypto) is drawn only while that setting is on. */
function effectiveOf(owner) {
  /* The state the setting is in after any operator override; undefined until that source has been read. */
  const eff = owner && owner.effective;
  if (!eff) return undefined;
  const src = state.sources[eff.url];
  if (src === undefined) return undefined;
  return eff.field.split('.').reduce((v, k) => (v == null ? v : v[k]), src);
}
function rowShown(r) {
  if (!r.shown_when) return true;
  const owner = ALL_ROWS.find(x => x.id === r.shown_when);
  if (!owner) return false;
  const eff = effectiveOf(owner);
  return (eff === undefined ? valueOf(owner) : eff) === true;
}
/* Read the effective state a shown row follows, once, then draw the pane again with it. */
function readShownSources(g) {
  const urls = new Set();
  g.rows.forEach(r => { const o = r.shown_when && ALL_ROWS.find(x => x.id === r.shown_when); if (o && o.effective && state.sources[o.effective.url] === undefined) urls.add(o.effective.url); });
  urls.forEach(url => readSource(url).then(ok => { if (ok && state.group === g.id) renderPane(); }));
}
document.addEventListener('vool:setting-saved', e => {
  const field = e && e.detail && e.detail.field;
  if (!field) return;
  const owners = ALL_ROWS.filter(x => x.write && x.write.field === field && MODEL.some(g => g.id === state.group && g.rows.some(r => r.shown_when === x.id)));
  if (!owners.length) return;
  owners.forEach(o => { if (o.effective) delete state.sources[o.effective.url]; });
  renderPane();
});
function rowState(id) { return state.rows[id] || (state.rows[id] = { status: 'idle', message: '', dirty: undefined }); }
function shownValue(row) {
  const st = rowState(row.id);
  return st.dirty !== undefined ? st.dirty : valueOf(row);
}

/* ------------------------------------------------------------------ writes */
function coerce(row, raw) {
  const t = (row.write && row.write.type) || 'str';
  if (t === 'int') { const n = parseInt(raw, 10); return Number.isFinite(n) ? n : 0; }
  if (t === 'bool') return !!raw;
  return String(raw == null ? '' : raw);
}
function same(a, b) {
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return !!a === !!b;
  return String(a == null ? '' : a) === String(b == null ? '' : b);
}
function setState(rowId, status, message) {
  const st = rowState(rowId);
  st.status = status; st.message = message || '';
  paintState(rowId);
}
function paintState(rowId) {
  const node = document.querySelector('[data-state-for="' + CSS.escape(rowId) + '"]');
  if (!node) return;
  const st = rowState(rowId);
  node.className = 'state ' + st.status;
  node.textContent = st.message;
  if (st.status === 'failed') {
    const b = el('button', 'retry', T('settings.retry', 'Retry'));
    b.type = 'button';
    b.addEventListener('click', () => {
      const row = ALL_ROWS.find(r => r.id === rowId);
      const st2 = rowState(rowId);
      if (row) commit(row, st2.dirty !== undefined ? st2.dirty : st2.retry).then(() => { if (row.kind === 'toggle') renderPane(); });
    });
    node.appendChild(b);
  }
}

/* One write, one authority, one truthful outcome.
   The value is posted to the endpoint that already carries this setting's gate and receipt; then
   the source is re-read and the stored value compared. "Saved" is only ever said about a value
   the runtime actually reports back. */
async function commit(row, rawValue) {
  if (!row.write) return;
  const value = coerce(row, rawValue);
  const st = rowState(row.id);
  /* Only the newest write of a row decides what it shows: arrow keys on a slider send several
     writes, and their answers can come back in any order. */
  const seq = st.seq = (st.seq || 0) + 1;
  const superseded = () => seq !== st.seq;
  st.dirty = value;
  st.pending = true;
  setState(row.id, 'saving', T('settings.row_saving', 'Saving…'));
  let r, j;
  /* A server that stopped answering (frozen, not closed) would leave "Saving…" up for ever. */
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), SAVE_TIMEOUT_MS) : null;
  try {
    r = await fetch(row.write.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [row.write.field]: value }),
      signal: ctl ? ctl.signal : undefined,
    });
    j = await r.json().catch(() => null);
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (superseded()) return;
    st.pending = false;
    snapBackToggle(row, st, value);
    /* A refused connection never reached VOOL. A request that timed out may still be carried out
       when a frozen VOOL wakes up, so its outcome is unknown: say so, and read the stored value
       back as soon as VOOL answers again. Both are re-checked, the first costs nothing. */
    UNSURE.set(row.id, value);
    const timedOut = !!(e && e.name === 'AbortError');
    const msg = timedOut ? MAY_NOT_HAVE_SAVED : NOT_ANSWERING_SHORT;
    setState(row.id, 'failed', msg);
    live(row.label + ': ' + msg);
    return;
  }
  if (timer) clearTimeout(timer);
  if (superseded()) return;
  st.pending = false;
  const refused = !r.ok || (j && (j.error || j.ok === false));
  if (refused) {
    console.warn('settings save refused for ' + row.id + ':', j && (j.error || j.detail), r.status);
    const why = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.");
    snapBackToggle(row, st, value);
    setState(row.id, 'failed', 'Not saved — ' + why);
    live(row.label + ': not saved. ' + why);
    return;
  }
  /* Read back from the authority rather than trusting the 200. */
  const ok = await readSource(row.read ? row.read.url : row.write.url);
  /* "Hide my name on screen" changes what every open VOOL window draws: tell them now. */
  if (row.write.field === 'hide_name_on_screen' && window.VoolScreenPrivacy) window.VoolScreenPrivacy.announce();
  /* A surface that follows this setting (the Crypto section follows Crypto on/off) reads now, not on the idle beat. */
  document.dispatchEvent(new CustomEvent('vool:setting-saved', {detail: {field: row.write.field}}));
  if (superseded()) return;
  if (!ok) {
    setState(row.id, 'stale', 'Sent, but VOOL could not confirm it. Reopen Settings to check.');
    return;
  }
  const stored = valueOf(row);
  if (!same(stored, value)) {
    /* The authority normalises and clamps on write; when it lands on a different value than the
       one asked for, say so and show what it actually holds instead of a green tick. */
    st.dirty = undefined;
    if (typeof stored === 'string' && !stored.trim()) setState(row.id, 'saved', T('settings.row_cleared', 'Cleared'));
    else if (typeof stored === 'number') setState(row.id, 'stale', 'That value is outside what VOOL accepts here, so it saved ' + stored.toLocaleString() + ' instead.');
    else { console.warn('settings stored a different value for ' + row.id + ':', stored); setState(row.id, 'stale', 'VOOL stored ' + JSON.stringify(stored) + ' instead.'); }
    live(row.label + ': VOOL stored a different value.');
    renderPane();
    return;
  }
  st.dirty = undefined;
  setState(row.id, 'saved', typeof value === 'string' && !value.trim() ? T('settings.row_cleared', 'Cleared') : T('settings.row_saved', 'Saved'));
  live(row.label + ' saved.');
  setTimeout(() => { if (rowState(row.id).status === 'saved') setState(row.id, 'idle', ''); }, 2600);
}
/* A switch whose write did not land shows the stored value again, never a state that was not saved;
   Retry resends the value that was attempted. */
function snapBackToggle(row, st, attempted) {
  if (row.kind !== 'toggle' && row.kind !== 'select') return;
  st.retry = attempted;
  st.dirty = undefined;
  if (row.kind === 'select') {
    /* A list shows the stored choice again too; Retry resends the one that was picked. */
    const sel = document.querySelector('[data-row="' + CSS.escape(row.id) + '"] select');
    const stored = valueOf(row);
    if (sel && stored != null) sel.value = String(stored);
    return;
  }
  const b = document.querySelector('[data-row="' + CSS.escape(row.id) + '"] button.sw');
  if (b) paintSwitchState(b, valueOf(row));
}

/* One painter for every switch state change — initial render, click, refused-write snap-back and
   Retry — so the words and the light can never drift from what aria-checked says. */
function paintSwitchState(button, value) {
  if (!button) return;
  const on = !!value;
  button.setAttribute('aria-checked', on ? 'true' : 'false');
  const word = button.parentElement && button.parentElement.querySelector('.sw-state');
  if (!word) return;
  word.classList.toggle('on', on);
  word.classList.toggle('off', !on);
  const text = word.lastChild;
  if (text && text.nodeType === 3) text.textContent = on ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off');
}

/* Writes whose outcome is unknown (VOOL did not answer), by row id -> the value that was sent.
   When VOOL answers again the stored value is read back and the row says what actually happened. */
const UNSURE = new Map();
let recheckTimer = null, rechecking = false;
function recheckUnsure(now) {
  if (!UNSURE.size || rechecking) return;
  if (recheckTimer) clearTimeout(recheckTimer);
  /* A short pause lets a frozen VOOL finish the write it was holding before it is read back. */
  recheckTimer = setTimeout(async () => {
    recheckTimer = null; rechecking = true;
    let changed = false;
    try {
      for (const [id, attempted] of [...UNSURE]) {
        const row = ALL_ROWS.find(r => r.id === id);
        const st = rowState(id);
        if (!row || st.pending) { UNSURE.delete(id); continue; }
        if (!(await readSource(row.read ? row.read.url : row.write.url))) continue;   /* still not answering */
        UNSURE.delete(id);
        if (same(valueOf(row), attempted)) {
          st.retry = undefined;
          setState(id, 'saved', T('settings.save.landed', 'VOOL answered again: this was saved after all.'));
        } else {
          setState(id, 'failed', T('settings.save.not_landed', 'VOOL answered again: this was not saved. The stored value is shown.'));
          /* A write VOOL was still holding can land a moment after it wakes: look once more. */
          setTimeout(async () => {
            const st2 = rowState(id);
            if (st2.pending || st2.status !== 'failed') return;
            if (!(await readSource(row.read ? row.read.url : row.write.url))) return;
            if (same(valueOf(row), attempted)) {
              st2.retry = undefined;
              setState(id, 'saved', T('settings.save.landed', 'VOOL answered again: this was saved after all.'));
              if (row.group === state.group) renderPane();
            }
          }, 5000);
        }
        if (row.group === state.group) changed = true;
      }
    } finally { rechecking = false; }
    if (changed) renderPane();
  }, now ? 0 : 1500);
}
window.__voolRecheckUnsure = () => recheckUnsure(false);

/* ------------------------------------------------------------------ search */
/* Search matches every typed word, in any order, and a word also matches its everyday synonyms
   ("delete" finds Forget). A match in a row's label ranks above one in its help prose. */
const SEARCH_SYNONYMS = {
  delete: ['forget', 'remove'], erase: ['forget', 'remove'], wipe: ['forget', 'remove'], remove: ['forget', 'delete'],
  password: ['passphrase', 'key', 'pin'], pin: ['passphrase'], name: ['call you', 'called'],
  bitcoin: ['crypto', 'wallet'], money: ['spend', 'budget', 'wallet'], cost: ['spend', 'budget', 'price'],
  backup: ['export'], restore: ['import'], data: ['memory', 'remember', 'privacy'],
  internet: ['online', 'offline', 'web'], offline: ['online', 'local only', 'on this computer'], online: ['cloud', 'web'],
  alerts: ['notification', 'notify'], alert: ['notification', 'notify'], notifications: ['alerts'],
  attachments: ['attached', 'attachment'], attachment: ['attached'], files: ['folders', 'attached'],
  /* the same everyday requests typed in German */
  löschen: ['vergessen', 'entfernen'], entfernen: ['vergessen', 'löschen'], daten: ['gedächtnis', 'merkt', 'privatsphäre'],
};
/* Small words carry no meaning in a settings search: "delete my data" is searched as "delete data". */
const SEARCH_STOPWORDS = new Set(['my', 'the', 'a', 'an', 'to', 'of', 'for', 'i', 'me', 'how', 'do', 'can', 'all', 'and',
  'turn', 'switch', 'set', 'change', 'where', 'is', 'are', 'what', 'which', 'who',
  /* on/off words say what to do with a setting, not which one: every switch is on or off */
  'on', 'off', 'stop', 'start', 'enable', 'disable', 'allow', 'block',
  'mein', 'meine', 'meinen', 'meiner', 'die', 'der', 'das', 'den', 'dem', 'ein', 'eine', 'einen', 'ich', 'wie', 'alle', 'und', 'zu']);
/* Where an everyday request belongs when several rows match it. */
const SEARCH_PREFER = { delete: 'profile_items', erase: 'profile_items', wipe: 'profile_items', forget: 'profile_items', data: 'profile_items',
  löschen: 'profile_items', vergessen: 'profile_items', daten: 'profile_items' };
/* Words for something Settings does not have: said plainly instead of a wrong section. */
/* Appearance has a theme setting, so nothing is listed here today; the hook stays for the next absent thing. */
const SEARCH_ABSENT = {};
/* The labels a panel draws inside itself, in the reader's language. */
function nestedText(r) {
  if (r._nested === undefined) r._nested = (PANEL_LABEL_KEYS[r.widget] || []).map(k => T(k, '')).filter(Boolean).join(' \n ').toLowerCase();
  return r._nested;
}
function rowText(r) { return [r.label, r.hint, r.help, r.keywords, r.groupTitle, nestedText(r)].filter(Boolean).join(' ').toLowerCase(); }
/* How well a row answers the words: each word scores by the best place it is found (the row's own name 4, a
   choice inside its panel 3, its search words 2, its help 1), and the row scores by its weakest word. */
function rowScore(r, q) {
  if (!q || !matches(r, q)) return 0;
  const fields = [[String(r.label || '').toLowerCase(), 4], [nestedText(r), 3], [String(r.keywords || '').toLowerCase(), 2],
    [[r.hint, r.help, r.groupTitle].filter(Boolean).join(' ').toLowerCase(), 1]];
  const words = queryWords(q);
  /* A word found as typed counts fully; found only through a synonym, a little less. */
  const fieldScore = (t, w, s) => (t.includes(w) || t.includes(wordStem(w)) ? s : (wordHit(t, w) ? s - 0.5 : 0));
  const weakest = Math.min(...words.map(w => Math.max(0, ...fields.map(([t, s]) => fieldScore(t, w, s)))));
  /* The words together, as typed, in the row's name or one of its choices beat the same words scattered. */
  const phrase = words.join(' ');
  const together = words.length > 1 && (fields[0][0].includes(phrase) || fields[1][0].includes(phrase)) ? 0.5 : 0;
  /* Between rows otherwise equal, the one that names the words in more places is the better home. */
  const spread = words.reduce((sum, w) => { const hit = fields.filter(([t]) => wordHit(t, w)); return sum + Math.max(0, ...hit.map(([, s]) => s)) + hit.length / 10; }, 0) / 100;
  return weakest + together + spread;
}
/* A search that found a choice inside a panel opens the panel at that choice: the folded parts around it open,
   and it is marked and scrolled into view. Panels draw after their reads land, so this looks again briefly. */
function revealNested(rowNode, q) {
  const words = queryWords(q);
  const started = Date.now();
  document.querySelectorAll('.hit-nested').forEach(n => n.classList.remove('hit-nested'));
  const look = () => {
    if (!rowNode.isConnected || state.query !== q) return;
    const candidates = [...rowNode.querySelectorAll('label, legend, summary, button, h3, h4, option, [role="tab"], .phone-right, .chat-app-tab')]
      .filter(n => { const t = (n.textContent || '').toLowerCase(); return t.length <= 160 && words.every(w => wordHit(t, w)); });
    const found = candidates.sort((a, b) => a.textContent.length - b.textContent.length)[0];
    if (!found) { if (Date.now() - started < 4000) setTimeout(look, 200); return; }
    const spot = found.tagName === 'OPTION' ? found.closest('select') || found : found;
    for (let d = spot.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
    document.querySelectorAll('.hit-nested').forEach(n => n.classList.remove('hit-nested'));
    spot.classList.add('hit-nested');
    try { spot.scrollIntoView({ block: 'center' }); } catch (_) { /* still marked */ }
  };
  look();
}
function bestRow(q) {
  let best = null, top = 0;
  ALL_ROWS.forEach(r => { const s = rowScore(r, q); if (s > top) { top = s; best = r; } });
  return best;
}
function queryWords(q) {
  const words = String(q || '').split(/\s+/).filter(Boolean);
  const meaningful = words.filter(w => !SEARCH_STOPWORDS.has(w));
  return meaningful.length ? meaningful : words;
}
function preferredRow(q) {
  const id = queryWords(q).map(w => SEARCH_PREFER[w]).find(Boolean);
  const r = id && ALL_ROWS.find(x => x.id === id);
  return r && matches(r, q) ? r : null;
}
function absentNote(q) { return queryWords(q).map(w => SEARCH_ABSENT[w]).find(Boolean) || ''; }
/* "going" also finds "Go online", "limits" also finds "limit". */
function wordStem(w) { return w.length > 4 && w.endsWith('ing') ? w.slice(0, -3) : (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w); }
function wordHit(text, w) { return text.includes(w) || text.includes(wordStem(w)) || (SEARCH_SYNONYMS[w] || []).some(x => text.includes(x)); }
function matches(r, q) { if (!q) return true; const t = rowText(r); return queryWords(q).every(w => wordHit(t, w)); }
function labelMatches(r, q) { const t = String(r.label || '').toLowerCase(); return !!q && queryWords(q).every(w => wordHit(t, w)); }
function hitsFor(groupId, q) { return ALL_ROWS.filter(r => r.group === groupId && matches(r, q)).length; }

/* ------------------------------------------------------------------ render */
const SETTINGS_NAV_ICONS = {
  setup: 'check', quick: 'home', general: 'settings', permissions: 'shield', keys: 'key', email: 'mail', models: 'models',
  memory: 'memory', backup: 'backup', network: 'globe', budgets: 'budgets', calendars: 'calendar',
  notifications: 'bell', wallet: 'wallet', companion: 'appearance', phone: 'phone', advanced: 'advanced', about: 'about',
};
function renderNav() {
  const nav = $('#nav');
  /* Rebuilding the list destroys the focused element, which silently ends keyboard navigation:
     the next arrow press has nothing to move from. Remember that focus was in the sidebar and
     put it back on whichever item is current now. */
  const active = document.activeElement;
  const hadNavFocus = !!(active && active.classList && active.classList.contains('nav-item'));
  nav.textContent = '';
  const q = state.query;
  let any = false;
  const head = el('div', 'nav-sec', q ? T('settings.nav.results', 'Results') : T('settings.nav.head', 'Settings'));
  nav.appendChild(head);
  MODEL.forEach(g => {
    const hits = hitsFor(g.id, q);
    if (q && !hits) return;
    any = true;
    const b = el('button', 'nav-item');
    b.type = 'button';
    b.setAttribute('role', 'listitem');
    b.dataset.group = g.id;
    b.setAttribute('aria-current', g.id === state.group ? 'true' : 'false');
    // One line-icon style for every section (core/ui_icons.py); a section without one keeps its glyph.
    const icoName = SETTINGS_NAV_ICONS[g.id];
    const ico = el('span', icoName ? 'ico vi' : 'ico', icoName ? '' : (g.icon || '○')); ico.setAttribute('aria-hidden', 'true');
    if (icoName) ico.dataset.ico = icoName;
    b.appendChild(ico);
    b.appendChild(el('span', null, g.title));
    if (q) b.appendChild(el('span', 'hits', String(hits)));
    b.addEventListener('click', () => { state.onlyRow = ''; state.focusPart = ''; state.focusRow = ''; state.notice = ''; closeSide(); go(g.id); });
    nav.appendChild(b);
  });
  if (!any) nav.appendChild(el('div', 'nav-empty', tfmt('settings.search.no_match', 'No setting matches “{query}”', { query: state.query })));
  const currentItem = nav.querySelector('.nav-item[aria-current="true"]');
  if (hadNavFocus) {
    const current = currentItem || nav.querySelector('.nav-item');
    if (current) current.focus();
  }
  /* In a short or narrow window the list scrolls; the section you are in stays in view. Only the
     list's own scroll position is moved: scrollIntoView would also move the browser's Tab starting
     point to the nav item, so the first Tab would skip the skip link, language, Back and Search. */
  if (currentItem && nav.scrollHeight > nav.clientHeight) {
    const top = currentItem.offsetTop - nav.offsetTop, bottom = top + currentItem.offsetHeight;
    if (top < nav.scrollTop) nav.scrollTop = top;
    else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
  }
}

function scopeText(scope) {
  return scope === 'global' ? T('settings.scope.global', 'Applies everywhere')
    : (scope === 'chat' ? T('settings.scope.chat', 'This chat only') : T('settings.scope.session', 'This session only'));
}
// When and how far a change reaches. Most pages share one answer for every row, so it is said
// once under the page title (state.paneMeta) and a row repeats only what differs from it.
function metaLine(row) {
  const wrap = el('div', 'row-meta');
  const common = state.paneMeta || {};
  if (row.scope && row.scope !== common.scope) wrap.appendChild(el('span', 'm', scopeText(row.scope)));
  if (row.effect && row.effect !== common.effect) wrap.appendChild(el('span', 'm', row.effect));
  return wrap;
}
function commonPaneMeta(rows) {
  const counts = {};
  let best = null;
  let kind = '';
  let mixed = false;
  rows.forEach(r => {
    if (r.kind === 'note' || r.kind === 'custom' || !r.scope || !r.effect) return;
    const k = r.scope + '\u0000' + r.effect;
    counts[k] = (counts[k] || 0) + 1;
    if (best && k !== best) mixed = true;
    if (!best) { best = k; kind = r.effect_kind || ''; }
  });
  // Only a line that is true of EVERY setting on the page is said once at the top; a single row
  // gains nothing from being summarised.
  if (!best || mixed || counts[best] < 2) return null;
  const parts = best.split('\u0000');
  return { scope: parts[0], effect: parts[1], kind: kind };
}

function control(row) {
  const wrap = el('div', 'row-ctl');
  const v = shownValue(row);
  const unavailable = row.read && state.sourceErr[row.read.url];

  if (row.kind === 'note') { /* nothing to control */ }
  else if (unavailable) {
    console.warn('settings read failed for ' + row.id + ':', state.sourceErr[row.read.url]);
    wrap.appendChild(el('span', 'subtle', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again.")));
  }
  else if (row.kind === 'toggle') {
    const holder = el('div', 'sw-row');
    const b = el('button', 'sw');
    b.type = 'button';
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-label', row.label);
    /* The switch shows the value being written, then whatever the authority reports back. `v` was
       captured when the row was drawn, so it must never decide what a later click shows. One write at
       a time: a double click is one change, not two racing ones. A refused write snaps the switch back
       to the stored value; Retry resends the attempted one. */
    const stateWord = el('span', 'sw-state');
    stateWord.appendChild(el('span', 'sw-dot'));
    stateWord.appendChild(document.createTextNode(''));
    holder.appendChild(b); holder.appendChild(stateWord);
    paintSwitchState(b, v);
    b.addEventListener('click', async () => {
      const st = rowState(row.id);
      if (st.pending) return;
      const next = !shownValue(row);
      paintSwitchState(b, next);
      b.setAttribute('aria-busy', 'true');
      await commit(row, next);
      b.removeAttribute('aria-busy');
      paintSwitchState(b, shownValue(row));
    });
    wrap.appendChild(holder);
  }
  else if (row.kind === 'select') {
    const s = el('select', 'inp');
    s.setAttribute('aria-label', row.label);
    (row.options || []).forEach(o => { const op = el('option', null, o.label); op.value = o.value; s.appendChild(op); });
    if (v != null) s.value = String(v);
    s.addEventListener('change', () => commit(row, s.value));
    wrap.appendChild(s);
  }
  else if (row.kind === 'range') {
    const box = el('div', 'rangewrap');
    const i = document.createElement('input');
    i.type = 'range'; i.min = row.min; i.max = row.max; i.step = row.step || 1;
    i.value = v == null ? row.min : v;
    i.setAttribute('aria-label', row.label);
    const out = el('span', 'rangeval', (i.value) + (row.unit || ''));
    i.addEventListener('input', () => { out.textContent = i.value + (row.unit || ''); });
    /* Arrow keys fire one change per step: save once the value has settled, not once per step. */
    let settle = null;
    i.addEventListener('change', () => { clearTimeout(settle); settle = setTimeout(() => commit(row, i.value), 400); });
    box.appendChild(i); box.appendChild(out);
    wrap.appendChild(box);
  }
  else if (row.kind === 'number' || row.kind === 'text') {
    const i = document.createElement('input');
    i.className = 'inp';
    i.type = row.kind === 'number' ? 'number' : 'text';
    if (row.min != null) i.min = row.min;
    if (row.kind === 'number' && row.max != null) i.max = row.max;
    if (row.step != null) i.step = row.step;
    if (row.maxlength) i.maxLength = row.maxlength;
    if (row.placeholder) i.placeholder = row.placeholder;
    i.value = v == null ? '' : String(v);
    i.setAttribute('aria-label', row.label);
    /* A number box takes whole numbers only: "1e6" or "1.5" would otherwise be cut to 1 and called saved. */
    const wholeNumber = (raw) => /^\d+$/.test(String(raw).trim());
    const send = () => {
      if (row.kind === 'number' && !wholeNumber(i.value)) {
        setState(row.id, 'stale', 'Enter a whole number' + (row.min != null && Number(row.min) > 0 ? '' : ' (0 or more)') + ', for example 50000.');
        return;
      }
      if (row.kind === 'number' && row.max != null && Number(i.value) > Number(row.max)) {
        setState(row.id, 'stale', 'Enter a number up to ' + Number(row.max).toLocaleString() + '.');
        return;
      }
      if (!same(i.value, valueOf(row))) commit(row, row.kind === 'text' ? i.value.trim() : i.value);
    };
    i.addEventListener('change', send);
    i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    wrap.appendChild(i);
    /* A bare number box does not say what it counts: the unit sits beside it. */
    if (row.kind === 'number' && row.unit) wrap.appendChild(el('span', 'subtle', T('settings.row.' + row.id + '.unit', row.unit)));
    /* A text box with a limit says so as it fills, instead of cutting a paste off silently. */
    if (row.kind === 'text' && row.maxlength) {
      const count = el('div', 'subtle text-count');
      const paint = () => { count.textContent = i.value.length + ' / ' + row.maxlength; };
      i.addEventListener('input', paint); paint();
      wrap.appendChild(count);
    }
  }
  const st = el('div', 'state idle');
  st.dataset.stateFor = row.id;
  wrap.appendChild(st);
  return wrap;
}

function renderRow(row) {
  const node = el('div', 'row');
  if (row.kind === 'custom' && !row.fold_widget && !SIDE_WIDGETS.has(row.widget)) node.classList.add('wide');
  node.dataset.row = row.id;
  const main = el('div', 'row-main');
  const lab = el('div', row.labelInHead ? 'row-label vs-label-in-head' : 'row-label');
  lab.appendChild(el('span', null, row.label));
  if (row.badge) {
    const b = el('span', 'badge ' + (row.badge === 'Enforced' ? 'enforced' : (row.badge === 'Pilot' ? 'pilot' : 'guidance')), row.badge);
    lab.appendChild(b);
  }
  main.appendChild(lab);
  if (row.hint && row.help) {
    /* One short line on screen; the full explanation stays one click away (and in search). */
    const line = el('div', 'row-help vs-line');
    line.appendChild(el('span', 'vs-hint', row.hint));
    const more = el('details', 'vs-learn');
    more.appendChild(el('summary', null, T('settings.learn_more', 'Learn more')));
    const moreBody = el('div', row.kind === 'note' ? 'vs-learn-body note-body' : 'vs-learn-body', row.help);
    more.appendChild(moreBody);
    if (state.query && matches({ label: '', help: row.help, keywords: '', groupTitle: '' }, state.query)) more.open = true;
    line.appendChild(more);
    main.appendChild(line);
    row._learnBody = moreBody;
  } else if (row.help) main.appendChild(el('div', row.kind === 'note' ? 'row-help note-body' : 'row-help', row.help));
  if (row.kind !== 'note' && row.kind !== 'custom') { const meta = metaLine(row); if (meta.childNodes.length) main.appendChild(meta); }
  node.appendChild(main);
  if (row.kind === 'custom' && row.fold_widget && row._learnBody) {
    const host = el('div', 'vs-learn-widget');
    row._learnBody.appendChild(host);
    renderWidget(row, host);
  } else if (row.kind === 'custom') {
    const host = el('div', 'row-ctl');
    node.appendChild(host);
    renderWidget(row, host);
  } else {
    node.appendChild(control(row));
  }
  return node;
}

/* ------------------------------------------------------------------ section kit
   Every section can open with the same three things: a status card (what is on and what needs a look,
   each item one click from its setting), chips that jump to the section's own cards, and a "More
   settings" fold at the end of a card for the settings most people never change. A section opts in
   to the status card by naming a reader in SECTION_STATUS; the chips and the fold come from its model
   (its cards, and rows marked advanced). Search still opens a fold that holds a match. */
const SECTION_STATUS = {};
/* What a section's status card needs read before it can say anything (a list, or a function of the section);
   read once when the section opens. */
const SECTION_STATUS_READS = {};
function advancedFoldFor(body, open) {
  let fold = body.querySelector(':scope > section.vs-adv-card > details.vs-adv');
  if (!fold) {
    const holder = el('section', 'card vs-card vs-adv-card');
    holder.dataset.card = 'more';
    fold = el('details', 'vs-adv');
    holder.appendChild(fold);
    body.appendChild(holder);
    const sum = el('summary', 'vs-adv-sum');
    sum.appendChild(el('span', 'vs-adv-title', T('settings.kit.more', 'More settings')));
    sum.appendChild(el('span', 'vs-adv-count'));
    fold.appendChild(sum);
    fold.appendChild(el('div', 'vs-adv-body'));
  }
  if (open) fold.open = true;
  const inner = fold.querySelector('.vs-adv-body');
  /* the count is painted after the row is added */
  setTimeout(() => { const n = inner.querySelectorAll(':scope > .row').length; fold.querySelector('.vs-adv-count').textContent = n ? String(n) : ''; }, 0);
  return inner;
}
function sectionJumpBar(g, body) {
  const cards = Array.from(body.querySelectorAll(':scope > section.vs-card[data-card]:not(.vs-adv-card)'));
  if (cards.length < 2) return;
  const bar = el('nav', 'vs-jump');
  bar.setAttribute('aria-label', T('settings.kit.jump', 'Parts of this page'));
  cards.forEach(c => {
    const title = c.querySelector('.vs-card-title');
    const b = el('button', 'vs-jump-chip', title ? title.textContent : c.dataset.card);
    b.type = 'button';
    b.dataset.jump = c.dataset.card;
    b.addEventListener('click', () => {
      c.scrollIntoView({ block: 'start' });
      c.classList.remove('vs-flash'); void c.offsetWidth; c.classList.add('vs-flash');
      const h = c.querySelector('.vs-card-title'); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
    });
    bar.appendChild(b);
  });
  body.insertBefore(bar, body.firstChild);
}
/* An item: { label, value, tone: 'on'|'off'|'warn'|'info', row }. A reader returns null for an item it
   cannot read yet, and the card says the value is unknown instead of guessing. */
function sectionStatusCard(g, body) {
  const reader = SECTION_STATUS[g.id];
  if (!reader) return;
  const c = el('section', 'card vs-card vs-status');
  c.dataset.card = 'status';
  const head = el('div', 'vs-card-head');
  const ico = el('span', 'vs-card-ico vi'); ico.dataset.ico = 'report'; ico.setAttribute('aria-hidden', 'true');
  const h = el('h2', 'vs-card-title', T('settings.kit.glance', 'At a glance'));
  h.id = 'card-' + g.id + '-status';
  c.setAttribute('aria-labelledby', h.id);
  head.appendChild(ico); head.appendChild(h);
  const sum = el('span', 'vs-status-sum');
  head.appendChild(sum);
  c.appendChild(head);
  const list = el('div', 'vs-status-list');
  c.appendChild(list);
  const wanted = SECTION_STATUS_READS[g.id];
  const reads = (typeof wanted === 'function' ? wanted(g) : wanted) || [];
  const pending = () => reads.some(u => state.sources[u] === undefined && state.sourceErr[u] === undefined);
  const paint = () => {
    const loading = pending();
    let items = [];
    try { items = (reader(g) || []).filter(Boolean); } catch (e) { console.warn('status card', g.id, e); items = []; }
    list.textContent = '';
    let needs = 0;
    items.forEach(it => {
      const known = it.value !== undefined && it.value !== null && it.value !== '';
      const waiting = !known && loading;
      const tone = known ? (it.tone || 'info') : (waiting ? 'off' : 'warn');
      if (tone === 'warn') needs++;
      const b = el('button', 'vs-status-item');
      b.type = 'button';
      if (it.row) b.dataset.statusRow = it.row;
      b.appendChild(el('span', 'vs-status-label', it.label));
      b.appendChild(el('span', 'vs-chip ' + tone, known ? it.value : (waiting ? T('settings.row_loading', 'Loading…') : T('settings.kit.unknown', 'Could not read'))));
      if (it.row) b.addEventListener('click', () => go(g.id, it.row));
      else b.disabled = true;
      list.appendChild(b);
    });
    sum.className = 'vs-chip ' + (needs ? 'warn' : 'on') + ' vs-status-sum';
    sum.textContent = needs ? tfmt('settings.kit.needs', '{n} to look at', { n: needs }) : T('settings.kit.all_set', 'All set');
    c.hidden = !items.length;
  };
  paint();
  reads.filter(u => state.sources[u] === undefined && state.sourceErr[u] === undefined).forEach(u => { readSource(u).then(ok => { if (!ok) paint(); }); });
  const follow = () => { if (!c.isConnected) { STATUS_FOLLOW.delete(follow); return; } paint(); };
  STATUS_FOLLOW.add(follow);
  body.insertBefore(c, body.firstChild);
}
/* The status card follows every re-read and save on the page, whoever made it. A panel drawn by another part
   of VOOL (the calendar accounts) shares its read by sending vool:source-read with {url, data}. */
const STATUS_FOLLOW = new Set();
['vool:setting-saved', 'vool:boundary-changed', 'vool:source-read'].forEach(name =>
  document.addEventListener(name, (e) => {
    const d = e && e.detail;
    if (name === 'vool:source-read' && d && d.url && d.data && typeof d.data === 'object') { state.sources[d.url] = d.data; delete state.sourceErr[d.url]; }
    Array.from(STATUS_FOLLOW).forEach(f => f());
  }));
/* Privacy & Permissions at a glance: each item reads the same answer its own row shows. */
SECTION_STATUS.permissions = () => {
  const onOff = (v) => v === undefined ? undefined : (v ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off'));
  const tone = (v) => v ? 'on' : 'off';
  const prefs = state.sources['/api/settings/prefs'] || {};
  const pact = boundarySwitchReading(state.sources[WEB_LOOKUPS_URL], 'allow_web_fallback');
  const outbound = boundarySwitchReading(state.sources[WEB_LOOKUPS_URL], 'outbound_enabled');
  const offline = pact ? pact.localOnly : undefined;
  const browser = state.sources['/api/browser/settings'];
  const browserOn = browser && typeof browser.enabled === 'boolean' ? browser.enabled : undefined;
  const route = (state.sources['/api/private-web'] || {}).route;
  const routeWord = { off: T('settings.private_web.off', 'Off'), tor: T('settings.private_web.tor', 'Tor (slower)'),
    wireguard: T('settings.private_web.wireguard', 'My VPN file'), system_vpn: T('settings.private_web.system_vpn', 'My VPN app on this computer') }[route];
  const items = [
    { label: T('settings.row.autonomy_mode.label', 'What VOOL may do alone'), value: optionLabel('permissions', 'autonomy_mode', prefs.autonomy_mode), tone: 'info', row: 'autonomy_mode' },
    { label: T('settings.row.web_lookups.label', 'Web lookups'), value: onOff(pact && pact.on), tone: tone(pact && pact.on), row: 'web_lookups' },
    { label: T('settings.row.live_browser.label', 'Browser'), value: onOff(browserOn), tone: tone(browserOn), row: 'live_browser' },
    { label: T('settings.row.automatic_checks.label', 'Go online on its own'), value: onOff(outbound && outbound.on), tone: tone(outbound && outbound.on), row: 'automatic_checks' },
    { label: T('settings.row.private_web.label', 'Private web'), value: routeWord, tone: route && route !== 'off' ? 'on' : 'off', row: 'private_web' },
  ];
  /* Offline for the whole computer is the one state that changes every other item, so it leads when on. */
  if (offline) items.unshift({ label: T('settings.kit.offline', 'Offline for this whole computer'), value: T('settings.switch.on', 'On'), tone: 'info', row: 'web_lookups' });
  return items;
};
/* Models & Providers at a glance: the model asked first, the local models ready to answer, and the cloud tools switch. */
SECTION_STATUS_READS.models = ['/api/cloud/model', '/api/models/local', '/api/settings/prefs'];
SECTION_STATUS.models = () => {
  const pin = state.sources['/api/cloud/model'];
  const local = state.sources['/api/models/local'];
  const prefs = state.sources['/api/settings/prefs'] || {};
  const pinned = pin && pin.ok !== false ? (pin.model ? String(pin.model) : T('settings.kit.model_auto', 'VOOL picks for each chat')) : undefined;
  let localWord;
  if (local && Array.isArray(local.models)) {
    const ready = local.models.filter(m => m.readiness === 'ready').length;
    localWord = !local.models.length ? T('settings.kit.local_none', 'None on this computer')
      : tfmt('settings.kit.local_ready', '{ready} of {total} ready', { ready, total: local.models.length });
  }
  const tools = typeof prefs.model_own_tools === 'boolean' ? prefs.model_own_tools : undefined;
  return [
    { label: T('settings.row.model_pin.label', 'Model'), value: pinned, tone: 'info', row: 'model_pin' },
    { label: T('settings.row.local_models.label', 'Local models'), value: localWord, tone: 'info', row: 'local_models' },
    { label: T('settings.row.model_own_tools.label', "Use the model's own tools"), value: tools === undefined ? undefined : (tools ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off')), tone: tools ? 'on' : 'off', row: 'model_own_tools' },
  ];
};
/* Usage & Budgets at a glance: paid spending against its limits (when paid models can be used at all), and the
   memory VOOL leaves free. A limit nearly or fully used is the one thing here that needs a look. */
SECTION_STATUS_READS.budgets = (g) => ['/api/settings/prefs'].concat(g.rows.some(r => r.id === 'spend') ? ['/api/spend'] : []);
SECTION_STATUS.budgets = (g) => {
  const items = [];
  if (g.rows.some(r => r.id === 'spend')) {
    const got = state.sources['/api/spend'];
    const win = (w) => w && typeof w.counted_usd === 'number'
      ? tfmt('spend.of_limit', '{used} counted of {limit} · {left} left', { used: spendMoney(w.counted_usd), limit: spendMoney(w.limit_usd), left: spendMoney(Math.max(0, Number(w.left_usd != null ? w.left_usd : (w.limit_usd - w.counted_usd)) || 0)) }) : undefined;
    const tone = (w) => w && (w.state === 'near' || w.state === 'reached') ? 'warn' : 'info';
    items.push({ label: T('spend.today', 'Today'), value: win(got && got.today), tone: tone(got && got.today), row: 'spend' });
    items.push({ label: T('spend.month', 'This month'), value: win(got && got.month), tone: tone(got && got.month), row: 'spend' });
    const held = got && got.today && got.today.held_usd > 0 ? got.today.held_usd : 0;
    if (held) items.push({ label: T('settings.kit.held', 'Held, cost not known yet'), value: spendMoney(held), tone: 'info', row: 'spend' });
  }
  const prefs = state.sources['/api/settings/prefs'] || {};
  items.push({ label: T('settings.row.ram_reserve_pct.label', 'Memory kept free for your other apps'),
    value: typeof prefs.ram_reserve_pct === 'number' ? prefs.ram_reserve_pct + '%' : undefined, tone: 'info', row: 'ram_reserve_pct' });
  return items;
};
/* Memory & Personalisation at a glance: whether VOOL is learning, the name it calls you, and how much it keeps. */
SECTION_STATUS_READS.memory = ['/api/profile'];
SECTION_STATUS.memory = () => {
  const p = state.sources['/api/profile'];
  const ok = p && p.ok !== false && Array.isArray(p.items);
  const items = ok ? p.items.filter(it => it.status !== 'deleted') : [];
  const name = items.find(it => it.category === 'preferred_name' && (it.scope || 'global') === 'global');
  return [
    { label: T('settings.kit.memory', 'Memory'), value: ok ? (p.paused ? T('settings.kit.memory_paused', 'Paused') : T('settings.switch.on', 'On')) : undefined,
      tone: ok && !p.paused ? 'on' : 'off', row: 'profile_items' },
    { label: T('settings.kit.name', 'What VOOL calls you'), value: ok ? (name ? String(name.value_text || name.value || '') : T('settings.kit.name_unset', 'Not set')) : undefined,
      tone: 'info', row: 'profile_items' },
    { label: T('settings.kit.remembered', 'Remembered about you'), value: ok ? String(items.length) : undefined, tone: 'info', row: 'profile_items' },
  ];
};
/* Email at a glance: the accounts and whether each can be used, the account VOOL sends from, and whether sending is held. */
SECTION_STATUS_READS.email = ['/api/email/accounts', '/api/email/recovery'];
SECTION_STATUS.email = () => {
  const acc = state.sources['/api/email/accounts'];
  const rec = state.sources['/api/email/recovery'];
  const list = acc && Array.isArray(acc.accounts) ? acc.accounts : null;
  const broken = list ? list.filter(a => a.state !== 'configured' || a.error).length : 0;
  const dflt = list && (list.find(a => a.is_default) || null);
  const items = [
    { label: T('settings.kit.email_accounts', 'Email accounts'), tone: broken ? 'warn' : 'info', row: 'email_accounts',
      value: !list ? undefined : !list.length ? T('settings.kit.none_yet', 'None yet')
        : broken ? tfmt('settings.kit.accounts_broken', '{n} need a look', { n: broken }) : String(list.length) },
  ];
  if (list && list.length) items.push({ label: T('settings.kit.sends_from', 'Sends from'), tone: 'info', row: 'email_accounts',
    value: dflt ? emailAccountShown(dflt) : T('settings.kit.name_unset', 'Not set') });
  items.push({ label: T('settings.kit.sending', 'Sending'), row: 'email_recovery', tone: rec && rec.send_hold ? 'warn' : 'on',
    value: !rec || rec.ok === false ? undefined : rec.send_hold ? T('settings.kit.sending_held', 'On hold') : T('settings.kit.sending_ok', 'Not held') });
  return items;
};
function emailAccountShown(a) { return String(a.address || a.account || ''); }
/* Calendars at a glance: each account and its state, in the words its own card uses. */
SECTION_STATUS_READS.calendars = ['/api/calendar/accounts'];
SECTION_STATUS.calendars = () => {
  const got = state.sources['/api/calendar/accounts'];
  if (!got || got.ok === false || !Array.isArray(got.accounts)) return [{ label: T('settings.kit.calendar_accounts', 'Calendar accounts'), value: undefined, row: 'calendar_accounts_panel' }];
  if (!got.accounts.length) return [{ label: T('settings.kit.calendar_accounts', 'Calendar accounts'), value: T('settings.kit.none_yet', 'None yet'), tone: 'info', row: 'calendar_accounts_panel' }];
  return got.accounts.slice(0, 6).map(a => {
    /* Connected is said only once a calendar was really read, as on the account's own card. */
    const read = (a.calendars || []).some(c => c.present !== false);
    const fine = a.status === 'connected' && read;
    const word = a.status === 'connected' && !read ? T('vcs.state.unconfirmed', 'Not confirmed yet') : T('vcs.state.' + a.status, String(a.status || ''));
    return { label: String(a.label || a.provider || ''), row: 'calendar_accounts_panel', tone: fine ? 'on' : 'warn', value: word };
  });
};
/* Phone and chat apps at a glance: whether the phone door is open, away from home too, and what is paired. */
SECTION_STATUS_READS.phone = ['/api/mobile/settings'];
SECTION_STATUS.phone = () => {
  const src = state.sources['/api/mobile/settings'];
  const ok = src && src.ok !== false;
  const onOff = (v) => v ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off');
  const active = ok ? (src.devices || []).filter(d => d.status === 'active') : [];
  const phones = active.filter(d => d.kind !== 'bot').length;
  const apps = active.filter(d => d.kind === 'bot').length;
  const awayBroken = ok && src.away && !src.away_address;
  return [
    { label: T('settings.row.phone_access.label', 'Use VOOL from my phone'), value: ok ? onOff(src.enabled) : undefined, tone: ok && src.enabled ? 'on' : 'off', row: 'phone_access' },
    { label: T('phone.away.label', 'Also use VOOL away from home'), row: 'phone_access', tone: awayBroken ? 'warn' : (ok && src.away ? 'on' : 'off'),
      value: !ok ? undefined : awayBroken ? T('settings.kit.away_failed', 'Could not start') : onOff(src.away) },
    { label: T('settings.kit.phones', 'Paired phones'), value: ok ? String(phones) : undefined, tone: 'info', row: 'phone_access' },
    { label: T('settings.kit.chat_apps', 'Chat apps'), value: ok ? String(apps) : undefined, tone: 'info', row: 'phone_access' },
  ];
};
/* Notifications at a glance: the Mac copy of alerts, quiet hours, new-mail alerts and sound. */
SECTION_STATUS_READS.notifications = ['/api/notifications/preferences', '/api/notifications/native/status', '/api/mail/alerts'];
SECTION_STATUS.notifications = () => {
  const pr = state.sources['/api/notifications/preferences'];
  const p = pr && pr.ok !== false ? pr.preferences : null;
  const nat = state.sources['/api/notifications/native/status'];
  const mail = state.sources['/api/mail/alerts'];
  const onOff = (v) => v ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off');
  if (!p) return [{ label: T('settings.kit.notifications', 'Alerts'), value: undefined, row: 'notifications_panel' }];
  const items = [];
  if (!nat || nat.supported !== false) {
    const refused = p.native_notifications && nat && nat.authorization === 'denied';
    items.push({ label: T('settings.kit.mac_alerts', 'Mac notifications'), row: 'notifications_panel', tone: refused ? 'warn' : (p.native_notifications ? 'on' : 'off'),
      value: refused ? T('settings.kit.mac_refused', 'Refused by macOS') : onOff(p.native_notifications) });
  }
  const q = p.quiet_hours || {};
  items.push({ label: T('settings.kit.quiet_hours', 'Quiet hours'), row: 'notifications_panel', tone: q.enabled ? 'on' : 'off',
    value: q.enabled ? String(q.start || '') + '\u2013' + String(q.end || '') : T('settings.switch.off', 'Off') });
  const mailWord = !p.check_new_mail || !mail || mail.ok === false ? '' : {
    online_access_off: T('settings.kit.mail_paused', 'Paused: online is off'),
    needs_reconnect: T('settings.kit.mail_reconnect', 'Sign in again'),
    unreachable: T('settings.kit.mail_not_checked', 'Could not check'),
    error: T('settings.kit.mail_not_checked', 'Could not check'),
  }[mail.state] || '';
  items.push({ label: T('settings.kit.mail_alerts', 'New mail alerts'), row: 'notifications_panel', tone: mailWord ? 'warn' : (p.check_new_mail ? 'on' : 'off'),
    value: mailWord || onOff(p.check_new_mail) });
  items.push({ label: T('settings.kit.sound', 'Sound'), row: 'notifications_panel', tone: p.sound ? 'on' : 'off', value: onOff(p.sound) });
  return items;
};
/* About & Diagnostics at a glance: VOOL Doctor's result part by part (the check runs when the page opens, on this
   computer only), then the version and updates. */
SECTION_STATUS.about = () => {
  const doc = state.sources['/api/doctor'];
  const items = [];
  if (doc && Array.isArray(doc.checks)) {
    doc.checks.forEach(c => {
      const title = DOCTOR_TITLES[c.id] || ['', c.id];
      const st = DOCTOR_STATES[c.state] || DOCTOR_STATES.unknown;
      items.push({ label: T(title[0], title[1]), value: T(st[0], st[1]), row: 'doctor',
        tone: c.state === 'ok' ? 'on' : c.state === 'off' ? 'off' : 'warn' });
    });
  } else {
    items.push({ label: T('settings.row.doctor.label', 'Check VOOL'), value: T('doctor.running', 'Checking…'), tone: 'off', row: 'doctor' });
  }
  const up = state.sources['/api/update/status'];
  if (up && up.ok !== false && up.installed_version) {
    items.push({ label: T('addons.listing_version', 'Version'), value: String(up.installed_version), tone: 'info', row: 'build' });
    const ready = up.phase !== 'up_to_date' && up.target_version;
    items.push({ label: T('settings.row.updates.label', 'App updates'), row: 'updates', tone: ready ? 'info' : (up.phase === 'up_to_date' ? 'on' : 'off'),
      value: ready ? tfmt('settings.kit.update_ready', '{version} available', { version: up.target_version })
        : up.phase === 'up_to_date' ? T('settings.kit.up_to_date', 'Up to date') : T('settings.kit.not_checked', 'Not checked') });
  }
  return items;
};
function optionLabel(groupId, rowId, value) {
  const g = MODEL.find(x => x.id === groupId); const r = g && g.rows.find(x => x.id === rowId);
  const o = r && (r.options || []).find(x => String(x.value) === String(value));
  /* An option reads "Name — what it means"; a status line shows the name. */
  return o ? String(o.label).split(' \u2014 ')[0] : (value === undefined ? undefined : String(value));
}

function renderPane() {
  const g = MODEL.find(x => x.id === state.group) || MODEL[0];
  if (!g) return;
  $('#paneTitle').textContent = g.title;
  $('#paneBlurb').textContent = g.blurb || '';
  state.paneMeta = state.onlyRow ? null : commonPaneMeta(g.rows);
  const metaEl = $('#paneMeta');
  if (metaEl) {
    metaEl.textContent = !state.paneMeta ? ''
      : (state.paneMeta.scope === 'global' && state.paneMeta.kind === 'next_turn')
        ? T('settings.pane_meta.global_next', 'Changes here apply everywhere, from your next message.')
        : scopeText(state.paneMeta.scope) + ' \u00b7 ' + state.paneMeta.effect;
    metaEl.hidden = !state.paneMeta;
  }
  const body = $('#paneBody');
  /* A repaint keeps the reader where they were: the body holds its height while it is rebuilt, so the pane's scroll
     is never clamped toward the top, and the same scroll position is put back afterwards. */
  const pane = $('#pane');
  const keepTop = pane ? pane.scrollTop : 0;
  if (keepTop) body.style.minHeight = body.offsetHeight + 'px';
  /* A panel kept across repaints (the phone settings) is put back as the same nodes, but taking it out
     drops the caret: a re-read landing while the owner types sent the next keys nowhere. The field that had
     the caret gets it back, with its selection, when it is on the page again after the repaint. */
  const typing = document.activeElement && body.contains(document.activeElement) ? document.activeElement : null;
  const typingAt = typing && typeof typing.selectionStart === 'number' ? [typing.selectionStart, typing.selectionEnd, typing.selectionDirection] : null;
  body.textContent = '';
  const kit = !LEGACY_GROUPS.has(g.id);
  const card = el('div', kit ? 'card vs-card' : 'card');
  const q = state.query;
  let shown = 0;
  /* Settings with a card id sit together under that card's header; a page without cards is one card. */
  const cardNodes = {};
  const wideRow = (r) => r.kind === 'custom' && !r.fold_widget && !SIDE_WIDGETS.has(r.widget);
  const cardFor = (r) => {
    let spec = kit && r.card && (g.cards || []).find(c => c.id === r.card);
    /* A page without named cards: each big panel is its own card, headed by its own name. */
    if (!spec && kit && !r.card && wideRow(r)) { spec = { id: 'row-' + r.id, title: r.label, icon: r.icon || SETTINGS_NAV_ICONS[g.id] }; r.labelInHead = true; }
    if (!spec) return card;
    if (cardNodes[spec.id]) return cardNodes[spec.id];
    const c = el('section', 'card vs-card');
    c.dataset.card = spec.id;
    const head = el('div', 'vs-card-head');
    const ico = el('span', 'vs-card-ico vi'); ico.dataset.ico = spec.icon || 'settings'; ico.setAttribute('aria-hidden', 'true');
    const h = el('h2', 'vs-card-title', spec.title);
    h.id = 'card-' + g.id + '-' + spec.id;
    c.setAttribute('aria-labelledby', h.id);
    head.appendChild(ico); head.appendChild(h);
    c.appendChild(head);
    body.appendChild(c);
    return (cardNodes[spec.id] = c);
  };
  readShownSources(g);
  g.rows.forEach(r => {
    if (state.onlyRow && r.id !== state.onlyRow) return;
    if (!rowShown(r)) return;
    const row = { ...r, group: g.id, groupTitle: g.title };
    if (q && !matches(row, q)) return;
    shown++;
    /* A setting most people never change sits in the page's "More settings" fold, closed until opened, a search
       finds it or a link points at it. A card left with nothing else in it is not drawn. */
    const into = row.advanced && kit ? advancedFoldFor(body, !!q || state.focusRow === row.id) : cardFor(row);
    const node = renderRow(row);
    if (q) node.classList.add('hit');
    into.appendChild(node);
  });
  if (!shown && q && !MODEL.some(x => hitsFor(x.id, q) > 0)) {
    /* Nothing anywhere matches: say so in the pane too, with places to try, instead of leaving the
       previous section on screen with an empty card under it. */
    $('#paneTitle').textContent = tfmt('settings.search.no_match', 'No setting matches \u201c{query}\u201d', { query: state.query });
    const absent = absentNote(q);
    const tryOther = T('settings.search.try_other', 'Try other words, or one of these:');
    $('#paneBlurb').textContent = absent ? absent + ' ' + tryOther : tryOther;
    const tries = el('div', 'row wide');
    const bar = el('div', 'inline');
    [['memory', 'Memory & Personalisation'], ['permissions', 'Privacy & Permissions'], ['backup', 'Backup & restore']].forEach(([gid, label]) => {
      if (!MODEL.some(x => x.id === gid)) return;
      const b = el('button', 'btn', (MODEL.find(x => x.id === gid) || {}).title || label); b.type = 'button';
      b.addEventListener('click', () => { $('#search').value = ''; state.query = ''; go(gid); });
      bar.appendChild(b);
    });
    const clearB = el('button', 'btn', T('header.search_clear_title', 'Clear search')); clearB.type = 'button';
    clearB.addEventListener('click', () => { $('#search').value = ''; onSearch(''); $('#search').focus(); });
    bar.appendChild(clearB);
    tries.appendChild(bar);
    tries.appendChild(el('div', 'subtle', T('settings.search.ask_chat', 'You can also ask VOOL in a chat.')));
    card.appendChild(tries);
  } else if (!shown) card.appendChild(el('div', 'row', ''));
  if (state.notice === 'setup_hidden') {
    const n = el('div', 'card setup-hidden-note');
    const inner = el('div', 'row wide');
    inner.appendChild(el('div', 'row-help', setupHiddenByChoice() ? 'The setup checklist is hidden because you asked not to be reminded.' : 'The setup checklist is gone because every step is done.'));
    if (setupHiddenByChoice()) inner.appendChild(setupRestoreControl());
    n.appendChild(inner); body.appendChild(n);
  }
  /* Cards appear in the order the page names them, whatever order their settings come in. */
  (g.cards || []).forEach(c => { if (cardNodes[c.id]) body.appendChild(cardNodes[c.id]); });
  if (card.childNodes.length || !Object.keys(cardNodes).length) body.appendChild(card);
  /* The fold stays last on the page, under the settings people use. */
  body.querySelectorAll(':scope > section.vs-adv-card').forEach(f => body.appendChild(f));
  if (kit && !q && !state.onlyRow) {
    sectionJumpBar(g, body);
    sectionStatusCard(g, body);
  }
  Object.keys(state.rows).forEach(paintState);
  body.style.minHeight = '';
  if (typing && typing.isConnected && body.contains(typing) && document.activeElement !== typing) {
    typing.focus({ preventScroll: true });
    if (typingAt) { try { typing.setSelectionRange(typingAt[0], typingAt[1], typingAt[2]); } catch (_) { /* a field kind without a caret */ } }
  }
  if (state.focusRow) {
    const target = body.querySelector('.row[data-row="' + CSS.escape(state.focusRow) + '"]');
    if (target) {
      const fold = target.closest('details.vs-adv'); if (fold) fold.open = true;
      $('#pane').scrollTop = state.onlyRow ? 0 : target.offsetTop; target.classList.add('hit');
      /* A link to one setting ("Set my limits" asks for budgets/spend) lands with the cursor in that setting's first
         field, so the person can type at once; a setting with no field to type in keeps the page's focus. */
      const field = target.querySelector('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])');
      if (field) { try { field.focus({ preventScroll: true }); field.scrollIntoView({ block: 'center' }); } catch (_) { /* a frame that refuses focus still shows the setting */ } }
      if (state.revealQuery) revealNested(target, state.revealQuery);
    }
    state.revealQuery = '';
    state.focusRow = '';
  } else if (pane && keepTop && pane.scrollTop !== keepTop) pane.scrollTop = keepTop;
}

async function go(groupId, rowId) {
  rowId = rowId || state.focusRow;
  state.group = groupId;
  /* The address names the open section, so a reload (or the app restoring the window) comes back to
     it. replaceState: no history entry per click, and no hashchange event to loop through. */
  try {
    const current = String(location.hash || '').replace(/^#/, '').split('/')[0];
    if (groupId && current !== groupId && history.replaceState) history.replaceState(null, '', '#' + groupId);
  } catch (e) { /* a sandboxed frame may refuse; the section still opens */ }
  if (rowId) state.focusRow = rowId;
  renderNav();
  $('#paneBody').textContent = T('settings.pane.loading', 'Loading settings…');
  if (!rowId) $('#pane').scrollTop = 0;
  live((MODEL.find(g => g.id === groupId) || {}).title + ' settings');
  /* only THIS group's reads, and only once -- except the setup checklist, which is a projection of
     settings changed anywhere else and is re-read every time it is opened, so its ticks are current */
  if (groupId === 'setup') await ensureGroupSources(groupId, true);
  else await ensureGroupSources(groupId);
  if (rowId) state.focusRow = rowId;
  state.paneOpened = true;   /* the person opened this page: surfaces mounted into it read fresh once */
  try { renderPane(); } finally { state.paneOpened = false; }
}
</script>
"""

# Widgets, keyboard handling and boot. Split out so each raw string stays reviewable.
_SETTINGS_JS2 = r"""<script>
/*__VOOL_APPEARANCE_JS__*/
/* ------------------------------------------------------------------ widgets
   A widget renders a row that is not a single value. Each one is responsible for its OWN read,
   performed when its group is first opened, so nothing here runs while Settings is showing
   another page. Anything that leaves this machine (a provider catalogue, a connection test) is
   behind a button that states where it goes before it goes. */
const widgetCache = {};

async function getJSON(url) {
  let r;
  try { r = await fetch(url, { headers: { 'Accept': 'application/json' } }); }
  catch (e) { throw new Error(T('settings.not_responding', "VOOL isn\u2019t responding right now.")); }
  const j = await r.json().catch(() => null);
  if (!r.ok) { console.warn('settings read failed:', url, r.status, j); throw new Error(T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again.")); }
  /* Every read a panel makes is shared with the page, so the status card shows what the panel shows. */
  noteSource(url, j);
  return j || {};
}

/* Panels that other parts of VOOL add to the page (My things, My routines) are moved into their
   own row here instead of sitting above every page's title. */
const ADOPTED = {};
function widgetAdopt(stack, id, tries) {
  const node = ADOPTED[id] || document.getElementById(id);
  if (!node) {
    if ((tries || 0) < 30) setTimeout(() => { if (stack.isConnected) widgetAdopt(stack, id, (tries || 0) + 1); }, 100);
    return;
  }
  ADOPTED[id] = node;
  node.classList.add('vs-adopted');
  const box = node.querySelector('input[type=checkbox]');
  if (box && !box.classList.contains('vs-switch')) {
    box.classList.add('vs-switch'); box.setAttribute('role', 'switch');
    const paint = () => switchWordFor(box.closest('label') || box, box.checked);
    box.addEventListener('change', paint);
    /* The stored value arrives after a read; paint again once it has. */
    [0, 300, 1200].forEach(ms => setTimeout(paint, ms));
  }
  node.querySelectorAll('a[href]').forEach(a => { a.classList.add('vs-btn'); });
  stack.appendChild(node);
}
const SIDE_WIDGETS = new Set(['keep_offline', 'web_lookups', 'automatic_checks', 'live_browser', 'private_web', 'my_things', 'routines']);
const LEGACY_GROUPS = new Set(['wallet', 'network']);

/* Quick settings: the ways in to the settings people change most. Each entry is the setting's own name and short line,
   in the reader's language, and opens that setting where it lives; a setting this copy of VOOL does not show (paid
   spending on a computer with no paid models) is left out. */
const QUICK_SETTINGS = ['autonomy_mode', 'web_lookups', 'cloud_disclosure', 'profile_items', '@app_language', 'answer_language',
  'appearance_theme', 'notifications_panel', 'spend'];
function widgetQuickSettings(stack) {
  const list = el('div', 'quick-list');
  QUICK_SETTINGS.forEach(id => {
    const b = el('button', 'quick-item'); b.type = 'button';
    if (id === '@app_language') {
      b.appendChild(el('span', 'quick-label', T('settings.quick.app_language', 'App language')));
      b.appendChild(el('span', 'quick-hint', T('settings.quick.app_language_hint', 'The language of menus and buttons.')));
      b.addEventListener('click', () => { const s = $('#uiLocaleSelect'); if (s) { s.scrollIntoView({ block: 'center' }); s.focus(); } });
    } else {
      const row = ALL_ROWS.find(r => r.id === id);
      if (!row) return;
      b.dataset.target = id;
      b.appendChild(el('span', 'quick-label', row.label));
      const line = row.hint || '';
      if (line) b.appendChild(el('span', 'quick-hint', line));
      b.addEventListener('click', () => { state.onlyRow = ''; go(row.group, row.id); });
    }
    list.appendChild(b);
  });
  stack.appendChild(list);
}
function renderWidget(row, host) {
  host.textContent = '';
  const stack = el('div', 'stack');
  host.appendChild(stack);
  const w = row.widget;
  if (w === 'quick_settings') return widgetQuickSettings(stack);
  if (w === 'my_things') return widgetAdopt(stack, 'myThingsSetting');
  if (w === 'routines') return widgetAdopt(stack, 'routinesSetting');
  if (w === 'build') return widgetBuild(stack);
  if (w === 'updates') return widgetUpdates(stack);
  if (w === 'doctor') return widgetDoctor(stack);
  if (w === 'spend') return widgetSpend(stack);
  if (w === 'usage') return widgetUsage(stack);
  if (w === 'addon_security') { if (window.VoolAddons) return window.VoolAddons.mountSecurity(stack); return; }
  if (w === 'connected') return widgetConnected(stack);
  if (w === 'connections') return widgetConnections(stack);
  if (w === 'cloud_keys') return widgetKeys(stack);
  if (w === 'skill_keys') return widgetSkillKeys(stack);
  if (w === 'models_overview') return widgetModelsOverview(stack);
  if (w === 'model_pin') return widgetModel(stack);
  if (w === 'local_models') return widgetLocalModels(stack);
  if (w === 'profile') return widgetProfile(stack);
  if (w === 'email_accounts') return widgetEmailAccounts(stack);
  if (w === 'email_signature') return widgetEmailSignature(stack);
  if (w === 'email_recovery') return widgetEmailRecovery(stack);
  if (w === 'answer_language') return widgetAnswerLanguage(stack);
  if (w === 'live_browser') return widgetLiveBrowser(stack);
  if (w === 'private_web') return widgetPrivateWeb(stack);
  if (w === 'privacy_main') return widgetPrivacyMain(stack);
  if (w === 'web_lookups') return widgetWebLookups(stack);
  if (w === 'keep_offline') return widgetKeepOffline(stack);
  if (w === 'automatic_checks') return widgetAutomaticChecks(stack);
  if (w === 'phone_access') return widgetPhoneAccess(stack);
  if (w === 'web0') return widgetWeb0(stack);
  if (w === 'wallet') return widgetWallet(stack);
  if (w === 'crypto') return widgetCrypto(stack);
  if (w === 'calendar_accounts') return widgetSurface(stack, 'VoolCalendarSettings', T('settings.pane.calendar_missing', 'The calendar accounts panel did not load.'));
  if (w === 'notifications') return widgetSurface(stack, 'VoolNotificationSettings', T('settings.pane.notifications_missing', 'The notifications panel did not load.'));
  if (w === 'scam_school') return widgetScamSchool(stack);
  if (w === 'setup_progress') return widgetSetupProgress(stack);
  if (w === 'appearance') return widgetAppearance(stack);
  if (w === 'companion_pet') return widgetCompanionPet(stack);
  if (w === 'advanced_links') return widgetAdvancedLinks(stack);
  if (w === 'extras_memory') return widgetExtras(stack, 'memory');
  if (w === 'cloud_disclosure') {
    const host=el('div');host.dataset.disclosureSettings='1';stack.appendChild(host);
    if(window.VoolDisclosureSettings)window.VoolDisclosureSettings.mount(host);
    return;
  }
  if (w === 'extras_privacy') return widgetExtras(stack, 'privacy');
  if (w === 'extras_toolbelt') return widgetExtras(stack, 'toolbelt');
  if (w === 'bundle_export') return widgetBundleExport(stack);
  if (w === 'bundle_import') return widgetBundleImport(stack);
  if (w === 'chat_import') return widgetSurface(stack, 'VoolChatImport', T('settings.pane.chat_import_missing', 'The panel for bringing in chats did not load.'));
  if (w === 'media_library') { const open = el('a', 'vs-btn', T('settings.media_open', 'Open protected media')); open.href = '/media'; stack.appendChild(open); return; }
  if (w === 'drop') return widgetSurface(stack, 'VoolDrop', T('drop.failed', 'This step could not finish. Check the settings and refresh the Drop before trying again.'));
  if (w === 'lend') return widgetSurface(stack, 'VoolLend', T('lend.error', 'This step could not finish. Refresh and check the invitation.'));
  stack.appendChild(el('div', 'empty', T('settings.pane.empty', 'This section has nothing to show.')));
}

/* --- VOOL Doctor (core/vool_doctor.py via /api/doctor): each part, its state in words, and its repair.
   A part that could not be checked is said so; it is never painted as working. */
const DOCTOR_TITLES = {
  local_model: ['doctor.part.local_model', 'Private model on this computer'],
  cloud: ['doctor.part.cloud', 'Online model'],
  folders: ['doctor.part.folders', 'Your folders'],
  phone: ['doctor.part.phone', 'Phone'],
  storage: ['doctor.part.storage', 'Storage'],
  updates: ['doctor.part.updates', 'Updates'],
};
const DOCTOR_STATES = {
  ok: ['doctor.state.ok', 'Working'],
  problem: ['doctor.state.problem', 'Needs attention'],
  off: ['doctor.state.off', 'Not set up'],
  unknown: ['doctor.state.unknown', 'Could not check'],
};
const DOCTOR_SAID = {
  'local.off': 'Private models are turned off in Settings.',
  'local.not_running': 'The private model is not running, so nothing on this computer can answer. Start Ollama, or set up a model.',
  'local.list_failed': 'The private model answered, but VOOL could not read which models it has.',
  'local.no_models': 'The private model is running but has no model downloaded yet.',
  'local.ok': '{count} model(s) ready, for example {model}.',
  'cloud.none': 'No online model is set up. That is fine if you only use this computer.',
  'cloud.ok': '{provider} answered the last time VOOL tried.',
  'cloud.failed': '{provider} refused the last try. The key may be wrong or out of credit. {detail}',
  'cloud.untested': 'A key for {provider} is saved but has not been tried yet. Test it in Connections.',
  'folders.none': 'There is no Desktop, Documents or Downloads folder to look in.',
  'folders.private': 'This computer keeps {names} private from VOOL, so files there cannot be found or read.',
  'folders.slow': 'This computer did not answer in time for {names}. A permission question may be waiting on screen.',
  'folders.ok': 'VOOL can look in {names}.',
  'phone.unreadable': 'VOOL could not read the phone settings.',
  'phone.none': 'No phone is paired.',
  'phone.door_off': 'A phone is paired, but phone access is turned off, so it cannot reach VOOL.',
  'phone.not_listening': 'Phone access is on, but VOOL is not listening for the phone right now.',
  'phone.ok': '{count} phone(s) paired and able to reach VOOL.',
  'storage.read_only': 'VOOL cannot save to its data folder, so chats and memories will not be kept.',
  'storage.damaged': 'The database did not pass its integrity check. Make a backup before anything else.',
  'storage.db_slow': 'The database did not answer its check in time.',
  'storage.low_space': 'Only {free_mb} MB of disk space is left. Saving can start to fail.',
  'storage.ok': 'Saving works. {free_gb} GB free.',
  'updates.not_loaded': 'The updater is not running in this copy of VOOL.',
  'updates.unavailable': 'This copy of VOOL cannot update itself. {detail}',
  'updates.failed': 'The last update did not finish. {detail}',
  'updates.restart': 'Version {target} is ready. Restart VOOL to finish.',
  'updates.available': 'Version {target} is available. You have {version}.',
  'updates.offline': 'Update checks are off because VOOL does not go online on its own.',
  'updates.ok': 'Up to date ({version}).',
  'updates.not_checked': 'VOOL has not checked for updates yet.',
  'check_failed': 'This check could not run ({fault}).',
};
const DOCTOR_REPAIRS = {
  models: ['#models/local_models', 'doctor.repair.models', 'Open Models'],
  keys: ['#keys/cloud_keys', 'doctor.repair.keys', 'Open Connections'],
  phone: ['#phone/phone_access', 'doctor.repair.phone', 'Open Phone settings'],
  updates: ['#about/updates', 'doctor.repair.updates', 'Open Updates'],
  backup: ['#backup/session_export', 'doctor.repair.backup', 'Open Backup'],
};
function doctorSaid(row) {
  const values = Object.assign({}, row.values || {});
  return tfmt('doctor.said.' + row.reason, DOCTOR_SAID[row.reason] || row.reason, values).replace(/\s+$/, '');
}
function widgetDoctor(stack) {
  stack.textContent = '';
  const status = el('div', 'subtle', T('doctor.intro', 'Checks each part on this computer. Nothing is sent online.'));
  status.setAttribute('role', 'status'); status.dataset.testid = 'doctor-summary';
  const run = el('button', 'btn', T('doctor.run', 'Run the check')); run.type = 'button'; run.dataset.testid = 'doctor-run';
  const list = el('div', 'doctor-list'); list.dataset.testid = 'doctor-list';
  stack.appendChild(status); stack.appendChild(run); stack.appendChild(list);
  run.addEventListener('click', async () => {
    run.disabled = true; status.textContent = T('doctor.running', 'Checking…'); list.textContent = '';
    let got = null;
    try { got = await getJSON('/api/doctor'); } catch (e) { console.warn('doctor read failed:', e); status.textContent = T('settings.not_responding', "VOOL isn\u2019t responding right now."); run.disabled = false; return; }
    const checks = Array.isArray(got.checks) ? got.checks : [];
    const problems = checks.filter(c => c.state === 'problem').length;
    const unknown = checks.filter(c => c.state === 'unknown').length;
    status.textContent = problems ? tfmt('doctor.summary.problem', 'Parts that need attention: {n}.', { n: problems }) + (unknown ? ' ' + tfmt('doctor.summary.unknown', 'Could not be checked: {n}.', { n: unknown }) : '')
      : unknown ? tfmt('doctor.summary.unknown', 'Could not be checked: {n}.', { n: unknown }) + ' ' + T('doctor.summary.rest_ok', 'Everything else that was checked is working.')
      : T('doctor.summary.ok', 'Everything that was checked is working.');
    checks.forEach((c) => {
      const item = el('div', 'doctor-item ' + c.state); item.dataset.check = c.id; item.dataset.state = c.state;
      const head = el('div', 'doctor-head');
      const title = DOCTOR_TITLES[c.id] || ['', c.id];
      head.appendChild(el('b', null, T(title[0], title[1])));
      const st = DOCTOR_STATES[c.state] || DOCTOR_STATES.unknown;
      head.appendChild(el('span', 'doctor-state', T(st[0], st[1])));
      item.appendChild(head);
      item.appendChild(el('div', 'subtle', doctorSaid(c)));
      if (c.state === 'problem' || c.state === 'unknown') {
        if (c.repair === 'privacy_files') {
          item.appendChild(el('div', 'subtle', T(ON_MAC_DOCTOR() ? 'doctor.repair.privacy_mac' : 'doctor.repair.privacy_other',
            ON_MAC_DOCTOR() ? 'Open System Settings, then Privacy & Security, then Files and Folders, and allow VOOL.' : 'Check that your user can open these folders.')));
        } else if (DOCTOR_REPAIRS[c.repair]) {
          const r = DOCTOR_REPAIRS[c.repair];
          const fix = el('button', 'btn', T(r[1], r[2])); fix.type = 'button'; fix.dataset.repair = c.repair;
          fix.addEventListener('click', () => { location.hash = r[0]; });
          item.appendChild(fix);
        }
      }
      list.appendChild(item);
    });
    run.disabled = false; run.textContent = T('doctor.run_again', 'Check again');
  });
  run.click();
}
/* --- AI spending: paid model spend from the ledger the limits are enforced on (core/ai_spend.py
   behind /api/spend), billed apart from estimated, and the limits themselves. A saved limit is read
   back from the server before it is shown as saved. */
function spendMoney(usd) {
  const n = Number(usd) || 0;
  try { return new Intl.NumberFormat(document.documentElement.lang || undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: n > 0 && n < 0.01 ? 4 : 2 }).format(n); }
  catch (e) { return '$' + n.toFixed(2); }
}
function widgetSpend(stack) {
  stack.textContent = '';
  const status = el('div', 'subtle', T('spend.reading', 'Reading spending\u2026'));
  status.setAttribute('role', 'status'); status.dataset.testid = 'spend-status';
  const board = el('div', 'spend-board'); board.dataset.testid = 'spend-board';
  const form = el('div', 'spend-limits'); form.dataset.testid = 'spend-limits';
  stack.appendChild(status); stack.appendChild(board); stack.appendChild(form);
  const LIMITS = [
    ['per_call', T('spend.limit.per_call', 'Most for one answer')],
    ['daily', T('spend.limit.daily', 'Most in one day')],
    ['monthly', T('spend.limit.monthly', 'Most in one month')],
  ];
  const inputs = {};
  const windowLine = (title, w) => {
    const box = el('div', 'spend-window spend-' + w.state); box.dataset.window = title[0]; box.dataset.state = w.state;
    const head = el('div', 'spend-head');
    head.appendChild(el('b', null, title[1]));
    /* What counts against the limit, and what is left of it. Below it, what that count is made of: charged by the
       provider, estimated by VOOL, and counted at the limit for answers whose cost was never reported. */
    head.appendChild(el('span', 'spend-of', tfmt('spend.of_limit', '{used} counted of {limit} · {left} left', { used: spendMoney(w.counted_usd), limit: spendMoney(w.limit_usd), left: spendMoney(Math.max(0, Number(w.left_usd != null ? w.left_usd : (w.limit_usd - w.counted_usd)) || 0)) })));
    box.appendChild(head);
    const bar = el('div', 'spend-bar'); const fill = el('div', 'spend-fill');
    fill.style.width = Math.min(100, Math.round((Number(w.share) || 0) * 100)) + '%'; bar.appendChild(fill); box.appendChild(bar);
    const parts = [];
    if (w.billed_usd > 0) parts.push(tfmt('spend.billed', '{amount} billed by the provider', { amount: spendMoney(w.billed_usd) }));
    if (w.estimated_usd > 0) parts.push(tfmt('spend.estimated', '{amount} estimated by VOOL from the words sent and received', { amount: spendMoney(w.estimated_usd) }));
    if (!parts.length && !(w.held_usd > 0)) parts.push(T('spend.nothing', 'Nothing spent on paid models.'));
    if (parts.length) box.appendChild(el('div', 'subtle', parts.join(' \u00b7 ')));
    if (w.held_usd > 0) box.appendChild(el('div', 'subtle spend-held', tfmt('spend.held', '{amount} counted for answers whose cost is not known: still running, or never reported by the provider. VOOL counts each at its full limit so a limit is never passed by mistake; the real charge may be lower.', { amount: spendMoney(w.held_usd) })));
    if (w.state === 'near') box.appendChild(el('div', 'spend-warn', T('spend.near', 'Nearly used. VOOL will not send a paid answer that would go past this limit.')));
    if (w.state === 'reached') box.appendChild(el('div', 'spend-warn', T('spend.reached', 'Used up. Paid answers are not sent until it starts again or you raise it.')));
    return box;
  };
  const draw = (got) => {
    board.textContent = '';
    board.appendChild(windowLine(['today', T('spend.today', 'Today')], got.today));
    board.appendChild(windowLine(['month', T('spend.month', 'This month')], got.month));
    let resets = '';
    try { resets = new Date(Number(got.day_resets_at) * 1000).toLocaleTimeString(document.documentElement.lang || undefined, { hour: '2-digit', minute: '2-digit' }); } catch (e) {}
    status.textContent = resets ? tfmt('spend.resets', 'The day\u2019s count starts again at {time}.', { time: resets }) : '';
    /* A field the person is typing in keeps their text; an empty one (a deep link put the cursor in it before the read
       came back) still gets the limit in force. */
    LIMITS.forEach(([key]) => { if (inputs[key] && (document.activeElement !== inputs[key] || inputs[key].value === '')) inputs[key].value = Number(got.limits[key]).toFixed(2); });
  };
  const said = el('div', 'state idle'); said.setAttribute('role', 'status'); said.dataset.testid = 'spend-saved';
  LIMITS.forEach(([key, label]) => {
    const row = el('label', 'inline spend-limit');
    row.appendChild(el('span', null, label));
    const input = document.createElement('input'); input.type = 'number'; input.min = '0.01'; input.step = '0.01'; input.className = 'inp';
    input.dataset.limit = key; input.setAttribute('aria-label', label); inputs[key] = input;
    row.appendChild(el('span', 'subtle', 'USD')); row.insertBefore(input, row.lastChild);
    form.appendChild(row);
  });
  const save = el('button', 'btn', T('spend.save', 'Save limits')); save.type = 'button'; save.dataset.testid = 'spend-save';
  form.appendChild(save); form.appendChild(said);
  const SAVE_ERRORS = {
    out_of_range: ['spend.error.range', 'Each limit must be between $0.01 and $10,000.'],
    answer_above_period: ['spend.error.answer', 'One answer\u2019s limit cannot be more than the day\u2019s or the month\u2019s.'],
    day_above_month: ['spend.error.day', 'The day\u2019s limit cannot be more than the month\u2019s.'],
  };
  save.addEventListener('click', async () => {
    const limits = {};
    LIMITS.forEach(([key]) => { limits[key] = inputs[key].value === '' ? null : Number(inputs[key].value); });
    save.disabled = true;
    try {
      const r = await fetch('/api/spend/limits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limits }) });
      const got = await r.json().catch(() => ({}));
      if (r.ok && got.ok) {
        draw(got);
        const kept = LIMITS.every(([key]) => limits[key] == null || Math.abs(Number(got.limits[key]) - Number(limits[key])) < 0.005);
        said.className = 'state ' + (kept ? 'saved' : 'failed');
        said.textContent = kept ? T('spend.saved', 'Saved. Paid answers are checked against these limits from now on.') : T('spend.not_kept', 'VOOL kept different limits from the ones you typed. They are shown above.');
      } else {
        const e = SAVE_ERRORS[got.error] || ['settings.not_responding', 'VOOL isn\u2019t responding right now.'];
        said.className = 'state failed'; said.textContent = T(e[0], e[1]);
      }
    } catch (e) {
      console.warn('spend limits save failed:', e);
      said.className = 'state failed'; said.textContent = T('settings.not_responding', 'VOOL isn\u2019t responding right now.');
    }
    save.disabled = false;
  });
  (async () => {
    try { draw(await getJSON('/api/spend')); }
    catch (e) { console.warn('spend read failed:', e); status.textContent = T('spend.unreadable', 'Spending could not be read.'); }
  })();
}

function ON_MAC_DOCTOR() { try { return /Mac/i.test(navigator.platform || navigator.userAgent || ''); } catch (e) { return false; } }

/* --- Backup & restore: one chat as a portable, signed .voolsession bundle, through the ONE seam
   (core/session_portability/api.py) behind /api/session/bundle/*. Settings has no chat of its own,
   so the chat is picked from the sidebar's own listing (/api/chat/sessions). A passphrase exists
   only in these fields and travels only to the export/import doors, never into history or logs. */
async function bundlePost(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  /* An answer that is not words (no JSON body) is diagnosis, not prose: the status goes to the
     console and the caller's status line carries the keyed plain sentence. */
  return await r.json().catch(() => { console.warn('settings bundle call answered without words:', path, r.status); return { ok: false, error: T('settings.not_responding', "VOOL isn\u2019t responding right now.") }; });
}
function countWords(n, one, many) { n = Number(n) || 0; return n + ' ' + (n === 1 ? one : many); }
function sizeWords(bytes) { return bytes < 1024 ? bytes + ' bytes' : bytes < 1048576 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'; }
function fileStem(text, fallback) { const t = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); return t || fallback; }
function chatWhen(s) {
  const raw = s.updated_at || s.last_activity_at || s.last_message_at || s.created_at;
  if (!raw) return '';
  const d = new Date(typeof raw === 'number' && raw < 1e12 ? raw * 1000 : raw);
  return isNaN(d) ? '' : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function widgetBundleExport(stack) {
  const status = el('div', 'state idle'); status.id = 'sbExportStatus'; status.setAttribute('role', 'status');
  const say = (msg, warn) => { status.className = 'state ' + (warn ? 'failed' : 'saved'); status.textContent = msg; };
  const pick = el('div', 'inline');
  const chatSel = el('select', 'inp'); chatSel.id = 'sbChat'; chatSel.setAttribute('aria-label', T('settings.backup.chat_aria', 'Chat to export'));
  const none = el('option', null, T('settings.backup.choose_chat', 'Choose a chat…')); none.value = ''; chatSel.appendChild(none);
  pick.appendChild(el('span', 'subtle', 'Chat')); pick.appendChild(chatSel);
  stack.appendChild(pick);
  const preview = el('div', 'sb-box'); preview.id = 'sbExportPreview'; preview.hidden = true; stack.appendChild(preview);
  const encRow = el('label', 'inline');
  const enc = document.createElement('input'); enc.type = 'checkbox'; enc.id = 'sbEncrypt'; enc.checked = true;
  encRow.appendChild(enc); encRow.appendChild(el('span', null, T('settings.backup.encrypt', 'Encrypt with a passphrase (recommended)')));
  stack.appendChild(encRow);
  const passRow = el('div', 'inline'); passRow.id = 'sbPassFields';
  const pass = document.createElement('input'); pass.type = 'password'; pass.id = 'sbPass'; pass.className = 'inp';
  pass.autocomplete = 'new-password'; pass.spellcheck = false; pass.setAttribute('aria-label', 'Bundle passphrase');
  const pass2 = document.createElement('input'); pass2.type = 'password'; pass2.id = 'sbPass2'; pass2.className = 'inp';
  pass2.autocomplete = 'new-password'; pass2.spellcheck = false; pass2.setAttribute('aria-label', 'Repeat bundle passphrase');
  passRow.appendChild(el('span', 'subtle', 'Passphrase')); passRow.appendChild(pass); passRow.appendChild(el('span', 'subtle', 'again')); passRow.appendChild(pass2);
  stack.appendChild(passRow);
  const warnRow = el('label', 'inline'); warnRow.id = 'sbPlainWarnRow'; warnRow.hidden = true;
  const warn = document.createElement('input'); warn.type = 'checkbox'; warn.id = 'sbPlainWarn';
  warnRow.appendChild(warn); warnRow.appendChild(el('span', null, 'I understand an unencrypted bundle can be read by anyone who obtains the file.'));
  stack.appendChild(warnRow);
  const bar = el('div', 'inline');
  const exportBtn = el('button', 'btn primary', 'Export this chat…'); exportBtn.type = 'button'; exportBtn.id = 'sbExportBtn';
  bar.appendChild(exportBtn); stack.appendChild(bar); stack.appendChild(status);

  const renderPreview = async () => {
    const sid = chatSel.value;
    if (!sid) { preview.hidden = true; preview.textContent = ''; return; }
    try {
      const d = await bundlePost('/api/session/bundle/preview', { session_id: sid });
      if (!d || !d.counts) { preview.hidden = true; return; }
      preview.hidden = false; preview.textContent = '';
      preview.appendChild(el('div', 'row-label', 'Export preview — exactly what will be written'));
      const dl = el('dl', 'kv');
      const row = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v)); };
      row('Included', countWords(d.counts.turns, 'turn', 'turns') + ', ' + countWords(d.counts.summaries, 'summary', 'summaries') + ', ' + countWords(d.counts.tool_receipts, 'tool record', 'tool records') + ', ' + countWords(d.counts.session_events, 'activity entry', 'activity entries'));
      const bytes = (d.embedded_files || []).reduce((s, f) => s + (f.size_bytes || 0), 0);
      row('Attachments', countWords(d.counts.embedded_files || 0, 'file', 'files') + (bytes ? ', ' + sizeWords(bytes) : ''));
      row('Redactions applied', String(d.redactions || 0));
      row('Encryption', enc.checked ? 'ON (recommended)' : 'OFF — the file will be readable by anyone who obtains it');
      row('Not included', 'VOOL\u2019s internal reasoning, your settings, memory and keys');
      preview.appendChild(dl);
    } catch (e) { preview.hidden = true; }
  };
  const syncEnc = () => { passRow.hidden = !enc.checked; warnRow.hidden = enc.checked; renderPreview(); };
  enc.addEventListener('change', syncEnc);
  chatSel.addEventListener('change', renderPreview);
  /* The picker's list comes from the same endpoint the sidebar reads. While VOOL restarts that
     fetch throws or answers "starting", and an answer that is not a real list must never read as
     "No chats to export yet." (that looks like lost data). Until the FIRST real answer the status
     row holds one calm line and the list is retried on a growing delay; after a first success a
     later transient failure keeps the last good list -- same law as the sidebar. */
  let chatsLoaded = false, chatsTimer = null, chatsDelayMs = 1000;
  const CHATS_RETRY_MAX_MS = 15000;
  function paintChatsState(kind) {
    status.className = 'state loading';
    status.textContent = kind === 'retry'
      ? T('sidebar.load_retry', 'Couldn\'t load your chats yet. Trying again.')
      : T('sidebar.loading', 'Loading your chats…');
  }
  function scheduleChatsRetry() {
    clearTimeout(chatsTimer);
    chatsTimer = setTimeout(loadExportChats, chatsDelayMs);
    chatsDelayMs = Math.min(Math.round(chatsDelayMs * 1.6), CHATS_RETRY_MAX_MS);
  }
  async function loadExportChats() {
    try {
      if (!chatsLoaded) paintChatsState('loading');
      const r = await fetch('/api/chat/sessions');
      const d = await r.json().catch(() => null);   /* an unreadable body is not a list either */
      if (!r.ok || !d || d.state === 'starting' || !Array.isArray(d.sessions)) {
        if (!chatsLoaded) paintChatsState('retry');
        scheduleChatsRetry();
        return;
      }
      chatsLoaded = true;
      clearTimeout(chatsTimer); chatsTimer = null; chatsDelayMs = 1000;
      d.sessions.forEach(s => {
        if (!s.session_id) return;
        const when = chatWhen(s);
        const o = el('option', null, (s.title || 'New chat') + (when ? ' · ' + when : ''));
        o.value = s.session_id; o.dataset.title = s.title || ''; chatSel.appendChild(o);
      });
      if (!d.sessions.length) {
        /* Nothing to export is a plain fact, not a success: neutral words, and nothing to press. */
        status.className = 'state loading'; status.textContent = T('settings.backup.no_chats', 'No chats to export yet.');
        chatSel.disabled = true; exportBtn.disabled = true;
      }
    } catch (e) {
      if (!chatsLoaded) paintChatsState('retry');
      scheduleChatsRetry();
    }
  }
  loadExportChats();

  exportBtn.addEventListener('click', async () => {
    const sid = chatSel.value;
    if (!sid) { say('Choose the chat to export first.', true); return; }
    let passphrase = '';
    if (enc.checked) {
      passphrase = String(pass.value || '');
      if (!passphrase) { say('Type a passphrase, or untick encryption.', true); return; }
      if (passphrase !== String(pass2.value || '')) { say('The two passphrases do not match.', true); return; }
      if (passphrase.length < 8) { say('Use a passphrase of at least 8 characters. Short passphrases are easy to guess.', true); return; }
    } else if (!warn.checked) { say('Unticking encryption needs the explicit warning acknowledgement below.', true); return; }
    exportBtn.disabled = true; status.className = 'state saving'; status.textContent = 'Working…';
    try {
      const d = await bundlePost('/api/session/bundle/export', { session_id: sid, passphrase: passphrase });
      if (!d.ok) { console.warn('chat export refused:', d.error || ''); say(T('settings.export_failed', "Couldn\u2019t export this chat. Try again."), true); exportBtn.disabled = false; return; }
      pass.value = ''; pass2.value = '';
      /* The file is fetched and handed to the browser as a blob, so the name said below is the name
         it is saved under (a plain link would take the server's internal file name instead). */
      const picked = chatSel.selectedOptions && chatSel.selectedOptions[0];
      const name = fileStem(picked && picked.dataset.title, 'chat') + '-' + new Date().toISOString().slice(0, 10) + '.voolsession';
      const got = await fetch('/api/session/bundle/download?path=' + encodeURIComponent(d.path));
      if (!got.ok) { say('The bundle was made but could not be downloaded. Try Export again.', true); exportBtn.disabled = false; return; }
      const blobUrl = URL.createObjectURL(await got.blob());
      const a = document.createElement('a');
      a.href = blobUrl; a.download = name; a.dataset.bundlePath = d.path;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      say(d.encrypted ? 'Saved as ' + a.download + ': a signed, encrypted bundle (' + countWords(d.counts.turns, 'turn', 'turns') + ').' : 'Saved as ' + a.download + ': signed but NOT encrypted (' + countWords(d.counts.turns, 'turn', 'turns') + ').', !d.encrypted);
      renderPreview();
    } catch (e) { console.warn('export failed:', e); say(T('settings.export_failed', "Couldn\u2019t export this chat. Try again."), true); }
    exportBtn.disabled = false;
  });
  syncEnc();
}

function widgetBundleImport(stack) {
  const status = el('div', 'state idle'); status.id = 'sbImportStatus'; status.setAttribute('role', 'status');
  const say = (msg, warn) => { status.className = 'state ' + (warn ? 'failed' : 'saved'); status.textContent = msg; };
  let stagedPath = '', needsConfirm = false, restoredId = '';
  const row1 = el('div', 'inline');
  const file = document.createElement('input'); file.type = 'file'; file.id = 'sbImportFile'; file.accept = '.voolsession'; file.className = 'inp';
  file.setAttribute('aria-label', 'Bundle file');
  const ipass = document.createElement('input'); ipass.type = 'password'; ipass.id = 'sbImportPass'; ipass.className = 'inp';
  ipass.autocomplete = 'off'; ipass.spellcheck = false; ipass.setAttribute('aria-label', 'Import passphrase, if the bundle is encrypted');
  const previewBtn = el('button', 'btn', 'Preview import'); previewBtn.type = 'button'; previewBtn.id = 'sbPreviewBtn';
  row1.appendChild(file); row1.appendChild(el('span', 'subtle', 'Passphrase')); row1.appendChild(ipass); row1.appendChild(previewBtn);
  stack.appendChild(row1);
  const box = el('div', 'sb-box'); box.id = 'sbPreviewBox'; box.hidden = true; stack.appendChild(box);
  const foreignRow = el('label', 'inline'); foreignRow.id = 'sbForeignRow'; foreignRow.hidden = true;
  const foreign = document.createElement('input'); foreign.type = 'checkbox'; foreign.id = 'sbConfirmForeign';
  foreignRow.appendChild(foreign); foreignRow.appendChild(el('span', null, 'This file comes from a computer VOOL does not know. Import it anyway, marked as not trusted.'));
  stack.appendChild(foreignRow);
  const row2 = el('div', 'inline');
  const importBtn = el('button', 'btn primary', 'Import'); importBtn.type = 'button'; importBtn.id = 'sbImportBtn'; importBtn.disabled = true;
  const openBtn = el('button', 'btn', 'Show in VOOL'); openBtn.type = 'button'; openBtn.id = 'sbOpenRestored'; openBtn.hidden = true;
  row2.appendChild(importBtn); row2.appendChild(openBtn);
  stack.appendChild(row2); stack.appendChild(status);

  const reset = () => {
    stagedPath = ''; needsConfirm = false; importBtn.disabled = true;
    box.hidden = true; box.textContent = ''; foreignRow.hidden = true; foreign.checked = false; openBtn.hidden = true;
    status.className = 'state idle'; status.textContent = '';
  };
  file.addEventListener('change', reset);
  const renderImportPreview = (d) => {
    box.hidden = false; box.textContent = '';
    box.appendChild(el('div', 'row-label', 'This import will:'));
    const dl = el('dl', 'kv');
    const row = (k, v) => { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v)); };
    const counts = d.counts || {};
    row('Chat', (d.title || 'Untitled chat') + (d.conflicts && d.conflicts.collision ? ' (already here — it is added as a separate copy)' : ''));
    row('Turns / summaries', (counts.turns || 0) + ' / ' + (counts.summaries || 0));
    row('Attachments', String(counts.embedded_files || 0));
    if (counts.profile_candidates) row('Memory suggestions', countWords(counts.profile_candidates, 'suggestion', 'suggestions') + ', offered to you, never applied by themselves');
    const trusted = !!(d.signature && d.signature.trusted);
    row('Signed by', trusted ? 'a computer this VOOL trusts' : 'a computer this VOOL does not know');
    row('Encrypted', d.encrypted ? 'yes' : 'no');
    box.appendChild(dl);
    if (d.signature && d.signature.signer_fingerprint) {
      const more = el('details', 'subtle');
      more.appendChild(el('summary', null, 'Details'));
      more.appendChild(el('div', 'mono', 'Signer fingerprint: ' + d.signature.signer_fingerprint));
      box.appendChild(more);
    }
    if (d.conflicts && d.conflicts.collision) box.appendChild(el('div', 'fail-note', 'This chat is already here. The import is added as a separate copy; nothing existing is changed.'));
    if (d.needs_confirmation) box.appendChild(el('div', 'fail-note', 'From a computer VOOL does not know: the import will be marked as not trusted.'));
  };
  previewBtn.addEventListener('click', async () => {
    const f = file.files && file.files[0];
    if (!f) { say('Pick a .voolsession file first.', true); return; }
    if (!f.size) { say('This file is empty. Choose the .voolsession file you exported.', true); return; }
    status.className = 'state saving'; status.textContent = 'Reading file…';
    try {
      const staged = await fetch('/api/session/bundle/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Vool-Bundle-Name': encodeURIComponent(f.name) }, body: f });
      const sj = await staged.json();
      if (!sj.ok) { console.warn('bundle staging refused:', sj.error || ''); say(T('settings.import_failed', "Couldn\u2019t import this chat. Try again."), true); return; }
      stagedPath = sj.path;
      status.textContent = 'Previewing…';
      const d = await bundlePost('/api/session/bundle/inspect-import', { path: stagedPath, passphrase: String(ipass.value || '') });
      if (!d.ok) { console.warn('bundle preview refused:', d.error || ''); say(T('settings.preview_failed', "Couldn\u2019t preview this file. Try again."), true); return; }
      needsConfirm = !!d.needs_confirmation;
      renderImportPreview(d);
      importBtn.disabled = false; foreignRow.hidden = !needsConfirm; openBtn.hidden = true;
      say(needsConfirm ? 'This file comes from a computer VOOL does not know. Tick the box below to import it anyway, marked as not trusted.' : 'Preview ready. Check it, then choose Import.', needsConfirm);
    } catch (e) { console.warn('preview failed:', e); say(T('settings.preview_failed', "Couldn\u2019t preview this file. Try again."), true); }
  });
  importBtn.addEventListener('click', async () => {
    if (!stagedPath) { say('Preview a file first.', true); return; }
    if (needsConfirm && !foreign.checked) { say('Tick the box to import a file from a computer VOOL does not know, or choose another file.', true); return; }
    importBtn.disabled = true; status.className = 'state saving'; status.textContent = 'Importing…';
    try {
      const d = await bundlePost('/api/session/bundle/import', { path: stagedPath, passphrase: String(ipass.value || ''), confirm_untrusted: !!foreign.checked });
      if (!d.ok) { console.warn('bundle import refused:', d.error || ''); say(T('settings.import_failed', "Couldn\u2019t import this chat. Try again."), true); importBtn.disabled = false; return; }
      restoredId = d.imported_session_id || '';
      file.value = ''; ipass.value = ''; box.hidden = true; stagedPath = '';
      openBtn.hidden = !restoredId; openBtn.dataset.session = restoredId;
      say('Imported ' + countWords((d.counts || {}).turns || 0, 'turn', 'turns') + (d.collision ? ' as a separate copy (the original was already here).' : '.') +
          (d.trust && d.trust.trusted === false ? ' It is marked as not trusted because it came from a computer VOOL does not know.' : '') + ' The restored chat is at the top of your chat list.');
    } catch (e) { console.warn('import failed:', e); say(T('settings.import_failed', "Couldn\u2019t import this chat. Try again."), true); importBtn.disabled = false; }
  });
  /* The chat surface has no session deep link and this is not the chat window, so the most this page
     can do is bring VOOL forward: the restored chat sits at the top of its list, named as above. */
  openBtn.addEventListener('click', () => { if (restoredId) closeSettingsWindow(); });
}

/* --- Settings extras: the learned-facts memory browser, the privacy disclosure and the Toolbelt come
   from core/settings_extras_fragment.py, one section each, mounted into the group they belong to.
   The fragment stays the ONE authority for those surfaces; this widget only gives each a home. */
function widgetExtras(stack, which) {
  const host = el('div', 'extras-host'); host.dataset.extras = which;
  stack.appendChild(host);
  const extras = window.VoolSettingsExtras;
  if (extras && typeof extras.mountInto === 'function' && extras.mountInto(host, which)) return;
  stack.appendChild(el('div', 'empty', T('settings.pane.extras_missing', 'This section did not load.')));
}

/* --- Advanced: real links to the two runtime surfaces this daemon serves (core/web/api/service.py:
   /trace -> the task rail, /web0 -> the .null browser entry page). Same origin, same runtime; they
   open in their own tab or window so Settings stays put. Nothing here is a claim -- each is a
   plain anchor to a route that exists. */
const ADVANCED_SURFACES = [
  { href: '/trace', label: T('settings.advanced.trace', 'Open the activity page'), note: T('settings.advanced.trace_note', 'what VOOL is doing, step by step, while it answers') },
  { href: '/web0', label: T('settings.advanced.web0', 'Open the special web addresses page'), note: T('settings.advanced.web0_note', 'opens sites an ordinary browser cannot') },
];
function widgetAdvancedLinks(stack) {
  ADVANCED_SURFACES.forEach(s => {
    const line = el('div', 'inline');
    const a = document.createElement('a');
    a.className = 'btn advanced-link';
    a.href = s.href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = s.label;
    a.style.textDecoration = 'none';
    line.appendChild(a);
    line.appendChild(el('span', 'subtle', s.note));
    stack.appendChild(line);
  });
}

/* --- Complete setup: the derived first-run state (core/setup_progress.py). "N of M done", a tick per
   step, Continue (reopens the guided page at the first undone step), and "Don't remind me". The
   group vanishes on its own once every step is really done -- the tick comes from the setting
   existing, not from this page remembering a visit. */
const SETUP_STATE_URL = '/api/setup/state';
function openSetupPage(stepId) {
  const url = '/setup' + (stepId ? ('#step=' + stepId) : '');
  if (window.top !== window.self) {
    // Framed inside the chat: the same frame simply shows the guided page; its "Do this later"
    // asks the host to hide the frame.
    window.location.href = url;
    return;
  }
  let opened = null;
  try { opened = window.open(url, 'vool-setup'); } catch (e) { opened = null; }
  if (opened) { try { opened.focus(); } catch (e) {} return; }
  window.location.href = url;
}
/* The removed group is kept so "Show the setup checklist again" can put it back without a reload. */
let removedSetup = null;
function removeSetupGroup() {
  const i = MODEL.findIndex(g => g.id === 'setup');
  if (i >= 0) removedSetup = { group: MODEL.splice(i, 1)[0], rows: ALL_ROWS.filter(r => r.group === 'setup') };
  for (let k = ALL_ROWS.length - 1; k >= 0; k--) if (ALL_ROWS[k].group === 'setup') ALL_ROWS.splice(k, 1);
  if (state.group === 'setup') state.group = MODEL.length ? MODEL[0].id : '';
}
/* Hidden only because the person asked (not because setup is finished): offer the way back. */
function setupHiddenByChoice() {
  const s = state.sources[SETUP_STATE_URL];
  return !!(removedSetup && s && s.dismissed && !s.complete);
}
function setupRestoreControl() {
  const line = el('div', 'inline setup-restore');
  const b = el('button', 'btn', 'Show the setup checklist again'); b.type = 'button'; b.id = 'setupRestore';
  const st = el('span', 'state idle');
  b.addEventListener('click', async () => {
    b.disabled = true; st.className = 'state saving'; st.textContent = T('settings.row_saving', 'Saving…');
    try {
      const r = await fetch('/api/settings/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setup_dismissed: false }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || (j && j.error)) { console.warn('setup checklist restore refused:', r.status, (j && j.error) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
      await readSource(SETUP_STATE_URL);
      const s = state.sources[SETUP_STATE_URL];
      if (s && s.show_entry && removedSetup && !MODEL.some(g => g.id === 'setup')) {
        MODEL.unshift(removedSetup.group); ALL_ROWS.unshift(...removedSetup.rows); removedSetup = null;
      }
      state.notice = '';
      go('setup');
    } catch (e) { b.disabled = false; st.className = 'state failed'; console.warn('setup checklist restore failed:', e); st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
  });
  line.appendChild(b); line.appendChild(st);
  return line;
}
function widgetSetupProgress(stack) {
  const src = state.sources[SETUP_STATE_URL];
  const err = state.sourceErr[SETUP_STATE_URL];
  if (err) { console.warn('settings read failed:', err); stack.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const head = el('div', 'row-label');
  head.id = 'setupCount';
  head.textContent = tfmt('setup.checklist.count', '{n} of {m} done', { n: src.done_count, m: src.total });
  stack.appendChild(head);
  const list = el('div', 'stack');
  list.id = 'setupSteps';
  (src.steps || []).forEach(s => {
    const line = el('div', 'inline');
    line.dataset.step = s.id;
    line.dataset.done = s.done ? 'true' : 'false';
    const pill = el('span', 'pill ' + (s.done ? 'on' : ''));
    pill.appendChild(el('span', 'dot'));
    pill.appendChild(el('span', null, s.done ? T('setup.checklist.done', 'Done')
      : (s.skipped ? T('setup.checklist.skipped', 'Skipped') : T('setup.checklist.todo', 'To do'))));
    line.appendChild(pill);
    line.appendChild(el('span', null, T('setup.step.' + s.id + '.title', s.title)));
    if (!s.done) line.appendChild(el('span', 'subtle', tfmt('setup.checklist.later_prefix', 'You can also do this later: {later}', { later: T('setup.step.' + s.id + '.later', s.later) })));
    list.appendChild(line);
  });
  stack.appendChild(list);
  const bar = el('div', 'inline');
  const go_ = el('button', 'btn primary', src.done_count ? T('setup.checklist.continue', 'Continue setup') : T('setup.checklist.start', 'Start setup'));
  go_.type = 'button'; go_.id = 'setupContinue';
  go_.addEventListener('click', () => openSetupPage(src.first_undone || ''));
  const dismiss = el('button', 'btn', T('setup.checklist.dismiss', 'Don\u2019t remind me'));
  dismiss.type = 'button'; dismiss.id = 'setupDismiss';
  const st = el('span', 'state idle', '');
  /* One click must not silently remove the only guided overview: ask first, and say where it comes back. */
  const confirmBar = el('div', 'inline setup-dismiss-confirm'); confirmBar.hidden = true;
  confirmBar.appendChild(el('span', null, 'Hide the setup checklist? You can bring it back from About & Diagnostics.'));
  const yes = el('button', 'btn', 'Hide it'); yes.type = 'button'; yes.id = 'setupDismissConfirm';
  const no = el('button', 'btn', 'Keep it'); no.type = 'button';
  confirmBar.appendChild(yes); confirmBar.appendChild(no);
  no.addEventListener('click', () => { confirmBar.hidden = true; dismiss.hidden = false; dismiss.focus(); });
  dismiss.addEventListener('click', () => { confirmBar.hidden = false; dismiss.hidden = true; yes.focus(); });
  yes.addEventListener('click', async () => {
    yes.disabled = true; st.className = 'state saving'; st.textContent = T('setup.checklist.saving', 'Saving…');
    try {
      const r = await fetch('/api/settings/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setup_dismissed: true }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || (j && j.error)) { console.warn('setup checklist dismiss refused:', r.status, (j && j.error) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
      await readSource(SETUP_STATE_URL);
      if (state.sources[SETUP_STATE_URL] && !state.sources[SETUP_STATE_URL].show_entry) {
        removeSetupGroup();
        live(T('setup.checklist.reminder_hidden', 'Setup reminder hidden. Every step is still an ordinary setting.'));
        go(state.group);
        return;
      }
      renderPane();
    } catch (e) { yes.disabled = false; console.warn('setup checklist not saved', e); st.className = 'state failed'; st.textContent = T('setup.checklist.not_saved', 'Not saved. Try again.'); }
  });
  bar.appendChild(go_); bar.appendChild(dismiss); bar.appendChild(st);
  stack.appendChild(bar);
  stack.appendChild(confirmBar);
  stack.appendChild(el('div', 'subtle', T('setup.checklist.disappears', 'This entry disappears by itself when every step is done.')));
}

/* --- Stay safe: the scam cards from core/wallet/scam_school.py (one authority; the SVGs are the server's own
   static drawings, never user content). Available with the wallet off: knowledge first, custody later. */
/* Each trick is a small chip -- its picture and a few words. Clicking a chip opens that one card in place with the
   full lesson; clicking it again (or Close) folds it. Tips are helpers, so they stay small and sit below the wallets. */
const scamOpen = new Set();
function widgetScamSchool(stack) {
  const src = state.sources['/api/wallet/safety'];
  const err = state.sourceErr['/api/wallet/safety'];
  if (err) { console.warn('settings read failed:', err); stack.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const rule = el('div', 'scam-rule'); rule.setAttribute('role', 'note'); rule.textContent = src.golden_rule || '';
  stack.appendChild(rule);
  const grid = el('div', 'scam-grid'); grid.id = 'scamGrid';
  (src.cards || []).forEach(c => {
    const card = el('details', 'scam-card'); card.dataset.card = c.id; card.open = scamOpen.has(c.id);
    const head = el('summary', 'scam-chip');
    const ill = el('span', 'scam-ill'); ill.innerHTML = c.svg || ''; head.appendChild(ill);
    head.appendChild(el('span', 'scam-short', c.short || c.title));
    card.appendChild(head);
    const body = el('div', 'scam-body');
    body.appendChild(el('div', 'scam-title', c.title));
    body.appendChild(el('div', 'scam-line', 'What happens: ' + c.what_happens));
    body.appendChild(el('div', 'scam-line', 'What they want: ' + c.they_want));
    body.appendChild(el('div', 'scam-line scam-do', 'What you do: ' + c.you_do));
    const close = el('button', 'btn scam-close', T('wallet.home.close', 'Close')); close.type = 'button';
    close.addEventListener('click', () => { card.open = false; head.focus(); });
    body.appendChild(close);
    card.appendChild(body);
    /* The open cards survive the pane's repaints, and nothing is fetched again. */
    card.addEventListener('toggle', () => { if (card.open) scamOpen.add(c.id); else scamOpen.delete(c.id); });
    grid.appendChild(card);
  });
  stack.appendChild(grid);
  if (src.principle) stack.appendChild(el('div', 'scam-principle', src.principle));
}

/* --- Calendars and Notifications: each panel is its own fragment (core/calendar_settings_fragment.py,
   core/notification_settings_fragment.py), the one authority for that surface; this only gives it a home. */
function widgetSurface(stack, name, missing) {
  const host = el('div');
  stack.appendChild(host);
  const surface = window[name];
  if (surface && typeof surface.mountInto === 'function' && surface.mountInto(host)) return;
  stack.appendChild(el('div', 'empty', missing));
}

/* --- Wallet: the wallet fragment's own section, mounted into this pane. The fragment is the one
   authority for that surface (core/wallet_fragment.py); this widget only gives it a reachable home. */
let walletMoreOpen = false;
function widgetWallet(stack) {
  /* Folded by default: new wallets are made in the list above, so a first-time owner is not sent here by mistake.
     The open state survives the pane's repaints. */
  const more = el('details'); more.id = 'walletMore'; more.open = walletMoreOpen;
  more.appendChild(el('summary', null, T('settings.wallet.more_show', 'Show the other ways')));
  more.addEventListener('toggle', () => { walletMoreOpen = more.open; });
  const host = el('div'); host.id = 'walletHost';
  more.appendChild(host);
  stack.appendChild(more);
  if (window.VoolWallet && typeof window.VoolWallet.mountInto === 'function') { window.VoolWallet.mountInto(host); return; }
  stack.appendChild(el('div', 'empty', T('settings.pane.wallet_missing', 'The wallet surface did not load.')));
}

/* --- Crypto: the wallet fragment's onboarding surface (registry-backed network rows, create → one reveal →
   acknowledgement, Developer options), mounted into this pane. The fragment is the one authority for that surface. */
function widgetCrypto(stack) {
  const host = el('div'); host.id = 'cryptoHost';
  stack.appendChild(host);
  if (window.VoolWallet && typeof window.VoolWallet.mountCrypto === 'function') { window.VoolWallet.mountCrypto(host, { refresh: !!state.paneOpened }); return; }
  stack.appendChild(el('div', 'empty', 'The crypto surface did not load.'));
}

/* --- About: the exact running build, straight from the runtime version stamp. */
/* --- Desktop pet: the keyboard-reachable equivalent of the pet's own hover controls.
   The pet's window is deliberately non-activating, so it can never take the keyboard; that makes
   Settings -- not the pet -- the accessible home for Return, Hide and Reset. These call the SAME
   native bridge the pet's buttons call, so there is no second control path and no second store. */
// Theme and conversation text size. Presentation only: the choice is kept on this computer by the
// server (window.VoolAppearance, /api/appearance, core/ui_palette.py), shows at once in every open VOOL
// window, and a window opened later (or after a restart) is painted in it from the first frame.
function widgetAppearance(stack) {
  const api = window.VoolAppearance;
  if (!api) { stack.appendChild(el('div', 'empty', T('settings.appearance.unavailable', 'Appearance controls did not load. Reload Settings and try again.'))); return; }
  const now = api.get();
  const said = el('span', 'subtle', '');
  said.setAttribute('role', 'status');
  function picker(label, name, options, value, key) {
    const wrap = el('label', 'inline');
    wrap.appendChild(el('span', 'ap-label', label));
    const s = el('select', 'inp');
    s.name = name;
    s.setAttribute('aria-label', label);
    options.forEach(o => { const op = el('option', null, o[1]); op.value = String(o[0]); s.appendChild(op); });
    s.value = String(value);
    s.addEventListener('change', () => {
      const next = {}; next[key] = key === 'text' ? Number(s.value) : s.value;
      said.textContent = '';
      Promise.resolve(api.set(next)).then(ok => {
        said.textContent = ok
          ? T('settings.appearance.saved', 'Saved on this computer.')
          : T('settings.appearance.unsaved', 'Could not be saved, so it applies to this window only.');
      });
    });
    wrap.appendChild(s);
    return wrap;
  }
  stack.appendChild(picker(T('settings.appearance.theme_label', 'Theme'), 'appearanceTheme', [
    ['dark', T('settings.appearance.theme_dark', 'Dark')],
    ['light', T('settings.appearance.theme_light', 'Light')],
    ['system', T('settings.appearance.theme_system', 'Same as this computer')],
  ], now.theme, 'theme'));
  stack.appendChild(picker(T('settings.appearance.text_label', 'Text size'), 'appearanceText', [
    [100, T('settings.appearance.text_100', 'Normal')],
    [112, T('settings.appearance.text_112', 'Large')],
    [125, T('settings.appearance.text_125', 'Larger')],
  ], now.text, 'text'));
  stack.appendChild(said);
}

let petToggleRefresh = null, petToggleHooked = false;
function widgetCompanionPet(stack) {
  const api = (window.pywebview && window.pywebview.api) ? window.pywebview.api : null;
  const appearance = el('button', 'btn', 'Choose your pet');
  appearance.type = 'button';
  appearance.id = 'petAppearanceBtn';
  const appearanceStatus = el('span', 'subtle', '');
  appearanceStatus.setAttribute('role', 'status');
  appearance.addEventListener('click', async function () {
    try {
      if (api && api.open_companion_appearance) {
        const result = await api.open_companion_appearance();
        appearanceStatus.textContent = result && result.ok ? 'The pet picker opened in VOOL.' : 'Open a VOOL chat to customise the pet.';
        return;
      }
      const owner = window.opener || (window.parent !== window ? window.parent : null);
      if (owner && owner.VoolCompanionDrawer) {
        if (owner.closeSettingsFrame) owner.closeSettingsFrame();
        owner.VoolCompanionDrawer.open();
        owner.focus();
        appearanceStatus.textContent = 'The pet picker opened in VOOL.';
      } else {
        appearanceStatus.textContent = 'Open Settings from a VOOL chat to customise the pet.';
      }
    } catch (e) {
      appearanceStatus.textContent = 'The pet picker is unavailable. Open Settings from a VOOL chat and try again.';
    }
  });
  const appearanceBar = el('div', 'inline');
  appearanceBar.append(appearance, appearanceStatus);
  stack.appendChild(appearanceBar);
  if (!api || !api.detach_companion) {
    // A browser tab has no native bridge, but the chat that opened Settings still owns its pet: the
    // Hide/Show toggle drives it directly, so a hidden pet always has a way back.
    let pet = null;
    try {
      const owner = window.opener || (window.parent !== window ? window.parent : null);
      pet = owner && owner.VoolCompanion && owner.VoolCompanion.showPet ? owner.VoolCompanion : null;
    } catch (e) { pet = null; }  // another origin's window: no toggle, just the note below
    if (pet) {
      const petBar = el('div', 'inline');
      const petSaid = el('span', 'subtle', '');
      const petToggle = el('button', 'btn', '');
      petToggle.type = 'button';
      petToggle.dataset.testid = 'settings-pet-toggle';
      const paint = function () { petToggle.textContent = pet.isHidden() ? 'Show pet' : 'Hide pet'; };
      petToggle.addEventListener('click', function () {
        try {
          if (pet.isHidden()) { pet.showPet(); petSaid.textContent = 'The pet is back.'; }
          else { pet.hide(true); petSaid.textContent = 'The pet is hidden. Chat and the runtime keep running.'; }
        } catch (e) { petSaid.textContent = 'That is not available right now.'; }
        paint();
      });
      paint();
      petBar.append(petToggle, petSaid);
      stack.appendChild(petBar);
    }
    stack.appendChild(el('div', 'empty', T('settings.companion.needs_app', 'The desktop pet needs the VOOL app window. In a browser tab the companion stays docked in the chat.')));
    return;
  }
  stack.appendChild(el('div', 'subtle', 'Drag the pet out of the chat window to put it on your desktop. These buttons bring it back, hide it or find it again.'));
  const bar = el('div', 'inline');
  const said = el('span', 'subtle', '');
  // No "Move to desktop" here: the pet goes to the desktop by being dragged out of the window.
  // These stay as rescue controls for a pet that is already out there.
  const actions = [
    ['Return to app', 'attach_companion', 'The pet is back in VOOL.'],
    ['Hide pet', 'hide_companion', 'The pet is hidden. Chat and the runtime keep running.'],
    ['Reset position', 'reset_companion_position', 'The pet is back on the main display.'],
  ];
  // Hide and Show are one toggle whose label says what a press does now: "Hide pet" while the pet
  // is visible, "Show pet" once it is hidden. The pet's state is asked from the chat window, so a
  // pet hidden from its own menu also shows "Show pet" here.
  let petHidden = false;
  let toggle = null;
  const paintToggle = function () {
    if (toggle) toggle.textContent = petHidden ? 'Show pet' : 'Hide pet';
  };
  const refreshToggle = async function () {
    if (!api.companion_visibility) return;
    try {
      const state = await api.companion_visibility();
      if (state && state.ok && typeof state.hidden === 'boolean') { petHidden = state.hidden; paintToggle(); }
    } catch (e) { /* keep the last known label */ }
  };
  actions.forEach(function (entry) {
    const isToggle = entry[1] === 'hide_companion';
    const button = el('button', 'btn', entry[0]);
    button.type = 'button';
    if (isToggle) { toggle = button; button.dataset.testid = 'settings-pet-toggle'; }
    button.addEventListener('click', async function () {
      button.disabled = true;
      const showing = isToggle && petHidden;
      const method = showing ? 'show_companion' : entry[1];
      const done = showing ? 'The pet is back.' : entry[2];
      try {
        const call = api[method];
        const result = call ? await call() : null;
        const ok = !!(result && result.ok);
        if (ok && isToggle) { petHidden = !showing; paintToggle(); }
        said.textContent = ok ? done : 'That is not available right now.';
      } catch (e) {
        said.textContent = 'That is not available right now.';
      } finally {
        button.disabled = false;
      }
      if (!isToggle) refreshToggle();
    });
    bar.appendChild(button);
  });
  refreshToggle();
  // One focus hook for the page: this panel can be drawn again, and only the latest copy re-reads.
  petToggleRefresh = refreshToggle;
  if (!petToggleHooked) {
    petToggleHooked = true;
    window.addEventListener('focus', function () { if (petToggleRefresh) petToggleRefresh(); });
  }
  bar.appendChild(said);
  stack.appendChild(bar);
}

function widgetUpdates(stack) {
  stack.textContent = '';
  const src = state.sources['/api/update/status'];
  const error = state.sourceErr['/api/update/status'];
  const phase = src && src.phase || 'idle';
  /* "unavailable" means this copy cannot update itself at all (for example a copy run from source):
     say so in plain words and do not offer a button that can only fail. The server's own reason
     stays reachable under Technical details. */
  const unavailable = phase === 'unavailable';
  /* The outbound switch is the master over update checks: while it is off no check goes online, a
     pressed Check included. Say so calmly, with the way to the switch, instead of a failure. */
  const onlineOff = !unavailable && !!src && src.online_access === false;
  const offText = T('update.online_off', 'Online access is off, so VOOL does not check for updates.');
  /* Only a phase with nothing of its own to say (idle, up to date, a check) is replaced by the off line; a ready,
     ready-to-restart, rolled-back or failed update keeps its own message, with the off line under it. */
  const quiet = phase === 'idle' || phase === 'up_to_date' || phase === 'checking';
  const message = onlineOff && quiet ? offText
    : phase === 'up_to_date' ? T('update.up_to_date', 'Up to date')
    : unavailable ? T('settings.updates.unavailable', 'Automatic updates are not available for this copy of VOOL.')
    : error || src && src.message || T('settings.widget.loading', 'Loading…');
  const status = el('div', 'subtle', message); status.setAttribute('role', 'status');
  status.dataset.testid = 'settings-update-status'; stack.appendChild(status);
  let onlineLink = null;
  const showOnlineSwitch = () => {
    if (onlineLink) return;
    if (!quiet) {
      const note = el('div', 'subtle', offText); note.dataset.testid = 'settings-update-online-note';
      stack.appendChild(note);
    }
    onlineLink = el('button', 'btn', T('online_access.open_setting', 'Open \u201cGo online on its own\u201d'));
    onlineLink.type = 'button'; onlineLink.dataset.testid = 'settings-update-online-setting';
    onlineLink.addEventListener('click', () => { location.hash = '#permissions/automatic_checks'; });
    stack.appendChild(onlineLink);
  };
  if (onlineOff) showOnlineSwitch();
  const check = el('button', 'btn', T('update.action_check', 'Check for updates'));
  check.type = 'button'; check.dataset.testid = 'settings-update-check';
  check.disabled = unavailable || ['checking', 'downloading', 'verifying', 'preparing', 'backing_up', 'installing', 'restarting'].includes(phase);
  check.addEventListener('click', async () => {
    check.disabled = true;
    status.textContent = T('settings.updates.checking', 'Checking…');
    try {
      const response = await fetch('/api/update/check', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const result = await response.json().catch(() => ({}));
      if (result.reason === 'online_access_off' || result.error === 'online_access_off') {
        status.textContent = quiet ? offText : message;
        showOnlineSwitch(); check.disabled = false; return;
      }
      if (!response.ok || result.ok === false) throw new Error(T('settings.updates.check_failed', 'VOOL could not check for updates just now. Try again later.'));
      await readSource('/api/update/status');
      widgetUpdates(stack);
      } catch (e) { console.warn('update check failed:', e); status.textContent = T('settings.updates.check_failed', 'VOOL could not check for updates just now. Try again later.'); check.disabled = false; }
  });
  stack.appendChild(check);
  if (unavailable && src && (src.unavailable_plain || src.message)) {
    const more = document.createElement('details');
    more.appendChild(el('summary', 'subtle', T('settings.technical_details', 'Technical details')));
    more.appendChild(el('div', 'subtle', String(src.unavailable_plain || src.message)));
    stack.appendChild(more);
  }
  if (src && src.rollback_available) {
    const rollback = el('button', 'btn', tfmt('update.action_rollback', 'Roll back to {version}', { version: src.rollback_version || '' }));
    rollback.type = 'button'; rollback.dataset.testid = 'settings-update-rollback';
    rollback.disabled = check.disabled;
    rollback.addEventListener('click', async () => {
      rollback.disabled = true;
      try {
        const response = await fetch('/api/update/rollback', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const result = await response.json();
        if (!response.ok) { console.warn('rollback refused:', response.status, result.detail || result.message || ''); throw new Error(T('settings.updates.check_failed', 'VOOL could not check for updates just now. Try again later.')); }
        await readSource('/api/update/status'); widgetUpdates(stack);
      } catch (e) { console.warn('rollback failed:', e); status.textContent = T('settings.updates.check_failed', 'VOOL could not check for updates just now. Try again later.'); rollback.disabled = false; }
    });
    stack.appendChild(rollback);
    stack.appendChild(el('div', 'subtle', T('update.rollback_keeps_data', 'Keeps your current chats, memory, keys and settings')));
  }
}

const SPONSOR_PAGE = 'https://github.com/sponsors/Parad0x-Labs';
function widgetBuild(stack) {
  const src = state.sources['/api/runtime/version'];
  const err = state.sourceErr['/api/runtime/version'];
  if (err) { console.warn('settings read failed:', err); stack.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  /* One readable line first; the full field list (what a problem report needs) is folded
     under Technical details and still copied whole by "Copy build info". */
  const version = src.release_version || src.app_version || '';
  /* The exact build sits next to the version, same notation as the chat footer, so a tester can
     tell at a glance whether this window runs the build they mean (a test copy on an old commit
     once passed for the current one because only the version line was shown). */
  const commit = String(src.commit || '').slice(0, 8);
  const build = commit ? commit + (src.dirty ? '+dirty' : '') : '';
  if (version) {
    const line = el('div', null, 'VOOL ' + version + (build ? ' · ' + build : ''));
    line.id = 'settings-build-line';
    if (src.build_id) line.title = String(src.build_id);
    stack.appendChild(line);
  }
  const dl = el('dl', 'kv');
  const keys = Object.keys(src).filter(k => typeof src[k] !== 'object');
  keys.forEach(k => {
    dl.appendChild(el('dt', null, k.replace(/_/g, ' ')));
    dl.appendChild(el('dd', 'mono', String(src[k])));
  });
  if (!keys.length) dl.appendChild(el('dd', 'empty', 'No version details are available.'));
  const more = document.createElement('details');
  more.appendChild(el('summary', 'subtle', T('settings.technical_details', 'Technical details')));
  more.appendChild(dl);
  stack.appendChild(more);
  const bar = el('div', 'inline');
  const copy = el('button', 'btn', 'Copy build info'); copy.type = 'button';
  const st = el('span', 'subtle', '');
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(src, null, 2)); st.textContent = 'Copied.'; }
    catch (e) { st.textContent = 'Could not copy — select the values above instead.'; }
  });
  bar.appendChild(copy); bar.appendChild(st);
  stack.appendChild(bar);
  /* Optional support line. A plain link to the public sponsor page: nothing is sent from here,
     and sponsoring changes nothing in the app. */
  const support = el('p', 'help', T('settings.support.text', 'VOOL is free, open-source and MIT-licensed. Sponsoring is optional and does not unlock or change anything.') + ' ');
  const sponsor = el('a', '', T('settings.support.link', 'Support development on GitHub'));
  sponsor.href = SPONSOR_PAGE; sponsor.target = '_blank'; sponsor.rel = 'noopener noreferrer';
  support.appendChild(sponsor);
  stack.appendChild(support);
  if (setupHiddenByChoice()) stack.appendChild(setupRestoreControl());
}

/* --- Usage: a local read of this machine's own meter. Never contacts a provider. */
function widgetUsage(stack) {
  const ranges = [['today', 'Today'], ['week', 'Week'], ['month', 'Month'], ['', 'All time']];
  const tabs = el('div', 'inline');
  const body = el('div', null);
  body.setAttribute('aria-live', 'polite');
  let active = widgetCache.usageRange || 'today';
  const draw = async () => {
    body.textContent = '';
    body.appendChild(el('div', 'empty', T('settings.usage.reading', 'Reading usage…')));
    let data;
    try { data = await getJSON('/api/runtime/usage' + (active ? '?range=' + active : '')); }
    catch (e) { console.warn('usage read failed:', e); body.textContent = ''; body.appendChild(el('div', 'empty', T('settings.usage.unreadable', 'Usage could not be read.'))); return; }
    body.textContent = '';
    const dl = el('dl', 'kv');
    const line = (label, bucket, extra) => {
      if (!bucket) return;
      dl.appendChild(el('dt', null, label));
      const t = (bucket.total_tokens || 0).toLocaleString();
      const n = bucket.responses || 0;
      dl.appendChild(el('dd', null, (n === 1 ? tfmt('settings.usage.tokens_one', '{tokens} word pieces over 1 answer', { tokens: t })
        : tfmt('settings.usage.tokens_many', '{tokens} word pieces over {count} answers', { tokens: t, count: n })) + (extra || '')));
    };
    line(T('settings.usage.free_local', 'Free, on this computer'), data.free_local);
    line(T('settings.usage.free_online', 'Free, online'), data.free_cloud);
    /* Usage counts words; money has one home, Spending on paid models, so this card shows no second dollar figure. */
    const paid = data.paid_cloud || {};
    line(T('settings.usage.paid_online', 'Paid, online'), paid);
    line(T('settings.usage.other', 'Other'), data.remote_unknown);
    dl.appendChild(el('dt', null, T('settings.usage.total_word_pieces', 'Total word pieces')));
    dl.appendChild(el('dd', null, (data.total_tokens || 0).toLocaleString()));
    if (!data.total_tokens) body.appendChild(el('div', 'subtle', T('settings.usage.none_yet', 'Nothing used in this period yet.')));
    body.appendChild(dl);
    if ((paid.total_tokens || 0) > 0) body.appendChild(el('div', 'subtle', T('settings.usage.money_elsewhere', 'What paid answers cost is under Spending on paid models.')));
  };
  ranges.forEach(([val, label]) => {
    const b = el('button', 'btn' + (val === active ? ' primary' : ''), label);
    b.type = 'button';
    b.addEventListener('click', () => {
      active = val; widgetCache.usageRange = val;
      [...tabs.children].forEach(c => c.className = 'btn');
      b.className = 'btn primary';
      draw();
    });
    tabs.appendChild(b);
  });
  stack.appendChild(tabs);
  stack.appendChild(body);
  draw();
}

/* --- API keys. ONE store holds every key the person brought -- model providers, web search, chain data,
   X, market data, prediction markets -- and the keys the runtime minted for itself. The person's own are
   shown, tested and disconnected on the Connected card (widgetConnected, by provider card); the rest are
   listed in the key form's "Managed keys" fold. Names and labels only: the runtime never returns a stored
   secret and nothing here renders one. */
const KEY_FAMILIES = ['llm.cloud.', 'search.web.', 'chain.data.', 'x.api.', 'market.data.', 'sports.data.', 'prediction.'];

/* The same store also holds keys the RUNTIME minted for itself. blackbox.cas.keys is the
   AES-256-GCM keyring for the Blackbox CAS: delete it and every blob it sealed is unreadable,
   with no plaintext fallback (core/blackbox/coverage/cas_keys.py). Those are listed -- hiding
   them would be its own lie -- but they are not offered a Remove button, because a one-click
   destroy of a key the user never supplied is not a setting. */
/* Human labels for provider ids, filled from the server's own provider table the first time the keys widget
   renders; a row rendered before that fetch resolves falls back to the id. */
const PROVIDER_LABELS = {};
/* Per-provider facts from the same table, keyed by id: `user_base_url` marks the custom OpenAI-compatible
   endpoint, whose address the user supplies. */
const PROVIDER_META = {};
const KEY_GROUP_ORDER = ['models', 'search', 'chain'];
function keyFamilyOf(name) {
  /* A key saved for later lives in its own "Saved for later" list below; listing it here as well
     would show the person's own key twice, once as if it were VOOL's. */
  if (String(name || '').startsWith('quarantine.')) return 'quarantine';
  if (String(name || '').startsWith('security.')) return 'managed';
  const hit = KEY_FAMILIES.find(f => String(name || '').startsWith(f));
  return hit || 'managed';
}

/* The Test button's answer for a stored key, in words. Its light comes from the server's record of the same
   answer (core/connection_checks.py), which names the same three outcomes: accepted, refused, not judged. */
function keyTestMessage(label, j) {
  const state = String(j.state || '');
  if (state === 'ok' && /open endpoint/.test(String(j.detail || ''))) return tfmt('keys.test.ok_open', 'Connection verified — {label} answers without a key, as you chose.', { label: label });
  if (state === 'ok') return tfmt('keys.test.ok', 'Connection verified — {label} accepted your key.', { label: label });
  if (state === 'untested' && j.checked_at) return tfmt('keys.test.unconfirmable', '{label} is reachable, but it lists its models without a key, so it cannot confirm yours. Your first message will.', { label: label });
  const reason = state === 'failed' ? String(j.detail || '') : state;
  /* As above: the status code is diagnosis for the console, never part of the sentence. */
  if (j.http_status) console.warn('key test state ' + state + ':', j.http_status);
  const p = { label: label, http: '' };
  // A 401 is the provider saying it did not accept the key; only a plain 403 leaves the key unjudged.
  if (reason === 'unauthorized' && Number(j.http_status) === 401) return tfmt('keys.test.invalid', '{label} rejected the key{http}. Check it again, or replace it.', p);
  if (reason === 'unauthorized') return tfmt('keys.test.unauthorized', '{label} refused this request{http}. The key may lack permission for it, or may not be valid.', p);
  if (reason === 'gateway_blocked') return tfmt('keys.test.gateway_blocked', '{label} blocked this check before looking at the key{http}. The key was not judged.', p);
  if (reason === 'no_key') return tfmt('keys.test.no_key', 'No key is stored for {label}.', p);
  if (reason === 'rate_limited') return tfmt('keys.test.rate_limited', '{label} is limiting requests right now{http}. The key was not judged; try again shortly.', p);
  if (reason === 'quota_exhausted' || reason === 'exhausted') return tfmt('keys.test.exhausted', '{label} reports no credit or quota left for this key{http}.', p);
  if (reason === 'redirected') return tfmt('keys.test.redirected', '{label} answered with a redirect to another site; VOOL did not send the key there.', p);
  if (reason === 'malformed_response' || reason === 'unexpected_schema') return tfmt('keys.test.schema', 'The endpoint answered, but not the way the {label} API does{http}. The key was not judged.', p);
  if (reason === 'endpoint_not_found') return tfmt('keys.test.endpoint_not_found', 'No {label} API answered at the configured address{http}. Check the base URL.', p);
  if (reason === 'provider_unavailable') return tfmt('keys.test.provider_unavailable', '{label} reported an outage{http}. The key was not judged.', p);
  if (reason === 'timeout') return tfmt('keys.test.timeout', '{label} did not answer in time. The key was not judged.', p);
  if (reason === 'refused') return tfmt('keys.test.refused', 'This runtime is not permitted to reach {label} right now{detail}. The key was not used.',
    { label: label, detail: j.detail ? tfmt('keys.test.refused_detail', ' ({detail})', { detail: j.detail }) : '' });
  if (reason === 'unreachable' || reason === 'network_unavailable') return tfmt('keys.test.unreachable', 'Could not reach {label}; the key itself was not judged.', p);
  return tfmt('keys.test.unconfirmed', 'Could not confirm the key with {label}; the key itself was not judged{detail}.',
    { label: label, detail: j.detail ? tfmt('keys.test.refused_detail', ' ({detail})', { detail: j.detail }) : '' });
}
/* A key an older VOOL saved for a model provider this build does not have: no card in Connections, so it is
   listed with Remove only (nothing to test, never used). */
function leftOverKeyRows(creds, list) {
  creds.filter(c => c.lane_available === false).forEach(c => {
    const rowEl = el('div', 'inline');
    const pill = el('span', 'pill');
    pill.appendChild(el('span', 'dot'));
    pill.appendChild(el('span', null, c.label || c.name));
    rowEl.appendChild(pill);
    const st = el('span', 'subtle key-test-state', '');
    const rm = el('button', 'btn key-remove', T('keys.remove', 'Remove')); rm.type = 'button';
    rm.addEventListener('click', async () => {
      if (!confirm(tfmt('keys.remove_confirm', 'Remove the stored key “{name}”?\n\nIt is deleted from this machine. Nothing is sent anywhere. VOOL falls back to running without it.', { name: (c.label || c.name) }))) return;
      rm.disabled = true; st.textContent = T('keys.removing', 'Removing…');
      try {
        const r = await fetch('/api/settings/credentials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: c.name, delete: true }) });
        const j = await r.json().catch(() => null);
        if (!r.ok || (j && j.error)) { console.warn('key removal refused:', r.status, (j && j.error) || ''); throw new Error('refused'); }
        await readSource('/api/settings/credentials');
        renderPane();
      } catch (e) { rm.disabled = false; console.warn(e); st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
    });
    rowEl.appendChild(rm); rowEl.appendChild(st);
    list.appendChild(rowEl);
  });
}
function widgetKeys(stack) {
  const src = state.sources['/api/settings/credentials'];
  const err = state.sourceErr['/api/settings/credentials'];
  const list = el('div', 'stack');
  if (err) { console.warn('settings read failed:', err); list.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); }
  else if (!src) list.appendChild(el('div', 'empty', 'Loading…'));
  else {
    /* The person's own connections are listed, tested and disconnected in the Connected card above
       (widgetConnected). Keys VOOL keeps for itself stay listed here (nothing is hidden), folded away
       with nothing to do: they are not the person's keys and are not removable here. */
    const creds = (src.credentials || src.items || []).filter(c => c.name !== 'x.oauth2.default');
    const rows = creds.filter(c => keyFamilyOf(c.name) === 'managed');
    leftOverKeyRows(creds, list);
    if (rows.length) {
      const fold = el('details', 'key-system-keys');
      fold.appendChild(el('summary', 'subtle', T('keys.plugin_managed_title', 'Managed keys') + ' (' + rows.length + ')'));
      fold.appendChild(el('div', 'subtle', T('keys.plugin_managed_help', 'Storage keys and saved plugin connection keys stay here. Manage service connections in Add-ons. Storage keys cannot be removed because that would make protected data unreadable.')));
      list.appendChild(fold);
      rows.forEach(c => {
        const rowEl = el('div', 'inline');
        const pill = el('span', 'pill');
        pill.appendChild(el('span', 'dot'));
        pill.appendChild(el('span', null, c.label || c.name));
        rowEl.appendChild(pill);
        const pluginKey = String(c.name).startsWith('plugin.');
        rowEl.appendChild(el('span', 'pill', pluginKey ? T('keys.plugin_managed_label', 'managed') : 'system'));
        fold.appendChild(rowEl);
      });
    }
  }
  stack.appendChild(list);

  /* Add a key. Saving recognises the key on this machine, asks the ONE selected service once whether
     it accepts it, and stores only a verified key (the save handler below). The selector is built from
     BOTH server catalogues so it cannot drift from what the runtime accepts, and neither catalogue read
     leaves this machine (/api/cloud/providers is a static table; /api/search/providers is presence-only
     and documents that it makes no live call). */
  const form = el('div', 'inline key-entry-form');
  const prov = el('select', 'inp key-provider-picker'); prov.setAttribute('aria-label', T('keys.provider_aria', 'Provider'));
  const auto = el('option', null, T('keys.auto_detect', 'Auto-detect from the key')); auto.value = ''; prov.appendChild(auto);
  /* The two catalogues name their id field differently -- cloud rows carry `id`
     (core/web/api/service.py), search rows carry `provider` (core/search_connection_state.py
     connection_rows). Reading only one of them drops that whole half of the list silently, with
     no error to notice. The optgroup carries a language-independent family marker: the logic
     below matches on that marker, never on the displayed (translated) label. */
  const addGroup = (family, labelKey, labelFallback, items) => {
    if (!items || !items.length) return;
    const g = document.createElement('optgroup'); g.label = T(labelKey, labelFallback); g.dataset.family = family;
    items.forEach(pr => {
      const value = pr.id || pr.provider || '';
      if (!value) return;
      const o = el('option', null, pr.label || value);
      o.value = value;
      g.appendChild(o);
    });
    if (!g.children.length) return;
    /* Fixed order whatever arrives first: most people open Connections for a model key, and the two
       catalogues below arrive after the two local lists. */
    const rank = (f) => { const i = KEY_GROUP_ORDER.indexOf(f); return i < 0 ? KEY_GROUP_ORDER.length : i; };
    const after = [...prov.querySelectorAll('optgroup')].find(x => rank(x.dataset.family) > rank(family));
    prov.insertBefore(g, after || null);
  };
  addGroup('chain', 'keys.group_chain', 'Blockchain data', (KEY_PROVIDER_GUIDE.find(g => g.id === 'chain') || {}).providers);
  addGroup('market', 'keys.group_market', 'Market data', (KEY_PROVIDER_GUIDE.find(g => g.id === 'market') || { providers: [] }).providers);
  addGroup('sports', 'connections.category.sports.title', 'Sports data', (KEY_PROVIDER_GUIDE.find(g => g.id === 'sports') || { providers: [] }).providers);
  getJSON('/api/cloud/providers')
    .then(d => {
      (d.providers || d.items || []).forEach(pr => { if (pr && pr.id) { PROVIDER_META[pr.id] = pr; if (pr.label) PROVIDER_LABELS[pr.id] = pr.label; } });
      addGroup('models', 'keys.group_models', 'Model providers', (d.providers || d.items || []).filter(p => !p.plugin_id));
      syncBaseUrl();
    })
    .catch(() => {});
  getJSON('/api/search/providers')
    .then(d => {
      const rows = d.providers || d.items || [];
      addGroup('search', 'keys.group_search', 'Web search', rows);

    })
    .catch(() => {});

  /* The custom OpenAI-compatible endpoint needs its address as well as a key. The field exists only
     while that provider is selected; the authority (set_credentials_authority) refuses a custom key
     without a safe base URL -- https to any host, or plain http only to a loopback host -- so a key is
     never sent in clear, and its reason is shown here verbatim rather than pre-empted. */
  const baseUrl = document.createElement('input');
  baseUrl.type = 'url'; baseUrl.className = 'inp key-base-url'; baseUrl.hidden = true;
  baseUrl.autocomplete = 'off'; baseUrl.spellcheck = false; baseUrl.setAttribute('aria-label', T('keys.base_url_aria', 'Custom endpoint base URL'));
  const baseUrlHint = el('div', 'subtle key-base-url-hint',
    T('keys.base_url_hint', 'Custom endpoint: the OpenAI-compatible base URL, ending in /v1 — https://host/v1, or http://127.0.0.1:port/v1 for a server on this machine. Plain http to any other host is refused so the key never travels in clear.'));
  baseUrlHint.hidden = true;
  const needsBaseUrl = () => { const v = prov.value.trim(); const meta = PROVIDER_META[v]; return meta ? !!meta.user_base_url : v === 'custom'; };
  /* Where a custom endpoint's key goes. An endpoint the operator typed in documents nothing about its
     auth, so they say: a Bearer token (the OpenAI convention), the bare key in a header they name
     (Azure's api-key, a proxy's x-api-key), or no key at all for an open server on their own machine.
     The server validates the header name and commits the choice with the endpoint and key. */
  const keyAuth = document.createElement('select');
  keyAuth.className = 'inp key-auth'; keyAuth.hidden = true; keyAuth.setAttribute('aria-label', T('keys.auth_aria', 'Where the key goes'));
  [['bearer', T('keys.auth_bearer', 'Key as Bearer token (most APIs)')],
   ['header', T('keys.auth_header', 'Key in a named header')],
   ['none', T('keys.auth_none', 'No key (open server)')]].forEach(([v, label]) => { const o = el('option', null, label); o.value = v; keyAuth.appendChild(o); });
  const keyHeader = document.createElement('input');
  keyHeader.type = 'text'; keyHeader.className = 'inp key-auth-header'; keyHeader.hidden = true; keyHeader.autocomplete = 'off'; keyHeader.spellcheck = false;
  keyHeader.placeholder = T('keys.auth_header_placeholder', 'header name, e.g. api-key'); keyHeader.setAttribute('aria-label', T('keys.auth_header_aria', 'Header that carries the key'));
  const authValue = () => keyAuth.value === 'none' ? 'none' : keyAuth.value === 'header' ? 'header:' + keyHeader.value.trim() : 'bearer';
  const syncAuth = () => {
    const show = needsBaseUrl();
    keyAuth.hidden = !show;
    keyHeader.hidden = !show || keyAuth.value !== 'header';
    const open = show && keyAuth.value === 'none';
    key.disabled = open;
    if (open) key.value = '';
    key.placeholder = open ? T('keys.no_key_placeholder', 'no key needed') : '';
  };
  keyAuth.addEventListener('change', syncAuth);
  const syncBaseUrl = () => { const show = needsBaseUrl(); baseUrl.hidden = !show; baseUrlHint.hidden = !show; syncAuth(); };
  prov.addEventListener('change', syncBaseUrl);

  const key = document.createElement('input');
  key.type = 'password'; key.className = 'inp'; key.setAttribute('aria-label', T('keys.key_aria', 'API key')); key.title = T('keys.key_title', 'Paste the API key here');
  key.autocomplete = 'off'; key.spellcheck = false;
  /* Show/Hide: reveal what is being typed, on request only. The stored value is never shown again. */
  const reveal = el('button', 'btn key-reveal', T('keys.show', 'Show')); reveal.type = 'button';
  reveal.setAttribute('aria-pressed', 'false'); reveal.title = T('keys.reveal_title', 'Show or hide the key you are typing');
  reveal.addEventListener('click', () => {
    const shown = key.type === 'text';
    key.type = shown ? 'password' : 'text';
    reveal.textContent = shown ? T('keys.show', 'Show') : T('keys.hide', 'Hide');
    reveal.setAttribute('aria-pressed', shown ? 'false' : 'true');
  });
  const save = el('button', 'btn primary key-save', T('keys.save', 'Save key')); save.type = 'button';
  /* Save for later: the EXPLICIT unverified path. The key is stored sealed in a quarantine
     slot nothing reads — no lane, no probe, no search uses it — and shows as unverified until
     a later verification promotes it. Offered next to the verified save so the open path
     stays the obvious one. */
  const later = el('button', 'btn key-save-later', T('keys.save_later', 'Save for later (unverified)')); later.type = 'button';
  const st = el('span', 'state idle key-save-state', '');
  const setSt = (cls, text) => { st.className = 'state ' + cls + ' key-save-state'; st.textContent = text; };
  /* A successful save re-renders the group so the new slot appears in the list; the confirmation
     is carried across that redraw, otherwise the only outcome the person ever sees is a refusal. */
  if (widgetCache.keySaveNote) { setSt('saved', widgetCache.keySaveNote); widgetCache.keySaveNote = ''; }
  /* Saving is the credential intake flow (/api/intake/*, core/credential_intelligence): the key is
     recognised on this machine, the ONE selected service is asked once whether it accepts it, and only
     a verified key is stored and bound. "Auto-detect" used to post the bare value to the slot store,
     which answered "unsupported credential name" for every key (measured 2026-09-14). The dropdown's
     web-search options carry the bare search id; the intake registry names them search.<id>. */
  const intakePost = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.ok !== false, status: r.status, j: j || {} };
  };
  const selectedGroup = () => { const o = prov.selectedOptions && prov.selectedOptions[0]; const g = o && o.parentElement; return (g && g.tagName === 'OPTGROUP' && g.dataset.family) || ''; };
  const selectedLabel = () => { const o = prov.selectedOptions && prov.selectedOptions[0]; return o && prov.value ? o.textContent : ''; };
  /* A refused intake step is a refusal to store, not words for the person: the server's code and
     text go to the console, the status line carries the keyed plain sentence. */
  const failText = (res) => { console.warn('key intake refused:', res.status, (res.j && (res.j.detail || res.j.error)) || ''); return T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); };
  const openEndpoint = () => needsBaseUrl() && keyAuth.value === 'none';
  /* The explicit "use anyway" for a custom endpoint that answered but cannot confirm a key. Offered
     only when the server says this session's outcome allows it; it stores the pair as unconfirmed and
     the first message is what judges the key. */
  const useAnyway = el('button', 'btn key-use-anyway', T('keys.use_anyway', 'Use this endpoint anyway')); useAnyway.type = 'button'; useAnyway.hidden = true;
  let assertableSession = '';
  useAnyway.addEventListener('click', async () => {
    if (!assertableSession) return;
    useAnyway.disabled = true;
    try {
      const done = await intakePost('/api/intake/complete', { session_id: assertableSession, persist: 'asserted' });
      assertableSession = ''; useAnyway.hidden = true;
      if (!done.ok) { setSt('failed', failText(done)); return; }
      key.value = '';
      const note = T('keys.stored_unconfirmed', 'Stored sealed on this machine as an UNCONFIRMED custom endpoint. It is now the active model provider; your first message will show whether the key works.');
      setSt('saved', note);
      widgetCache.keySaveNote = note;
      await refreshConnections();
      renderPane();
    } catch (e) { console.warn(e); setSt('failed', T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
    finally { useAnyway.disabled = false; }
  });
  const saveVerified = async () => {
    assertableSession = ''; useAnyway.hidden = true;
    const v = openEndpoint() ? 'no-key' : key.value;
    if (!v.trim()) { setSt('failed', T('keys.paste_first', 'Paste a key first.')); return; }
    if (needsBaseUrl() && keyAuth.value === 'header' && !keyHeader.value.trim()) { setSt('failed', T('keys.auth_header_first', 'Name the header that carries the key (for example api-key). Nothing was sent anywhere.')); keyHeader.focus(); return; }
    save.disabled = true;
    try {
      setSt('saving', T('keys.recognising', 'Recognising the key on this machine…'));
      const begun = await intakePost('/api/intake/begin', {});
      if (!begun.ok) throw new Error(failText(begun));
      const sid = begun.j.session_id;
      const classified = await intakePost('/api/intake/classify', { session_id: sid, value: v });
      if (!classified.ok) throw new Error(failText(classified));
      const candidates = classified.j.candidates || [];
      const picked = prov.value.trim();
      const providerId = picked ? (selectedGroup() === 'search' ? 'search.' + picked : selectedGroup() === 'chain' ? 'chain.' + picked : selectedGroup() === 'market' ? 'market.' + picked : selectedGroup() === 'sports' ? 'sports.' + picked : picked) : String(classified.j.suggestion || '');
      if (!providerId) {
        const names = candidates.map(c => c.label).filter(Boolean);
        const choices = names.length ? ' ' + tfmt('keys.could_be', 'It could be {names}.', { names: names.join(', ') }) : '';
        /* Choosing a service only helps when the key could belong to more than one; for something that is
           not a key at all, the advice is to copy it again. */
        const advice = names.length ? T('keys.choose_retry', 'Choose the service in the list, then press Save key again. Nothing was sent anywhere.')
          : T('keys.copy_again', 'API keys are one long word with no spaces. Copy it again from the provider\u2019s site and paste it here. Nothing was sent anywhere.');
        setSt('failed', (classified.j.reason || T('keys.cannot_tell', 'VOOL cannot tell which service this key is for.')) + choices + ' ' + advice);
        prov.focus();
        return;
      }
      if (!picked) { prov.value = providerId.replace(/^(search|chain|market|sports)\./, ''); syncBaseUrl(); }
      const label = selectedLabel() || (candidates[0] && candidates[0].label) || providerId;
      const verifyBody = { session_id: sid, provider_id: providerId };
      if (needsBaseUrl()) {
        if (!baseUrl.value.trim()) { setSt('failed', T('keys.base_url_first', 'Not stored — enter the base URL of the endpoint first (for example https://host/v1). Nothing was sent anywhere.')); baseUrl.focus(); return; }
        verifyBody.base_url = baseUrl.value.trim();
        verifyBody.auth = authValue();
      }
      setSt('saving', tfmt('keys.asking', 'Asking {label} once whether it accepts this key…', { label: label }));
      const verified = await intakePost('/api/intake/verify', verifyBody);
      if (!verified.ok) { setSt('failed', failText(verified)); return; }
      if (verified.j.outcome !== 'verified') {
        setSt('failed', verifyOutcomeMessage(label, verified.j));
        if (verified.j.can_use_unconfirmed) {
          assertableSession = sid; useAnyway.hidden = false;
          setSt('failed', verifyOutcomeMessage(label, verified.j) + ' ' + T('keys.use_anyway_hint', 'If this is your own server and you trust it, you can use it anyway; the first message will show whether the key works.'));
        }
        return;
      }
      setSt('saving', tfmt('keys.storing', '{label} accepted the key. Storing it sealed on this machine…', { label: label }));
      const done = await intakePost('/api/intake/complete', { session_id: sid });
      if (!done.ok) { setSt('failed', failText(done)); return; }
      key.value = '';                     /* the secret leaves the field the moment it is stored */
      const use = done.j.kind === 'search_web' ? T('keys.use_search', ' VOOL uses it for live web lookups from now on.') : done.j.kind === 'chain_data' ? T('keys.use_chain', ' VOOL uses it for read-only chain lookups in any chat from now on. It never signs or pays.') : done.j.kind === 'market_data' ? T('keys.use_market', ' VOOL uses it for crypto prices from now on.') : done.j.kind === 'sports_data' ? T('keys.use_sports', ' VOOL keeps it for sports data.') : T('keys.use_model', ' It is now the active model provider.');
      const credit = verified.j.account_state === 'exhausted' ? T('keys.credit_exhausted', ' Its credit limit is used up, so requests will fail until credit is added.') : '';
      /* A path-token binding names what the runtime now holds, never the secret: the origin the token
         is sent to and the one-way fingerprint its receipts carry. */
      const bound = done.j.origin ? tfmt('keys.bound_origin', ' Bound to {origin}', { origin: String(done.j.origin) }) + (done.j.credential_fingerprint ? tfmt('keys.fingerprint', ', fingerprint {fingerprint}', { fingerprint: done.j.credential_fingerprint }) : '') : '';
      const note = tfmt('keys.stored_sealed', 'Stored, sealed on this machine after {label} accepted the key.', { label: label }) + use + credit + bound;
      setSt('saved', note);
      widgetCache.keySaveNote = note;
      await refreshConnections();
      renderPane();
    } catch (e) { console.warn(e); setSt('failed', T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
    finally { save.disabled = false; }
  };
  save.addEventListener('click', saveVerified);
  /* Save-for-later runs the same local recognition and the same ONE provider selection, then
     stores WITHOUT asking anyone: nothing is sent anywhere. The key lands in quarantine. */
  later.addEventListener('click', async () => {
    const v = openEndpoint() ? 'no-key' : key.value;
    if (!v.trim()) { setSt('failed', T('keys.paste_first', 'Paste a key first.')); return; }
    later.disabled = true;
    try {
      setSt('saving', T('keys.recognising', 'Recognising the key on this machine…'));
      const begun = await intakePost('/api/intake/begin', {});
      if (!begun.ok) throw new Error(failText(begun));
      const sid = begun.j.session_id;
      const classified = await intakePost('/api/intake/classify', { session_id: sid, value: v });
      if (!classified.ok) throw new Error(failText(classified));
      const candidates = classified.j.candidates || [];
      const picked = prov.value.trim();
      const providerId = picked ? (selectedGroup() === 'search' ? 'search.' + picked : selectedGroup() === 'chain' ? 'chain.' + picked : selectedGroup() === 'market' ? 'market.' + picked : selectedGroup() === 'sports' ? 'sports.' + picked : picked) : String(classified.j.suggestion || '');
      if (!providerId) {
        const names = candidates.map(c => c.label).filter(Boolean);
        setSt('failed', (classified.j.reason || T('keys.cannot_tell', 'VOOL cannot tell which service this key is for.'))
          + (names.length ? ' ' + T('keys.choose_service_first', 'Choose the service in the list first.') : '')
          + T('keys.nothing_sent_suffix', ' Nothing was sent anywhere.'));
        prov.focus();
        return;
      }
      if (!picked) { prov.value = providerId.replace(/^(search|chain|market|sports)\./, ''); syncBaseUrl(); }
      const laterBody = { session_id: sid, provider_id: providerId };
      if (needsBaseUrl()) {
        if (!baseUrl.value.trim()) { setSt('failed', T('keys.base_url_first_short', 'Not stored — enter the base URL of the endpoint first. Nothing was sent anywhere.')); baseUrl.focus(); return; }
        laterBody.base_url = baseUrl.value.trim();
        laterBody.auth = authValue();
      }
      /* preview pins the provider on the session without any request; complete stores quarantined */
      const seen = await intakePost('/api/intake/preview', laterBody);
      if (!seen.ok) throw new Error(failText(seen));
      const done = await intakePost('/api/intake/complete', { session_id: sid, persist: 'later' });
      if (!done.ok) throw new Error(failText(done));
      key.value = '';
      const note = T('keys.stored_unverified', 'Stored sealed and UNVERIFIED for later. Nothing uses this key — not the model lane, not search — until you retry it from the list below and the provider accepts it.');
      setSt('saved', note);
      widgetCache.keySaveNote = note;
      await refreshConnections();
      renderPane();
    } catch (e) { console.warn(e); setSt('failed', T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
    finally { later.disabled = false; }
  });
  /* A retry that did not promote the key, in words: the key stays saved and unused either way. */
  function quarantineOutcome(label, outcome) {
    const p = { label: label };
    if (outcome === 'network_unavailable' || outcome === 'timeout') return tfmt('keys.quarantine_outcome.unreachable', 'VOOL could not reach {label}. Check your internet connection and try again. The key stays saved, unused.', p);
    if (outcome === 'invalid' || outcome === 'unauthorized') return tfmt('keys.quarantine_outcome.rejected', '{label} turned this key down. Check you copied all of it, or delete it.', p);
    if (outcome === 'exhausted') return tfmt('keys.quarantine_outcome.exhausted', '{label} says this key has no credit left. Add credit with {label}, then try again.', p);
    if (outcome === 'rate_limited' || outcome === 'provider_unavailable') return tfmt('keys.quarantine_outcome.busy', '{label} has too many requests right now. Try again in a little while. The key stays saved, unused.', p);
    return tfmt('keys.quarantine_outcome.unclear', '{label} did not give a clear answer, so the key is still not checked. It stays saved, unused.', p);
  }
  /* One sentence per verification outcome. The server keeps a rejected key apart from throttling, an
     outage, a timeout, a wrong address, a redirect and a non-API answer; so does each sentence, and none
     of them calls a key bad when the provider never judged it. Each state keeps its own catalog key so
     no translation can blur one outcome into another (a rejected key never becomes "FAILED", an
     unjudged key never becomes rejected). */
  function verifyOutcomeMessage(label, j) {
    /* The status and provider codes are diagnosis, not words for the person: the sentence
       stands on the outcome alone, and the codes go to the console. */
    if (j.http_status || j.provider_error_code) console.warn('key check ' + String(j.outcome || '') + ':', j.http_status || '', j.provider_error_code || '');
    const p = { label: label, http: '' };
    switch (String(j.outcome || '')) {
      case 'invalid': return tfmt('keys.outcome.invalid', '{label} rejected this key{http}. Check that you copied all of it and that it is a {label} key. Nothing was stored.', p);
      case 'unauthorized': return tfmt('keys.outcome.unauthorized', '{label} refused this request{http}. The key may lack permission for it, or may not be valid. Nothing was stored.', p);
      case 'exhausted': return tfmt('keys.outcome.exhausted', '{label} reports no credit or quota left for this key{http}. Add credit, then save again. Nothing was stored.', p);
      case 'gateway_blocked': return tfmt('keys.outcome.gateway_blocked', '{label} blocked this check before it reached the key service. The key was not judged. Try again later or from another network. Nothing was stored.', p);
      case 'rate_limited': return tfmt('keys.outcome.rate_limited', '{label} is limiting requests right now; {retry}. The key was not judged. Nothing was stored.',
        { label: label, retry: j.retry_after_s ? tfmt('keys.outcome.rate_limited.retry_secs', 'try again in {n} s', { n: Math.ceil(j.retry_after_s) }) : T('keys.outcome.rate_limited.retry_shortly', 'try again shortly') });
      case 'timeout': return tfmt('keys.outcome.timeout', '{label} did not answer in time. The key was not judged; try again. Nothing was stored.', p);
      case 'network_unavailable': return tfmt('keys.outcome.network_unavailable', 'Could not reach {label} from this machine. The key was not judged. Nothing was stored.', p);
      case 'provider_unavailable': return tfmt('keys.outcome.provider_unavailable', '{label} reported an outage{http}. The key was not judged; try again later. Nothing was stored.', p);
      case 'endpoint_not_found': return tfmt('keys.outcome.endpoint_not_found', 'No {label} API answered at that address{http}. Check the base URL. Nothing was stored.', p);
      case 'redirected': return tfmt('keys.outcome.redirected', 'The endpoint redirected to another site{origin}, so VOOL did not send the key there. Nothing was stored.',
        { origin: j.redirect_origin ? ' (' + j.redirect_origin + ')' : '' });
      case 'malformed_response': return T('keys.outcome.malformed_response', 'That address answered with a web page, not an API response (for example a network sign-in page). The key was not judged. Nothing was stored.');
      case 'unexpected_schema': return tfmt('keys.outcome.unexpected_schema', 'That address answered, but not the way the {label} API does. The key was not judged. Nothing was stored.', p);
      case 'public_endpoint': return T('keys.outcome.public_endpoint', 'That address answers without any key, so it cannot confirm this one; VOOL did not send the key. If the service has its own entry in the list, choose that instead. Nothing was stored.');
      case 'refused': return tfmt('keys.outcome.refused', 'VOOL did not send the key: {detail}. Nothing was stored.',
        { detail: j.detail || T('keys.outcome.refused.detail', 'the request was refused') });
      default: return tfmt('keys.outcome.unexpected', '{label} gave an unexpected answer{http}. The key was not judged. Nothing was stored.', p);
    }
  }
  /* Guided setup for a chain-data provider: the steps to get a working key (Alchemy needs its chains
     turned on), shown in a dialog on request. Presentation only; nothing is sent anywhere. */
  const steps = el('button', 'btn key-setup-steps', T('connecthelp.button', 'Help to connect')); steps.type = 'button'; steps.hidden = true;
  const guideRowFor = (value) => { const fam = selectedGroup(); return ((KEY_PROVIDER_GUIDE.find(g => g.id === fam) || {}).providers || []).find(r => r.provider === value); };
  const syncSteps = () => { steps.hidden = !guideRowFor(prov.value.trim()); };
  prov.addEventListener('change', syncSteps);
  steps.addEventListener('click', () => {
    const row = guideRowFor(prov.value.trim());
    if (row) openKeySetupDialog(row);
  });
  form.appendChild(prov); form.appendChild(steps); form.appendChild(baseUrl); form.appendChild(keyAuth); form.appendChild(keyHeader); form.appendChild(el('span', 'subtle', T('keys.key_label', 'Key'))); form.appendChild(key); form.appendChild(reveal); form.appendChild(save); form.appendChild(later); form.appendChild(useAnyway);
  stack.appendChild(form);
  stack.appendChild(baseUrlHint);
  stack.appendChild(st);
  /* The two save buttons do different things, and the note says both (it used to say "only a verified
     key is stored" right under "Save for later (unverified)"). */
  /* How the two save buttons differ is one click away, not a paragraph under every form. */
  const saveHelp = el('details', 'vs-learn');
  saveHelp.appendChild(el('summary', null, T('settings.learn_more', 'Learn more')));
  const saveHelpBody = el('div', 'vs-learn-body');
  saveHelpBody.appendChild(el('div', null, T('keys.save_note', 'Leave the provider on Auto-detect and VOOL recognises most keys by their start, or asks you to choose. Save key checks the key with that one service first and then uses it. Save for later keeps the key locked away and unused until you check it from the list below. A saved key is never shown again.')));
  saveHelpBody.appendChild(el('div', null, T('keys.plugin_checks_note', 'A check sends one request to the service you picked. Search checks may cost credits.')));
  saveHelp.appendChild(saveHelpBody);
  form.appendChild(saveHelp);
  /* X has more than one key, so it gets a guided setup instead of the single paste field. */
  /* Everything X (keys, paid features, bookmarks, approvals) sits in one fold, so the keys page
     reads as keys. It opens by itself when an X action waits for approval. */
  const xFold = el('details', 'vs-fold x-fold'); xFold.id = 'xFold';
  const xSum = el('summary', 'vs-fold-sum');
  const xIco = el('span', 'vs-card-ico vi'); xIco.dataset.ico = 'report'; xIco.setAttribute('aria-hidden', 'true');
  const xSumText = el('span', 'vs-fold-text');
  xSumText.appendChild(el('span', 'vs-fold-title', T('xsetup.title', 'X (Twitter)')));
  xSumText.appendChild(el('span', 'vs-line', T('keys.x_fold_hint', 'Connect X, set its limits and approve its actions.')));
  xSum.appendChild(xIco); xSum.appendChild(xSumText);
  xFold.appendChild(xSum);
  const xBody = el('div', 'vs-fold-body stack');
  xFold.appendChild(xBody);
  stack.appendChild(xFold);
  const xRow = el('div', 'inline x-setup-entry');
  xRow.appendChild(el('span', 'row-label', T('xsetup.title', 'X (Twitter)')));
  xRow.appendChild(el('span', 'subtle', T('xsetup.entry_note', 'X uses several keys. The guided setup says what to paste where and checks them with one read.')));
  const xBtn = el('button', 'btn x-setup-open', T('xsetup.open', 'Connect X')); xBtn.type = 'button';
  xBtn.addEventListener('click', () => openXSetupDialog(async () => { await refreshConnections(); renderPane(); }));
  xRow.appendChild(xBtn);
  xBody.appendChild(xRow);
  const xFeatures = el('div', 'x-features'); xBody.appendChild(xFeatures); widgetXFeatures(xFeatures);
  const bookmarkSetup = el('div', 'x-bookmark-setup'); xBody.appendChild(bookmarkSetup); widgetXBookmarks(bookmarkSetup);
  const xActivity = el('div', 'x-activity'); xBody.appendChild(xActivity); widgetXActivity(xActivity);
  new MutationObserver(() => { if (xActivity.querySelector('.x-action-card')) xFold.open = true; }).observe(xActivity, { childList: true, subtree: true });
  /* Once opened, the fold stays open for this window (a sign-in round trip or a redraw keeps it). */
  try { if (sessionStorage.getItem('vool.settings.xfold') === '1') xFold.open = true; } catch (e) {}
  /* X's sign-in hands back to #keys/x: the person lands on the X fold they started from. */
  if (/^#keys\/x$/.test(location.hash)) xFold.open = true;
  xFold.addEventListener('toggle', () => { try { sessionStorage.setItem('vool.settings.xfold', xFold.open ? '1' : '0'); } catch (e) {} });
  /* Kalshi and Polymarket sit in their own fold: a connection is checked with one read
     (core/prediction_markets_setup.py); Kalshi bets go through core/prediction_bets.py only. */
  const pmFold = el('details', 'vs-fold market-fold'); pmFold.id = 'marketsFold';
  const pmSum = el('summary', 'vs-fold-sum');
  const pmIco = el('span', 'vs-card-ico vi'); pmIco.dataset.ico = 'report'; pmIco.setAttribute('aria-hidden', 'true');
  const pmSumText = el('span', 'vs-fold-text');
  pmSumText.appendChild(el('span', 'vs-fold-title', T('connecthelp.group.prediction.title', 'Prediction markets')));
  pmSumText.appendChild(el('span', 'vs-line', T('markets.fold_hint', 'Connect Kalshi or Polymarket to see your balance and positions, and place Kalshi bets under your limits.')));
  pmSum.appendChild(pmIco); pmSum.appendChild(pmSumText); pmFold.appendChild(pmSum);
  const pmBody = el('div', 'vs-fold-body stack'); pmFold.appendChild(pmBody);
  pmBody.appendChild(el('p', 'subtle', T('connecthelp.group.prediction.description', 'See your Kalshi and Polymarket balances and positions. Kalshi bets stay off until you set limits, and each one needs your approval or a permission you gave.')));
  const savedNames = new Set(((src && (src.credentials || src.items)) || []).map(c => c.name));
  [['kalshi', 'Kalshi', 'prediction.kalshi'], ['polymarket', 'Polymarket', 'prediction.polymarket']].forEach(([pid, plabel, slot]) => {
    const line = el('div', 'inline market-entry'); line.dataset.provider = pid;
    line.appendChild(el('span', 'row-label', plabel));
    if (savedNames.has(slot)) line.appendChild(el('span', 'pill on', T('keyguide.key_saved', 'Key saved')));
    const open = el('button', 'btn market-open-' + pid, pid === 'kalshi' ? T('markets.connect_kalshi', 'Connect Kalshi') : T('markets.connect_polymarket', 'Connect Polymarket')); open.type = 'button';
    open.addEventListener('click', () => { pmFold.open = true; openMarketConnectDialog(pid, async () => { await refreshConnections(); renderPane(); }, keyTestMessage); });
    line.appendChild(open);
    const help = el('button', 'btn market-help-' + pid, T('connecthelp.button', 'Help to connect')); help.type = 'button';
    help.addEventListener('click', () => {
      const row = ((KEY_PROVIDER_GUIDE.find(g => g.id === 'prediction') || {}).providers || []).find(r => r.provider === pid);
      if (row) openKeySetupDialog(row, () => open.click());
    });
    line.appendChild(help);
    pmBody.appendChild(line);
  });
  const betBox = el('div', 'stack market-bets'); pmBody.appendChild(betBox); widgetMarketBets(betBox, () => { pmFold.open = true; });
  stack.appendChild(pmFold);
  /* Keys saved for later: unverified, sealed, and unreachable by anything that runs. This is
     where a person SEES that status, retries one (a verified answer promotes it into use) or
     deletes it. Nothing here can touch a verified binding. */
  const quarantine = el('div', 'stack');
  stack.appendChild(quarantine);
  const drawQuarantine = async () => {
    quarantine.textContent = '';
    let q;
    try { q = await getJSON('/api/intake/quarantine/list'); }
    catch (e) { console.warn(e); quarantine.appendChild(el('div', 'subtle', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
    const rows = (q && (q.quarantined || (q.data && q.data.quarantined))) || [];
    if (!rows.length) return;
    quarantine.appendChild(el('div', 'row-label', T('keys.quarantine_title', 'Saved for later (unverified)')));
    quarantine.appendChild(el('div', 'subtle', T('keys.quarantine_help', 'These keys are sealed on this machine and nothing uses them — not the model lane, not search. Retry asks the provider once; only its acceptance promotes a key into use.')));
    rows.forEach(row => {
      const line = el('div', 'inline');
      const pill = el('span', 'pill');
      pill.appendChild(el('span', null, row.provider_label || row.provider_id));
      line.appendChild(pill);
      const why = row.status === 'unverified_quarantined' ? 'not checked yet' : 'not in use';
      const savedAt = row.created_at ? new Date(row.created_at) : null;
      const qst = el('span', 'subtle quarantine-state', why + (savedAt && !isNaN(savedAt) ? ' · ' + tfmt('keys.saved_state', 'saved {date}', { date: savedAt.toLocaleString() }) : ''));
      const retry = el('button', 'btn key-quarantine-retry', T('keys.retry', 'Retry')); retry.type = 'button'; retry.dataset.provider = row.provider_id;
      retry.addEventListener('click', async () => {
        retry.disabled = true; qst.textContent = tfmt('keys.quarantine_retrying', 'Asking {label} once whether it accepts this key…', { label: (row.provider_label || row.provider_id) });
        try {
          const r = await fetch('/api/intake/quarantine/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider_id: row.provider_id }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.ok === false) { console.warn('quarantine retry refused:', r.status, (j && (j.detail || j.error)) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
          if (j.promoted) { qst.textContent = T('keys.quarantine_promoted', 'Verified and now in use — promoted out of quarantine.'); await drawQuarantine(); await refreshConnections(); renderPane(); }
          else qst.textContent = quarantineOutcome(row.provider_label || row.provider_id, String(j.outcome || ''));
        } catch (e) { console.warn(e); qst.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); retry.disabled = false; }
      });
      const del = el('button', 'btn danger key-quarantine-delete', T('keys.delete', 'Delete')); del.type = 'button'; del.dataset.provider = row.provider_id;
      del.addEventListener('click', async () => {
        if (!confirm(tfmt('keys.quarantine_delete_confirm', 'Delete the unverified key for {label} from this machine? Nothing is sent anywhere.', { label: (row.provider_label || row.provider_id) }))) return;
        del.disabled = true; qst.textContent = T('keys.deleting', 'Deleting…');
        try {
          const r = await fetch('/api/intake/quarantine/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider_id: row.provider_id }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.ok === false) { console.warn('quarantine delete refused:', r.status, (j && (j.detail || j.error)) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
          await drawQuarantine(); await refreshConnections(); renderPane();
        } catch (e) { console.warn(e); qst.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); del.disabled = false; }
      });
      line.appendChild(retry); line.appendChild(del); line.appendChild(qst);
      quarantine.appendChild(line);
    });
  };
  drawQuarantine();

}

/* Public setup links are local metadata, not verification destinations. The server resolves
   category/provider copy through the locale's catalog (keyguide.*); these widget strings
   resolve through the page's own T() so buttons and notes follow the selected language. */
const KEY_PROVIDER_GUIDE = __KEY_PROVIDER_GUIDE__;
/* The guided setup dialog for one provider row: numbered steps, the chains it covers, and the notes
   (what this release does not use, plan limits). `onAdd` selects the provider in the key form. */
/* "Help to connect": the four parts every connection's guide has (core/connect_help.py) -- get the
   key, paste it, check it works, and what to do when it does not -- in one dialog, opened from the
   provider guide or the key form. Presentation only; nothing is sent anywhere. */
function openKeySetupDialog(row, onAdd) {
  document.querySelector('dialog.key-setup-dialog')?.remove();
  const dlg = document.createElement('dialog'); dlg.className = 'key-setup-dialog connect-help-dialog';
  const title = tfmt('connecthelp.title', 'Connect {label}', { label: row.label });
  dlg.setAttribute('aria-label', title);
  dlg.appendChild(el('h3', null, title));
  if (row.description) dlg.appendChild(el('p', 'subtle', row.description));
  if (row.chains && row.chains.length) dlg.appendChild(el('p', 'subtle', tfmt('keyguide.setup_chains', 'Chains: {chains}', { chains: row.chains.join(', ') })));
  const part = (key, fallback) => dlg.appendChild(el('h4', 'row-label connect-help-part', T(key, fallback)));
  const get = row.get || row.steps || [];
  if (get.length) {
    part('connecthelp.get', 'Get it');
    const list = document.createElement('ol'); list.className = 'key-setup-steps-list';
    get.forEach(text => list.appendChild(el('li', null, text)));
    dlg.appendChild(list);
  }
  (row.notes || []).forEach(text => dlg.appendChild(el('p', 'subtle', text)));
  if (row.paste) { part('connecthelp.paste', 'Paste it'); dlg.appendChild(el('p', null, row.paste)); }
  if (row.check) { part('connecthelp.check', 'Check it works'); dlg.appendChild(el('p', null, row.check)); }
  if (row.trouble && row.trouble.length) {
    part('connecthelp.trouble', 'If it doesn\u2019t work');
    const box = el('div', 'connect-help-trouble');
    row.trouble.forEach(t => {
      const item = el('details', 'vs-learn');
      item.appendChild(el('summary', null, t.problem));
      item.appendChild(el('div', 'vs-learn-body', t.fix));
      box.appendChild(item);
    });
    dlg.appendChild(box);
  }
  const actions = el('div', 'inline');
  if (row.url) {
    const link = el('a', 'key-guide-link', T('keyguide.official_site', 'Official site ↗')); link.href = row.url;
    link.target = '_blank'; link.rel = 'noopener noreferrer'; actions.appendChild(link);
  }
  if (onAdd) {
    const add = el('button', 'btn primary', connectActionText(row)); add.type = 'button';
    add.addEventListener('click', () => { dlg.close(); onAdd(); }); actions.appendChild(add);
  }
  const close = el('button', 'btn', T('connecthelp.close', 'Close')); close.type = 'button';
  close.addEventListener('click', () => dlg.close()); actions.appendChild(close);
  dlg.appendChild(actions);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}
/* The guide's main button names what it does for each kind of connection. */
function connectActionText(row) {
  if (row.action === 'x') return T('xsetup.open', 'Connect X');
  if (row.action === 'chat') return row.provider === 'discord' ? T('phone.bot_connect_discord', 'Connect Discord') : T('phone.bot_connect_telegram', 'Connect Telegram');
  if (row.action === 'kalshi') return T('markets.connect_kalshi', 'Connect Kalshi');
  if (row.action === 'polymarket') return T('markets.connect_polymarket', 'Connect Polymarket');
  return T('keyguide.setup_add', 'Add key now');
}
/* Kalshi and Polymarket (core/prediction_markets_setup.py): a check reads a balance or a position
   value once, and a connection is saved only after the service answered. Nothing in the connect dialog
   bets or moves money, and no key is ever shown back. */
const MARKET_INPUT_WORDS = {
  missing_key_id: ['markets.missing_key_id', 'Paste the Key ID.'],
  bad_key_id: ['markets.bad_key_id', 'That does not look like a Kalshi Key ID. Copy it again from Kalshi.'],
  missing_private_key: ['markets.missing_private_key', 'Choose the key file Kalshi downloaded, or paste what is in it.'],
  bad_private_key: ['markets.bad_private_key', 'That is not a key file VOOL can use. Choose the file Kalshi downloaded when you made the key.'],
  private_key_locked: ['markets.private_key_locked', 'This key file has a password on it. Make a new key on Kalshi and use its file.'],
  missing_address: ['markets.missing_address', 'Paste your Polymarket wallet address.'],
  bad_address: ['markets.bad_address', 'That is not a wallet address. It starts with 0x, followed by 40 letters and numbers.'],
  store_failed: ['markets.store_failed', 'The check passed, but VOOL could not save it on this computer. Try again.'],
  store_unreadable: ['markets.store_unreadable', 'VOOL could not read the saved connection on this computer. Remove it and connect again.'],
};
function marketMoney(n) {
  try { return new Intl.NumberFormat(document.documentElement.lang || 'en', { style: 'currency', currency: 'USD' }).format(Number(n) || 0); }
  catch (e) { return '$' + (Number(n) || 0).toFixed(2); }
}
/* The sentence for a market check. A failure the service named uses the same words as every other
   key's Test (keyTestMessage), passed in by the keys page. */
function marketResultText(provider, j, failWords) {
  const label = provider === 'kalshi' ? 'Kalshi' : 'Polymarket';
  if (j && j.ok && provider === 'kalshi') return tfmt('markets.kalshi_ok', 'Kalshi accepted the key. Cash: {cash}. In positions: {positions}. Betting stays off until you set limits under Kalshi bets.', { cash: marketMoney(j.cash), positions: marketMoney(j.positions) });
  if (j && j.ok) {
    const line = tfmt('markets.polymarket_ok', 'Polymarket shows open positions worth {positions} for {account}.', { positions: marketMoney(j.positions), account: j.account || '' });
    return Number(j.positions) > 0 ? line : line + ' ' + T('markets.polymarket_zero', 'If you expected more, check you copied the address from your own Polymarket profile.');
  }
  const state = String((j && j.state) || '');
  if (MARKET_INPUT_WORDS[state]) return T(MARKET_INPUT_WORDS[state][0], MARKET_INPUT_WORDS[state][1]);
  return failWords ? failWords(label, j || {}) : T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.");
}
/* Kalshi bets (core/prediction_bets.py). Betting is off until the owner sets limits; each bet is
   approved here one by one, or covered by a standing permission the owner gives here (to VOOL in chat
   or to one named skill). Approve sends that exact bet once, all or nothing, capped at its ceiling. */
const BET_STATE_WORDS = {
  pending: ['bets.state_pending', 'Waiting for you'], sending: ['bets.state_sending', 'Sending'],
  placed: ['bets.state_placed', 'Placed'], not_filled: ['bets.state_not_filled', 'Not filled, nothing spent'],
  failed: ['bets.state_failed', 'Not placed'], unknown: ['bets.state_unknown', 'Unclear if it was placed'],
  declined: ['bets.state_declined', 'Declined'], expired: ['bets.state_expired', 'Expired'],
};
const BET_REFUSAL_WORDS = {
  per_bet_over_daily: ['bets.err_per_bet_over_daily', 'The most per bet cannot be more than the most per day.'],
  bad_amount: ['bets.err_bad_amount', 'Use an amount in dollars, from 0 up to 10,000.'],
  over_limits: ['bets.err_over_limits', 'A permission cannot go above your betting limits. Raise the limits first.'],
  bad_who: ['bets.err_bad_who', 'Choose VOOL in chat, or type the name of the skill.'],
  bad_days: ['bets.err_bad_days', 'Choose between 1 and 90 days.'],
  over_per_bet: ['bets.err_over_per_bet', 'This bet is now above your limit per bet, so it was not sent.'],
  over_daily: ['bets.err_over_daily', 'This bet would go past your limit for today, so it was not sent.'],
  not_pending: ['bets.err_not_pending', 'This bet was already decided.'],
};
function marketBetText(j) {
  const s = String((j && j.state) || '');
  if (BET_REFUSAL_WORDS[s]) return T(BET_REFUSAL_WORDS[s][0], BET_REFUSAL_WORDS[s][1]);
  return T('settings.row_not_saved', "Couldn’t save that just now. Try again.");
}
async function betCall(payload) {
  const r = await fetch('/api/markets/bets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.ok !== false, j: j || {} };
}
function betWho(who) {
  if (who === 'assistant') return T('bets.who_assistant', 'VOOL in chat');
  if (who === 'remote') return T('bets.who_remote', 'A chat from outside this computer');
  return tfmt('bets.who_skill', 'The skill {name}', { name: String(who || '').replace(/^skill:/, '') });
}
function betLine(b) {
  const side = b.side === 'yes' ? (b.market && b.market.yes_means) || T('bets.side_yes', 'Yes') : (b.market && b.market.no_means) || T('bets.side_no', 'No');
  return tfmt('bets.line', '{title}: {side}, {count} contracts at {price} each. At most {max}.',
    { title: (b.market && b.market.title) || b.ticker, side: side, count: b.count, price: marketMoney((b.price_cents || 0) / 100), max: marketMoney((b.max_cents || 0) / 100) });
}
function widgetMarketBets(host, openFold) {
  const note = el('p', 'subtle bets-state'); note.setAttribute('role', 'status');
  const draw = async (message) => {
    let res;
    try { res = await betCall({ action: 'state' }); } catch (e) { res = { ok: false, j: {} }; }
    host.replaceChildren();
    host.appendChild(el('h4', 'row-label', T('bets.title', 'Kalshi bets')));
    if (!res.ok) { host.appendChild(el('p', 'subtle', T('settings.row_unavailable', "Couldn’t load this right now. Try again."))); return; }
    const v = res.j;
    const off = !v.limits.per_bet_cents;
    /* One plain switch says whether VOOL may place real-money bets at all; the limits are set when it is turned on and
       show only while it is on. Before, the two amount fields were the only way to turn betting on, and the permissions
       that skip asking sat further down (SETTINGS-AUDIT fix 5). Off is the server's own "both limits 0". */
    const livePermissions = v.permissions.filter(p => p.live).length;
    const switchLine = el('label', 'inline bets-switch');
    const allow = document.createElement('input'); allow.type = 'checkbox'; allow.className = 'bets-allow'; allow.checked = !off;
    switchLine.appendChild(allow); switchLine.appendChild(el('span', 'row-label', T('bets.switch', 'Allow real-money bets on Kalshi')));
    host.appendChild(switchLine);
    if (!off && livePermissions) host.appendChild(el('p', 'subtle bets-active-permissions', tfmt('bets.active_permissions', 'Bets without asking: {count} permission(s) active, listed below.', { count: livePermissions })));
    host.appendChild(el('p', 'subtle', off
      ? T('bets.off_note', 'Betting is off. Turn it on to set how much VOOL may bet. Every bet still waits for your approval unless you give a permission.')
      : tfmt('bets.used_today', 'Used in the last 24 hours: {spent} of {daily}.', { spent: marketMoney(v.spent_today_cents / 100), daily: marketMoney(v.limits.daily_cents / 100) })));
    /* Limits */
    const limits = el('div', 'inline bets-limits'); limits.hidden = off;
    const num = (value, aria) => { const i = document.createElement('input'); i.type = 'number'; i.min = '0'; i.step = '1'; i.className = 'inp'; i.style.width = '7em'; i.value = String(value); i.setAttribute('aria-label', aria); return i; };
    const perBet = num(v.limits.per_bet_cents / 100, T('bets.per_bet', 'Most per bet ($)'));
    const daily = num(v.limits.daily_cents / 100, T('bets.per_day', 'Most per day ($)'));
    limits.appendChild(el('span', 'row-label', T('bets.per_bet', 'Most per bet ($)'))); limits.appendChild(perBet);
    limits.appendChild(el('span', 'row-label', T('bets.per_day', 'Most per day ($)'))); limits.appendChild(daily);
    const saveLimits = el('button', 'btn bets-save-limits', off ? T('bets.turn_on', 'Turn on with these limits') : T('bets.save_limits', 'Save limits')); saveLimits.type = 'button';
    saveLimits.addEventListener('click', async () => {
      if (!(Number(perBet.value) > 0 && Number(daily.value) > 0)) { note.textContent = T('bets.need_limits', 'Set both limits above 0 to turn betting on.'); return; }
      const r = await betCall({ action: 'set_limits', per_bet_usd: Number(perBet.value || 0), daily_usd: Number(daily.value || 0) });
      draw(r.ok ? T('bets.limits_saved_plain', 'Limits saved.') : marketBetText(r.j));
    });
    allow.addEventListener('change', async () => {
      if (allow.checked) { limits.hidden = false; perBet.focus(); return; }
      if (off) { limits.hidden = true; return; }
      allow.disabled = true;
      const r = await betCall({ action: 'set_limits', per_bet_usd: 0, daily_usd: 0 });
      draw(r.ok ? T('bets.turned_off', 'Betting is off. No bet is placed, and no permission can place one.') : marketBetText(r.j));
    });
    limits.appendChild(saveLimits); host.appendChild(limits);
    /* Pending bets: the owner's approve or decline of one exact bet. */
    if (v.pending.length) {
      openFold();
      host.appendChild(el('h4', 'row-label', T('bets.pending_title', 'Bets waiting for you')));
      v.pending.forEach(b => {
        const card = el('div', 'vs-card bet-card'); card.dataset.bet = b.id;
        card.appendChild(el('strong', null, betLine(b)));
        card.appendChild(el('p', 'subtle', tfmt('bets.asked_by', 'Asked by {who}.', { who: betWho(b.source) }) + (b.reason ? ' ' + b.reason : '')));
        card.appendChild(el('p', 'subtle', T('bets.all_or_nothing', 'Approve sends this exact bet once. It is filled completely right away, or not at all.')));
        const row = el('div', 'inline');
        const yes = el('button', 'btn primary bet-approve', T('bets.approve', 'Approve bet')); yes.type = 'button';
        yes.addEventListener('click', async () => {
          if (!confirm(tfmt('bets.approve_confirm', 'Place this bet on your Kalshi account?\n\n{line}', { line: betLine(b) }))) return;
          yes.disabled = true;
          const r = await betCall({ action: 'approve', bet_id: b.id, hash: b.hash });
          const s = r.j.bet ? r.j.bet.state : '';
          draw(r.ok ? T((BET_STATE_WORDS[s] || BET_STATE_WORDS.unknown)[0], (BET_STATE_WORDS[s] || BET_STATE_WORDS.unknown)[1]) : marketBetText(r.j));
        });
        const no = el('button', 'btn bet-decline', T('bets.decline', 'Decline')); no.type = 'button';
        no.addEventListener('click', async () => { await betCall({ action: 'decline', bet_id: b.id }); draw(T('bets.state_declined', 'Declined')); });
        row.appendChild(yes); row.appendChild(no); card.appendChild(row); host.appendChild(card);
      });
    }
    /* Standing permissions: bets inside them go without a card. */
    host.appendChild(el('h4', 'row-label', T('bets.permissions_title', 'Auto-bet permissions')));
    host.appendChild(el('p', 'subtle', T('bets.permissions_note', 'A permission lets VOOL in chat, or one skill you name, place bets without asking each time, inside its own limits and until it ends. Your betting limits still apply. Revoke it at any time.')));
    v.permissions.filter(p => p.live).forEach(p => {
      const line = el('div', 'inline bet-permission'); line.dataset.permission = p.id;
      line.appendChild(el('span', null, tfmt('bets.permission_line', '{who}: up to {per_bet} a bet, {daily} a day, until {until}. Used today: {spent}.',
        { who: betWho(p.who), per_bet: marketMoney(p.per_bet_cents / 100), daily: marketMoney(p.daily_cents / 100),
          until: new Date(p.expires_at * 1000).toLocaleDateString(document.documentElement.lang || undefined), spent: marketMoney(p.spent_today_cents / 100) })));
      const rv = el('button', 'btn bet-revoke', T('bets.revoke', 'Revoke')); rv.type = 'button';
      rv.addEventListener('click', async () => { const r = await betCall({ action: 'revoke', permission_id: p.id }); draw(r.ok ? T('bets.revoked', 'Permission revoked.') : marketBetText(r.j)); });
      line.appendChild(rv); host.appendChild(line);
    });
    if (!off) {
      const form = el('div', 'inline bets-grant');
      const who = document.createElement('select'); who.className = 'inp bets-grant-who'; who.setAttribute('aria-label', T('bets.grant_who', 'Who'));
      [['assistant', T('bets.who_assistant', 'VOOL in chat')], ['skill', T('bets.who_a_skill', 'A skill')]].forEach(([value, label]) => { const o = el('option', null, label); o.value = value; who.appendChild(o); });
      const skill = document.createElement('input'); skill.type = 'text'; skill.className = 'inp bets-grant-skill'; skill.hidden = true;
      skill.placeholder = T('bets.skill_name', 'Skill name'); skill.setAttribute('aria-label', T('bets.skill_name', 'Skill name'));
      who.addEventListener('change', () => { skill.hidden = who.value !== 'skill'; });
      const gPer = num(Math.min(5, v.limits.per_bet_cents / 100), T('bets.per_bet', 'Most per bet ($)'));
      const gDay = num(Math.min(10, v.limits.daily_cents / 100), T('bets.per_day', 'Most per day ($)'));
      const days = num(7, T('bets.days', 'Days')); days.min = '1'; days.max = '90';
      const give = el('button', 'btn bets-grant-give', T('bets.grant', 'Give permission')); give.type = 'button';
      give.addEventListener('click', async () => {
        const target = who.value === 'assistant' ? 'assistant' : 'skill:' + skill.value.trim();
        if (!confirm(tfmt('bets.grant_confirm', 'Let {who} place Kalshi bets without asking, up to {per_bet} a bet and {daily} a day, for {days} days?',
          { who: betWho(target), per_bet: marketMoney(Number(gPer.value || 0)), daily: marketMoney(Number(gDay.value || 0)), days: days.value }))) return;
        const r = await betCall({ action: 'grant', who: target, per_bet_usd: Number(gPer.value || 0), daily_usd: Number(gDay.value || 0), days: Number(days.value || 0) });
        draw(r.ok ? T('bets.granted', 'Permission given.') : marketBetText(r.j));
      });
      [who, skill, el('span', 'row-label', T('bets.per_bet', 'Most per bet ($)')), gPer, el('span', 'row-label', T('bets.per_day', 'Most per day ($)')), gDay,
       el('span', 'row-label', T('bets.days', 'Days')), days, give].forEach(x => form.appendChild(x));
      host.appendChild(form);
    }
    /* Receipts: every bet, whoever asked and however it was decided. */
    if (v.recent.length) {
      const fold = el('details', 'vs-learn bets-recent');
      fold.appendChild(el('summary', null, T('bets.recent_title', 'Recent bets')));
      v.recent.forEach(b => {
        const words = BET_STATE_WORDS[b.state] || BET_STATE_WORDS.unknown;
        const line = el('div', 'stack bet-receipt'); line.dataset.bet = b.id; line.dataset.state = b.state;
        line.appendChild(el('span', null, betLine(b) + ' · ' + T(words[0], words[1])));
        const how = b.approved_by === 'owner' ? T('bets.by_owner', 'You approved it.') : b.approved_by ? T('bets.by_permission', 'Placed under your permission.') : '';
        const paid = b.state === 'placed' && typeof b.spent_cents === 'number' ? ' ' + tfmt('bets.paid', 'Filled {filled}, paid {paid} with fees.', { filled: b.filled, paid: marketMoney(b.spent_cents / 100) }) : '';
        line.appendChild(el('span', 'subtle', tfmt('bets.asked_by', 'Asked by {who}.', { who: betWho(b.source) }) + ' ' + how + paid));
        if (b.state === 'failed' && !b.resolved_by_owner) {
          const why = b.error === 'insufficient_balance' ? T('bets.why_balance', 'Your Kalshi account does not have enough money for it.')
            : /^(unauthorized|token_authentication_failure|no_key)$/.test(String(b.error || '')) ? T('bets.why_key', 'Kalshi did not accept the key. Test it in Connections.')
            : T('bets.why_other', 'Kalshi refused it. Nothing was spent.');
          line.appendChild(el('span', 'subtle', why));
        }
        if (b.state === 'unknown') {
          line.appendChild(el('span', 'subtle', T('bets.unknown_note', 'Kalshi’s answer was lost. Check your orders on Kalshi, then say what you found. It counts against your limits until then.')));
          const row = el('div', 'inline');
          [['placed', T('bets.found_placed', 'It was placed')], ['not_placed', T('bets.found_not_placed', 'It was not placed')]].forEach(([outcome, label]) => {
            const b2 = el('button', 'btn', label); b2.type = 'button';
            b2.addEventListener('click', async () => { const r = await betCall({ action: 'resolve', bet_id: b.id, outcome: outcome }); draw(r.ok ? T('bets.saved', 'Saved.') : marketBetText(r.j)); });
            row.appendChild(b2);
          });
          line.appendChild(row);
        }
        fold.appendChild(line);
      });
      host.appendChild(fold);
    }
    host.appendChild(note);
    if (message) note.textContent = message;
  };
  draw('');
}
async function marketCall(payload) {
  const r = await fetch('/api/markets/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.ok !== false, j: j || {} };
}
function openMarketConnectDialog(provider, onSaved, failWords) {
  document.querySelector('dialog.key-setup-dialog')?.remove();
  const kalshi = provider === 'kalshi';
  const label = kalshi ? 'Kalshi' : 'Polymarket';
  const dlg = document.createElement('dialog'); dlg.className = 'key-setup-dialog market-connect-dialog';
  dlg.dataset.provider = provider;
  const title = kalshi ? T('markets.connect_kalshi', 'Connect Kalshi') : T('markets.connect_polymarket', 'Connect Polymarket');
  dlg.setAttribute('aria-label', title); dlg.appendChild(el('h3', null, title));
  dlg.appendChild(el('p', 'subtle', kalshi
    ? T('markets.kalshi_intro', 'Paste the Key ID and the key file from Kalshi. VOOL reads your balance once to check them. Nothing is bet until you turn on betting with your own limits.')
    : T('markets.polymarket_intro', 'Paste the wallet address from your Polymarket profile. It is public, so no password or key is needed. VOOL only reads: it never bets or moves money.')));
  const form = el('div', 'stack');
  const field = (labelKey, labelText, input) => { const wrap = el('label', 'stack'); wrap.appendChild(el('span', 'row-label', T(labelKey, labelText))); wrap.appendChild(input); form.appendChild(wrap); return input; };
  let keyId = null, pem = null, address = null;
  if (kalshi) {
    keyId = document.createElement('input'); keyId.type = 'text'; keyId.className = 'inp market-key-id'; keyId.autocomplete = 'off'; keyId.spellcheck = false;
    field('markets.key_id', 'Key ID', keyId);
    pem = document.createElement('textarea'); pem.className = 'inp market-private-key'; pem.rows = 5; pem.autocomplete = 'off'; pem.spellcheck = false;
    pem.placeholder = '-----BEGIN PRIVATE KEY-----';
    field('markets.private_key', 'Private key file', pem);
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.key,.pem,.txt,text/plain'; file.hidden = true; file.className = 'market-key-file';
    const pick = el('button', 'btn market-key-pick', T('markets.choose_file', 'Choose key file')); pick.type = 'button';
    pick.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 16384) { note.textContent = T(MARKET_INPUT_WORDS.bad_private_key[0], MARKET_INPUT_WORDS.bad_private_key[1]); return; }
      const reader = new FileReader();
      reader.onload = () => { pem.value = String(reader.result || ''); note.textContent = T('markets.file_read', 'Key file read on this computer. Press Check and save.'); };
      reader.readAsText(f);
    });
    form.appendChild(pick); form.appendChild(file);
  } else {
    address = document.createElement('input'); address.type = 'text'; address.className = 'inp market-address'; address.autocomplete = 'off'; address.spellcheck = false;
    address.placeholder = '0x…';
    field('markets.address', 'Wallet address', address);
  }
  dlg.appendChild(form);
  const note = el('p', 'subtle market-connect-state'); note.setAttribute('role', 'status'); dlg.appendChild(note);
  const actions = el('div', 'inline');
  const save = el('button', 'btn primary market-connect-save', T('xsetup.check_save', 'Check and save')); save.type = 'button';
  save.addEventListener('click', async () => {
    save.disabled = true; note.textContent = tfmt('markets.checking', 'Asking {label} once…', { label: label });
    try {
      const res = await marketCall(kalshi ? { action: 'kalshi_connect', key_id: keyId.value, private_key: pem.value } : { action: 'polymarket_connect', address: address.value });
      const text = marketResultText(provider, res.ok ? res.j : res.j, failWords);
      note.textContent = res.ok ? text : text + ' ' + T('markets.nothing_saved', 'Nothing was saved.');
      if (res.ok) { if (pem) pem.value = ''; if (onSaved) onSaved(); }
    } catch (e) { console.warn(e); note.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
    save.disabled = false;
  });
  actions.appendChild(save);
  const help = el('button', 'btn market-connect-help', T('connecthelp.button', 'Help to connect')); help.type = 'button';
  help.addEventListener('click', () => {
    const row = ((KEY_PROVIDER_GUIDE.find(g => g.id === 'prediction') || {}).providers || []).find(r => r.provider === provider);
    if (row) openKeySetupDialog(row, () => openMarketConnectDialog(provider, onSaved, failWords));
  });
  actions.appendChild(help);
  const close = el('button', 'btn', T('connecthelp.close', 'Close')); close.type = 'button';
  close.addEventListener('click', () => dlg.close()); actions.appendChild(close);
  dlg.appendChild(actions);
  dlg.addEventListener('close', () => { if (pem) pem.value = ''; dlg.remove(); });
  document.body.appendChild(dlg);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  (keyId || address).focus();
}
/* Guided X (Twitter) setup. Two ways in: the app's Bearer Token (public reads) or the four keys of
   the user's own X app (their account). Each is checked with one read-only X request before it is
   saved (core/x_setup.py); the account path shows which account X names and saves only on confirm.
   Nothing here posts to X, and no key is ever shown back. */
function openXSetupDialog(onSaved) {
  document.querySelector('dialog.x-setup-dialog')?.remove();
  const dlg = document.createElement('dialog'); dlg.className = 'key-setup-dialog x-setup-dialog';
  dlg.setAttribute('aria-label', T('xsetup.dialog_title', 'Connect X'));
  const body = el('div', 'stack');
  const note = el('p', 'subtle x-setup-state'); note.setAttribute('role', 'status');
  let pendingSession = '';
  const call = async (payload) => {
    const r = await fetch('/api/x/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.ok !== false, j: j };
  };
  const secretField = (label) => {
    const wrap = el('label', 'stack');
    wrap.appendChild(el('span', null, label));
    const input = el('input', 'inp'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false;
    input.setAttribute('aria-label', label); wrap.appendChild(input);
    return { wrap: wrap, input: input };
  };
  const steps = (items) => { const ol = document.createElement('ol'); ol.className = 'key-setup-steps-list'; items.forEach(t => ol.appendChild(el('li', null, t))); return ol; };
  const choose = () => {
    body.replaceChildren(); note.textContent = '';
    body.appendChild(el('p', null, T('xsetup.choose', 'How would you like to connect?')));
    const pub = el('button', 'btn', T('xsetup.choose_public', 'Research public posts (Bearer Token)')); pub.type = 'button';
    pub.addEventListener('click', bearerStep);
    const own = el('button', 'btn', T('xsetup.choose_keys', 'I have my keys (my X account)')); own.type = 'button';
    own.addEventListener('click', keysStep);
    const row = el('div', 'inline'); row.appendChild(pub); row.appendChild(own); body.appendChild(row);
    body.appendChild(el('p', 'subtle', T('xsetup.approval_note', 'VOOL reads with these keys. With your own account keys it can also post, like, follow or send messages for you, but only after you approve each one here in Settings.')));
  };
  const bearerStep = () => {
    body.replaceChildren(); note.textContent = '';
    body.appendChild(el('h4', null, T('xsetup.public_title', 'Public posts · Bearer Token')));
    body.appendChild(steps([
      T('xsetup.public_step1', 'Open developer.x.com and sign in with your X account.'),
      T('xsetup.public_step2', 'Open your app → Keys and tokens.'),
      T('xsetup.public_step3', 'Under Bearer Token, choose Generate (or Regenerate) and copy it.'),
      T('xsetup.public_step4', 'Paste it below. VOOL asks X for one public profile to check it, then saves it.'),
    ]));
    const f = secretField(T('xsetup.bearer_label', 'Bearer Token')); body.appendChild(f.wrap);
    const save = el('button', 'btn primary x-setup-save-bearer', T('xsetup.check_save', 'Check and save')); save.type = 'button';
    save.addEventListener('click', async () => {
      save.disabled = true; note.textContent = T('xsetup.checking', 'Asking X once whether it accepts this…');
      try {
        const res = await call({ action: 'save_bearer', bearer_token: f.input.value });
        if (!res.ok) console.warn('x setup bearer save refused:', (res.j && res.j.message) || '');
        note.textContent = res.ok ? String((res.j && res.j.message) || '') : T('xsetup.failed', 'X setup failed. Nothing was saved.');
        if (res.ok) { f.input.value = ''; if (onSaved) await onSaved(); }
      } catch (e) { note.textContent = T('xsetup.failed', 'X setup failed. Nothing was saved.'); }
      save.disabled = false;
    });
    const back = el('button', 'btn', T('xsetup.back', 'Back')); back.type = 'button'; back.addEventListener('click', choose);
    const row = el('div', 'inline'); row.appendChild(save); row.appendChild(back); body.appendChild(row);
  };
  const keysStep = () => {
    body.replaceChildren(); note.textContent = '';
    body.appendChild(el('h4', null, T('xsetup.keys_title', 'My X account · four keys')));
    body.appendChild(el('p', 'subtle', T('xsetup.keys_where', 'All four are on developer.x.com → your app → Keys and tokens.')));
    body.appendChild(el('div', 'row-label', T('xsetup.step1', 'Step 1 · Consumer keys')));
    body.appendChild(el('p', 'subtle', T('xsetup.step1_help', 'Under Consumer Keys, choose Regenerate if you no longer have them, then copy the API Key and the API Key Secret.')));
    const ck = secretField(T('xsetup.consumer_key', 'Consumer Key (API Key)')); const cs = secretField(T('xsetup.consumer_secret', 'Consumer Key Secret (API Key Secret)'));
    body.appendChild(ck.wrap); body.appendChild(cs.wrap);
    body.appendChild(el('div', 'row-label', T('xsetup.step2', 'Step 2 · Access tokens')));
    body.appendChild(el('p', 'subtle', T('xsetup.step2_help_write', 'Under Access Token and Secret, choose Generate. They belong to the X account you are signed in with. To let VOOL post for you (only after you approve), first set your app\'s User authentication settings to Read and write and Direct message, then generate the tokens.')));
    const at = secretField(T('xsetup.access_token', 'Access Token')); const as = secretField(T('xsetup.access_secret', 'Access Token Secret'));
    body.appendChild(at.wrap); body.appendChild(as.wrap);
    const confirmRow = el('div', 'inline'); confirmRow.hidden = true;
    const check = el('button', 'btn primary x-setup-check', T('xsetup.check_account', 'Check my X account')); check.type = 'button';
    check.addEventListener('click', async () => {
      check.disabled = true; confirmRow.hidden = true; note.textContent = T('xsetup.checking', 'Asking X once whether it accepts this…');
      try {
        const res = await call({ action: 'keys_check', credentials: { api_key: ck.input.value, api_secret: cs.input.value, access_token: at.input.value, access_token_secret: as.input.value } });
        if (!res.ok) console.warn('x setup key check refused:', (res.j && res.j.message) || '');
        note.textContent = res.ok ? String((res.j && res.j.message) || '') : T('xsetup.failed', 'X setup failed. Nothing was saved.');
        if (res.ok && res.j.session_id) {
          pendingSession = res.j.session_id;
          [ck, cs, at, as].forEach(f => { f.input.value = ''; });
          confirmRow.hidden = false;
        }
      } catch (e) { note.textContent = T('xsetup.failed', 'X setup failed. Nothing was saved.'); }
      check.disabled = false;
    });
    body.appendChild(el('div', 'row-label', T('xsetup.step3', 'Step 3 · Confirm')));
    const keep = el('button', 'btn primary x-setup-confirm', T('xsetup.save_account', 'Save this X account')); keep.type = 'button';
    keep.addEventListener('click', async () => {
      keep.disabled = true;
      try {
        const res = await call({ action: 'keys_save', session_id: pendingSession });
        if (!res.ok) console.warn('x setup key save refused:', (res.j && res.j.message) || '');
        note.textContent = res.ok ? String((res.j && res.j.message) || '') : T('xsetup.failed', 'X setup failed. Nothing was saved.');
        if (res.ok) { pendingSession = ''; confirmRow.hidden = true; if (onSaved) await onSaved(); }
      } catch (e) { note.textContent = T('xsetup.failed', 'X setup failed. Nothing was saved.'); }
      keep.disabled = false;
    });
    const drop = el('button', 'btn', T('xsetup.cancel', 'Cancel')); drop.type = 'button';
    drop.addEventListener('click', async () => { if (pendingSession) await call({ action: 'keys_cancel', session_id: pendingSession }).catch(() => null); pendingSession = ''; confirmRow.hidden = true; note.textContent = T('xsetup.cancelled', 'Cancelled. Nothing was saved.'); });
    confirmRow.appendChild(keep); confirmRow.appendChild(drop);
    const back = el('button', 'btn', T('xsetup.back', 'Back')); back.type = 'button'; back.addEventListener('click', choose);
    const row = el('div', 'inline'); row.appendChild(check); row.appendChild(back);
    body.appendChild(row); body.appendChild(confirmRow);
  };
  dlg.appendChild(el('h3', null, T('xsetup.dialog_title', 'Connect X')));
  dlg.appendChild(body); dlg.appendChild(note);
  const close = el('button', 'btn', T('keyguide.setup_close', 'Close')); close.type = 'button';
  close.addEventListener('click', () => dlg.close());
  const actions = el('div', 'inline'); actions.appendChild(close); dlg.appendChild(actions);
  dlg.addEventListener('close', () => { if (pendingSession) call({ action: 'keys_cancel', session_id: pendingSession }).catch(() => null); dlg.remove(); });
  document.body.appendChild(dlg);
  choose();
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}
/* Decorative line icons for the provider categories: generic shapes only (no provider marks),
   drawn in the muted accent so the list reads livelier without adding colour. Unknown ids get a
   plain dot so a new category still lines up. */
const KEY_GUIDE_ICONS = {
  models: ['M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z', 'M18.5 15.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z'],
  search: ['M10.5 4a6.5 6.5 0 1 1 0 13a6.5 6.5 0 0 1 0-13z', 'M15.3 15.3L20 20'],
  security: ['M12 3l7 3v5.5c0 4.3-2.9 7.9-7 9.5-4.1-1.6-7-5.2-7-9.5V6z', 'M9 12l2.2 2.2L15.2 10'],
  chain: ['M4 4h7v7H4z', 'M13 13h7v7h-7z', 'M11 7.5h3.5a2 2 0 0 1 2 2V13'],
  market: ['M4 4v16h16', 'M7 15l4-4.5 3 3L20 7', 'M16 7h4v4'],
  x: ['M5 4l14 16', 'M19 4L5 20'],
  chat: ['M4 5h16v11H9l-5 4z'],
  prediction: ['M4 20V10', 'M10 20V4', 'M16 20v-7', 'M3 20h18'],
};
function keyGuideIcon(id) {
  const NS = 'http://www.w3.org/2000/svg';
  const wrap = el('span', 'key-guide-ico'); wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('focusable', 'false');
  (KEY_GUIDE_ICONS[id] || ['M12 10.5a1.5 1.5 0 1 1 0 3a1.5 1.5 0 0 1 0-3z']).forEach(d => {
    const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); svg.appendChild(path);
  });
  wrap.appendChild(svg); return wrap;
}
/*__X_FEATURES__*/
/* X usage, limits and approvals (core/x_actions.py, core/x_usage.py). Anything VOOL would post,
   reply, like, repost or follow as the user waits here; "Approve and send" is the user's approval
   and the only thing that sends it. Usage is counted on this machine; X charges it to the user's
   own X developer account. */
async function xActivityCall(payload) {
  payload = { ...payload, ui_locale: document.documentElement.lang || 'en' };
  const r = await fetch('/api/x/activity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j: j || {} };
}
const X_STATE_WORDS = { sent: ['xact.state_sent', 'Sent'], declined: ['xact.state_declined', 'Declined'], failed: ['xact.state_failed', 'Not sent'],
  expired: ['xact.state_expired', 'Expired'], unknown: ['xact.state_unknown', 'Unclear if it was sent'], sending: ['xact.state_sending', 'Sending'] };
function xOpenLink(url, summary) {
  // Only links on X itself open from here.
  if (!/^https:\/\/x\.com\/[A-Za-z0-9_\/]+$/.test(String(url || ''))) return document.createTextNode('');
  const link = el('a', 'key-guide-link', T('xact.open_on_x', 'Open on X ↗')); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', tfmt('xact.open_aria', 'Open on X: {summary}', { summary: summary }));
  return link;
}
function widgetXBookmarks(host) {
  host.appendChild(el('h4', 'row-label', T('xbook.title', 'X bookmarks')));
  // One plain line; the developer-app steps (OAuth client, callback address) sit behind Learn more.
  const xbLine = el('div', 'vs-line'); xbLine.appendChild(el('span', 'vs-hint', T('xbook.short', 'Lets VOOL read and save your X bookmarks. Each request waits for your approval.')));
  const xbLearn = el('details', 'vs-learn'); xbLearn.appendChild(el('summary', null, T('settings.learn_more', 'Learn more')));
  xbLearn.appendChild(el('div', 'vs-learn-body x-bookmark-setup', tfmt('xbook.help', 'In your X developer app, enable OAuth 2.0 for a public client and register this callback: {redirect}. Paste its Client ID below. X may charge for API use. Every bookmark request waits for your approval here.', { redirect: location.origin + '/api/x/oauth/callback' })));
  xbLine.appendChild(xbLearn); host.appendChild(xbLine);
  const row = el('div', 'inline'); const label = el('label');
  label.appendChild(el('span', null, T('xbook.client_id', 'X Client ID')));
  const client = el('input', 'inp x-bookmark-client'); client.type = 'text'; client.autocomplete = 'off'; client.maxLength = 512;
  label.appendChild(client); row.appendChild(label);
  const start = el('button', 'btn x-bookmark-sign-in', T('xbook.sign_in', 'Prepare sign-in')); start.type = 'button'; row.appendChild(start);
  const leave = el('button', 'btn x-bookmark-disconnect', T('xbook.disconnect', 'Disconnect bookmarks')); leave.type = 'button'; leave.hidden = true; row.appendChild(leave);
  const link = el('a', 'btn x-bookmark-continue', T('xbook.continue', 'Continue on X')); link.target = '_blank'; link.rel = 'noopener noreferrer'; link.hidden = true; row.appendChild(link);
  const note = el('p', 'subtle x-bookmark-state'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite');
  host.appendChild(row); host.appendChild(note);
  const call = async (body) => {
    const r = await fetch('/api/x/oauth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json(); if (!r.ok || !j.ok) throw new Error('sign-in failed'); return j;
  };
  const sync = async () => {
    try { const j = await call({ action: 'status' }); leave.hidden = !j.connected;
      note.textContent = j.connected ? T('xbook.connected', 'Bookmarks are connected. Requests still need your approval.') : T('xbook.off', 'Bookmarks are off until you sign in.');
    } catch (e) { note.textContent = T('xbook.failed', 'Could not complete sign-in. Check the Client ID and callback, then try again.'); }
  };
  start.addEventListener('click', async () => {
    start.disabled = true; link.hidden = true; link.removeAttribute('href');
    try { const j = await call({ action: 'begin', client_id: client.value.trim() });
      const url = new URL(j.authorize_url);
      if (url.origin !== 'https://x.com' || url.pathname !== '/i/oauth2/authorize') throw new Error('invalid destination');
      link.href = url.href; link.hidden = false; note.textContent = T('xbook.off', 'Bookmarks are off until you sign in.'); link.focus();
    } catch (e) { note.textContent = T('xbook.failed', 'Could not complete sign-in. Check the Client ID and callback, then try again.'); }
    finally { start.disabled = false; }
  });
  leave.addEventListener('click', async () => {
    leave.disabled = true;
    try { await call({ action: 'disconnect' }); link.hidden = true; link.removeAttribute('href'); await refreshConnections(); renderPane(); }
    catch (e) { note.textContent = T('xbook.failed', 'Could not complete sign-in. Check the Client ID and callback, then try again.'); leave.disabled = false; }
  });
  sync();
}
function xActionSummary(a) {
  const account = (a.account || {}).username;
  const suffix = account ? ' · @' + account : '';
  if (a.kind === 'bookmark_read') return tfmt('xbook.read', 'Read up to {count} of your X bookmarks', { count: a.max_results }) + ' · ' + (a.next_page ? T('xbook.next_page', 'Next page') : T('xbook.first_page', 'First page')) + suffix;
  if (a.kind === 'bookmark_add') return tfmt('xbook.add', 'Bookmark X post {post}', { post: (a.target || {}).post_id || '' }) + suffix;
  if (a.kind === 'bookmark_remove') return tfmt('xbook.remove', 'Remove bookmark for X post {post}', { post: (a.target || {}).post_id || '' }) + suffix;
  if (a.kind === 'api' && a.operation_id) return T('xop.' + a.operation_id, a.summary || a.kind) + suffix;
  return a.summary || a.kind;
}

// The X API call and the bookmark actions keep the base's own card (summary, receipt, cleanup);
// the social card (VoolXSocial) draws the post-shaped actions it knows.
function xBaseCard(a) { return a.kind === 'api' || String(a.kind || '').startsWith('bookmark_'); }

function widgetXActivity(host) {
  host.replaceChildren();
  const draw = async (message) => {
    const note = el('p', 'subtle x-activity-note'); note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite'); note.tabIndex = -1;
    const showNote = () => { note.textContent = message || ''; if (message) note.focus(); };
    let res;
    try { res = await xActivityCall({ action: 'overview' }); } catch (e) { res = { ok: false, j: {} }; }
    host.replaceChildren();
    if (!res.ok) {
      host.appendChild(el('h4', 'row-label', T('xact.section_title', 'X activity')));
      host.appendChild(el('p', 'subtle', T('xact.unavailable', 'Could not load your X activity right now.')));
      const row = el('div', 'inline'); const again = el('button', 'btn', T('xact.try_again', 'Try again')); again.type = 'button';
      again.addEventListener('click', () => draw('')); row.appendChild(again); host.appendChild(row);
      host.appendChild(note); showNote(); return;
    }
    const data = res.j, usage = data.usage || {};
    const pending = data.pending || [];
    host.appendChild(el('h4', 'row-label', data.store === 'unreadable' ? T('xact.section_title', 'X activity') : pending.length ? tfmt('xact.waiting_title', 'Waiting for your approval ({count})', { count: pending.length }) : T('xact.waiting_none_title', 'Nothing waiting for your approval')));
    if (data.store === 'unreadable') { console.warn('x action store unreadable:', data.store_message || ''); host.appendChild(el('p', 'subtle', T('xact.store_unreadable', 'VOOL could not read its list of X actions, so anything waiting can\'t be shown or sent.'))); }
    else if (!pending.length) host.appendChild(el('p', 'subtle', T('xact.waiting_none', 'When you ask VOOL to do something on X, like posting, replying, liking, following or sending a message, it shows here first. Nothing is sent until you approve it.')));
    host.appendChild(note);
    pending.forEach(a => {
      const card = el('div', 'x-action-card');
      const summary = xBaseCard(a) ? xActionSummary(a) : (window.VoolXSocial ? window.VoolXSocial.summary(a) : (a.summary || a.kind));
      card.appendChild(el('strong', null, summary));
      if (a.kind === 'api') {
        xApiProposalDetails(card, a);
      } else if (xBaseCard(a)) {
        if (a.text) { const words = el('p', 'x-action-text', a.text); words.dir = 'auto'; card.appendChild(words); }
      } else {
        card.appendChild(Object.assign(el('p', 'subtle', '@' + ((a.account || {}).username || '?') + ' · ' + String(a.weighted_length || 0) + '/280'), { dir: 'ltr' }));
        if (a.text) { const words = el('p', 'x-action-text', a.text); words.dir = 'auto'; card.appendChild(words); }
      }
      const t = a.target || {};
      const reply = a.kind === 'hide_reply' || a.kind === 'unhide_reply';
      if (t.text) card.appendChild(Object.assign(el('p', 'subtle x-action-target', reply
        ? tfmt('xact.target_reply', 'Reply by @{author}: {text}', { author: t.author || '?', text: t.text })
        : tfmt('xact.target_post', 'Post by @{author}: {text}', { author: t.author || '?', text: t.text })), { dir: 'auto' }));
      if (t.url) card.appendChild(xOpenLink(t.url, summary));
      const row = el('div', 'inline');
      const yes = el('button', 'btn primary x-action-approve', T('xact.approve', 'Approve and send')); yes.type = 'button';
      const no = el('button', 'btn x-action-decline', T('xact.decline', 'Decline')); no.type = 'button';
      yes.setAttribute('aria-label', tfmt('xact.approve_aria', 'Approve and send: {summary}', { summary: summary }));
      no.setAttribute('aria-label', tfmt('xact.decline_aria', 'Decline: {summary}', { summary: summary }));
      const act = async (payload) => {
        yes.disabled = true; no.disabled = true;
        note.textContent = payload.action === 'approve' ? T('xact.sending', 'Sending to X…') : '';
        let out;
        // If the answer is lost after approving, VOOL may already have sent it: say so, never "nothing was sent".
        const lost = payload.action === 'approve'
          ? T('xact.lost_answer', 'VOOL did not get an answer. It may already have been sent: check Recent below and X before trying again.')
          : T('xact.failed', 'That did not work. Nothing was sent.');
        try { out = await xActivityCall(payload); } catch (e) { out = { ok: false, j: { message: lost } }; }
        if (a.kind === 'api') { await draw(xApiActionMessage(out, a)); return; }
        if (out.j && out.j.state === 'needs_account' && a.kind.startsWith('bookmark_')) {
          await draw(T('xbook.off', 'Bookmarks are off until you sign in.')); return;
        }
        /* A refusal's server message is diagnosis: the person reads the keyed sentence. */
        if (!out.ok) console.warn('x action refused:', (out.j && out.j.message) || '');
        await draw(out.ok ? String((out.j && out.j.message) || '') : lost);
      };
      yes.addEventListener('click', () => act({ action: 'approve', action_id: a.id, hash: a.hash || '' }));
      no.addEventListener('click', () => act({ action: 'decline', action_id: a.id }));
      row.appendChild(yes); row.appendChild(no); card.appendChild(row);
      if (window.VoolXSocial) window.VoolXSocial.rating(card, a);
      host.appendChild(card);
    });
    host.appendChild(el('h4', 'row-label', T('xact.usage_title', 'X usage this month')));
      if (usage.ok === false) {
      console.warn('x activity message:', usage.message); host.appendChild(el('p', 'subtle', T('xact.unavailable', 'Could not load your X activity right now.')));
      host.appendChild(el('p', 'subtle', T('xact.reset_note', 'X still counts on its side. Check your X developer account if you are close to your limit.')));
      const row = el('div', 'inline'); const reset = el('button', 'btn', T('xact.reset', 'Start counting from zero')); reset.type = 'button';
      reset.addEventListener('click', async () => {
        reset.disabled = true;
        const out = await xActivityCall({ action: 'reset_usage' }).catch(() => ({ ok: false, j: {} }));
        if (!out.ok) console.warn('x usage reset refused:', (out.j && out.j.message) || '');
        await draw(out.ok ? '' : T('xact.reset_failed', 'The count was not reset. Try again.'));
      });
      row.appendChild(reset); host.appendChild(row);
    } else {
      const reads = Number(usage.reads || 0).toLocaleString(), sent = Number(usage.actions || 0).toLocaleString();
      host.appendChild(el('p', null, usage.monthly_reads == null
        ? tfmt('xact.usage_reads_nolimit', 'Read: {used} posts and accounts (no limit set)', { used: reads })
        : tfmt('xact.usage_reads', 'Read: {used} of {limit} posts and accounts', { used: reads, limit: Number(usage.monthly_reads).toLocaleString() })));
      host.appendChild(el('p', null, usage.monthly_actions == null
        ? tfmt('xact.usage_actions_nolimit', 'Sent: {actions} actions on X (no limit set)', { actions: sent })
        : tfmt('xact.usage_actions', 'Sent: {actions} of {action_limit} actions on X', { actions: sent, action_limit: Number(usage.monthly_actions).toLocaleString() })));
      host.appendChild(el('p', 'subtle', T('xact.usage_note', 'X charges your X developer account for each post or account VOOL reads and each thing it sends for you. VOOL counts them here and stops at your limits. Leave a box empty for no limit.')));
      const limits = el('div', 'x-limits');
      const mk = (labelKey, labelText, value) => {
        const wrap = el('label', 'x-limit'); wrap.appendChild(el('span', 'subtle', T(labelKey, labelText) + ' '));
        const inp = el('input', 'inp'); inp.type = 'number'; inp.min = '0'; inp.step = '1'; inp.inputMode = 'numeric';
        inp.value = value == null ? '' : String(value); inp.placeholder = T('xact.no_limit', 'no limit');
        wrap.appendChild(inp); limits.appendChild(wrap); return inp;
      };
      const readsInp = mk('xact.limit_reads', 'Most reads a month', usage.monthly_reads);
      const actsInp = mk('xact.limit_actions', 'Most sends a month', usage.monthly_actions);
      const save = el('button', 'btn', T('xact.save_limits', 'Save limits')); save.type = 'button';
      save.addEventListener('click', async () => {
        // A half-typed number (for example "1e") reads as empty in the box: never save it as "no limit".
        const bad = [readsInp, actsInp].find(inp => inp.validity.badInput || (inp.value.trim() !== '' && !/^[0-9]+$/.test(inp.value.trim())));
        if (bad) { note.textContent = T('xact.limits_whole', 'Use a whole number, or leave the box empty for no limit.'); bad.focus(); return; }
        save.disabled = true;
        const val = (inp) => inp.value.trim() === '' ? '' : Number(inp.value);
        const out = await xActivityCall({ action: 'set_limits', monthly_reads: val(readsInp), monthly_actions: val(actsInp) }).catch(() => ({ ok: false, j: {} }));
        if (!out.ok) console.warn('x limits save refused:', (out.j && out.j.message) || '');
        await draw(out.ok ? T('xact.limits_saved', 'Limits saved.') : T('xact.limits_failed', 'Your limits were not saved. Try again.'));
      });
      limits.appendChild(save);
      host.appendChild(limits);
    }
    const recent = (data.recent || []).slice(0, 5);
    if (recent.length) {
      host.appendChild(el('h4', 'row-label', T('xact.recent_title', 'Recent')));
      recent.forEach(a => {
        const line = el('p', 'subtle');
        const word = X_STATE_WORDS[a.state];
        const summary = xBaseCard(a) ? xActionSummary(a) : (window.VoolXSocial ? window.VoolXSocial.summary(a) : (a.summary || a.kind));
        const state = a.kind === 'api'
          ? xApiActionMessage({ ok: a.state === 'sent', j: { action: a } }, a)
          : (window.VoolXSocial && !xBaseCard(a) ? window.VoolXSocial.state(a) : (a.message || (word ? T(word[0], word[1]) : a.state)));
        line.textContent = summary + ' · ' + state;
        const url = (a.result || {}).url;
        if (url) { line.appendChild(document.createTextNode(' ')); line.appendChild(xOpenLink(url, summary)); }
        host.appendChild(line);
        if (xBaseCard(a)) {
          xApiReceiptDetails(host, a);
          xApiCleanupControl(host, a, draw);
        } else if (a.state === 'sent' && window.VoolXSocial) window.VoolXSocial.rating(host, a);
      });
    }
    if (window.VoolXSocial) {
      const scopes = new Set(['global', ...[...pending,...recent].map(a => a.feedback_scope || 'global')]);
      await window.VoolXSocial.managers(host, scopes);
    }
    showNote();
  };
  draw('');
}
/* --- Connections (core/provider_cards.py). One card per outside service, read by this page AND by VOOL:
   the same card that draws a tile here tells the model which sources it has and how to use each. The
   catalogue below is static (names, categories, how each one connects); where each one stands comes from
   /api/settings/connections (credential index presence plus the last Test verdict: no key is read and
   nothing goes online). Connecting reuses the existing flows (the key form, the X and market dialogs,
   the Email and Phone pages); nothing here stores or sends a key itself. */
const CONNECTIONS = __CONNECTIONS__;
const CONNECTION_STATES = '/api/settings/connections';
const CONNECTED_STATES = new Set(['working', 'attention', 'unchecked']);
async function refreshConnections() {
  await Promise.all([readSource('/api/settings/credentials'), readSource(CONNECTION_STATES)]);
}
function connectionCards() { return CONNECTIONS.categories.flatMap(cat => cat.providers.map(p => Object.assign({ category: cat.id, categoryTitle: cat.title }, p))); }
function connectionState(card) {
  const src = state.sources[CONNECTION_STATES];
  return (src && src.states && src.states[card.id]) || { state: card.kind === 'builtin' ? 'built_in' : card.kind === 'soon' ? 'soon' : 'off' };
}
/* The "Help to connect" guide row for a card (core/connect_help.py via KEY_PROVIDER_GUIDE), if it has one. */
function connectionGuideRow(card) {
  const group = card.kind === 'key' ? card.group : card.kind === 'x' ? 'x' : (card.kind === 'kalshi' || card.kind === 'polymarket') ? 'prediction' : card.page === 'phone' ? 'chat' : '';
  const pid = card.kind === 'key' ? card.provider : card.id;
  return ((KEY_PROVIDER_GUIDE.find(g => g.id === group) || {}).providers || []).find(r => r.provider === pid) || null;
}
const CONNECTION_ACCESS_WORDS = {
  built_in: ['connections.access.built_in', 'Built in'], no_key: ['connections.access.no_key', 'No key'],
  free_key: ['connections.access.free_key', 'Free key'], paid: ['connections.access.paid', 'Paid'],
  account: ['connections.access.account', 'Account'], address: ['connections.access.address', 'Address'],
  sign_in: ['connections.access.sign_in', 'Sign in'], bot_token: ['connections.access.bot_token', 'Bot key'],
};
function connectionAccessText(card) { const w = CONNECTION_ACCESS_WORDS[card.access]; return w ? T(w[0], w[1]) : ''; }
function connectionCtaText(card) {
  if (card.kind === 'page') return T('connections.set_up', 'Set up');
  return T('connections.connect', 'Connect');
}
/* Opens the one flow that connects this card. `note` (optional) receives a line for the person. */
function openConnection(card, note) {
  const say = (t) => { if (note) note.textContent = t; };
  if (card.kind === 'x') { const fold = document.getElementById('xFold'); if (fold) { fold.open = true; fold.scrollIntoView({block:'start', behavior:'smooth'}); } document.querySelector('.x-setup-open')?.click(); return; }
  if (card.kind === 'page') { location.hash = '#' + card.page; return; }
  if (card.kind === 'kalshi' || card.kind === 'polymarket') { document.querySelector('.market-open-' + card.kind)?.click(); return; }
  if (card.kind !== 'key') return;
  const picker = document.querySelector('.key-provider-picker');
  const option = picker && Array.from(picker.querySelectorAll('optgroup')).filter(g => g.dataset.family === card.group)
    .flatMap(g => Array.from(g.children)).find(o => o.value === card.provider);
  if (!option) { say(T('keyguide.still_loading', 'The list of AI services is still loading. Try again in a moment.')); return; }
  option.selected = true; picker.dispatchEvent(new Event('change', {bubbles:true}));
  const form = document.querySelector('.key-entry-form');
  form?.scrollIntoView({block:'center', behavior:'smooth'});
  const field = form?.querySelector('input[type="password"], input.key-value');
  (field || picker).focus();
  say(tfmt('keyguide.selected', 'Selected {label}. Paste its API key below.', { label: card.label }));
}
/* The one read-only check each kind of connection already has, and where its answer is worded. */
function connectionTestCall(card) {
  if (card.kind === 'x') return ['/api/x/setup', {action:'test'}];
  if (card.kind === 'kalshi' || card.kind === 'polymarket') return ['/api/markets/setup', {action:'test', provider:card.kind}];
  /* A sports data service (core/sports_providers.py): one cheap read, with the stored key or, for an open one, none. */
  if (card.group === 'sports' && (card.kind === 'key' || card.kind === 'open')) return ['/api/sports/test', {provider:card.provider}];
  if (card.kind !== 'key' || card.group === 'market') return null;   /* a price key is checked by use, as before */
  return [card.group === 'search' ? '/api/search/test' : card.group === 'chain' ? '/api/chain/test' : '/api/cloud/test', {provider:card.provider}];
}
/* The sentence for a sports data check (core/sports_connection_state.py). An open service has no key, so
   its failures are worded about the service; a keyed one reads like every other key test, plus the
   requests the plan has left when the service says so. */
function sportsTestMessage(card, j) {
  const state = String(j.state || '');
  const p = { label: card.label, http: '' };
  if (card.kind === 'open') {
    if (state === 'ok') return tfmt('connections.check.ok_open', '{label} answered. No key is needed.', p);
    if (j.http_status) console.warn('connection check state ' + state + ':', j.http_status);
    if (state === 'rate_limited') return tfmt('connecthelp.trouble.rate.problem', '{label} is limiting requests', p);
    if (state === 'timeout' || state === 'unreachable' || state === 'refused') return tfmt('connecthelp.trouble.offline.problem', 'VOOL could not reach {label}', p);
    return tfmt('connecthelp.trouble.outage.problem', '{label} did not answer, or is having trouble', p);
  }
  if (j.rejected) return tfmt('keys.test.invalid', '{label} rejected the key{http}. Check it again, or replace it.', p);
  const said = keyTestMessage(card.label, j);
  return state === 'ok' && Number.isFinite(j.requests_remaining) ? said + ' ' + tfmt('connections.check.remaining', 'Requests left: {n}.', { n: j.requests_remaining }) : said;
}
function connectionRemoveCall(card) {
  if (card.kind === 'x') return ['/api/x/setup', {action:'remove'}];
  if (card.kind === 'kalshi' || card.kind === 'polymarket') return ['/api/markets/setup', {action:'remove', provider:card.kind}];
  if (card.kind === 'key') return ['/api/settings/credentials', {name:card.slot, delete:true}];
  return null;
}
function connectionStateLine(card, st) {
  if (st.state === 'attention') {
    const r = String(st.reason || '');
    if (r === 'no_key') return tfmt('keys.test.no_key', 'No key is stored for {label}.', { label: card.label });
    if (r === 'quota_exhausted' || r === 'exhausted') return tfmt('connections.attention.credit', '{label} says there is no credit or quota left. Add credit on the {label} site, then press Test.', { label: card.label });
    if (r === 'plan_refused') return tfmt('connections.attention.plan', 'Your {label} plan does not allow this. Check your plan on the {label} site, then press Test.', { label: card.label });
    return tfmt('connections.attention.refused', '{label} refused the key. Make a new key on the {label} site, then press Change key.', { label: card.label });
  }
  if (st.state === 'working') {
    const at = st.checked_at ? new Date(st.checked_at * 1000) : null;
    return at && !isNaN(at) ? tfmt('connections.checked_at', 'Checked {date}', { date: at.toLocaleString() }) : '';
  }
  /* 'unchecked': saved after its one check at Save, not tested since. Nothing to nag about. */
  return '';
}
function connectionPill(st) {
  const pill = el('span', 'vs-chip conn-pill');
  pill.dataset.state = st.state;
  if (st.state === 'working') { pill.classList.add('on'); pill.textContent = T('connections.state.working', 'Working'); }
  else if (st.state === 'attention') { pill.classList.add('bad'); pill.textContent = T('connections.state.attention', 'Needs attention'); }
  /* Saved and accepted by its one check at Save: connected, so it carries the green light too. */
  else { pill.classList.add('on'); pill.textContent = T('connections.state.connected', 'Connected'); }
  return pill;
}

/* Skill keys (core/skill_keys.py): the Keychain entries an installed skill declares in its SKILL.md
   header. Write-only: the field goes to the Keychain on Save and is cleared; nothing ever comes back. */
const SKILL_KEYS_URL = '/api/settings/skill-keys';
function skillKeyPill(state) {
  const pill = el('span', 'vs-chip conn-pill'); pill.dataset.state = state;
  if (state === 'saved') { pill.classList.add('on'); pill.textContent = T('skillkeys.state.saved', 'Saved'); }
  else if (state === 'missing') pill.textContent = T('skillkeys.state.missing', 'Not set');
  else if (state === 'refused' || state === 'conflict') { pill.classList.add('bad'); pill.textContent = T('skillkeys.state.refused', 'Cannot be used'); }
  else pill.textContent = T('skillkeys.state.unknown', 'Not checked');
  return pill;
}
function skillKeyProblem(row) {
  if (row.state === 'conflict') return T('skillkeys.problem.conflict', 'Two installed skills ask for this same key, so VOOL saves it for neither.');
  if (row.problem === 'reserved') return T('skillkeys.problem.reserved', 'This name belongs to VOOL itself, so a skill cannot use it.');
  if (row.problem === 'not_its_own') return T('skillkeys.problem.not_its_own', 'A skill may only name keys that start with its own name.');
  return T('skillkeys.problem.bad', 'The skill names this key in a way VOOL cannot use.');
}
const SKILL_KEY_ERRORS = {
  not_declared: ['skillkeys.err.not_declared', 'No installed skill asks for this key, so nothing was saved.'],
  bad_service: ['skillkeys.err.bad_service', 'The skill names this key in a way VOOL cannot use. Nothing was saved.'],
  reserved: ['skillkeys.err.reserved', 'This name belongs to VOOL itself, so a skill cannot use it. Nothing was saved.'],
  not_its_own: ['skillkeys.err.not_its_own', 'A skill may only name keys that start with its own name. Nothing was saved.'],
  bad_account: ['skillkeys.err.bad_account', 'The skill names this key\u2019s account in a way VOOL cannot use. Nothing was saved.'],
  conflict: ['skillkeys.err.conflict', 'Two installed skills ask for the same key, so VOOL saves it for neither. Nothing was saved.'],
  empty: ['skillkeys.err.empty', 'Paste the key first. Nothing was saved.'],
  too_long: ['skillkeys.err.too_long', 'That is far longer than any key. Copy just the key and paste it again. Nothing was saved.'],
  no_keychain: ['skillkeys.err.no_keychain', 'This computer has no Keychain VOOL can write to, so the key was not saved.'],
  write_failed: ['skillkeys.err.write_failed', 'The Keychain did not take the key. Nothing was saved.'],
  remove_failed: ['skillkeys.err.remove_failed', 'The Keychain did not remove the key.'],
};
function skillKeyError(j) {
  const code = String((j && j.error) || '');
  if (SKILL_KEY_ERRORS[code]) return T(SKILL_KEY_ERRORS[code][0], SKILL_KEY_ERRORS[code][1]);
  return T('settings.row_unavailable', 'Couldn\u2019t load this right now. Try again.');
}
async function widgetSkillKeys(host) {
  host.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…')));
  let data;
  try { data = await getJSON(SKILL_KEYS_URL); }
  catch (e) { console.warn('skill keys read failed:', e); host.textContent = ''; host.appendChild(el('div', 'empty', T('settings.row_unavailable', 'Couldn\u2019t load this right now. Try again.'))); return; }
  host.textContent = '';
  const rows = Array.isArray(data.keys) ? data.keys : [];
  if (!rows.length) { host.appendChild(el('div', 'empty skill-keys-none', T('skillkeys.none', 'No installed skill asks for a key.'))); return; }
  const grid = el('div', 'conn-grid skill-keys');
  host.appendChild(grid);
  rows.forEach(row => {
    const tile = el('div', 'conn-tile skill-key'); tile.dataset.service = row.service; tile.dataset.state = row.state;
    const top = el('div', 'conn-tile-top');
    const name = el('div', 'conn-name');
    name.appendChild(el('strong', null, row.label));
    name.appendChild(el('span', 'subtle', tfmt('skillkeys.for_skill', 'For {skill}', { skill: row.skill_label })));
    top.appendChild(name);
    let pill = skillKeyPill(row.state); top.appendChild(pill);
    tile.appendChild(top);
    if (row.help) tile.appendChild(el('div', 'subtle conn-what', row.help));
    const line = el('div', 'subtle conn-line'); line.setAttribute('role', 'status');
    if (row.state === 'refused' || row.state === 'conflict') { line.textContent = skillKeyProblem(row); tile.appendChild(line); grid.appendChild(tile); return; }
    const form = el('form', 'inline conn-actions skill-key-form');
    const field = document.createElement('input');
    field.type = 'password'; field.className = 'skill-key-value'; field.autocomplete = 'off'; field.spellcheck = false;
    field.setAttribute('autocapitalize', 'off');
    field.placeholder = T('skillkeys.paste', 'Paste the key');
    field.setAttribute('aria-label', tfmt('skillkeys.paste_aria', 'Paste {label}', { label: row.label }));
    const save = el('button', 'btn primary skill-key-save', T('keys.save', 'Save key')); save.type = 'submit';
    const rm = el('button', 'btn skill-key-remove', T('keys.remove', 'Remove')); rm.type = 'button';
    rm.hidden = row.state !== 'saved';
    form.appendChild(field); form.appendChild(save); form.appendChild(rm);
    const send = async (body) => {
      const r = await fetch(SKILL_KEYS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return r.json().catch(() => ({}));
    };
    const settle = (state) => { tile.dataset.state = state; const next = skillKeyPill(state); pill.replaceWith(next); pill = next; rm.hidden = state !== 'saved'; };
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const value = field.value;
      if (!value.trim()) { line.textContent = T(SKILL_KEY_ERRORS.empty[0], SKILL_KEY_ERRORS.empty[1]); return; }
      save.disabled = true; line.textContent = T('skillkeys.saving', 'Saving to the Keychain…');
      try {
        const j = await send({ action: 'save', service: row.service, account: row.account, value: value });
        if (j.ok) { field.value = ''; settle('saved'); line.textContent = T('skillkeys.saved', 'Saved to the Keychain. VOOL will not show it again.'); }
        else line.textContent = skillKeyError(j);
      } catch (e) { console.warn(e); line.textContent = T('settings.not_responding', 'VOOL isn’t responding right now.'); }
      save.disabled = false;
    });
    rm.addEventListener('click', async () => {
      if (!window.confirm(tfmt('skillkeys.remove_confirm', 'Remove {label} from the Keychain? {skill} cannot use it until you paste it again.', { label: row.label, skill: row.skill_label }))) return;
      rm.disabled = true;
      try {
        const j = await send({ action: 'remove', service: row.service, account: row.account });
        if (j.ok) { settle('missing'); line.textContent = T('skillkeys.removed', 'Removed from the Keychain.'); }
        else line.textContent = skillKeyError(j);
      } catch (e) { console.warn(e); line.textContent = T('settings.not_responding', 'VOOL isn’t responding right now.'); }
      rm.disabled = false;
    });
    tile.appendChild(form); tile.appendChild(line);
    grid.appendChild(tile);
  });
}

/* The Connected card: every connection the person made, its light, and Test / Change key / Disconnect. */
function widgetConnected(host) {
  const err = state.sourceErr[CONNECTION_STATES];
  if (err) { console.warn('settings read failed:', err); host.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn’t load this right now. Try again."))); return; }
  if (!state.sources[CONNECTION_STATES]) { host.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const live = connectionCards().filter(c => CONNECTED_STATES.has(connectionState(c).state));
  const head = el('div', 'conn-head');
  const bad = live.filter(c => connectionState(c).state === 'attention').length;
  const ok = live.filter(c => connectionState(c).state === 'working').length;
  head.appendChild(el('span', 'subtle conn-summary', live.length
    ? tfmt('connections.summary', '{n} connected · {ok} working · {bad} to fix', { n: live.length, ok: ok, bad: bad })
    : T('connections.none', 'Nothing connected yet. VOOL works on this computer without any of these. Add a connection below.')));
  const testable = live.filter(c => connectionTestCall(c));
  const testAll = el('button', 'btn conn-test-all', T('connections.test_all', 'Test all')); testAll.type = 'button';
  testAll.hidden = testable.length < 2;
  head.appendChild(testAll);
  host.appendChild(head);
  const grid = el('div', 'conn-grid conn-connected');
  host.appendChild(grid);
  const tests = [];
  live.forEach(card => {
    const st = connectionState(card);
    const tile = el('div', 'conn-tile'); tile.dataset.provider = card.id; tile.dataset.state = st.state;
    const top = el('div', 'conn-tile-top');
    const name = el('div', 'conn-name');
    name.appendChild(el('strong', null, card.label));
    name.appendChild(el('span', 'subtle', card.categoryTitle));
    top.appendChild(name);
    const pill = connectionPill(st); top.appendChild(pill);
    tile.appendChild(top);
    const line = el('div', 'subtle key-test-state conn-line', connectionStateLine(card, st)); line.dataset.provider = card.provider || card.id;
    line.setAttribute('role', 'status');
    tile.appendChild(line);
    const actions = el('div', 'inline conn-actions');
    const call = connectionTestCall(card);
    if (call) {
      const test = el('button', 'btn key-test', T('connections.test', 'Test')); test.type = 'button'; test.dataset.provider = card.provider || card.id;
      test.setAttribute('aria-label', tfmt('connections.test_aria', 'Test {label}', { label: card.label }));
      const run = async () => {
        test.disabled = true; line.textContent = tfmt('keys.asking_test', 'Testing — asking {label} whether it accepts this key…', { label: card.label });
        try {
          const r = await fetch(call[0], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(call[1]) });
          const j = await r.json().catch(() => ({}));
          const said = (card.kind === 'kalshi' || card.kind === 'polymarket') ? marketResultText(card.kind, j, keyTestMessage) : card.group === 'sports' ? sportsTestMessage(card, j) : keyTestMessage(card.label, j);
          await readSource(CONNECTION_STATES);
          const now = connectionState(card);
          tile.dataset.state = now.state; pill.replaceWith(connectionPill(now));
          line.textContent = said;
        } catch (e) { console.warn(e); line.textContent = T('settings.row_unavailable', "Couldn’t load this right now. Try again."); }
        test.disabled = false;
      };
      test.addEventListener('click', run); tests.push(run);
      actions.appendChild(test);
    }
    if (card.kind === 'page') {
      const open = el('button', 'btn', T('connections.open', 'Open')); open.type = 'button';
      open.addEventListener('click', () => openConnection(card)); actions.appendChild(open);
    } else {
      const change = el('button', 'btn conn-change', card.kind === 'polymarket' ? T('connections.change_address', 'Change address') : T('connections.change_key', 'Change key')); change.type = 'button';
      change.addEventListener('click', () => openConnection(card, line)); actions.appendChild(change);
    }
    const rm = connectionRemoveCall(card);
    if (rm) {
      const off = el('button', 'btn key-remove conn-disconnect', T('connections.disconnect', 'Disconnect')); off.type = 'button'; off.dataset.provider = card.provider || card.id;
      off.addEventListener('click', async () => {
        if (!confirm(tfmt('connections.disconnect_confirm', 'Disconnect {label}?\n\nIts key is deleted from this computer and VOOL stops using {label}. Nothing is sent anywhere.', { label: card.label }))) return;
        off.disabled = true; line.textContent = T('keys.removing', 'Removing…');
        try {
          const r = await fetch(rm[0], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rm[1]) });
          const j = await r.json().catch(() => null);
          if (!r.ok || (j && j.error)) { console.warn('disconnect refused:', r.status, (j && j.error) || ''); throw new Error('refused'); }
          await refreshConnections();
          renderPane();
        } catch (e) { off.disabled = false; console.warn(e); line.textContent = T('settings.row_not_saved', "Couldn’t save that just now. Try again."); }
      });
      actions.appendChild(off);
    }
    tile.appendChild(actions);
    grid.appendChild(tile);
  });
  testAll.addEventListener('click', async () => {
    testAll.disabled = true;
    for (const run of tests) await run();   /* one at a time: each check is one request to one service */
    testAll.disabled = false;
  });
}

/* Everything VOOL can connect to: chips pick one category, the search box finds a service by name or by
   what it does, and each category shows its first few with "Show more" for the rest. */
const CONNECTION_ICONS = { ai: 'models', search: 'search', markets: 'prediction', crypto: 'market', sports: 'market', accounts: 'x', chat: 'chat' };
function widgetConnections(host) {
  if (!('connFilter' in widgetCache)) widgetCache.connFilter = 'all';
  if (!widgetCache.connOpen) widgetCache.connOpen = {};
  const tools = el('div', 'conn-tools');
  const input = el('input', 'inp conn-search'); input.type = 'search';
  input.placeholder = T('connections.search_placeholder', 'Find a service…'); input.setAttribute('aria-label', T('connections.search_aria', 'Find a service'));
  input.value = widgetCache.connQuery || '';
  tools.appendChild(input);
  const chips = el('div', 'conn-chips'); chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', T('connections.chips_aria', 'Show one kind'));
  tools.appendChild(chips);
  host.appendChild(tools);
  const results = el('div', 'conn-results');
  const note = el('div', 'subtle'); note.setAttribute('role', 'status');
  host.appendChild(results); host.appendChild(note);
  const chipFor = (id, label) => {
    const b = el('button', 'conn-chip', label); b.type = 'button'; b.dataset.category = id;
    b.setAttribute('aria-pressed', String(widgetCache.connFilter === id));
    b.addEventListener('click', () => { widgetCache.connFilter = id; draw(); });
    chips.appendChild(b);
  };
  const draw = () => {
    chips.replaceChildren();
    chipFor('all', T('connections.chip.all', 'All'));
    CONNECTIONS.categories.forEach(cat => chipFor(cat.id, cat.title));
    results.replaceChildren();
    const q = input.value.trim().toLocaleLowerCase();
    widgetCache.connQuery = input.value;
    let count = 0;
    CONNECTIONS.categories.forEach(cat => {
      if (widgetCache.connFilter !== 'all' && widgetCache.connFilter !== cat.id) return;
      const rows = cat.providers.filter(p => !q || [p.label, p.what, cat.title].join(' ').toLocaleLowerCase().includes(q));
      if (!rows.length) return;
      count += rows.length;
      const section = el('section', 'conn-cat'); section.dataset.category = cat.id;
      const title = el('h4', 'conn-cat-title'); title.appendChild(keyGuideIcon(CONNECTION_ICONS[cat.id] || cat.id));
      title.appendChild(document.createTextNode(cat.title)); section.appendChild(title);
      if (cat.blurb) section.appendChild(el('p', 'subtle', cat.blurb));
      const open = !!q || widgetCache.connFilter === cat.id || !!widgetCache.connOpen[cat.id];
      const shown = open ? rows : rows.slice(0, cat.top);
      const grid = el('div', 'conn-grid');
      shown.forEach(p => {
        const card = Object.assign({ category: cat.id, categoryTitle: cat.title }, p);
        const st = connectionState(card);
        const tile = el('div', 'conn-tile'); tile.dataset.provider = p.id; tile.dataset.state = st.state;
        const top = el('div', 'conn-tile-top');
        top.appendChild(el('strong', null, p.label));
        const badge = el('span', 'conn-badge', connectionAccessText(card)); top.appendChild(badge);
        tile.appendChild(top);
        tile.appendChild(el('div', 'subtle conn-what', p.what));
        /* The licence, terms or credit line of a data source, shown as written (OpenLigaDB's ODbL credit line). */
        if (p.notice) tile.appendChild(el('div', 'subtle conn-notice', p.notice));
        const actions = el('div', 'inline conn-actions');
        if (CONNECTED_STATES.has(st.state)) actions.appendChild(connectionPill(st));
        else if (st.state === 'built_in') actions.appendChild(el('span', 'vs-chip on', T('connections.state.built_in', 'On, no key needed')));
        if (card.kind === 'open' && connectionTestCall(card)) {
          /* An open service has nothing to connect, so its one real check lives on the tile itself. */
          const call = connectionTestCall(card);
          const check = el('button', 'btn key-test conn-check', T('connections.test', 'Test')); check.type = 'button'; check.dataset.provider = p.id;
          check.setAttribute('aria-label', tfmt('connections.test_aria', 'Test {label}', { label: p.label }));
          const said = el('div', 'subtle conn-line conn-check-line'); said.setAttribute('role', 'status'); said.dataset.provider = p.id;
          check.addEventListener('click', async () => {
            check.disabled = true; said.textContent = T('settings.widget.loading', 'Loading…'); delete said.dataset.state;
            try {
              const r = await fetch(call[0], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(call[1]) });
              const j = await r.json().catch(() => ({}));
              said.dataset.state = String(j.state || 'failed');
              said.textContent = sportsTestMessage(card, j);
            } catch (e) { console.warn(e); said.dataset.state = 'failed'; said.textContent = T('settings.row_unavailable', "Couldn’t load this right now. Try again."); }
            check.disabled = false;
          });
          actions.appendChild(check);
          tile.appendChild(actions); tile.appendChild(said);
          grid.appendChild(tile);
          return;
        }
        else if (st.state === 'soon') actions.appendChild(el('span', 'vs-chip', T('connections.state.soon', 'Coming later')));
        else {
          const go = el('button', 'btn primary conn-connect', connectionCtaText(card)); go.type = 'button'; go.dataset.provider = p.id;
          go.setAttribute('aria-label', tfmt('connections.connect_aria', 'Connect {label}', { label: p.label }));
          go.addEventListener('click', () => openConnection(card, note));
          actions.appendChild(go);
        }
        const guide = connectionGuideRow(card);
        if (guide && st.state !== 'built_in' && st.state !== 'soon') {
          const how = el('button', 'btn key-guide-steps', T('connecthelp.button', 'Help to connect')); how.type = 'button';
          how.dataset.provider = card.kind === 'key' ? card.provider : card.id;
          how.setAttribute('aria-label', tfmt('connecthelp.button_aria', 'Help to connect {label}', { label: p.label }));
          how.addEventListener('click', () => openKeySetupDialog(guide, () => openConnection(card, note)));
          actions.appendChild(how);
        }
        tile.appendChild(actions);
        grid.appendChild(tile);
      });
      section.appendChild(grid);
      const hidden = rows.length - cat.top;
      if (hidden > 0 && !q && widgetCache.connFilter !== cat.id) {
        const more = el('button', 'btn conn-more', open ? T('connections.show_fewer', 'Show fewer') : tfmt('connections.show_more', 'Show {n} more', { n: hidden }));
        more.type = 'button'; more.setAttribute('aria-expanded', String(open));
        more.addEventListener('click', () => { widgetCache.connOpen[cat.id] = !open; draw(); });
        section.appendChild(more);
      }
      results.appendChild(section);
    });
    if (!count) results.appendChild(el('div', 'empty', T('keyguide.no_match', 'No matching provider.')));
  };
  input.addEventListener('input', draw); draw();
  host.appendChild(el('p', 'subtle', T('keyguide.plans_note', 'Plans, prices and quotas are set by each provider. Check its official site before adding credit.')));
}

/* --- Local models: the Ollama inventory on THIS machine, its registration state here, and the
   sealed tool-certification verdict per lane. Every action stays on this machine: registering
   writes a local manifest row, certifying runs the observe-only probe. A model that is not
   certified cannot author final answers -- that is the runtime's law, and this widget shows it
   rather than hiding it. */
function thisComputerName() {
  const p = String((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
  return /mac/i.test(p) ? T('settings.models.this_mac', 'This Mac') : T('settings.models.this_computer', 'This computer');
}
function mpOpenRow(rowId, part) { location.hash = '#models/' + rowId + (part ? '/' + part : ''); }
function widgetModelsOverview(stack) {
  stack.appendChild(el('div', 'subtle', T('keys.plugin_models_help', 'To use an online AI company, add its key under Connections.')));
  const line = el('div', 'inline');
  const local = el('button', 'btn', thisComputerName()); local.type='button'; local.addEventListener('click', () => mpOpenRow('local_models')); line.appendChild(local);
  const addons=el('a', 'btn', T('keys.plugin_manage', 'Manage plugins in Add-ons')); addons.href='/addons'; line.appendChild(addons);
  stack.appendChild(line);
  /* The model itself is shown once, in the Model row right below; drawing it here too showed
     "Default model" and "Provider" twice on one page. */
  if (state.onlyRow === 'models_overview') widgetModel(stack);
}
/* A local model's own tag ("hf.co/unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF:Q3_K_M") is how Ollama knows it, not
   something a person reads. The row shows the family and size in plain words; the exact tag stays one click away,
   because it is what Ollama, a log or a support answer will use. Only presentation: every action still uses the tag. */
function plainLocalModelName(tag) {
  let t = String(tag || '').trim();
  if (!t) return '';
  t = t.slice(t.lastIndexOf('/') + 1);                    // registry and publisher path
  const [base, variant = ''] = t.split(':');
  /* Quantisation tags like Q3_K_M hold underscores: drop them whole before splitting into words. */
  const words = (base + ' ' + variant).replace(/(^|[-_\s])i?q\d(_[a-z0-9]+)*(?=$|[-\s])/gi, '$1').split(/[-_\s:]+/).filter(Boolean);
  const out = [];
  for (const w of words) {
    const lw = w.toLowerCase();
    if (/^(gguf|latest|q\d.*|iq\d.*|f16|fp16|bf16|\d{4})$/.test(lw)) continue;   // file format, quantisation, release date
    if (/^a\d+(\.\d+)?b$/.test(lw)) continue;                                    // active-parameter count
    if (lw === 'nothink') { out.push('(no thinking)'); continue; }
    if (/^\d+(\.\d+)?[bm]$/.test(lw)) { out.push(lw.toUpperCase()); continue; }  // 8b -> 8B
    if (lw === 'gpt' || lw === 'oss') { out.push(lw.toUpperCase()); continue; }
    out.push(w.charAt(0).toUpperCase() + w.slice(1));
  }
  return out.join(' ') || t;
}
function widgetLocalModels(stack) {
  /* One action per model: "Use this model" adds it here and checks it quietly. The check is the
     same tool certification as before (POST /api/model-tool-certification/run), and the server's
     final-answer authority still refuses a model that did not pass it; only the words changed.
     The server turns each verdict into one plain `readiness`, so the page never shows probe
     states or failure codes. When a model is not a good fit, the person gets a way forward: the
     model VOOL recommends (used, or downloaded with one click) or a cloud model. */
  const body = el('div', 'stack');
  stack.appendChild(body);
  const LM = (k, f, p) => tfmt('settings.local_models.' + k, f, p);
  let data = null, busy = '', outcome = null, pull = null;
  const post = async (url, payload) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) { console.warn('local model request refused:', r.status, (j && j.error) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
    return j;
  };
  const stateText = (r) => r === 'ready' ? LM('state.ready', 'Ready')
    : r === 'checking' ? LM('state.checking', 'Checking…')
    : r === 'not_suitable' ? LM('state.not_suitable', 'Not a good fit')
    : r === 'check_unfinished' ? LM('state.check_unfinished', 'Check didn’t finish')
    : r === 'needs_recheck' ? LM('state.needs_recheck', 'Needs a quick check')
    : LM('state.not_checked', 'Not set up yet');
  const load = async () => {
    try { data = await getJSON('/api/models/local'); }
    catch (e) { data = null; }
  };
  const useModel = async (m) => {
    if (busy) return;
    busy = m.model_name; outcome = null; render();
    let kind = 'check_unfinished';
    try {
      if (!m.registered) await post('/api/models/local/register', { model_name: m.model_name });
      const j = await post('/api/model-tool-certification/run', { provider_name: 'ollama-local', model_name: m.model_name, timeout_seconds: 150 });
      kind = String(j.readiness || 'check_unfinished');
    } catch (e) { kind = 'check_unfinished'; }
    busy = ''; outcome = { model: plainLocalModelName(m.model_name), kind };
    await load(); render();
    announce(outcomeText(outcome));
  };
  const outcomeText = (o) => o.kind === 'ready'
    ? LM('result.ready', '{model} is ready. VOOL will answer with it on this computer.', { model: plainLocalModelName(o.model) })
    : o.kind === 'not_suitable' && o.reason === 'tools_refused' && o.server
      ? LM('result.tools_refused', '{server} answered, but turned down VOOL’s request to use tools with {model}. Turn on tool use (function calling) in {server}, then press Check again.', { model: plainLocalModelName(o.model), server: o.server })
    : o.kind === 'not_suitable'
      ? LM('result.not_suitable', '{model} can’t use VOOL’s tools well enough, so VOOL won’t answer with it.', { model: plainLocalModelName(o.model) })
      : o.server
        ? LM('result.unfinished_server', 'VOOL couldn’t finish checking {model}. Make sure {server} is open and its server is on, then try again.', { model: plainLocalModelName(o.model), server: o.server })
        : LM('result.unfinished', 'VOOL couldn’t finish checking {model}. Make sure Ollama is open, then try again. A slow computer may need a second try.', { model: plainLocalModelName(o.model) });
  const announce = (text) => { const live = document.getElementById('live'); if (live) live.textContent = text; };
  const pollPull = async () => {
    if (!pull || !body.isConnected) return;
    let st = null;
    try { st = await getJSON('/api/models/local/pull?model_name=' + encodeURIComponent(pull.model)); } catch (e) { st = null; }
    if (!pull) return;
    const status = st ? String(st.status || '') : 'failed';
    if (status === 'ready') {
      const name = pull.model; pull = null;
      await load();
      const m = ((data && data.models) || []).find(x => x.model_name === name);
      if (m) { useModel(m); return; }
      outcome = { model: name, kind: 'check_unfinished' }; render(); return;
    }
    if (status === 'failed' || status === 'idle' || status === 'skipped') { pull.failed = true; render(); return; }
    pull.percent = Number(st.percent || 0); render();
    setTimeout(pollPull, 1500);
  };
  const startPull = async (rec) => {
    pull = { model: plainLocalModelName(rec.model_name), percent: 0, failed: false }; outcome = null; render();
    try { await post('/api/models/local/pull', { model_name: rec.model_name }); }
    catch (e) { pull.failed = true; render(); return; }
    setTimeout(pollPull, 800);
  };
  /* anyReady: a model already answers here, so this block only offers the newer suggested model
     (a person on last year's model is told a better one fits), not "what you can do instead". */
  /* The suggestion is sized to this computer and stepped down to what fits the free disk, so it can be smaller than a
     model that already answers here. Offering that as "newer" would trade a working model for a weaker one: a
     suggestion no bigger than the best ready model is not offered at all. */
  const recIsStepDown = (models) => {
    const rec = data && data.recommended;
    const ready = models.filter(m => m.readiness === 'ready').map(m => Number(m.size_gb) || 0);
    return !!(rec && rec.model_name && ready.length && (Number(rec.download_gb) || 0) <= Math.max(...ready));
  };
  const ways = (models, anyReady) => {
    const wrap = el('div', 'stack');
    const rec = data && data.recommended;
    const recHave = !!(rec && rec.model_name && models.some(x => x.model_name === rec.model_name));
    const stepDown = anyReady && recIsStepDown(models);
    if (anyReady) { if (rec && rec.model_name && !recHave && !stepDown) wrap.appendChild(el('div', 'subtle', LM('suggest.newer', 'A newer model fits this computer:'))); }
    else if (models.length) wrap.appendChild(el('div', 'subtle', LM('suggest.title', 'What you can do instead:')));
    const line = el('div', 'inline');
    if (pull) {
      wrap.appendChild(el('div', pull.failed ? 'state failed' : 'state loading', pull.failed
        ? LM('download.failed', 'The download of {model} didn’t finish. Check your internet connection and that Ollama is open, then try again.', { model: plainLocalModelName(pull.model) })
        : (pull.percent ? LM('download.progress', 'Downloading {model}… {percent}%', { model: plainLocalModelName(pull.model), percent: pull.percent })
          : LM('download.starting', 'Starting the download of {model}…', { model: plainLocalModelName(pull.model) }))));
    }
    if (rec && rec.model_name) {
      const have = models.find(x => x.model_name === rec.model_name);
      if (have && have.readiness !== 'ready' && have.readiness !== 'not_suitable') {
        const b = el('button', 'btn primary', LM('suggest.use', 'Use {model}', { model: plainLocalModelName(rec.model_name) })); b.type = 'button';
        b.disabled = !!busy;
        b.addEventListener('click', () => useModel(have));
        line.appendChild(b);
      } else if (!have && !stepDown && (!pull || pull.failed)) {
        const b = el('button', 'btn primary', LM('suggest.download', 'Download {model} ({gb} GB)', { model: plainLocalModelName(rec.model_name), gb: rec.download_gb }));
        b.type = 'button'; b.disabled = !!busy;
        b.addEventListener('click', () => startPull(rec));
        line.appendChild(b);
      }
    }
    /* The bigger and the faster models are offered only once the daily one is on this computer:
       one download at a time, the one that answers first. */
    const big = rec && rec.bigger;
    if (big && big.model_name && models.some(x => x.model_name === rec.model_name) && !models.some(x => x.model_name === big.model_name) && (!pull || pull.failed)) {
      const b = el('button', 'btn', LM('suggest.download_bigger', 'Download a bigger model, {model} ({gb} GB): smarter, but slower', { model: plainLocalModelName(big.model_name), gb: big.download_gb }));
      b.type = 'button'; b.disabled = !!busy;
      b.addEventListener('click', () => startPull(big));
      line.appendChild(b);
      /* The server's lag reason (core/local_model_fit.py): a bigger model that this computer does not
         run smoothly says so next to its button, before anyone downloads it. */
      if (big.lag) {
        const w = el('div', 'subtle', LM('suggest.bigger_lag', 'This one may make your computer lag. VOOL keeps answering with {model} unless you pick the bigger one.', { model: plainLocalModelName(rec.model_name) }));
        w.setAttribute('data-lag', String(big.lag)); w.style.color = 'var(--warn)';
        wrap.appendChild(w);
      }
    }
    const fast = rec && rec.faster;
    if (fast && fast.model_name && models.some(x => x.model_name === rec.model_name) && !models.some(x => x.model_name === fast.model_name) && (!pull || pull.failed)) {
      const b = el('button', 'btn', LM('suggest.download_faster', 'Download a faster model, {model} ({gb} GB): quicker answers, uses more memory', { model: plainLocalModelName(fast.model_name), gb: fast.download_gb }));
      b.type = 'button'; b.disabled = !!busy;
      b.addEventListener('click', () => startPull(fast));
      line.appendChild(b);
    }
    if (!anyReady) {
      const cloud = el('button', 'btn', LM('suggest.cloud', 'Use a cloud model instead')); cloud.type = 'button';
      cloud.addEventListener('click', () => mpOpenRow('model_pin'));
      line.appendChild(cloud);
    }
    wrap.appendChild(line);
    if (rec && rec.model_name && rec.sized_by_gb && !stepDown) {
      wrap.appendChild(el('div', 'subtle', rec.machine_kind === 'nvidia'
        ? LM('suggest.picked_gpu', 'Picked for this computer’s {gb} GB graphics card.', { gb: Math.round(rec.sized_by_gb) })
        : LM('suggest.picked_memory', 'Picked for this computer’s {gb} GB of memory.', { gb: Math.round(rec.sized_by_gb) })));
    }
    if (rec && rec.ollama_update_unlocks) {
      wrap.appendChild(el('div', 'subtle', LM('suggest.update_ollama', 'Update Ollama to get the newer {model}.', { model: plainLocalModelName(rec.ollama_update_unlocks) })));
    }
    return wrap;
  };
  /* --- Other model apps on this computer: LM Studio, llama.cpp's server and other OpenAI-compatible
     servers. Nothing is probed by opening this page: VOOL looks only when the person presses
     Find local servers or checks a typed address (POST /api/models/local/servers/find), and only on
     this computer. An added model (POST /api/models/local/servers/add) runs the same check as an
     Ollama model before VOOL answers with it. */
  let srvBusy = '', srvFound = null, srvNote = null, srvAddress = '';
  /* Keys typed for a model app, by its address, kept only in this page until the model is added:
     the server seals the key when the add succeeds and reads it from there afterwards. */
  const srvKeys = {};
  const serverName = (s) => (s && s.name) || LM('servers.generic', 'Model app at {address}', { address: (s && s.address) || '' });
  const noteText = (n) => {
    const p = { address: n.address || '', server: n.server || '' };
    switch (n.kind) {
      case 'none_found': return LM('servers.note.none_found', 'No model app answered on this computer. Open LM Studio or another model app, turn on its server, then press Find local servers again.');
      case 'not_answering': return LM('servers.note.not_answering', 'Nothing answered at {address}. Check that the app is open and its server is on.', p);
      case 'not_a_model_server': return LM('servers.note.not_a_model_server', 'The program at {address} isn’t a model server VOOL can use.', p);
      case 'needs_key': return LM('servers.note.needs_key', 'The app at {address} asks for a key. Type the key you set in that app, then press Connect.', p);
      case 'key_refused': return LM('servers.note.key_refused', 'The app at {address} didn’t accept that key. Check the key in that app, then try again.', p);
      case 'no_models': return LM('servers.note.no_models', '{server} is on, but no model is loaded in it. Load a model there, then try again.', p);
      case 'only_non_chat': return LM('servers.note.only_non_chat', '{server} has no model that can chat, only models for other jobs. Load a chat model there, then try again.', p);
      case 'is_ollama': return LM('servers.note.is_ollama', 'That’s Ollama. Its models are listed above.');
      case 'is_vool': return LM('servers.note.is_vool', 'That’s VOOL itself, not a model app.');
      case 'other_computer': return LM('servers.note.other_computer', 'VOOL can add model apps on this computer only. One on another computer can’t be checked yet.');
      case 'not_local': return LM('servers.note.not_local', 'That address isn’t on this computer, so VOOL won’t contact it.');
      case 'bad_address': return LM('servers.note.bad_address', 'That doesn’t look like an address. Try one like 127.0.0.1:1234.');
      case 'gone': return LM('servers.note.gone', '{server} no longer serves that model. Press Find local servers again.', p);
      default: return T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again.");
    }
  };
  const findServers = async (address, apiKey) => {
    if (srvBusy) return;
    srvBusy = 'find'; srvNote = null; render();
    try {
      const payload = address ? (apiKey ? { address, api_key: apiKey } : { address }) : {};
      const r = await fetch('/api/models/local/servers/find', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) { console.warn('local server search refused:', r.status, (j && j.error) || ''); throw new Error('refused'); }
      srvFound = Array.isArray(j.servers) ? j.servers : [];
      if (j.refused) { srvNote = { kind: String(j.refused) }; srvFound = []; }
      else if (address && srvFound.length && !['found', 'no_models', 'only_non_chat', 'needs_key', 'key_refused'].includes(srvFound[0].status)) {
        srvNote = { kind: String(srvFound[0].status), address: srvFound[0].address }; srvFound = [];
      } else if (!srvFound.length) srvNote = { kind: 'none_found' };
      if (apiKey) for (const s of srvFound || []) { if (s.status === 'found') srvKeys[s.base_url] = apiKey; }
    } catch (e) { srvFound = null; srvNote = { kind: 'failed' }; }
    srvBusy = ''; render();
    if (srvNote) announce(noteText(srvNote));
  };
  const checkServerModel = async (row, server) => {
    /* row: { provider_name?, model_name, base_url? }. Adds it when it is not added yet, then runs the check. */
    if (srvBusy || busy) return;
    srvBusy = (row.provider_name || row.base_url || '') + '|' + row.model_name; outcome = null; render();
    let kind = 'check_unfinished', reason = '', provider = row.provider_name || '';
    try {
      if (!provider) {
        const addBody = { base_url: row.base_url, model_name: row.model_name };
        if (srvKeys[row.base_url]) addBody.api_key = srvKeys[row.base_url];
        const r = await fetch('/api/models/local/servers/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(addBody) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 404) { srvBusy = ''; srvNote = { kind: 'gone', server }; render(); announce(noteText(srvNote)); return; }
        if (r.status === 401) {
          /* The app now asks for a key (or no longer accepts the one given): ask for it again. */
          srvBusy = ''; srvNote = { kind: String(j.status || 'needs_key'), address: String(row.base_url || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') };
          render(); announce(noteText(srvNote)); return;
        }
        if (!r.ok || j.ok === false) { console.warn('local server model not added:', r.status, (j && j.error) || ''); throw new Error('refused'); }
        provider = String(j.provider_name || '');
      }
      const c = await post('/api/model-tool-certification/run', { provider_name: provider, model_name: row.model_name, timeout_seconds: 150 });
      kind = String(c.readiness || 'check_unfinished'); reason = String(c.reason || '');
    } catch (e) { kind = 'check_unfinished'; }
    srvBusy = ''; outcome = { model: row.model_name, kind, server, provider, reason };
    await load(); render();
    announce(outcomeText(outcome));
  };
  /* The one check button a model row carries, whatever its state. A ready model and one that is
     not a good fit keep a quiet Check again: a verdict stands until a new check replaces it (the
     server still refuses an unchecked or failed model), but a person who changed something (a
     different model file, the app's tool setting, an update) can always re-check from the row. */
  const checkButton = (readiness) => {
    const again = readiness === 'check_unfinished' || readiness === 'checking';
    const settled = readiness === 'not_suitable' || readiness === 'ready';
    const label = settled ? LM('check_again', 'Check again')
      : again ? LM('try_again', 'Try again') : LM('use', 'Use this model');
    const b = el('button', (again || settled) ? 'btn' : 'btn primary', label); b.type = 'button';
    return b;
  };
  /* Use anyway: the owner's override on a model whose check did not pass. VOOL answers with it,
     tools included, with the warning on its row; approvals, caps and receipts apply as to any
     model, and Stop using it turns it back off. */
  const anywayFits = (readiness) => readiness === 'not_suitable' || readiness === 'check_unfinished' || readiness === 'needs_recheck';
  const setAnyway = async (provider, model, enabled) => {
    if (busy || srvBusy) return;
    busy = 'anyway:' + model; render();
    let ok = true;
    try { await post('/api/models/local/use-anyway', { provider_name: provider, model_name: model, enabled }); }
    catch (e) { ok = false; }
    busy = ''; await load(); render();
    announce(ok ? (enabled ? LM('anyway.on_note', 'VOOL will answer with {model} anyway. It didn’t pass the check, so answers and tool use may go wrong.', { model: plainLocalModelName(model) })
      : LM('anyway.off_note', 'VOOL won’t answer with {model} again until it passes a check.', { model: plainLocalModelName(model) }))
      : T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."));
  };
  const anywayLine = (m, provider, readiness) => {
    if (!provider || !(m.use_anyway || anywayFits(readiness))) return null;
    const line = el('div', 'inline');
    if (m.use_anyway) {
      line.appendChild(el('span', 'state failed', LM('anyway.warning', 'Used anyway: it didn’t pass the check, so answers and tool use may go wrong.')));
      const off = el('button', 'btn', LM('anyway.stop', 'Stop using it')); off.type = 'button';
      off.disabled = !!(busy || srvBusy);
      off.addEventListener('click', () => setAnyway(provider, m.model_name, false));
      line.appendChild(off);
    } else {
      const on = el('button', 'btn', LM('anyway.use', 'Use anyway')); on.type = 'button';
      on.disabled = !!(busy || srvBusy);
      on.setAttribute('aria-label', LM('anyway.use_named', 'Use {model} anyway, although it didn’t pass the check', { model: plainLocalModelName(m.model_name) }));
      on.addEventListener('click', () => setAnyway(provider, m.model_name, true));
      line.appendChild(on);
    }
    return line;
  };
  /* A model app that asks for a key: one password field, sent only to that app on this computer. */
  const keyLine = (s) => {
    const line = el('div', 'inline');
    const id = 'localServerKey' + String(s.port || '');
    const lab = el('label', 'subtle', LM('servers.key_label', 'Key for {server}', { server: serverName(s) })); lab.htmlFor = id;
    const inp = el('input', 'inp'); inp.id = id; inp.type = 'password'; inp.autocomplete = 'off'; inp.spellcheck = false; inp.maxLength = 4096;
    const go = el('button', 'btn primary', LM('servers.connect', 'Connect')); go.type = 'button';
    go.disabled = !!(srvBusy || busy);
    const send = () => { const k = inp.value.trim(); if (k) findServers(s.address, k); };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    go.addEventListener('click', send);
    line.appendChild(lab); line.appendChild(inp); line.appendChild(go);
    return line;
  };
  const serversSection = () => {
    const wrap = el('div', 'stack local-servers');
    wrap.appendChild(el('div', 'profile-value', LM('servers.title', 'Other model apps on this computer')));
    wrap.appendChild(el('div', 'subtle', LM('servers.help', 'LM Studio, llama.cpp and similar apps can serve models to VOOL. VOOL looks only on this computer, and only when you press the button.')));
    const added = (data && Array.isArray(data.servers)) ? data.servers : [];
    for (const m of added) {
      const rowEl = el('div', 'stack profile-item');
      const head = el('div', 'inline');
      const key = m.provider_name + '|' + m.model_name;
      const working = srvBusy === key;
      const readiness = working ? 'checking' : String(m.readiness || 'not_checked');
      head.appendChild(el('span', 'profile-value', plainLocalModelName(m.model_name)));
      head.appendChild(el('span', 'subtle', serverName(m)));
      head.appendChild(el('span', readiness === 'ready' ? 'state saved' : 'subtle', stateText(readiness)));
      if (!working) {
        const b = checkButton(readiness);
        b.disabled = !!(busy || srvBusy);
        b.addEventListener('click', () => checkServerModel(m, serverName(m)));
        head.appendChild(b);
      }
      rowEl.appendChild(head);
      const exact = el('details', 'model-exact'); exact.appendChild(el('summary', 'subtle', T('settings.models.exact_name', 'Exact name')));
      exact.appendChild(el('code', 'subtle', m.model_name)); rowEl.appendChild(exact);
      if (working) rowEl.appendChild(el('div', 'state loading', LM('checking_note', 'Checking {model}. This can take a minute or two.', { model: plainLocalModelName(m.model_name) })));
      if (outcome && outcome.provider === m.provider_name && outcome.model === m.model_name && !working) {
        rowEl.appendChild(el('div', outcome.kind === 'ready' ? 'state saved' : 'state failed', outcomeText(outcome)));
      } else if (!working && readiness === 'not_suitable' && m.reason === 'tools_refused') {
        rowEl.appendChild(el('div', 'state failed', outcomeText({ model: m.model_name, kind: readiness, reason: m.reason, server: serverName(m) })));
      }
      if (!working) { const a = anywayLine(m, m.provider_name, readiness); if (a) rowEl.appendChild(a); }
      wrap.appendChild(rowEl);
    }
    const line = el('div', 'inline');
    const find = el('button', 'btn', LM('servers.find', 'Find local servers')); find.type = 'button';
    find.disabled = !!(srvBusy || busy);
    find.addEventListener('click', () => findServers(''));
    line.appendChild(find);
    wrap.appendChild(line);
    const addrLine = el('div', 'inline');
    const lab = el('label', 'subtle', LM('servers.address_label', 'Or type its address')); lab.htmlFor = 'localServerAddress';
    const inp = el('input', 'inp'); inp.id = 'localServerAddress'; inp.type = 'text'; inp.autocomplete = 'off'; inp.spellcheck = false;
    inp.maxLength = 200; inp.placeholder = '127.0.0.1:1234'; inp.value = srvAddress;
    inp.addEventListener('input', () => { srvAddress = inp.value; });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && inp.value.trim()) { e.preventDefault(); findServers(inp.value.trim()); } });
    const chk = el('button', 'btn', LM('servers.check', 'Check this address')); chk.type = 'button';
    chk.disabled = !!(srvBusy || busy);
    chk.addEventListener('click', () => { if (inp.value.trim()) findServers(inp.value.trim()); });
    addrLine.appendChild(lab); addrLine.appendChild(inp); addrLine.appendChild(chk);
    wrap.appendChild(addrLine);
    if (srvBusy === 'find') wrap.appendChild(el('div', 'state loading', LM('servers.finding', 'Looking for model apps on this computer…')));
    if (srvNote) wrap.appendChild(el('div', srvNote.kind === 'none_found' ? 'subtle' : 'state failed', noteText(srvNote)));
    for (const s of (srvFound || [])) {
      const block = el('div', 'stack profile-item');
      const head = el('div', 'inline');
      head.appendChild(el('span', 'profile-value', serverName(s)));
      if (s.name) head.appendChild(el('span', 'subtle', s.address));
      block.appendChild(head);
      if (s.status !== 'found') block.appendChild(el('div', s.status === 'key_refused' ? 'state failed' : 'subtle', noteText({ kind: s.status, address: s.address, server: serverName(s) })));
      if (s.status === 'needs_key' || s.status === 'key_refused') block.appendChild(keyLine(s));
      for (const model of (s.models || [])) {
        const have = added.find(x => x.model_name === model && x.address === s.address);
        if (have) continue;   /* already listed above, with its own state */
        const mrow = el('div', 'inline');
        mrow.appendChild(el('span', null, plainLocalModelName(model)));
        const key = s.base_url + '|' + model;
        if (srvBusy === key) mrow.appendChild(el('span', 'state loading', LM('servers.adding_note', 'Adding {model} and checking it. This can take a minute or two.', { model: plainLocalModelName(model) })));
        else {
          const b = el('button', 'btn primary', LM('servers.add', 'Add')); b.type = 'button';
          b.disabled = !!(srvBusy || busy);
          b.setAttribute('aria-label', LM('servers.add_named', 'Add {model}', { model: plainLocalModelName(model) }));
          b.addEventListener('click', () => checkServerModel({ base_url: s.base_url, model_name: model }, serverName(s)));
          mrow.appendChild(b);
        }
        block.appendChild(mrow);
      }
      wrap.appendChild(block);
    }
    return wrap;
  };
  const render = () => {
    body.textContent = '';
    if (!data) {
      body.appendChild(el('div', 'empty', LM('unavailable', 'VOOL can’t see the models on this computer right now. Make sure Ollama is open, then reopen Settings.')));
      return;
    }
    if (data.local_models_disabled) {
      body.appendChild(el('div', 'empty', LM('disabled', 'Local models are turned off on this computer.')));
      return;
    }
    if (data.apple_silicon_notice) body.appendChild(el('div', 'state failed', T('settings.local_models.apple_silicon_notice', data.apple_silicon_notice)));
    const models = data.models || [];
    if (!models.length) {
      if (!(Array.isArray(data.servers) && data.servers.length)) body.appendChild(el('div', 'empty', T('settings.models.local_empty', 'No local model yet. A local model runs privately on this computer; once one is installed, it appears here.')));
      body.appendChild(ways(models, false));
      findModels();
      body.appendChild(serversSection());
      return;
    }
    for (const m of models) {
      const rowEl = el('div', 'stack profile-item');
      const head = el('div', 'inline');
      const working = busy === m.model_name;
      const readiness = working ? 'checking' : String(m.readiness || 'not_checked');
      head.appendChild(el('span', 'profile-value', plainLocalModelName(m.model_name)));
      if (m.size_gb) head.appendChild(el('span', 'subtle', String(m.size_gb) + ' GB'));
      head.appendChild(el('span', readiness === 'ready' ? 'state saved' : 'subtle', stateText(readiness)));
      /* Every row keeps one check button, a ready model and one that is not a good fit included
         (Check again): no row is a dead end that only a reset clears. None while THIS page is
         checking it. */
      if (!working) {
        const b = checkButton(readiness);
        b.disabled = !!busy;
        b.addEventListener('click', () => useModel(m));
        head.appendChild(b);
      }
      rowEl.appendChild(head);
      const exact = el('details', 'model-exact'); exact.appendChild(el('summary', 'subtle', T('settings.models.exact_name', 'Exact name')));
      exact.appendChild(el('code', 'subtle', m.model_name)); rowEl.appendChild(exact);
      if (working) rowEl.appendChild(el('div', 'state loading', LM('checking_note', 'Checking {model}. This can take a minute or two.', { model: plainLocalModelName(m.model_name) })));
      if (outcome && outcome.model === m.model_name && !working) {
        rowEl.appendChild(el('div', outcome.kind === 'ready' ? 'state saved' : 'state failed', outcomeText(outcome)));
      }
      if (!working && m.registered) { const a = anywayLine(m, m.provider_name || 'ollama-local', readiness); if (a) rowEl.appendChild(a); }
      body.appendChild(rowEl);
    }
    const anyReady = models.some(m => m.readiness === 'ready');
    const rec = data.recommended;
    const recMissing = !!(rec && rec.model_name && !models.some(x => x.model_name === rec.model_name)) && !(anyReady && recIsStepDown(models));
    /* Once the suggested daily model is on this computer, the bigger-jobs and faster models are the next offers. */
    const bigMissing = !recMissing && !!(rec && rec.bigger && rec.bigger.model_name && !models.some(x => x.model_name === rec.bigger.model_name));
    const fastMissing = !recMissing && !!(rec && rec.faster && rec.faster.model_name && !models.some(x => x.model_name === rec.faster.model_name));
    if (pull || (outcome && outcome.kind !== 'ready') || (!anyReady && models.some(m => m.readiness === 'not_suitable'))) body.appendChild(ways(models, anyReady && !(outcome && outcome.kind !== 'ready')));
    else if (anyReady && (recMissing || bigMissing || fastMissing)) body.appendChild(ways(models, true));
    findModels();
    body.appendChild(serversSection());
    body.appendChild(el('div', 'subtle', LM('footer', 'VOOL checks a model on this computer before it answers with it. The check never leaves your computer.')));
  };
  /* "Find local models": the same fit-aware picker first-run setup shows (core/local_model_picker_fragment.py),
     for anyone who skipped it there. One node, kept across redraws so a download keeps its place; it opens
     by itself when Settings was opened for it (#models/local_models/find, the chat's model menu). */
  let pickerEl = null, pickerOpen = /local_models\/find/.test(String(location.hash || ''));
  const findModels = () => {
    if (!window.VoolModelPicker) return;
    if (!pickerOpen) {
      const b = el('button', 'btn', LM('find', 'Find local models')); b.type = 'button'; b.id = 'findLocalModels';
      b.addEventListener('click', () => { pickerOpen = true; render(); });
      const line = el('div', 'inline'); line.appendChild(b); body.appendChild(line);
      return;
    }
    if (!pickerEl) pickerEl = window.VoolModelPicker.mount(null, { id: 'settingsModelPicker', onFinished: () => { load().then(render); } });
    body.appendChild(pickerEl);
  };
  body.appendChild(el('div', 'empty', LM('reading', 'Looking for models on this computer…')));
  load().then(render);
}

/* --- Model: the authoritative pin, read locally. The provider's catalogue is NOT fetched until
   asked for, because that request leaves this machine. */


/* --- Auto fallback: the ONE verified-free OpenRouter model VOOL Auto may escalate to, independent of the
   pin above (POST /api/cloud/auto-model -> models.auto, the same door the composer's Auto-fallback control
   used). The server accepts `off` (the free lane's own switch), `auto` or a :free id in its cached verified-free catalogue, so
   paid models are not offered here at all: VOOL Auto never selects paid. The stored value is read back from
   the catalogue route (`auto_free_model`) rather than trusted from the 200. */
async function autoFallbackControl(body, openrouterCatalogue) {
  let cat = openrouterCatalogue;
  if (!cat) { try { cat = await getJSON('/api/cloud/models?provider=openrouter'); } catch (e) { cat = null; } }
  const line = el('div', 'inline');
  const lab = el('label', null, 'Auto backup'); lab.htmlFor = 'autoFallbackSelect';
  const fbSel = el('select', 'inp auto-fallback'); fbSel.id = 'autoFallbackSelect';
  fbSel.setAttribute('aria-label', 'Free model VOOL Auto falls back to');
  /* Off is the free lane's own switch: saving a cloud key never turns it on. */
  const off = el('option', null, 'Off — stay on this computer'); off.value = 'off'; fbSel.appendChild(off);
  const best = el('option', null, 'Best verified free — VOOL chooses'); best.value = 'auto'; fbSel.appendChild(best);
  const st = el('span', 'subtle auto-fallback-state', '');
  const free = ((cat && (cat.models || cat.items)) || []).filter(x => x && x.free);
  free.forEach(x => { const o = el('option', null, (x.name || x.id) + ' · free'); o.value = x.id; fbSel.appendChild(o); });
  const storedOf = (c) => (c && c.free_cloud_enabled === false) ? 'off' : String((c && c.auto_free_model) || 'auto');
  const stored = cat ? storedOf(cat) : 'off';
  fbSel.value = stored;
  if (fbSel.value !== stored) { fbSel.value = 'auto'; st.textContent = 'VOOL has ' + stored + ' stored, which is no longer in the verified-free catalogue; Auto uses the best verified free model until you pick another.'; }
  if (!cat) st.textContent = 'The OpenRouter catalogue is not readable right now; the choice is shown but its list is empty.';
  let confirmed = fbSel.value;   /* the last value the catalogue route reported back */
  fbSel.addEventListener('change', async () => {
    const wanted = fbSel.value;
    fbSel.disabled = true; st.textContent = 'Saving…';
    try {
      const r = await fetch('/api/cloud/auto-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: wanted }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || (j && j.ok === false)) { console.warn('auto fallback change refused:', r.status, (j && (j.error || j.message)) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
      const back = await getJSON('/api/cloud/models?provider=openrouter');
      const now = storedOf(back);
      confirmed = now; fbSel.value = now;
      /* The stored value, not the model id, is the diagnosis: the person reads the keyed sentence. */
      if (now !== wanted) { console.warn('auto fallback stored differs from the choice:', now, 'wanted:', wanted); st.textContent = T('settings.store_mismatch', 'What Settings stored does not match what was saved. Try again.'); }
      else st.textContent = now === 'off' ? 'Free cloud models are off. VOOL Auto stays on this computer.' : (now === 'auto' ? 'Auto falls back to the best verified free model.' : 'Auto falls back to ' + now + '. Used only by VOOL Auto; never paid.');
    } catch (e) { fbSel.value = confirmed; console.warn(e); st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
    fbSel.disabled = false;
  });
  line.appendChild(lab); line.appendChild(fbSel); line.appendChild(st);
  body.appendChild(line);
  body.appendChild(el('div', 'subtle', 'Free cloud models have their own switch here. When it is on and the local model can\u2019t answer a VOOL Auto turn, VOOL may send that turn to this free model. Saving a cloud key does not turn it on. It is separate from the pin above and can never authorise a paid route.'));
}

function modelSearchKey(value) { return String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[\s_\-\u2010-\u2015]+/g, ''); }
function widgetModel(stack) {
  let browseProvider = '', searchText = '', drawRevision = 0;
  const body = el('div', 'stack');
  stack.appendChild(body);
  const draw = async (note) => {
    const revision = ++drawRevision;
    body.textContent = '';
    body.appendChild(el('div', 'empty', 'Reading model settings…'));
    let m;
    try { m = await getJSON('/api/cloud/model'); }
    catch (e) { console.warn('settings read failed:', e); body.textContent = ''; body.appendChild(el('div', 'empty', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
    if (revision !== drawRevision) return;
    body.textContent = '';
    const dl = el('dl', 'kv');
    dl.appendChild(el('dt', null, 'Default model'));
    dl.appendChild(el('dd', m.model ? 'mono' : null, m.model ? String(m.model) : 'None — VOOL picks for each chat'));
    dl.appendChild(el('dt', null, 'Provider'));
    dl.appendChild(el('dd', m.model && m.provider ? 'mono' : null, m.model && m.provider ? String(m.provider) : 'None — each chat keeps its own choice'));
    if (m.cost_state) {
      dl.appendChild(el('dt', null, 'Cost'));
      dl.appendChild(el('dd', null, m.cost_state === 'paid' ? 'Paid — spends your provider credits' : (m.cost_state === 'free' ? 'Free' : 'Not classified')));
    }
    body.appendChild(dl);
    if (m.error || m.ok === false) { console.warn('pin resolution unavailable:', m.error || ''); body.appendChild(el('div', 'subtle', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); }
    /* Pick and pin from here too. The list is the provider's own catalogue (/api/cloud/models), the pin is the
       same door the composer uses (POST /api/cloud/model), including the server's 409 handshake for a paid or
       unpriced model -- the person confirms, or nothing is pinned. */
    let providers = [];
    try {
      const [registry, credentials, connections] = await Promise.all([
        getJSON('/api/cloud/providers'), getJSON('/api/settings/credentials'),
        getJSON('/api/connections').catch(() => ({connections:[]})),
      ]);
      if (revision !== drawRevision) return;
      const slots = new Set((credentials.credentials || []).map(c => c.name));
      providers = (registry.providers || []).filter(p => p.plugin_id || slots.has('llm.cloud.' + p.id));
    } catch (e) {
      body.appendChild(el('div', 'subtle', 'Could not read configured providers. Reopen Settings to retry.'));
      return;
    }
    if (!providers.some(p => p.id === browseProvider)) browseProvider = providers.some(p => p.id === m.provider) ? m.provider : (providers[0] || {}).id || '';
    const provider = browseProvider;
    if (!provider) {
      /* Nothing to pick yet: say what makes this row useful, with the way there. */
      const line = el('div', 'inline');
      line.appendChild(el('span', 'subtle', T('settings.models.need_key', 'Add a key in Connections to choose a model here.')));
      const jump = el('button', 'btn', T('settings.models.go_keys', 'Go to Connections')); jump.type = 'button';
      jump.addEventListener('click', () => { location.hash = '#keys'; });
      line.appendChild(jump);
      body.appendChild(line);
      return;
    }
    const providerLine = el('label', 'stack', 'Provider');
    const providerSelect = el('select', 'inp model-provider'); providerSelect.setAttribute('aria-label', 'Model provider');
    providers.forEach(p => { const o = el('option', null, p.label || p.id); o.value = p.id; providerSelect.appendChild(o); });
    providerSelect.value = provider;
    providerSelect.addEventListener('change', () => { browseProvider = providerSelect.value; searchText = ''; draw(); });
    providerLine.appendChild(providerSelect); body.appendChild(providerLine);
    const search = el('input', 'inp model-search'); search.type = 'search'; search.placeholder = 'Search models'; search.value = searchText;
    search.setAttribute('aria-label', 'Search models for selected provider'); body.appendChild(search);
    const pick = el('div', 'inline');
    const sel = el('div', 'model-picker'); sel.setAttribute('role', 'listbox'); sel.setAttribute('aria-label', 'Model to pin');
    sel.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:260px;overflow-y:auto;width:100%;border:1px solid var(--border);border-radius:8px;padding:6px';
    const pinBtn = el('button', 'btn primary model-pin', 'Set default'); pinBtn.type = 'button';
    const pst = el('span', 'subtle model-pin-state', '');
    const count = el('div', 'subtle model-result-count'); body.appendChild(count);
    let catalogue = null, models = [];
    try {
      catalogue = await getJSON('/api/cloud/models?provider=' + encodeURIComponent(provider));
      if (revision !== drawRevision) return;
      if (catalogue.provider !== provider) throw new Error('Provider catalogue identity mismatch');
      models = (catalogue.models || []).filter(x => x && x.id && (!x.provider || x.provider === provider));
    } catch (e) { console.warn(e); count.textContent = T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."); pinBtn.disabled = true; }
    function renderMatches() {
      const previous = sel.value;
      sel.textContent = '';
      function addChoice(id, label) {
        const row = el('button', 'btn model-result', label); row.type = 'button'; row.value = id; row.setAttribute('role','option');
        row.style.cssText = 'text-align:left;white-space:normal;flex-shrink:0;width:100%';
        row.addEventListener('click', () => { sel.value = id; paintSelection(); }); sel.appendChild(row);
      }
      function paintSelection() {
        Array.from(sel.children).forEach(row => { const selected = row.value === sel.value; row.setAttribute('aria-selected', String(selected)); row.classList.toggle('primary', selected); });
      }
      addChoice('auto', 'No default — VOOL chooses');
      const query = search.value.trim().toLocaleLowerCase();
      const matches = models.filter(x => !query || modelSearchKey(x.id + ' ' + (x.name || '')).includes(modelSearchKey(query)));
      const shown = matches.slice(0, 40);
      const preferred = previous && previous !== 'auto' ? previous : (m.provider === provider ? m.model : 'auto');
      const chosen = matches.find(x => x.id === preferred);
      if (chosen && !shown.includes(chosen)) shown.unshift(chosen);
      shown.forEach(x => addChoice(x.id, (x.name || x.id) + (x.free ? ' · free' : ' · paid')));
      sel.value = shown.some(x => x.id === preferred) ? preferred : 'auto';
      paintSelection(); sel.scrollTop = 0;
      if (catalogue) count.textContent = matches.length ? 'Showing ' + shown.length + ' of ' + matches.length + ' models' + (matches.length > shown.length ? ' — search to narrow the list.' : '.') : 'No matching models.';
    }
    search.addEventListener('input', () => { searchText = search.value; renderMatches(); });
    renderMatches();
    pinBtn.addEventListener('click', async () => {
      const id = sel.value; const clearing = (id === 'auto'); pinBtn.disabled = true; pst.textContent = clearing ? 'Clearing the pin…' : 'Pinning…';
      try {
        let r = await fetch('/api/cloud/model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id, provider: provider }) });
        let j = await r.json().catch(() => ({}));
        if (r.status === 409 && j && typeof j.code === 'string') {
          const why = j.code === 'paid_model_confirm_required' ? 'The server classified this model as PAID.'
            : j.code === 'MODEL_COST_UNKNOWN' ? 'The server could not verify what this model costs.'
            : j.code === 'price_above_accepted' ? 'The catalogue now lists this model above the price you accepted earlier.'
            : 'This model\'s published pricing is indeterminate on the server.';
          if (!window.confirm(why + ' Pin "' + id + '" and allow spend on the pinned lane? Spend caps still apply.')) { pst.textContent = 'Not pinned.'; pinBtn.disabled = false; return; }
          r = await fetch('/api/cloud/model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id, provider: provider, confirm_paid: true }) });
          j = await r.json().catch(() => ({}));
        }
        if (!r.ok || (j && j.ok === false)) { console.warn('model pin refused:', r.status, (j && (j.error || j.code)) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
        await draw(clearing ? 'Pin cleared — VOOL chooses.' : 'Pinned for every conversation.');
      } catch (e) { console.warn(e); pst.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); pinBtn.disabled = false; }
    });
    if (note) pst.textContent = note;   /* the message survives the redraw that shows the new pin */
    body.appendChild(sel); pick.appendChild(pinBtn); body.appendChild(pick); body.appendChild(pst);
    body.appendChild(el('div', 'subtle', 'This pin applies to every conversation. The composer\'s model pill changes the model for the conversation you are in.'));
    /* Discovery truth: what was actually OBSERVED for this provider's key and endpoint, when,
       and how fresh it is — distinct from the catalogue above, which is the picker's data. The
       refresh asks the provider once (re-verify, then the model list); an outage keeps the last
       observation and is named as itself; a model the provider dropped stays listed, marked
       gone. This is the place a person SEES provenance instead of trusting a bare list. */
    const discBox = el('details', 'stack');
    discBox.appendChild(el('summary', null, 'Provider details'));
    body.appendChild(discBox);
    const drawDiscovery = async () => {
      discBox.textContent = '';
      discBox.appendChild(el('summary', null, 'Provider details'));
      let d;
      try { d = await getJSON('/api/discovery'); } catch (e) { console.warn(e); discBox.appendChild(el('div', 'subtle', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
      const entry = (d.providers || {})[provider];
      const refBtn = el('button', 'btn model-discovery-refresh', 'Refresh from ' + provider); refBtn.type = 'button';
      const rst = el('span', 'subtle model-discovery-state', '');
      refBtn.addEventListener('click', async () => {
        refBtn.disabled = true; rst.textContent = 'Asking ' + provider + ' once: verifying the key, then listing its models…';
        try {
          const r = await fetch('/api/discovery/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: provider }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.ok === false) { console.warn('discovery refresh refused:', r.status, (j && j.error) || ''); throw new Error(T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again.")); }
          rst.textContent = j.last_refresh_status === 'verified'
            ? 'Refreshed ' + (j.observed_at || '') + ' — the key was re-verified and the list re-observed.'
            : 'Not refreshed — ' + (j.last_refresh_status || 'unknown') + '. The key was not judged unless the reason says so.';
          drawDiscovery();
        } catch (e) { console.warn(e); rst.textContent = T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."); }
        refBtn.disabled = false;
      });
      const head = el('div', 'inline'); head.appendChild(refBtn); head.appendChild(rst); discBox.appendChild(head);
      if (!entry) { discBox.appendChild(el('div', 'subtle', 'Nothing observed yet for this provider. Refresh asks it once under its saved key.')); return; }
      const provenance = entry.evidence === 'observed' ? (entry.fresh ? 'observed ' + entry.observed_at + ' (fresh until ' + entry.expires_at + ')' : 'observed ' + entry.observed_at + ' (expired — refresh to re-observe)') : entry.evidence;
      discBox.appendChild(el('div', 'subtle', 'Evidence: ' + provenance + (entry.endpoint_fingerprint ? ' · endpoint ' + entry.endpoint_fingerprint : '') + (entry.last_refresh_status ? ' · last refresh: ' + entry.last_refresh_status : '')));
      const rows = entry.models || [];
      if (!rows.length) { discBox.appendChild(el('div', 'subtle', 'No models recorded for this provider yet.')); return; }
      rows.forEach(m => {
        const line = el('div', 'inline');
        line.appendChild(el('span', 'mono', m.model_id));
        const tag = m.status === 'missing' ? 'gone from the provider, last seen ' + (m.last_observed_at || '?')
          : m.evidence === 'observed' ? 'observed' : 'not observed for the current key/endpoint';
        line.appendChild(el('span', 'subtle', (m.display_name && m.display_name !== m.model_id ? m.display_name + ' · ' : '') + tag));
        discBox.appendChild(line);
      });
    };
    drawDiscovery();
    await autoFallbackControl(body, provider === 'openrouter' ? catalogue : null);
    body.appendChild(el('div', 'subtle model-mode-note',
      'Local Only is a composer mode, not a global pin: it belongs to ONE conversation and is set from the mode ' +
      'control next to the message box. Nothing on this page switches every chat to local-only; clearing the pin ' +
      'above lets VOOL choose, which includes local models when they are available.'));
  };
  draw();
}
async function modelPost(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j || {} };
}
/* --- Answer language. The value is one Operator Profile item in the `language` category, written
   through POST /api/profile/remember and cleared through /api/profile/forget -- the same authority
   the Memory list uses, not a second store. The options come from the policy's OWN table, so the
   picker cannot offer something the policy would then fail to read. */
const WEB_LOOKUPS_URL = '/api/onboarding/pact?view=boundary';

/* --- The two boundary switches on Privacy & Permissions: Web lookups (system.allow_web_fallback)
   and Go online on its own (network.outbound_enabled). Both read the live boundary truth from
   WEB_LOOKUPS_URL and write ONE key through the existing boundary command. Local-only mode vetoes
   turning either on (the server refuses it too); turning off is always allowed, and neither row
   ever changes local-only mode itself. These are consent controls, so they fail closed: when the
   answer cannot be read, or does not carry both booleans, no switch is drawn -- a row never shows
   "off" (or "on") for a value it does not know, and never shows a raw error code. */
function boundarySwitchReading(src, field) {
  if (!src || src.ok === false) return null;
  if (typeof src[field] !== 'boolean' || typeof src.local_only_mode !== 'boolean') return null;
  return { localOnly: src.local_only_mode, on: src[field] && !src.local_only_mode };
}
function boundarySwitchWidget(stack, cfg) {
  const readFailed = () => T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.');
  const localOnlyNote = () => T(cfg.noteKey, LOCAL_ONLY_NOTE_EN);
  const reading = () => boundarySwitchReading(state.sources[WEB_LOOKUPS_URL], cfg.field);
  if (state.sourceErr[WEB_LOOKUPS_URL]) { stack.appendChild(el('div', 'empty', readFailed())); return; }
  if (!state.sources[WEB_LOOKUPS_URL]) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const first = reading();
  if (!first) { stack.appendChild(el('div', 'empty', readFailed())); return; }

  const st = el('div', 'state idle');
  st.setAttribute('role', 'status');
  const line = el('div', 'inline');
  const sw = el('button', 'sw');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', T(cfg.labelKey, cfg.labelEn));
  const note = el('div', 'subtle', localOnlyNote());
  line.appendChild(sw);
  stack.appendChild(line);
  stack.appendChild(note);
  stack.appendChild(st);
  /* Paint one reading; an unreadable one leaves the switch unusable rather than guessing. */
  const paint = (r) => {
    if (!r) {
      sw.disabled = true;
      sw.setAttribute('aria-checked', 'false');
      note.style.display = 'none';
      return;
    }
    sw.setAttribute('aria-checked', r.on ? 'true' : 'false');
    sw.disabled = r.localOnly;
    note.style.display = r.localOnly ? '' : 'none';
  };
  paint(first);
  /* A switch here can change what other rows allow (the Browser switch needs Web lookups), so every
     read-back after a press tells the page at once instead of leaving those rows to the idle poll. */
  const reread = async () => {
    paint((await readSource(WEB_LOOKUPS_URL)) ? reading() : null);
    document.dispatchEvent(new CustomEvent('vool:boundary-changed', {detail: {key: cfg.key}}));
  };

  sw.addEventListener('click', async () => {
    if (sw.disabled) return;
    /* The target is decided from the authority's last read, not from the value at render time. */
    const now = reading();
    if (!now || now.localOnly) { paint(now); return; }
    const want = !now.on;
    sw.disabled = true;
    st.className = 'state saving'; st.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch('/api/onboarding/pact/boundary', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: cfg.key, value: want }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) {
        /* Refused or failed: say it in plain words (never a raw error code), then re-read the
           authority so the switch shows what is really in effect -- a partial or failed write
           must not leave the switch claiming a state VOOL is not in. */
        const code = String((j && j.error) || '');
        const why = code === 'invalid_transition'
          ? localOnlyNote()
          : T(cfg.retryKey, 'VOOL could not change this right now. Try again in a moment.');
        await reread();
        st.className = 'state failed';
        st.textContent = tfmt('settings.switch.not_saved', 'Not saved — {reason}', { reason: why });
        return;
      }
      /* Read back from the authority rather than trusting the 200. */
      await reread();
      const back = state.sourceErr[WEB_LOOKUPS_URL] ? null : reading();
      if (!back || back.on !== want) {
        st.className = 'state stale';
        st.textContent = T('settings.switch.unconfirmed', 'Sent, but VOOL could not confirm it. Reopen Settings to check.');
        return;
      }
      st.className = 'state saved'; st.textContent = T('settings.switch.saved', 'Saved');
      setTimeout(() => { if (st.className === 'state saved') { st.className = 'state idle'; st.textContent = ''; } }, 2600);
    } catch (e) {
      /* No answer: re-read; if that fails too, the switch is not trusted to show the old value. */
      await reread();
      st.className = 'state failed';
      st.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.');
    }
  });
}
const LOCAL_ONLY_NOTE_EN = 'Keep VOOL offline is on, so this stays off. Turn that off first.';
/* "Keep VOOL offline": the one switch for going offline (the tour's local-only composite, through the same boundary
   command). On, every lane that goes online refuses; off, what was on before comes back, nothing more. */
function widgetKeepOffline(stack) {
  const read = () => { const src = state.sources[WEB_LOOKUPS_URL]; return src && typeof src.local_only_mode === 'boolean' ? src.local_only_mode : null; };
  if (state.sourceErr[WEB_LOOKUPS_URL] || read() === null) { stack.appendChild(el('div', 'empty', T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.'))); return; }
  const line = el('div', 'inline'); const sw = el('button', 'sw'); sw.type = 'button'; sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', T('settings.row.keep_offline.label', 'Keep VOOL offline'));
  const st = el('div', 'state idle'); st.setAttribute('role', 'status');
  line.appendChild(sw); stack.appendChild(line); stack.appendChild(st);
  const paint = () => { const on = read(); sw.setAttribute('aria-checked', on ? 'true' : 'false'); };
  paint();
  sw.addEventListener('click', async () => {
    if (sw.disabled) return;
    const want = !read(); sw.disabled = true;
    st.className = 'state saving'; st.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch('/api/onboarding/pact/boundary', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'local_only_composite', value: want }) });
      const j = await r.json().catch(() => null);
      await readSource(WEB_LOOKUPS_URL);
      document.dispatchEvent(new CustomEvent('vool:boundary-changed', {detail: {key: 'local_only_composite'}}));
      if (!r.ok || !j || j.ok === false || read() !== want) {
        st.className = 'state failed'; st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); paint(); return;
      }
      st.className = 'state saved'; st.textContent = T('settings.switch.saved', 'Saved');
      renderPane();
    } catch (e) { st.className = 'state failed'; st.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); }
    finally { sw.disabled = false; paint(); }
  });
}
function widgetLiveBrowser(stack) {
  const data = state.sources['/api/browser/settings'];
  if (!data || typeof data.enabled !== 'boolean') { stack.appendChild(el('div', 'empty', T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.'))); return; }
  const button = el('button', 'sw'); button.type = 'button'; button.setAttribute('role', 'switch');
  button.setAttribute('aria-label', T('settings.row.live_browser.label', 'Allow VOOL to open web pages'));
  const note = el('div', 'subtle'); const status = el('div', 'state idle'); status.setAttribute('role', 'status');
  const link = el('a', '', T('settings.row.live_browser.open', 'Open the browser')); link.href = '/browser?chat=browser'; link.target = '_blank'; link.rel = 'noopener';
  /* Where VOOL's own browser steps run: a tab of the person's VOOL browser window, or the separate view. */
  const inWindowLabel = T('settings.row.live_browser.in_window', 'VOOL works in my browser window');
  const inWindowBox = el('div', ''); const inWindow = el('button', 'sw'); inWindow.type = 'button'; inWindow.setAttribute('role', 'switch');
  inWindow.setAttribute('aria-label', inWindowLabel);
  /* The words and their switch on one line, like every other switch on the page. */
  const inWindowLine = el('div', 'inline'); inWindowLine.appendChild(el('span', '', inWindowLabel)); inWindowLine.appendChild(inWindow);
  inWindowBox.appendChild(inWindowLine);
  inWindowBox.appendChild(el('div', 'subtle', T('settings.row.live_browser.in_window_help', 'VOOL uses a tab of your VOOL browser window, with the sites you are signed in to, and still asks before it acts. When this is off, VOOL uses a separate view: page scripts stay off and nothing is kept.')));
  let current = data, busy = false;
  const paint = back => {
    current = back;
    inWindowBox.hidden = back.enabled !== true; inWindow.disabled = busy;
    inWindow.setAttribute('aria-checked', back.agent_in_window === true ? 'true' : 'false');
    button.setAttribute('aria-checked', back.enabled === true ? 'true' : 'false');
    button.disabled = busy || (!back.enabled && (back.local_only || !back.web_enabled));
    /* Name the one thing that keeps it off, so the person knows what to change: the browser needs Web lookups. */
    note.textContent = back.enabled ? ''
      : back.local_only ? T('settings.row.web_lookups.local_only_note', LOCAL_ONLY_NOTE_EN)
      : !back.web_enabled ? T('settings.row.live_browser.needs_web', 'Turn on Web lookups above first.') : '';
    link.hidden = back.enabled !== true;
  };
  const reread = async () => {
    const r = await fetch('/api/browser/settings', {cache:'no-store'}); const back = await r.json();
    if (!r.ok || !back.ok || typeof back.enabled !== 'boolean') throw new Error('unavailable');
    noteSource('/api/browser/settings', back);
    paint(back); return back;
  };
  paint(data);
  button.onclick = async () => {
    busy = true; button.disabled = true;
    const want = !current.enabled; status.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch('/api/browser/settings', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({enabled:want})});
      const back = await reread();
      status.textContent = r.ok && back.enabled === want ? T('settings.switch.saved', 'Saved') : T('settings.switch.no_answer', 'Not saved — VOOL did not answer.');
    } catch(e) { status.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); }
    busy = false; paint(current);
  };
  inWindow.onclick = async () => {
    busy = true; inWindow.disabled = true;
    const want = current.agent_in_window !== true; status.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch('/api/browser/settings', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({agent_in_window:want})});
      const back = await reread();
      status.textContent = r.ok && back.agent_in_window === want ? T('settings.switch.saved', 'Saved') : T('settings.switch.no_answer', 'Not saved — VOOL did not answer.');
    } catch(e) { status.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); }
    busy = false; paint(current);
  };
  stack.appendChild(button); stack.appendChild(note); stack.appendChild(status);
  stack.appendChild(link); stack.appendChild(inWindowBox);
  /* Re-read on the shared poll scheduler's idle heartbeat (core/page_poll_scheduler.py), paused while
     Settings is hidden and read again when it is shown; a press reads back at once (above). */
  const recheck = () => { if (!button.isConnected) { job.stop(); return; } if (!busy) return reread().catch(() => { button.disabled = true; }); };
  const job = window.VoolPoll ? window.VoolPoll.every('live-browser-switch', recheck, {duringTurn: false, immediate: false})
    : (() => { const timer = setInterval(() => { if (!button.isConnected) { clearInterval(timer); return; } recheck(); }, 1500); return {stop: () => clearInterval(timer)}; })();
  /* Web lookups turned on or off on this page: the switch follows at once, not on the next idle beat. */
  const followBoundary = () => { if (!button.isConnected) { document.removeEventListener('vool:boundary-changed', followBoundary); return; } recheck(); };
  document.addEventListener('vool:boundary-changed', followBoundary);
}
function widgetPrivateWeb(stack) {
  const data = state.sources['/api/private-web'];
  if (!data || typeof data.route !== 'string') { stack.appendChild(el('div', 'empty', T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.'))); return; }
  const choices = [
    ['off', T('settings.private_web.off', 'Off')],
    ['tor', T('settings.private_web.tor', 'Tor (slower)')],
    ['wireguard', T('settings.private_web.wireguard', 'My VPN file')],
    ['system_vpn', T('settings.private_web.system_vpn', 'My VPN app on this computer')],
  ];
  const pick = el('select', 'inp'); pick.setAttribute('aria-label', T('settings.row.private_web.label', 'Private web'));
  for (const [value, label] of choices) { const o = el('option', '', label); o.value = value; pick.appendChild(o); }
  const line = el('div', 'subtle'); line.setAttribute('role', 'status');
  const fileRow = el('div', '');
  const fileNote = el('div', 'subtle');
  const fileInput = el('input', ''); fileInput.type = 'file'; fileInput.accept = '.conf,text/plain';
  fileInput.setAttribute('aria-label', T('settings.private_web.add_file', 'Add the WireGuard file from your VPN'));
  const forget = el('button', 'btn', T('settings.private_web.forget_file', 'Remove VPN file')); forget.type = 'button';
  const status = el('div', 'state idle'); status.setAttribute('role', 'status');
  let current = data, busy = false;
  const words = {
    off: T('settings.private_web.state.off', 'Off. Web traffic leaves from your own connection.'),
    on: T('settings.private_web.state.on', 'On. Web traffic goes only through this route.'),
    starting: T('settings.private_web.state.starting', 'Connecting. Until it is ready, nothing goes online.'),
    down: T('settings.private_web.state.down', 'Not working right now, so nothing goes online.'),
  };
  const paint = back => {
    current = back;
    pick.value = back.route;
    pick.disabled = busy || back.local_only;
    let text = back.local_only ? T('settings.private_web.local_only', 'This computer is set to keep everything on it, so nothing goes online anyway.') : (words[back.state] || '');
    if (back.detail && back.state !== 'on') text += ' ' + back.detail;
    line.textContent = text;
    fileRow.style.display = back.route === 'wireguard' ? '' : 'none';
    fileNote.textContent = back.vpn_file ? T('settings.private_web.file_kept', 'A VPN file is added.') : T('settings.private_web.file_needed', 'Download a WireGuard file from your VPN account (Mullvad, Proton VPN, IVPN, NordVPN, Surfshark and others offer one) and add it here.');
    forget.style.display = back.vpn_file ? '' : 'none';
  };
  const reread = async () => {
    const r = await fetch('/api/private-web', {cache:'no-store'}); const back = await r.json();
    if (!r.ok || !back.ok) throw new Error('unavailable');
    noteSource('/api/private-web', back);
    paint(back); return back;
  };
  const send = async (action, body) => {
    busy = true; paint(current); status.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch('/api/private-web/' + action, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
      const back = await r.json().catch(() => ({}));
      status.textContent = r.ok ? T('settings.switch.saved', 'Saved') : (back.error && back.error.length > 12 ? back.error : T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'));
    } catch (e) { status.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); }
    busy = false;
    try { await reread(); } catch (e) { paint(current); }
  };
  pick.onchange = () => send('settings', {route: pick.value});
  fileInput.onchange = async () => {
    const f = fileInput.files && fileInput.files[0]; if (!f) return;
    if (f.size > 16384) { status.textContent = T('settings.private_web.bad_file', 'This does not look like a WireGuard file.'); return; }
    await send('vpn_file', {text: await f.text()}); fileInput.value = '';
  };
  forget.onclick = () => send('forget_vpn_file', {});
  paint(data);
  fileRow.appendChild(fileNote); fileRow.appendChild(fileInput); fileRow.appendChild(forget);
  stack.appendChild(pick); stack.appendChild(line); stack.appendChild(fileRow); stack.appendChild(status);
  /* Every 2 s while the route is connecting or down (so "Connecting" turns into its result without a
     reload), on the shared idle heartbeat otherwise; paused while Settings is hidden. */
  const recheck = () => { if (!pick.isConnected) { job.stop(); return; } if (!busy) return reread().catch(() => {}); };
  const settling = () => !!(current && !current.local_only && (current.state === 'starting' || current.state === 'down'));
  const job = window.VoolPoll ? window.VoolPoll.every('private-web-route', recheck, {fast: 2000, hot: settling, duringTurn: false, immediate: false})
    : (() => { const timer = setInterval(() => { if (!pick.isConnected) { clearInterval(timer); return; } recheck(); }, 2000); return {stop: () => clearInterval(timer)}; })();
}
/* "Extra privacy": one switch for ordinary people, and Customize for each choice under it (sls 2026-12-07:
   "ordinary ppl can just check one step"). Off is the default: files go straight to the cloud model the
   person picks. On: the file preview is on and VOOL stays off the web (no lookups, no web pages, nothing on
   its own). Any other mix reads "Custom". Turning it off only turns the preview off: it never puts VOOL
   online, because going online stays the person's own choice. Every tick writes through the door its own
   row uses and is read back from it. Keep VOOL offline, money and the wallet are not part of this switch. */
const PRIVACY_PARTS = [
  {id: 'preview', private: true, labelKey: 'disclosure.setting_preview', labelEn: 'Show me what leaves before cloud models see my files'},
  {id: 'web_lookups', private: false, labelKey: 'settings.row.web_lookups.label', labelEn: 'Web lookups'},
  {id: 'live_browser', private: false, labelKey: 'settings.row.live_browser.label', labelEn: 'Allow VOOL to open web pages'},
  {id: 'automatic_checks', private: false, labelKey: 'settings.row.automatic_checks.label', labelEn: 'Go online on its own'},
];
async function privacyRead() {
  const ask = async url => { const r = await fetch(url, {cache: 'no-store'}); if (!r.ok) throw new Error('unavailable'); return r.json(); };
  const [disclosure, browser, boundary] = await Promise.all([ask('/api/disclosure/settings'), ask('/api/browser/settings'), ask(WEB_LOOKUPS_URL)]);
  if (typeof disclosure.preview_enabled !== 'boolean' || typeof browser.enabled !== 'boolean'
      || typeof boundary.allow_web_fallback !== 'boolean' || typeof boundary.outbound_enabled !== 'boolean') throw new Error('unreadable');
  noteSource(WEB_LOOKUPS_URL, boundary); noteSource('/api/browser/settings', browser);
  return {preview: disclosure.preview_enabled, web_lookups: boundary.allow_web_fallback && !boundary.local_only_mode,
          live_browser: browser.enabled, automatic_checks: boundary.outbound_enabled && !boundary.local_only_mode,
          localOnly: boundary.local_only_mode === true, webOn: boundary.allow_web_fallback === true};
}
async function privacyWrite(id, want) {
  let r;
  if (id === 'preview') r = await fetch('/api/disclosure/settings', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({preview_enabled: want})});
  else if (id === 'live_browser') r = await fetch('/api/browser/settings', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({enabled: want})});
  else r = await fetch('/api/onboarding/pact/boundary', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({key: id, value: want})});
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.ok === false) throw new Error('not_saved');
}
function privacyMode(v) {
  if (PRIVACY_PARTS.every(p => v[p.id] === p.private)) return 'on';
  return v.preview ? 'custom' : 'off';
}
function widgetPrivacyMain(stack) {
  const line = el('div', 'inline'); const sw = el('button', 'sw'); sw.type = 'button'; sw.setAttribute('role', 'switch');
  sw.id = 'privacyMainSwitch'; sw.setAttribute('aria-label', T('settings.row.privacy_main.label', 'Extra privacy'));
  const word = el('span', 'subtle'); word.id = 'privacyMainState';
  line.appendChild(sw); line.appendChild(word);
  const st = el('div', 'state idle'); st.setAttribute('role', 'status');
  const more = el('details', 'vs-learn'); more.id = 'privacyCustomize';
  more.appendChild(el('summary', '', T('settings.privacy_main.customize', 'Customize')));
  const list = el('div', 'vs-learn-body');
  const ticks = {};
  for (const part of PRIVACY_PARTS) {
    const label = el('label', 'inline'); const box = el('input'); box.type = 'checkbox'; box.dataset.privacyPart = part.id;
    label.appendChild(box); label.appendChild(el('span', '', T(part.labelKey, part.labelEn)));
    list.appendChild(label); ticks[part.id] = box;
  }
  const note = el('div', 'subtle'); list.appendChild(note);
  more.appendChild(list);
  stack.appendChild(line); stack.appendChild(st); stack.appendChild(more);
  let current = null, busy = false;
  const words = {
    off: T('settings.privacy_main.state.off', 'Files go straight to the model you pick.'),
    on: T('settings.privacy_main.state.on', 'You see what leaves first, and VOOL stays off the web.'),
    custom: T('settings.privacy_main.state.custom', 'Custom. Your own choices under Customize.'),
  };
  const paint = () => {
    if (!current) { sw.disabled = true; word.textContent = ''; return; }
    const mode = privacyMode(current);
    sw.setAttribute('aria-checked', mode === 'on' ? 'true' : 'false');
    sw.dataset.mode = mode; word.textContent = words[mode]; sw.disabled = busy;
    for (const part of PRIVACY_PARTS) {
      const box = ticks[part.id]; box.checked = current[part.id] === true;
      // Going online is vetoed while Keep VOOL offline is on; web pages also need Web lookups.
      box.disabled = busy || (!box.checked && part.id !== 'preview'
        && (current.localOnly || (part.id === 'live_browser' && !current.webOn)));
    }
    note.textContent = current.localOnly ? T('settings.row.web_lookups.local_only_note', LOCAL_ONLY_NOTE_EN) : '';
  };
  const reread = async () => {
    try { current = await privacyRead(); } catch (e) { current = null; }
    paint();
    document.dispatchEvent(new CustomEvent('vool:boundary-changed', {detail: {key: 'privacy_main'}}));
    return current;
  };
  const apply = async changes => {
    // Show the choice while it is saved; the read-back below replaces it with what the doors hold.
    current = Object.assign({}, current, Object.fromEntries(changes));
    busy = true; paint(); st.className = 'state saving'; st.textContent = T('settings.switch.saving', 'Saving…');
    let failed = false;
    for (const [id, want] of changes) {
      try { await privacyWrite(id, want); } catch (e) { failed = true; }
    }
    busy = false;
    const back = await reread();
    const held = back && changes.every(([id, want]) => back[id] === want);
    st.className = held && !failed ? 'state saved' : 'state failed';
    st.textContent = held && !failed ? T('settings.switch.saved', 'Saved') : T('settings.row_not_saved', "Couldn’t save that just now. Try again.");
  };
  sw.addEventListener('click', () => {
    if (!current || busy) return;
    // On -> off turns the preview off and nothing else: VOOL never goes online because of this switch.
    if (privacyMode(current) === 'on') return apply([['preview', false]]);
    // Order: the browser before Web lookups (it needs them), then going online on its own, then the preview.
    return apply([['live_browser', false], ['web_lookups', false], ['automatic_checks', false], ['preview', true]]
      .filter(([id, want]) => current[id] !== want));
  });
  for (const part of PRIVACY_PARTS) {
    ticks[part.id].addEventListener('change', () => {
      if (!current || busy) return;
      const want = ticks[part.id].checked;
      // Web pages need Web lookups; turning lookups off takes the browser with it, as its own row does.
      const changes = part.id === 'web_lookups' && !want && current.live_browser ? [['live_browser', false], ['web_lookups', false]] : [[part.id, want]];
      apply(changes);
    });
  }
  reread();
  const follow = e => { if (!sw.isConnected) { document.removeEventListener('vool:boundary-changed', follow); return; }
    if (!busy && !(e && e.detail && e.detail.key === 'privacy_main')) reread(); };
  document.addEventListener('vool:boundary-changed', follow);
}
function widgetWebLookups(stack) {
  return boundarySwitchWidget(stack, {
    key: 'web_lookups', field: 'allow_web_fallback',
    labelKey: 'settings.row.web_lookups.label', labelEn: 'Web lookups',
    noteKey: 'settings.row.web_lookups.local_only_note',
    retryKey: 'settings.row.web_lookups.retry_note',
  });
}
function widgetAutomaticChecks(stack) {
  return boundarySwitchWidget(stack, {
    key: 'automatic_checks', field: 'outbound_enabled',
    labelKey: 'settings.row.automatic_checks.label', labelEn: 'Go online on its own',
    noteKey: 'settings.row.automatic_checks.local_only_note',
    retryKey: 'settings.row.automatic_checks.retry_note',
  });
}

let phoneSettingsNode = null, phoneSettingsReady = false, phoneSettingsLanguage = '';
const phoneBotPairing = {};
/* Names come from the chat app and can be any length: a card shows 17 characters and an ellipsis,
   and the whole name sits in the tooltip. */
function chatAppShort(value){const chars=Array.from(String(value||''));return chars.length>17?chars.slice(0,17).join('')+'…':chars.join('');}
function chatAppLabel(value){const m=/^(.*?) \((@[^()]*)\)?$/.exec(String(value||''));return m?chatAppShort(m[1])+' (@'+chatAppShort(m[2].slice(1))+')':chatAppShort(value);}
function chatAppNamed(node,full){if(full && chatAppLabel(full)!==String(full)) node.title=String(full);return node;}
let phoneBotTab = 'telegram';
const phoneBotSaved = {};
let phoneBotOpen = '', phoneBotTimer = 0;
/* While a chat app waits for its owner, Settings looks again every two seconds, so the row turns to
   Connected by itself once Start is pressed in Telegram or the bot is added in Discord. */
function phoneBotWatch() {
  if (phoneBotTimer) return;
  const url = '/api/mobile/settings';
  phoneBotTimer = setInterval(async () => {
    const now = Date.now(), known = state.sources[url] && state.sources[url].devices || [];
    const waiting = Object.values(phoneBotPairing).some(p => p.expires > now)
      || known.some(d => d.kind === 'bot' && d.status === 'active' && d.binding_state === 'waiting' && (d.pairing_expires_at || 0) * 1000 > now);
    if (!waiting) {clearInterval(phoneBotTimer); phoneBotTimer = 0; if (!phoneBotOpen) phoneWatchRedraw(); return;}
    try {
      const back = await getJSON(url);
      /* A pairing this page started is over once its chat app is bound: the watcher stops at its next look
         instead of asking every two seconds until the code expires. */
      (back.devices || []).forEach(d => { if (d.kind === 'bot' && d.binding_state !== 'waiting' && d.platform) delete phoneBotPairing[d.platform]; });
      const before = JSON.stringify((state.sources[url] && state.sources[url].devices || []).map(d => [d.device_id, d.binding_state, d.status, d.pairing_candidate, d.discord_in_server]));
      const after = JSON.stringify((back.devices || []).map(d => [d.device_id, d.binding_state, d.status, d.pairing_candidate, d.discord_in_server]));
      if (before !== after) {state.sources[url] = back; phoneWatchRedraw();}
    } catch (_) {}
  }, 2000);
}
/* The watcher draws the panel again on its own, while the owner may be in the middle of a change: a box
   ticked or a folder typed and not yet saved was drawn over and lost (cut list 130). A change the owner
   started holds the watcher's redraw; the panel is drawn fresh by the owner's own next step (Save, a tab,
   Refresh), which draws from the settings the watcher already read, or reads them again. */
function phonePanelUnsaved() {
  return !!(phoneSettingsNode && phoneSettingsNode.isConnected && phoneSettingsNode.dataset.unsaved === '1');
}
function phoneWatchRedraw() {
  if (!phonePanelUnsaved()) redrawPhoneSettings();
}
/* Each chat app's own mark on its brand colour, so the two cards are told apart at a glance. */
const CHAT_APP_MARKS = {
  telegram: {colour:'#229ED9', box:'0 0 24 24', path:'M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z'},
  discord: {colour:'#5865F2', box:'0 0 24 24', path:'M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.74 19.74 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.058a.082.082 0 0 0 .031.056 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .078-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.009c.12.1.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.182 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z'},
};
function chatAppMark(platform) {
  const NS = 'http://www.w3.org/2000/svg', mark = CHAT_APP_MARKS[platform];
  const tile = el('span', 'chat-app-mark'); tile.style.background = mark.colour; tile.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', mark.box);
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', mark.path); path.setAttribute('fill', '#fff');
  svg.appendChild(path); tile.appendChild(svg); return tile;
}
/* The offline QR generator the wallet uses, kept inside this function's scope. */
const phoneQr = (function(){ /*__PHONE_QR_VENDOR__*/ return typeof qrcode === 'function' ? qrcode : null; })();
function phoneQrCanvas(text, label) {
  if (!phoneQr) return null;
  try {
    const qr = phoneQr(0, 'M'); qr.addData(String(text)); qr.make();
    const n = qr.getModuleCount(), px = 4, quiet = 4; const canvas = document.createElement('canvas');
    canvas.width = canvas.height = (n + quiet * 2) * px; const ctx = canvas.getContext('2d'); if (!ctx) return null;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#111318';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * px, (r + quiet) * px, px, px);
    canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', label); canvas.className = 'phone-bot-qr'; return canvas;
  } catch (_) { return null; }
}
/* The phone app's download page. A QR code cannot tell which phone scans it; the page it opens can,
   so one code serves iPhone and Android alike. Drawn here offline; nothing is fetched by Settings. */
const PHONE_APP_PAGE = 'https://parad0x-labs.github.io/vool/app/';
function phoneMark() {
  const NS = 'http://www.w3.org/2000/svg';
  const tile = el('span', 'chat-app-mark'); tile.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M8 1.5h8A2.5 2.5 0 0 1 18.5 4v16a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 20V4A2.5 2.5 0 0 1 8 1.5zm0 2a.5.5 0 0 0-.5.5v16a.5.5 0 0 0 .5.5h8a.5.5 0 0 0 .5-.5V4a.5.5 0 0 0-.5-.5h-1.2l-.4.8h-3.8l-.4-.8H8zm4 14a1 1 0 1 1 0 2 1 1 0 0 1 0-2z');
  path.setAttribute('fill', '#fff'); svg.appendChild(path); tile.appendChild(svg); return tile;
}
/* Set when the pairing page hands over a phone that was just paired: its setup opens first. */
let setupFor = (()=>{try{return new URLSearchParams(location.search).get('phone_setup') || '';}catch(_){return '';}})();
const phonePrepared = {};
/* Phones whose quick setup the owner opened again with Change. */
const phoneEditing = {};
function redrawPhoneSettings() {
  const host = phoneSettingsNode && phoneSettingsNode.parentElement;
  if (host) {phoneSettingsNode=null; host.replaceChildren(); widgetPhoneAccess(host);}
}
/* Crypto on or off changes which money controls the phone panel shows: read the phone settings again. */
document.addEventListener('vool:setting-saved', e => {
  if (!(e && e.detail && e.detail.field === 'wallet_enabled') || state.sources['/api/mobile/settings'] === undefined) return;
  /* Dropped first, so opening the phone page before this read lands waits for a fresh one. */
  phoneSettingsReady = false; delete state.sources['/api/mobile/settings'];
  readSource('/api/mobile/settings').then(() => { if (phoneSettingsNode && phoneSettingsNode.isConnected) redrawPhoneSettings(); });
});
function widgetPhoneAccess(host) {
  const url = '/api/mobile/settings';
  const src = state.sources[url];
  const language = document.documentElement.lang;
  if (src && phoneSettingsNode && phoneSettingsReady && phoneSettingsLanguage === language) {host.appendChild(phoneSettingsNode);return;}
  const stack = el('div', 'phone-settings-panel'); host.appendChild(stack);
  /* Any change the owner makes in a field marks the panel unsaved until it is drawn again (phoneWatchRedraw). */
  const markUnsaved = e => { if (e.isTrusted && e.target && e.target.matches && e.target.matches('input, select, textarea')) stack.dataset.unsaved = '1'; };
  stack.addEventListener('input', markUnsaved); stack.addEventListener('change', markUnsaved);
  phoneSettingsNode=stack; phoneSettingsReady=!!src && !state.sourceErr[url]; phoneSettingsLanguage=language;
  if (!src || state.sourceErr[url]) {
    stack.appendChild(el('div', 'empty', T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.'))); return;
  }
  /* The phone comes first and says what it is for, then its two steps: get the app, pair it. */
  const phonesPaired = (src.devices || []).filter(d => d.kind !== 'bot' && d.status === 'active').length;
  const hero = el('section', 'phone-hero'); stack.appendChild(hero);
  const heroHead = el('div', 'chat-app-head'); hero.appendChild(heroHead); heroHead.appendChild(phoneMark());
  const heroTitle = el('div', 'chat-app-title'); heroHead.appendChild(heroTitle);
  heroTitle.appendChild(el('h3', '', T('phone.hero.title', 'VOOL on your phone')));
  const heroPill = el('span', 'chat-app-pill', phonesPaired ? T('phone.hero.ready', 'Ready') : T('phone.hero.not_set_up', 'Not set up yet'));
  heroPill.dataset.stage = phonesPaired ? 'on' : 'off'; heroTitle.appendChild(heroPill);
  hero.appendChild(el('p', 'phone-hero-lead', T('phone.hero.lead', 'Your own VOOL in your pocket. It runs on this computer, so your chats and files stay here.')));
  const heroPoints = el('ul', 'phone-hero-points'); hero.appendChild(heroPoints);
  [['phone.hero.point_private', 'Private: your phone talks only to this computer, and every message is sealed on the way.'],
   ['phone.hero.point_files', 'Your files: ask for a file or a photo from this computer and it shows right in the chat.'],
   ['phone.hero.point_camera', 'Private camera: photos and videos go straight into VOOL and are kept locked on this computer, not in your phone\u2019s gallery.'],
   ['phone.hero.point_away', 'Away from home: reach this computer over mobile data through a private route, with nothing to set up.'],
   ['phone.hero.point_choice', 'You decide: each phone may do only what you allow here, and you can change it at any time.']]
    .forEach(([key, text]) => heroPoints.appendChild(el('li', '', T(key, text))));
  const heroSteps = el('div', 'phone-hero-steps'); hero.appendChild(heroSteps);
  const getStep = el('div', 'phone-hero-step'); heroSteps.appendChild(getStep);
  getStep.appendChild(el('h4', '', T('phone.hero.get_title', '1. Get the app')));
  const appQr = phoneQrCanvas(PHONE_APP_PAGE, T('phone.hero.get_qr', 'Code that opens the VOOL phone app page'));
  if (appQr) getStep.appendChild(appQr);
  getStep.appendChild(el('p', 'help', T('phone.hero.get_help', 'Scan this with your phone\u2019s camera. The page that opens picks iPhone or Android for you.')));
  const appLink = el('a', '', PHONE_APP_PAGE.replace(/^https:\/\//, '')); appLink.href = PHONE_APP_PAGE; appLink.target = '_blank'; appLink.rel = 'noopener';
  getStep.appendChild(appLink);
  const pairStep = el('div', 'phone-hero-step'); heroSteps.appendChild(pairStep);
  pairStep.appendChild(el('h4', '', T('phone.hero.pair_title', '2. Pair it with this computer')));
  pairStep.appendChild(el('p', 'help', T('phone.hero.pair_help', 'Switch on phone access, press Pair a phone, then scan the code with the VOOL app.')));
  const network = el('select', 'inp');
  network.setAttribute('aria-label', T('phone.network', 'Computer\u2019s address on your home network'));
  const addresses = [...new Set([src.address, ...(src.addresses || [])].filter(Boolean))];
  addresses.forEach(a => { const option = el('option', '', a); option.value = a; network.appendChild(option); });
  if (src.address) network.value = src.address;
  network.disabled = !!src.enabled;
  /* A bare address in a box means nothing to most people: say what it is. */
  const netLabel = el('label', 'phone-cap', T('phone.network', 'Computer\u2019s address on your home network'));
  netLabel.appendChild(network);
  pairStep.appendChild(netLabel);
  const line = el('div', 'inline');
  const toggle = el('button', 'sw'); toggle.type = 'button'; toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', T('settings.row.phone_access.label', 'Use VOOL from my phone'));
  toggle.setAttribute('aria-checked', src.enabled ? 'true' : 'false'); line.appendChild(toggle);
  const pair = el('button', 'btn', T('phone.pair', 'Pair a phone')); pair.type = 'button'; pair.disabled = !src.running;
  line.appendChild(pair); pairStep.appendChild(line);
  const note = el('div', 'state idle'); note.setAttribute('role', 'status'); pairStep.appendChild(note);
  // Away from home: off until the owner switches it on. It adds a private route; home stays as it is.
  const awayLine = el('div', 'inline');
  const awayToggle = el('button', 'sw'); awayToggle.type = 'button'; awayToggle.setAttribute('role', 'switch');
  awayToggle.setAttribute('aria-label', T('phone.away.label', 'Also use VOOL away from home'));
  awayToggle.setAttribute('aria-checked', src.away ? 'true' : 'false'); awayToggle.disabled = !src.running || src.mode === 'relay';
  awayLine.appendChild(awayToggle); awayLine.appendChild(el('span', '', T('phone.away.label', 'Also use VOOL away from home')));
  pairStep.appendChild(awayLine);
  pairStep.appendChild(el('p', 'help', src.away && !src.away_address
    ? T('phone.away.failed', 'The private route could not start. Home Wi-Fi still works. Switch this off and on to try again.')
    : T('phone.away.help', 'Your phone reaches this computer over mobile data through a private route. Nothing to set up: switch it on, then pair or scan the code again. Messages stay sealed. The first connection away from home takes a little longer.')));
  awayToggle.onclick = async () => {
    awayToggle.disabled = true;
    try {
      const wanted = !src.away;
      const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({enabled:true,address:src.address,port:src.port,away:wanted})});
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error();
      state.sources[url] = await getJSON(url); redrawPhoneSettings();
    } catch (_) {note.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); awayToggle.disabled = false;}
  };
  toggle.onclick = async () => {
    toggle.disabled = true;
    try {
      const wanted = !src.enabled;
      const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({enabled:wanted,address:network.value,away:!!src.away})});
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error();
      const back = await getJSON(url);
      if (back.enabled !== wanted) throw new Error();
      state.sources[url] = back; redrawPhoneSettings();
    } catch (_) { note.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); toggle.disabled = false; }
  };
  /* Refresh and Freeze act on paired phones; with phone access off there is nothing for them to do, so they are not shown. */
  const phoneLive = !!src.enabled;
  const refresh = el('button','btn',T('phone.refresh','Refresh permissions')); refresh.type='button'; refresh.hidden = !phoneLive; stack.appendChild(refresh);
  /* The panel is drawn again when the answer lands, so nothing in it takes input while the read is on its way: a box
     ticked in that moment would be drawn over and silently lost (CI on #304: "Files in chosen folders"). */
  refresh.onclick=async()=>{refresh.disabled=true;stack.inert=true;stack.setAttribute('aria-busy','true');try{state.sources[url]=await getJSON(url);redrawPhoneSettings();if(stack.isConnected){stack.inert=false;stack.removeAttribute('aria-busy');refresh.disabled=false;}}catch(e){console.warn(e);stack.inert=false;stack.removeAttribute('aria-busy');note.textContent=T('fault.unknown.message','Something went wrong on this machine while handling that. You can try again.');refresh.disabled=false;}};
  const frozen = el('button', 'btn', src.frozen ? T('phone.unfreeze', 'Unfreeze payments') : T('phone.freeze', 'Freeze payments'));
  /* Crypto is off by default. While it is off, the phone and chat-app money controls stay out of sight, except a
     money right a device still holds or a freeze still in force: those stay visible until they are switched off. */
  const moneyShown = device => !!src.crypto_enabled || !!((device && device.rules) || {}).payment_propose || !!((device && device.rules) || {}).wallet_view;
  frozen.type = 'button'; frozen.hidden = (!phoneLive || !src.crypto_enabled) && !src.frozen; stack.appendChild(frozen);
  const accounts = (src.wallet_accounts || []).filter(a => a.seal_policy === 'pilot-v3' && a.setup_state === 'ready');
  function accountSelect(value) {
    const select = el('select', 'inp'); select.setAttribute('aria-label', T('phone.account', 'Wallet account'));
    accounts.forEach(a => {const option = el('option', '', (a.label || a.display_network || a.network) + ' · ' + (a.native_asset || '')); option.value = a.wallet_id; select.appendChild(option);});
    if (value) select.value = value;
    return select;
  }
  // A failed phone-settings action shows the server's own reason when it sent one, else one keyed sentence;
  // the raw error only goes to the console.
  const phoneFailWords=(e,key,fallback)=>{console.warn(e);return (e&&e.plain)||T(key||'settings.switch.no_answer',fallback||'Not saved \u2014 VOOL did not answer.');};
  const phoneFail=(said)=>{const err=new Error(said||'not saved');err.plain=said||'';return err;};
  async function save(body) {
    const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
    const j = await r.json(); if (!r.ok || !j.ok) throw phoneFail(j.error);
    state.sources[url] = await getJSON(url); redrawPhoneSettings();
  }
  /* Telegram and Discord: one card per app, with its own mark and a plain state (not connected, finish setup,
     connected). Setting up happens inside the card, one step at a time; a pasted key connects on its own and
     pairing is Telegram's Start button or Discord's invite (core/mobile_companion/bot_runtime.py). */
  const chatApps=el('section','phone-bot-connect'); stack.prepend(chatApps);
  stack.prepend(hero); // the phone app leads; Telegram and Discord follow it
  chatApps.appendChild(el('h3','',T('phone.bot_title','Telegram and Discord')));
  chatApps.appendChild(el('p','help',T('phone.bot_privacy','Telegram and Discord can read messages sent through them. Use a private conversation.')));
  const botCardsBox=el('div','chat-app-cards'); chatApps.appendChild(botCardsBox);
  const botGuide={
    telegram:{name:'Telegram',open:'https://t.me/BotFather',openKey:'phone.bot_open_botfather',openText:'Open BotFather',
      stepKey:'phone.bot_steps_telegram',stepText:'In Telegram, send /newbot to BotFather, then choose a name and a username. BotFather answers with a key. Copy it.',
      aboutKey:'phone.bot_about_telegram',aboutText:'Chat with your VOOL from Telegram.',
      connectKey:'phone.bot_connect_telegram',connectText:'Connect Telegram',
      shape:/^[0-9]{5,16}:[A-Za-z0-9_-]{30,64}$/},
    discord:{name:'Discord',open:'https://discord.com/developers/applications',openKey:'phone.bot_open_discord',openText:'Open Discord developer page',
      stepKey:'phone.bot_steps_discord',stepText:'Press New Application and give it a name. Open Bot, press Reset and copy the key.',
      aboutKey:'phone.bot_about_discord',aboutText:'Chat with your VOOL in a private Discord chat.',
      connectKey:'phone.bot_connect_discord',connectText:'Connect Discord',
      shape:/^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/}};
  const botCards={};
  ['telegram','discord'].forEach(platform=>{
    const guide=botGuide[platform];
    const device=(src.devices || []).find(d=>d.device_id==='bot:'+platform && d.status==='active');
    /* A wait that ran out is not a half-done setup: the card offers Connect again. */
    const lapsed=device && device.binding_state!=='bound' && device.pairing_expires_at && device.pairing_expires_at*1000<=Date.now();
    const stage=!device||lapsed?'off':(device.binding_state==='bound'?'on':'waiting');
    const card=el('section','chat-app-card'); card.dataset.app=platform; card.dataset.stage=stage;
    const head=el('div','chat-app-head'); card.appendChild(head);
    head.appendChild(chatAppMark(platform));
    const title=el('div','chat-app-title'); head.appendChild(title);
    title.appendChild(el('h4','',guide.name));
    const pill=el('span','chat-app-pill',stage==='on'?T('vcs.state.connected','Connected'):stage==='waiting'?T('chat.setup_line_open','Finish setup'):T('phone.bot_status_off','Not connected'));
    pill.dataset.stage=stage; title.appendChild(pill);
    const body=el('div','chat-app-body'); card.appendChild(body);
    const say=el('p','note phone-bot-note'); say.setAttribute('role','status');
    const actions=el('div','chat-app-actions');
    botCards[platform]={card,body,say,actions,device};
    if(stage==='off'){
      body.appendChild(el('p','help',lapsed?T('phone.bot_pair_expired','This connection timed out. Paste the key again to get a new link.'):T(guide.aboutKey,guide.aboutText)));
      const steps=el('div','phone-bot-steps'); body.appendChild(steps);
      const start=el('button','btn primary',T(guide.connectKey,guide.connectText)); start.type='button'; start.dataset.botPlatform=platform; actions.appendChild(start);
      start.onclick=()=>{phoneBotOpen=platform;redrawPhoneSettings();};
      if(phoneBotOpen===platform){start.hidden=true;botForm(platform,steps,say,actions);}
    } else if(stage==='on'){
      body.appendChild(chatAppNamed(el('p','help phone-bot-connected',device.owner_label?tfmt('phone.bot_connected_to','Connected to {name}. Only this account can use this bot.', { name: chatAppLabel(device.owner_label) }):T('phone.bot_connected','Connected. Chat with your VOOL there.')),device.owner_label));
      if(device.bot_name) body.appendChild(chatAppNamed(el('p','help chat-app-bot',(platform==='telegram'?'@':'')+chatAppShort(device.bot_name)),device.bot_name));
      body.appendChild(el('p','help',platform==='discord'?T('phone.bot_discord_dm_only','Talk to VOOL in your private messages with the bot. No @ needed. VOOL does not read server channels, so nobody else there can use it.'):T('phone.bot_telegram_dm_only','Talk to VOOL in your private chat with the bot. No @ needed. VOOL does not read group chats, so nobody else can use it.')));
      const open=el('a','btn primary',platform==='telegram'?T('phone.bot_open_telegram','Open in Telegram'):T('phone.bot_open_discord_app','Open Discord'));
      open.href=platform==='telegram'&&device.bot_name?'https://t.me/'+device.bot_name:(platform==='telegram'?'https://t.me/':'https://discord.com/channels/@me');
      open.target='_blank'; open.rel='noopener noreferrer'; actions.appendChild(open);
    }
    body.appendChild(say); card.appendChild(actions);
    if(device && !lapsed){
      const off=el('button','btn',stage==='on'?T('phone.bot_disconnect','Disconnect chat app'):T('dialog.cancel','Cancel')); off.type='button'; off.dataset.botOff=platform; actions.appendChild(off);
      off.onclick=async()=>{off.disabled=true;say.textContent='';try {
        const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation:'bot_disconnect',platform})});if(!r.ok)throw new Error();
        delete phoneBotPairing[platform];state.sources[url]=await getJSON(url);redrawPhoneSettings();
      }catch(_){say.textContent=T('settings.switch.no_answer','Not saved — VOOL did not answer.');off.disabled=false;}};
    }
    botCardsBox.appendChild(card);
  });
  /* Permissions: one panel, a tab per app. The open tab joins the panel, and the panel carries that
     app's mark faintly behind it, so it is always clear whose permissions are being changed. */
  if(!botGuide[phoneBotTab]) phoneBotTab='telegram';
  if(!botCards[phoneBotTab].device && (src.devices || []).some(d=>d.kind==='bot'&&d.status==='active'&&d.binding_state==='bound')){
    const other=phoneBotTab==='telegram'?'discord':'telegram'; if(botCards[other].device && botCards[other].device.binding_state==='bound') phoneBotTab=other;
  }
  const perms=el('section','chat-app-perms'); chatApps.appendChild(perms);
  perms.appendChild(el('h4','chat-app-perms-title',T('phone.bot_permissions','What this bot may do')));
  const tabs=el('div','chat-app-tabs'); tabs.setAttribute('role','tablist'); perms.appendChild(tabs);
  const permsPanel=el('div','chat-app-perms-panel'); permsPanel.setAttribute('role','tabpanel'); permsPanel.dataset.app=phoneBotTab; perms.appendChild(permsPanel);
  const watermark=chatAppMark(phoneBotTab); watermark.className='chat-app-watermark'; watermark.style.background='transparent';
  watermark.querySelector('path').setAttribute('fill',CHAT_APP_MARKS[phoneBotTab].colour); permsPanel.appendChild(watermark);
  ['telegram','discord'].forEach(platform=>{
    const tab=el('button','chat-app-tab'); tab.type='button'; tab.setAttribute('role','tab'); tab.dataset.app=platform;
    tab.setAttribute('aria-selected',String(platform===phoneBotTab));
    const mini=chatAppMark(platform); mini.className='chat-app-mark chat-app-tab-mark'; tab.appendChild(mini);
    tab.appendChild(document.createTextNode(botGuide[platform].name));
    const bound=botCards[platform].device && botCards[platform].device.binding_state==='bound';
    tab.appendChild(el('span','chat-app-tab-dot'+(bound?' on':'')));
    tab.onclick=()=>{if(phoneBotTab!==platform){phoneBotTab=platform;redrawPhoneSettings();}};
    tabs.appendChild(tab);
  });
  const tabDevice=botCards[phoneBotTab].device;
  if(!tabDevice || tabDevice.binding_state!=='bound')
    permsPanel.appendChild(el('p','help chat-app-perms-empty',T('phone.bot_perms_first','Connect this app first, then choose here what it may do.')));
  function botForm(platform,botSteps,botSay,actions){
    botSteps.replaceChildren(); botSay.textContent='';
    const guide=botGuide[platform];
    /* One computer, one step at a time: VOOL says what to do next and picks up the rest itself. */
    botSteps.appendChild(el('h4','phone-bot-step',T('phone.bot_step1','Step 1 of 3: make your bot')));
    const one=el('p','help',T(guide.stepKey,guide.stepText)); botSteps.appendChild(one);
    const open=el('a','btn',T(guide.openKey,guide.openText)); open.href=guide.open; open.target='_blank'; open.rel='noopener noreferrer'; botSteps.appendChild(open);
    botSteps.appendChild(el('h4','phone-bot-step',T('phone.bot_step2','Step 2 of 3: bring the key here')));
    botSteps.appendChild(el('p','help',T('phone.bot_step2_help','Copy the key, then come back here and press Paste from clipboard, or paste it below. Then press Connect chat app.')));
    const keyLabel=el('label','phone-cap',T('phone.bot_token','Bot key (from Telegram or Discord)'));const key=el('input','inp');key.type='password';key.autocomplete='off';
    key.placeholder=T('phone.bot_paste','Paste the key here');keyLabel.appendChild(key);botSteps.appendChild(keyLabel);
    const fromClip=el('button','btn',T('phone.bot_paste_button','Paste from clipboard'));fromClip.type='button';botSteps.appendChild(fromClip);
    /* The clipboard is read only when the owner presses Paste, and kept only when it holds a whole key of this app's
       shape; anything else is left alone and never shown. Pasting fills the box: connecting is the owner's own press
       of Connect (SETTINGS-AUDIT fix 4: a focus handler used to read the clipboard and connect on its own). */
    async function takeClipboard(asked){
      if(busy||!navigator.clipboard||!navigator.clipboard.readText)return;
      try{const value=(await navigator.clipboard.readText()||'').trim();
        if(guide.shape.test(value)){key.value=value;botSay.textContent='';go.focus();}
        else if(asked)botSay.textContent=T('phone.bot_clip_empty','The clipboard does not hold a bot key yet. Copy the whole key, then try again.');
      }catch(_){if(asked)botSay.textContent=T('phone.bot_clip_blocked','The browser did not allow reading the clipboard. Paste the key into the box instead.');}
    }
    fromClip.onclick=()=>takeClipboard(true);
    let link=null;
    if(platform==='discord'){
      const other=el('details','phone-bot-other');other.appendChild(el('summary','',T('phone.bot_other_way','Another way')));
      const dmLabel=el('label','phone-cap',T('phone.bot_dm','Private Discord conversation link'));link=el('input','inp');dmLabel.appendChild(link);other.appendChild(dmLabel);botSteps.appendChild(other);
    }
    const go=el('button','btn primary',T('phone.bot_connect','Connect chat app'));go.type='button';actions.appendChild(go);
    const stop=el('button','btn',T('dialog.cancel','Cancel'));stop.type='button';actions.appendChild(stop);
    stop.onclick=()=>{phoneBotOpen='';redrawPhoneSettings();};
    let busy=false;
    async function connect(){
      if(busy)return; const token=key.value.trim(); if(!token){botSay.textContent=T('phone.bot_need_key','Paste the bot key first.');return;}
      busy=true;go.disabled=true;key.disabled=true;botSay.classList.remove('failed');botSay.textContent=T('phone.bot_checking','Checking the key…');
      try{
        const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation:'bot_connect',platform,token,channel_link:link?link.value:''})});
        const j=await r.json();if(!r.ok||!j.ok)throw phoneFail(j.error);
        key.value='';
        phoneBotPairing[j.platform]={code:j.code,start:j.start_link||'',invite:j.invite_url||'',expires:Date.now()+j.expires_in*1000};
        phoneBotOpen=''; state.sources[url]=await getJSON(url); redrawPhoneSettings(); phoneBotWatch();
      }catch(e){botSay.classList.add('failed');botSay.textContent=phoneFailWords(e);busy=false;go.disabled=false;key.disabled=false;key.focus();}
    }
    go.onclick=connect;
    /* A whole key pasted connects at once: no extra click. */
    key.addEventListener('input',()=>{if(guide.shape.test(key.value.trim()))connect();});
    key.focus();
  }
  const relayForm=el('details','phone-relay'); stack.appendChild(relayForm);
  relayForm.appendChild(el('summary','',T('phone.relay_title','Connect away from home (advanced)')));
  relayForm.appendChild(el('p','help',T('phone.relay_help','Your own server passes encrypted messages between phone and computer. It can see when they connect. Pair at home first.')));
  function relayInput(key, fallback, value, secret) {
    const label=el('label','phone-cap',T(key,fallback)); const input=el('input','inp');
    input.type=secret?'password':'text'; input.autocomplete='off'; input.value=value || ''; label.appendChild(input); relayForm.appendChild(label); return input;
  }
  const relayAddress=relayInput('phone.relay_address','Server address',src.relay_endpoint);
  const relayRoom=relayInput('phone.relay_room','Room code',src.relay_room);
  const relayToken=relayInput('phone.relay_token','Computer key','',true);
  const relayEnable=el('button','btn',T('phone.relay_enable','Connect through my server')); relayEnable.type='button';
  relayEnable.disabled=!(src.devices || []).some(d=>d.status==='active'); relayForm.appendChild(relayEnable);
  relayEnable.onclick=()=>{const token=relayToken.value; relayToken.value=''; relayEnable.disabled=true;
    save({operation:'relay',endpoint:relayAddress.value,room:relayRoom.value,token}).catch(e=>{note.textContent=phoneFailWords(e);relayEnable.disabled=false;});};
  if (src.mode==='relay') relayForm.appendChild(el('p','help',T('phone.relay_phone','Phone connection address')+': '+src.relay_endpoint+'/rooms/'+src.relay_room));
  frozen.onclick = () => {
    if (!src.frozen) {frozen.disabled = true; save({operation:'freeze'}).catch(e => {note.textContent=phoneFailWords(e); frozen.disabled=false;}); return;}
    const form = el('div', 'phone-unfreeze'); const account = accountSelect(); const credential = el('input', 'inp');
    credential.type='password'; credential.autocomplete='off'; credential.placeholder=T('phone.credential', 'Wallet PIN or password');
    const button = el('button','btn',T('phone.unfreeze','Unfreeze payments')); button.type='button'; form.append(account, credential, button); stack.appendChild(form);
    button.onclick = () => {const secret=credential.value; credential.value=''; button.disabled=true; save({operation:'unfreeze',wallet_id:account.value,credential:secret}).catch(e=>{note.textContent=phoneFailWords(e);button.disabled=false;});};
  };
  const names = {chat:'Chat', history:'Read chat history', manage_chats:'Rename, archive and delete chats', attachments:'Send attachments', tool_approval:'Approve actions', alerts:'Alerts',
    wallet_view:'Wallet balances and receipts', payment_propose:'Propose payments', payment_approve:'Approve payments', camera:'Camera', photos:'Photos', location:'Location', microphone:'Microphone', media:'See protected media (VOOL Vault)',
    computer_tools:'Use tools on my computer', paid_services:'Look things up online'};
  const noticeNames={task_completed:'Task finished',task_failed:'Task failed',task_pending_approval:'VOOL needs an approval',
    task_cancelled:'Task stopped',payment_pending:'Payment waiting for approval',payment_done:'Payment done',payment_refused:'Payment refused or failed',
    desktop_inbox:'New item in your computer’s inbox',calendar_alert:'Calendar alert',calendar_catch_up:'Missed calendar alerts',reminder:'Reminder',model_offer:'Model price offer',model_market:'New model available',market_watch:'Market watch'};
  function botNotices(row,device) {
    const choices=JSON.parse(JSON.stringify(device.notification_preferences));
    const section=el('fieldset','phone-bot-notifications');section.appendChild(el('legend','',T('phone.right.alerts','Alerts')));row.appendChild(section);
    const preset=el('select','inp');preset.setAttribute('aria-label',T('phone.right.alerts','Alerts'));
    ['everything','important','off','custom'].forEach(value=>{const option=el('option','',T('phone.event.preset_'+value,{everything:'Everything',important:'Important only',off:'Off',custom:'Custom'}[value]));option.value=value;preset.appendChild(option);});
    preset.value=choices.preset;section.appendChild(preset);
    const boxes={};Object.entries(choices.types).forEach(([kind,value])=>{
      const line=el('label','phone-right');const box=el('input');box.type='checkbox';box.checked=value.enabled;box.dataset.notificationType=kind;boxes[kind]=box;
      line.append(box,document.createTextNode(' '+T('phone.event.'+kind,noticeNames[kind]||kind)));section.appendChild(line);box.onchange=()=>{preset.value='custom';};
    });
    preset.onchange=()=>{const configured=src.notification_presets[preset.value];if(configured)Object.entries(boxes).forEach(([kind,box])=>{box.checked=configured.types[kind].enabled;});};
    function quietSwitch(key,label) {const line=el('label','phone-right');const box=el('input');box.type='checkbox';box.checked=choices.quiet[key];line.append(box,document.createTextNode(' '+T('phone.event.'+label[0],label[1])));section.appendChild(line);return box;}
    const quiet=quietSwitch('enabled',['quiet','Quiet hours']);
    function quietTime(key,label) {const line=el('label','phone-expiry',T('phone.event.quiet_'+key,label));const input=el('input','inp');input.type='time';input.value=choices.quiet[key];line.appendChild(input);section.appendChild(line);return input;}
    const start=quietTime('start','Quiet hours start'),end=quietTime('end','Quiet hours end');
    const approvals=quietSwitch('approvals_through',['approvals_through','Allow approvals through']);
    const payments=quietSwitch('payments_through',['payments_through','Allow payments through']);
    /* Saved together with the permissions by the one Save at the foot of the app's tab. */
    return ()=>{
      const preferences={quiet:{enabled:quiet.checked,start:start.value,end:end.value,offset_minutes:-new Date().getTimezoneOffset(),approvals_through:approvals.checked,payments_through:payments.checked}};
      if(preset.value==='custom')preferences.types=Object.fromEntries(Object.entries(boxes).map(([kind,box])=>[kind,{enabled:box.checked}]));else preferences.preset=preset.value;
      return preferences;
    };
  }
  /* Quick setup: models, files, payments, then Done. Saved through the same device_rules door as Advanced. */
  function phoneQuickSetup(device) {
    const rules=device.rules || {}, until=device.right_expiry || {};
    const on=name=>!!rules[name] && !(until[name] && until[name]*1000<=Date.now());
    /* A phone that is set up shows one plain line and Change; the choices and Done open only for a new phone or on Change. */
    const scopeNow=device.file_scope || {}, preparedNow=phonePrepared[device.device_id];
    const settled=!preparedNow || (!preparedNow.checking && !preparedNow.failed && !(preparedNow.folders || []).some(f=>f.state!=='ready'));
    /* A phone whose permissions were ever saved is set up, even with chat switched off under Advanced. */
    const setUp=on('chat') || (device.permission_revision || 0)>0;
    if(setUp && setupFor!==device.device_id && !phoneEditing[device.device_id] && settled) {
      const done=el('div','phone-quick phone-quick-set');
      const files=!on('computer_tools')?T('phone.setup.files_none','None'):(scopeNow.mode==='folders'?T('phone.setup.files_folders','Only the folders I choose'):scopeNow.mode==='files'?T('phone.setup.files_all','All my files'):T('phone.setup.files_everything','All my files, plus apps, commands and accounts'));
      done.appendChild(el('p','phone-quick-lead',T('phone.setup.is_ready','Ready to use.')));
      done.appendChild(el('p','help',[T('phone.setup.models','Online lookups')+': '+(on('paid_services')?T('phone.setup.models_cloud','Look things up online'):T('phone.setup.models_local','Off')),
        T('phone.setup.files','Files')+': '+files,
        ...(moneyShown(device)?[T('phone.setup.payments','Payments')+': '+(on('payment_propose')?T('phone.setup.payments_on','On, with limits'):T('phone.setup.payments_off','Off'))]:[])].join(' · ')));
      const change=el('button','btn',T('phone.setup.change','Change'));change.type='button';
      change.onclick=()=>{phoneEditing[device.device_id]=true;delete phonePrepared[device.device_id];redrawPhoneSettings();};
      const changeRow=el('div','phone-actions');changeRow.appendChild(change);done.appendChild(changeRow);
      return done;
    }
    const box=el('div','phone-quick');
    if(setupFor===device.device_id) box.appendChild(el('p','phone-quick-lead',T('phone.setup.connected','Your phone is connected. Choose what it may do, then press Done.')));
    let groupCount=0;
    function group(title,choices,current) {
      const set=el('fieldset','phone-quick-group'); set.appendChild(el('legend','',title)); box.appendChild(set);
      const name='phone-quick-'+device.device_id+'-'+(groupCount++); const radios={};
      choices.forEach(([value,label])=>{const line=el('label','phone-right');const radio=el('input');radio.type='radio';radio.name=name;radio.value=value;radio.checked=value===current;radios[value]=radio;line.append(radio,document.createTextNode(' '+label));set.appendChild(line);});
      return {set,radios,value:()=>Object.keys(radios).find(k=>radios[k].checked)};
    }
    function field(set,label,input,wide) {const line=el('label',wide?'phone-expiry':'phone-cap',label);line.appendChild(input);set.appendChild(line);return line;}
    const models=group(T('phone.setup.models','Online lookups'),[['local',T('phone.setup.models_local','Off')],['cloud',T('phone.setup.models_cloud','Look things up online')]],on('paid_services')?'cloud':'local');
    models.set.appendChild(el('p','help',T('phone.setup.models_help','Lookups use free web sources only. Your paid models and keys are only used from the computer itself.')));
    const scope=device.file_scope || {};
    /* Files and the rest of the computer are separate choices: "All my files" opens file tools only, as chosen
       folders do; apps, commands and accounts are the last choice of their own (SETTINGS-AUDIT 2026-12-04). */
    const files=group(T('phone.setup.files','Files'),[['none',T('phone.setup.files_none','None')],['folders',T('phone.setup.files_folders','Only the folders I choose')],['files',T('phone.setup.files_all','All my files')],['all',T('phone.setup.files_everything','All my files, plus apps, commands and accounts')]],
      !on('computer_tools')?'none':(scope.mode==='folders'?'folders':scope.mode==='files'?'files':'all'));
    const folders=el('textarea','inp');folders.rows=3;folders.value=(scope.folders || []).join('\n');folders.placeholder='~/Documents';
    folders.setAttribute('aria-label',T('phone.setup.folders','Folders, one per line'));
    const folderLine=field(files.set,T('phone.setup.folders','Folders, one per line'),folders,true);
    const quickAdd=el('div','phone-actions');['~/Documents','~/Desktop','~/Downloads'].forEach(path=>{const add=el('button','btn',path);add.type='button';add.onclick=()=>{const list=folders.value.split('\n').map(v=>v.trim()).filter(Boolean);if(!list.includes(path))list.push(path);folders.value=list.join('\n');};quickAdd.appendChild(add);});
    files.set.appendChild(quickAdd);
    files.set.appendChild(el('p','help',T('phone.setup.files_help','The phone can open and change files in the folders you choose, or in all of yours. Apps, commands and your accounts on this computer only with the last choice.')));
    const pays=!moneyShown(device)?{set:el('fieldset'),radios:{},value:()=>on('payment_propose')?'on':'off'}:group(T('phone.setup.payments','Payments'),[['off',T('phone.setup.payments_off','Off')],['on',T('phone.setup.payments_on','On, with limits')]],on('payment_propose')?'on':'off');
    const payBox=el('div','phone-quick-pay');pays.set.appendChild(payBox);
    const payAccount=accountSelect((device.payment_cap || {}).wallet_id);payBox.appendChild(payAccount);
    const cap=device.payment_cap_display || {};
    function amountInput(label,value){const input=el('input','inp');input.inputMode='decimal';input.value=value || '';field(payBox,label,input);return input;}
    const per=amountInput(T('phone.per_payment','Per-payment maximum'),cap.per_payment), daily=amountInput(T('phone.per_day','Daily maximum'),cap.daily);
    const pin=el('input','inp');pin.type='password';pin.autocomplete='off';pin.placeholder=T('phone.credential','Wallet PIN or password');payBox.appendChild(pin);
    payBox.appendChild(el('p','help',T('phone.setup.payments_help','Payments start in the phone’s Wallet tab and are approved on this computer. Your wallet PIN confirms the limits.')));
    function sync(){folderLine.hidden=quickAdd.hidden=files.value()!=='folders';payBox.hidden=pays.value()!=='on';}
    [models,files,pays].forEach(g=>Object.values(g.radios).forEach(r=>r.addEventListener('change',sync)));sync();
    box.appendChild(el('p','help',T('phone.setup.basics','Chat, chat history, attachments and alerts are on from pairing. Change any single permission under Advanced.')));
    const prepared=phonePrepared[device.device_id];
    if(prepared){
      const report=el('div','phone-quick-ready');report.setAttribute('role','status');box.appendChild(report);
      if(prepared.checking)report.appendChild(el('p','help',T('phone.setup.checking','Checking the folders. If your computer asks whether VOOL may use a folder, press Allow, so your phone never has to wait for it.')));
      else if(prepared.failed)report.appendChild(el('p','help',T('phone.setup.check_failed','VOOL could not check the folders. Press Done again to retry.')));
      else {
        const waiting=(prepared.folders || []).filter(f=>f.state!=='ready');
        report.appendChild(el('p','help',waiting.length?T('phone.setup.not_ready','These folders are not open to VOOL yet. On a Mac, allow VOOL in System Settings, under Privacy & Security, Files and Folders, then press Done again:'):T('phone.setup.ready','Saved. Your phone is ready.')));
        waiting.forEach(f=>report.appendChild(el('p','help',f.folder)));
      }
    }
    const done=el('button','btn primary',T('phone.setup.done','Done'));done.type='button';box.appendChild(done);
    const say=el('div','state idle');say.setAttribute('role','status');box.appendChild(say);
    done.onclick=()=>{
      say.textContent='';
      const payOn=pays.value()==='on', cloud=models.value()==='cloud', fileChoice=files.value();
      /* Done sends only the rights its three choices changed; every other right stays as the owner left it
         (a file-only change once switched chat history and alerts back on). The four basics are granted here
         only on a phone whose permissions were never saved: pairing gives them, an older pairing did not. */
      const chosen={paid_services:cloud,computer_tools:fileChoice!=='none',payment_propose:payOn,wallet_view:payOn || on('wallet_view')};
      if(!(device.permission_revision || 0))['chat','history','attachments','alerts'].forEach(name=>{chosen[name]=true;});
      const rules=Object.fromEntries(Object.entries(chosen).filter(([name,value])=>value!==on(name)));
      const body={operation:'device_rules',device_id:device.device_id,expected_permission_revision:device.permission_revision || 0,rules};
      if(fileChoice==='all')body.file_scope={mode:'all'};
      if(fileChoice==='files')body.file_scope={mode:'files'};
      if(fileChoice==='folders'){const list=folders.value.split('\n').map(v=>v.trim()).filter(Boolean);if(!list.length){say.textContent=T('phone.setup.need_folder','Add at least one folder.');return;}body.file_scope={mode:'folders',folders:list};}
      if(payOn && (!on('payment_propose') || per.value!==(cap.per_payment || '') || daily.value!==(cap.daily || '') || payAccount.value!==((device.payment_cap || {}).wallet_id || '') || pin.value)){
        const selected=accounts.find(a=>a.wallet_id===payAccount.value);if(!selected){say.textContent=T('phone.setup_wallet','Set up a wallet on your computer first.');return;}
        body.credential=pin.value;body.payment_cap_human={wallet_id:payAccount.value,network:selected.network,per_payment:per.value,daily:daily.value};
      }
      pin.value='';done.disabled=true;
      save(body).then(async()=>{
        setupFor='';delete phoneEditing[device.device_id];
        if(fileChoice==='none')return;
        phonePrepared[device.device_id]={checking:true};redrawPhoneSettings();
        try{const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation:'prepare_folders',device_id:device.device_id})});const j=await r.json();
          phonePrepared[device.device_id]=r.ok&&j.ok?{folders:j.folders}:{failed:true};}catch(_){phonePrepared[device.device_id]={failed:true};}
        redrawPhoneSettings();
      }).catch(e=>{say.textContent=phoneFailWords(e);done.disabled=false;});
    };
    return box;
  }
  (src.devices || []).forEach(device => {
    const isBot=device.kind==='bot';
    /* A chat app lives in its own card above; its permissions sit under its tab below. */
    const appCard=isBot?botCards[device.platform]:null;
    if (isBot && (!appCard || appCard.device!==device)) return;
    const row=isBot?el('div','chat-app-rights'):el('section','phone-device');
    row.dataset.device=device.device_id;
    if (!isBot) {
      row.appendChild(el('h3','',device.name || T('phone.device','Phone')));
      row.appendChild(el('p','help', T('phone.paired','Paired') + ': ' + (device.paired_at ? new Date(device.paired_at).toLocaleString() : '') + ' · ' + T('phone.last_seen','Last seen') + ': ' + (device.last_seen_at ? new Date(device.last_seen_at).toLocaleString() : '')));
      if(device.app_update_available) row.appendChild(el('p','help', T('phone.newer_app','A newer VOOL app is available for this phone.')));
      if (device.status !== 'active') {row.appendChild(el('p','help',T('phone.unpaired','Unpaired'))); stack.appendChild(row); return;}
    }
    /* A phone opens on the three plain choices; every single right stays under Advanced. */
    const holder=isBot?row:el('details','phone-advanced');
    if(!isBot){row.appendChild(phoneQuickSetup(device));holder.appendChild(el('summary','',T('phone.setup.advanced','Advanced')));row.appendChild(holder);}
    const rightsGrid=el('div','phone-rights'); holder.appendChild(rightsGrid);
    if (isBot && device.binding_state==='waiting') {
      const kept=phoneBotPairing[device.platform];
      const pairing=kept && kept.expires>Date.now()?kept:{code:'',start:device.platform==='telegram'&&device.bot_name?'https://t.me/'+device.bot_name:'',invite:device.invite_url||'',expires:(device.pairing_expires_at||0)*1000};
      if (pairing.expires<=Date.now()) return;
      const box=el('div','phone-bot-pairing'); appCard.body.insertBefore(box, appCard.say);
      box.appendChild(el('h4','phone-bot-step',T('phone.bot_step3','Step 3 of 3: say hello')));
      if (device.pairing_candidate!==null && device.pairing_candidate!==undefined) {
        /* Someone pressed Start without the code (the plain bot link): the owner says whether it was them. */
        box.appendChild(chatAppNamed(el('p','help',tfmt('phone.bot_candidate','{name} pressed Start in Telegram. Is this you?', { name: device.pairing_candidate?chatAppLabel(device.pairing_candidate):T('phone.bot_someone','Someone') })),device.pairing_candidate));
        const answer=(operation)=>async()=>{yes.disabled=true;no.disabled=true;try{
          const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation,platform:device.platform})});const j=await r.json();if(!r.ok||!j.ok)throw phoneFail(j.error);
          state.sources[url]=await getJSON(url);redrawPhoneSettings();
        }catch(e){appCard.say.textContent=phoneFailWords(e);yes.disabled=false;no.disabled=false;}};
        const yes=el('button','btn',T('phone.bot_allow','Yes, that’s me'));yes.type='button';yes.onclick=answer('bot_allow');
        const no=el('button','btn',T('phone.bot_not_me','Not me'));no.type='button';no.onclick=answer('bot_not_me');
        const line=el('div','inline');line.append(yes,no);box.appendChild(line);
        phoneBotWatch();
      } else if (!pairing || pairing.expires<=Date.now()) {
        box.appendChild(el('p','help',T('phone.bot_pair_expired','This connection timed out. Paste the key again to get a new link.')));
      } else if (device.platform==='telegram' && pairing.start) {
        box.appendChild(el('p','help',T('phone.bot_pair_telegram','Open your bot in Telegram and press Start. Use the button on this computer, or scan the code with your phone.')));
        const open=el('a','btn primary',T('phone.bot_open_telegram','Open in Telegram')); open.href=pairing.start; open.target='_blank'; open.rel='noopener noreferrer'; box.appendChild(open);
        const qr=phoneQrCanvas(pairing.start,T('phone.bot_qr','QR code that opens your bot in Telegram')); if (qr) box.appendChild(qr);
        if (pairing.code) box.appendChild(el('p','help',tfmt('phone.bot_paircode','Send /pair {code} to your bot in a private chat within five minutes.', { code: pairing.code })));
        phoneBotWatch();
      } else if (device.platform==='discord' && pairing.invite) {
        if (device.discord_in_server && device.bot_user_id) {
          /* The bot is in a server but Discord will not let it write first: one button opens the bot in
             Discord, where Message is one press. The owner's hello finishes the pairing. */
          box.appendChild(el('p','help',T('phone.bot_discord_in_server','VOOL is in your server. Discord wants you to say hi first.')));
          const hi=el('a','btn primary',T('phone.bot_discord_say_hi','Say hi to VOOL')); hi.href='https://discord.com/users/'+device.bot_user_id; hi.target='_blank'; hi.rel='noopener noreferrer'; box.appendChild(hi);
          box.appendChild(el('p','help',T('phone.bot_discord_say_hi_help','Discord opens VOOL. Press Message, send hi, then come back. This page changes to Connected by itself.')));
        } else {
          box.appendChild(el('p','help',T('phone.bot_pair_discord','Add the bot to a Discord server you manage. VOOL then opens your private chat with it.')));
          const open=el('a','btn primary',T('phone.bot_add_discord','Add to Discord')); open.href=pairing.invite; open.target='_blank'; open.rel='noopener noreferrer'; box.appendChild(open);
          box.appendChild(el('p','help',T('phone.bot_discord_server','No server yet? In Discord, press + and create one, then come back.')));
        }
        phoneBotWatch();
      } else {
        box.appendChild(el('p','help',tfmt('phone.bot_paircode','Send /pair {code} to your bot in a private chat within five minutes.', { code: pairing.code })));
        phoneBotWatch();
      }
    }
    if (isBot && (device.binding_state!=='bound' || device.platform!==phoneBotTab)) return;
    const boxes={}, expiryInputs={}; Object.entries(names).forEach(([name,label])=> {
      if (isBot && ['manage_chats','camera','photos','location','microphone','media','tool_approval','payment_approve','computer_tools','paid_services','everyday_tools','mail','cloud_models'].includes(name)) return;
      if (['wallet_view','payment_propose','payment_approve'].includes(name) && !moneyShown(device)) return;
      const line=el('label','phone-right'); const box=el('input'); box.type='checkbox';
      /* An expired right shows as off, so saving anything else never sends it back on. */
      const ruleName=name==='manage_chats'&&!('manage_chats' in (device.rules || {}))?'history':name; const until=(device.right_expiry || {})[ruleName]; box.checked=!!(device.rules || {})[ruleName] && !(until && until*1000<=Date.now());
      box.dataset.right=name; box.disabled=name==='tool_approval' || name==='payment_approve'; boxes[name]=box;
      line.append(box, document.createTextNode(' '+T('phone.right.'+name,label))); rightsGrid.appendChild(line);
      const expiry=el('input','inp');expiry.type='datetime-local';expiry.setAttribute('aria-label',T('phone.right_expiry','Expires')+' · '+T('phone.right.'+name,label));
      const epoch=(device.right_expiry || {})[name];if(epoch)expiry.value=new Date(epoch*1000-new Date(epoch*1000).getTimezoneOffset()*60000).toISOString().slice(0,16);
      expiry.dataset.initial=expiry.value;
      expiry.disabled=box.disabled;expiryInputs[name]=expiry;const expiryLabel=el('label','phone-expiry',T('phone.right_expiry','Expires'));expiryLabel.appendChild(expiry);rightsGrid.appendChild(expiryLabel);
    });
    /* Files for a chat app: off until the owner turns it on and names the folders; never the whole computer. */
    let botFolders=null, botAll=null;
    if(isBot){
      const filesBox=el('div','chat-app-files'); holder.appendChild(filesBox);
      const line=el('label','phone-right'); const box=el('input'); box.type='checkbox'; box.dataset.right='computer_tools';
      const until=(device.right_expiry || {}).computer_tools; box.checked=!!(device.rules || {}).computer_tools && !(until && until*1000<=Date.now());
      boxes.computer_tools=box; line.append(box,document.createTextNode(' '+T('phone.bot_files','Files in chosen folders'))); filesBox.appendChild(line);
      const appName=device.platform==='discord'?'Discord':'Telegram';
      filesBox.appendChild(el('p','help',tfmt('phone.bot_files_help','VOOL can find files in these folders and send them to you in this chat. A file sent here is kept by {app}. Nothing else on this computer is reachable. On for 30 days at a time.', { app: appName })));
      const more=el('div','chat-app-folders'); filesBox.appendChild(more);
      botFolders=el('textarea','inp'); botFolders.rows=3; botFolders.placeholder='~/Downloads';
      const scope=device.file_scope || {}; botFolders.value=(scope.mode==='folders'?(scope.folders || []):[]).join('\n');
      botFolders.setAttribute('aria-label',T('phone.setup.folders','Folders, one per line'));
      /* "All folders": the owner's choice past a plain warning; still files only, never the system's own folders. */
      const allLine=el('label','phone-right'); botAll=el('input'); botAll.type='checkbox'; botAll.className='chat-app-all-folders'; botAll.checked=scope.mode==='all';
      allLine.append(botAll,document.createTextNode(' '+T('phone.bot_files_all','All my folders'))); more.appendChild(allLine);
      const allWarning=el('p','help chat-app-all-warning',T('phone.bot_files_all_warning','All my folders: VOOL can find, read and send any file in your home folder from {app}, and so can anyone who gets into your {app} account. A file sent here is kept by {app}. The system’s own folders and your home Library (keychains, mail, app settings) stay closed, and apps, commands and accounts stay on this computer. What VOOL can open also depends on this computer: on a Mac, folders like Documents and Downloads open only after you allow VOOL in System Settings, under Privacy & Security, Files and Folders; on Linux, only what your user account can read. Choose folders instead unless you need all of them.').split('{app}').join(appName));
      allWarning.setAttribute('role','note'); more.appendChild(allWarning);
      const folderLine=el('label','phone-expiry',T('phone.setup.folders','Folders, one per line')); folderLine.appendChild(botFolders); more.appendChild(folderLine);
      const quick=el('div','phone-actions'); ['~/Downloads','~/Pictures','~/Documents','~/Desktop'].forEach(path=>{const add=el('button','btn',path);add.type='button';add.onclick=()=>{const list=botFolders.value.split('\n').map(v=>v.trim()).filter(Boolean);if(!list.includes(path))list.push(path);botFolders.value=list.join('\n');row.dispatchEvent(new Event('change'));};quick.appendChild(add);});
      more.appendChild(quick);
      const syncAll=()=>{allWarning.hidden=!botAll.checked;folderLine.hidden=quick.hidden=botAll.checked;}; botAll.addEventListener('change',syncAll); syncAll();
      const waiting=(phonePrepared[device.device_id] || {}).folders;
      if(waiting){const blocked=waiting.filter(f=>f.state!=='ready');if(blocked.length){more.appendChild(el('p','help',T('phone.bot_files_not_ready','These folders are not open to VOOL yet. On a Mac, allow VOOL in System Settings, under Privacy & Security, Files and Folders, then press Save permissions again:')));blocked.forEach(f=>more.appendChild(el('p','help',f.folder)));}}
      const syncFiles=()=>{more.hidden=!box.checked;}; box.addEventListener('change',syncFiles); syncFiles();
      /* The owner's own organiser for a chat app: reminders, calendar, notes and contacts. Off until turned on. */
      const everydayBox=el('div','chat-app-everyday'); holder.appendChild(everydayBox);
      const everydayLine=el('label','phone-right'); const everyday=el('input'); everyday.type='checkbox'; everyday.dataset.right='everyday_tools';
      const everydayUntil=(device.right_expiry || {}).everyday_tools; everyday.checked=!!(device.rules || {}).everyday_tools && !(everydayUntil && everydayUntil*1000<=Date.now());
      boxes.everyday_tools=everyday; everydayLine.append(everyday,document.createTextNode(' '+T('phone.bot_everyday','Reminders, calendar, notes and contacts'))); everydayBox.appendChild(everydayLine);
      everydayBox.appendChild(el('p','help',tfmt('phone.bot_everyday_help','VOOL can read and change your reminders, calendar, notes and contacts from {app}. Deleting contacts, apps, commands, email and money stay on your computer. On for 30 days at a time.', { app: appName })));
      /* Mail for a chat app: its own switch, off until turned on (the owner, 2026-11-27). Reading mail here puts the
         mail's text in the chat app; sending always asks on the computer, as every action a bot raises does. */
      const mailLine=el('label','phone-right'); const mail=el('input'); mail.type='checkbox'; mail.dataset.right='mail';
      const mailUntil=(device.right_expiry || {}).mail; mail.checked=!!(device.rules || {}).mail && !(mailUntil && mailUntil*1000<=Date.now());
      boxes.mail=mail; mailLine.append(mail,document.createTextNode(' '+T('phone.bot_mail','Read my mail'))); everydayBox.appendChild(mailLine);
      everydayBox.appendChild(el('p','help chat-app-mail-help',tfmt('phone.bot_mail_help','VOOL can read and search your connected mail from {app}. What it shows you there, like senders, subjects and message text, passes through {app} and is kept by it. Sending or replying always asks on your computer. On for 30 days at a time.', { app: appName })));
      /* Cloud models for a chat app: off until turned on; paid answers are held to the AI spending limits. */
      const cloudLine=el('label','phone-right'); const cloud=el('input'); cloud.type='checkbox'; cloud.dataset.right='cloud_models';
      const cloudUntil=(device.right_expiry || {}).cloud_models; cloud.checked=!!(device.rules || {}).cloud_models && !(cloudUntil && cloudUntil*1000<=Date.now());
      boxes.cloud_models=cloud; cloudLine.append(cloud,document.createTextNode(' '+T('phone.bot_cloud','Answer with my cloud models'))); everydayBox.appendChild(cloudLine);
      everydayBox.appendChild(el('p','help',tfmt('phone.bot_cloud_help','Answers in {app} may use your cloud models, like a chat on this computer. Paid answers count toward your AI spending limits and stop when a limit is reached. On for 30 days at a time.', { app: appName })));
    }
    if(!isBot)holder.appendChild(el('p','help',T('phone.tools_help','Tools: files, apps, commands and your accounts on this computer. Online lookups: free web sources only — your paid models and paid search never run from the phone. Neither can send money; payments stay in the phone’s Wallet tab. What the phone sets up, like watches or saved files, stays after you switch a right off.')));
    holder.appendChild(el('p','help',isBot?T('phone.bot_approve_pc','Bots can never approve payments or actions. Approve on your computer.'):T('phone.setup.approvals','Payments are approved on your computer. Actions your phone asked for can be allowed on the phone.')));
    const noticeChoices=isBot?botNotices(row,device):null;
    /* A chat app's payment limits only matter once it may propose payments, so they show with that box. */
    const payHolder=isBot?el('div','chat-app-pay'):(moneyShown(device)?holder:el('div')); if(isBot && moneyShown(device))holder.appendChild(payHolder);
    const account=accountSelect((device.payment_cap || {}).wallet_id); payHolder.appendChild(account);
    function amount(label,value) {const line=el('label','phone-cap',label); const input=el('input','inp'); input.inputMode='decimal'; input.value=value || ''; line.appendChild(input); payHolder.appendChild(line); return input;}
    const cap=device.payment_cap_display || {};
    const per=amount(T('phone.per_payment','Per-payment maximum'),cap.per_payment);
    const daily=amount(T('phone.per_day','Daily maximum'),cap.daily);
    payHolder.appendChild(el('p','help',T('phone.cap_help','Enter amounts in the account’s own currency. Both limits must be lower than your wallet’s limits.')));
    const credential=el('input','inp'); credential.type='password'; credential.autocomplete='off'; credential.placeholder=T('phone.credential','Wallet PIN or password'); payHolder.appendChild(credential);
    if(isBot && boxes.payment_propose){const syncPay=()=>{payHolder.hidden=!boxes.payment_propose.checked;};boxes.payment_propose.addEventListener('change',syncPay);syncPay();}
    const saveActions=el('div',isBot?'chat-app-save':'phone-actions'); holder.appendChild(saveActions);
    const saveButton=el('button',isBot?'btn primary':'btn',T('phone.save_rights','Save permissions')); saveButton.type='button'; saveActions.appendChild(saveButton);
    /* Said beside the button, and kept across the redraw that follows a save, so the owner sees it landed. */
    const saved=el('span','chat-app-saved'); saved.setAttribute('role','status'); if(isBot)saveActions.appendChild(saved);
    if(isBot && phoneBotSaved[device.platform]){saved.textContent=T('settings.switch.saved','Saved');saved.classList.add('ok');}
    if(isBot)row.addEventListener('change',()=>{delete phoneBotSaved[device.platform];saved.textContent='';saved.className='chat-app-saved';});
    const actions=el('div','phone-actions'); if(!isBot)row.appendChild(actions);
    saveButton.onclick=()=> {
      const rules=Object.fromEntries(Object.entries(boxes).map(([k,v])=>[k,v.checked]));
      const body={operation:'device_rules',device_id:device.device_id,rules,expected_permission_revision:device.permission_revision || 0};
      const changedExpiry={};Object.entries(expiryInputs).forEach(([name,input])=>{if(input.value!==input.dataset.initial)changedExpiry[name]=input.value?new Date(input.value).getTime()/1000:0;});
      if(Object.keys(changedExpiry).length)body.right_expiry=changedExpiry;
      if (isBot && rules.computer_tools && botAll.checked) body.file_scope={mode:'all'};
      else if (isBot && rules.computer_tools) {
        const list=botFolders.value.split('\n').map(v=>v.trim()).filter(Boolean);
        if(!list.length){saved.className='chat-app-saved failed';saved.textContent=T('phone.setup.need_folder','Add at least one folder.');return;}
        body.file_scope={mode:'folders',folders:list};
      }
      if (rules.payment_propose) {
        const selected=accounts.find(a=>a.wallet_id===account.value); if (!selected) {const said=T('phone.setup_wallet','Set up a wallet on your computer first.');if(isBot){saved.className='chat-app-saved failed';saved.textContent=said;}else note.textContent=said;return;}
        body.credential=credential.value; body.payment_cap_human={wallet_id:account.value,network:selected.network,per_payment:per.value,daily:daily.value};
      }
      credential.value=''; saveButton.disabled=true;
      if(!isBot){save(body).catch(e=>{note.textContent=phoneFailWords(e);saveButton.disabled=false;});return;}
      saved.className='chat-app-saved';saved.textContent=T('settings.switch.saving','Saving…');
      (async()=>{
        const post=async(payload)=>{const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const j=await r.json();if(!r.ok||!j.ok)throw phoneFail(j.error);return j;};
        await post(body);
        await post({operation:'bot_notifications',device_id:device.device_id,preferences:noticeChoices()});
        /* The first look into each folder happens now, while the owner is here to answer the Mac's question. */
        if(rules.computer_tools){try{const j=await post({operation:'prepare_folders',device_id:device.device_id});phonePrepared[device.device_id]={folders:j.folders};}catch(_){delete phonePrepared[device.device_id];}}
        else delete phonePrepared[device.device_id];
        phoneBotSaved[device.platform]=true;state.sources[url]=await getJSON(url);redrawPhoneSettings();
      })().catch(e=>{saved.className='chat-app-saved failed';saved.textContent=phoneFailWords(e);saveButton.disabled=false;});
    };
    if (isBot) {permsPanel.appendChild(row); return;}
    const revoke=el('button','btn',T('phone.revoke','Unpair this phone')); revoke.type='button'; actions.appendChild(revoke);
    revoke.onclick=async()=>{revoke.disabled=true;try {const r=await fetch('/api/mobile/devices/revoke',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({device_id:device.device_id})});if(!r.ok)throw new Error();state.sources[url]=await getJSON(url);redrawPhoneSettings();}catch(_){note.textContent=T('settings.switch.no_answer','Not saved — VOOL did not answer.');revoke.disabled=false;}};
    stack.appendChild(row);
    if(setupFor===device.device_id) setTimeout(()=>row.scrollIntoView({block:'start'}),0);
  });
  pair.onclick = async () => {
    pair.disabled = true;
    try {
      const r = await fetch('/api/mobile/pairing/start', {method:'POST', headers:{'Content-Type':'application/json'},body:'{}'});
      const j = await r.json(); if (!r.ok || !j.pairing_page) throw new Error();
      /* The code page opens in this same window (or frame), never a new one: VOOL's own desktop window drops
         windows opened from script without a word, so a new window left the click showing nothing. The page
         has its own way back here, and once the phone is in it comes back to this phone's setup. */
      window.location.href = j.pairing_page;
      return;
    } catch (_) { note.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.'); }
    pair.disabled = !src.running;
  };
}

/* --- The special web addresses switch (Advanced). One boolean at /api/web0/settings, written the same way.
   Same consent-control discipline as the boundary switches: an unreadable answer draws no
   switch (never a guessed state), a failed write re-reads and says so in plain words, and
   the confirmed state comes from the authority's own answer, not the optimistic one. */
const WEB0_SETTINGS_URL = '/api/web0/settings';
function widgetWeb0(stack) {
  const readFailed = () => T('settings.switch.read_failed', 'VOOL could not read this setting. Reopen Settings to try again.');
  const reading = () => {
    const src = state.sources[WEB0_SETTINGS_URL];
    if (!src || src.ok === false) return null;
    return typeof src.enabled === 'boolean' ? { on: src.enabled } : null;
  };
  if (state.sourceErr[WEB0_SETTINGS_URL]) { stack.appendChild(el('div', 'empty', readFailed())); return; }
  if (!state.sources[WEB0_SETTINGS_URL]) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const first = reading();
  if (!first) { stack.appendChild(el('div', 'empty', readFailed())); return; }

  const st = el('div', 'state idle');
  st.setAttribute('role', 'status');
  const line = el('div', 'inline');
  const sw = el('button', 'sw');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', T('settings.row.web0.label', 'Special web addresses'));
  const note = el('div', 'subtle', T('settings.row.web0.note',
    'Off by default. On lets VOOL open special web addresses on their own page and run the background work they need. Off starts none of it.'));
  line.appendChild(sw);
  stack.appendChild(line);
  stack.appendChild(note);
  stack.appendChild(st);
  const paint = (r) => {
    if (!r) { sw.disabled = true; sw.setAttribute('aria-checked', 'false'); return; }
    sw.setAttribute('aria-checked', r.on ? 'true' : 'false');
  };
  paint(first);
  const reread = async () => paint((await readSource(WEB0_SETTINGS_URL)) ? reading() : null);

  sw.addEventListener('click', async () => {
    if (sw.disabled) return;
    const now = reading();
    if (!now) { paint(null); return; }
    const want = !now.on;
    sw.disabled = true;
    st.className = 'state saving'; st.textContent = T('settings.switch.saving', 'Saving…');
    try {
      const r = await fetch(WEB0_SETTINGS_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: want }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) {
        await reread();
        st.className = 'state failed';
        st.textContent = tfmt('settings.switch.not_saved', 'Not saved — {reason}', {
          reason: T('settings.row.web0.retry_note', 'VOOL could not change this right now. Try again in a moment.'),
        });
        return;
      }
      await reread();
      const back = state.sourceErr[WEB0_SETTINGS_URL] ? null : reading();
      if (!back || back.on !== want) {
        st.className = 'state stale';
        st.textContent = T('settings.switch.unconfirmed', 'Sent, but VOOL could not confirm it. Reopen Settings to check.');
        return;
      }
      st.className = 'state saved'; st.textContent = T('settings.switch.saved', 'Saved');
      setTimeout(() => { if (st.className === 'state saved') { st.className = 'state idle'; st.textContent = ''; } }, 2600);
    } catch (e) {
      await reread();
      st.className = 'state failed';
      st.textContent = T('settings.switch.no_answer', 'Not saved — VOOL did not answer.');
    } finally {
      sw.disabled = false;
      paint(reading());
    }
  });
}

function widgetAnswerLanguage(stack) {
  const src = state.sources['/api/profile'];
  const err = state.sourceErr['/api/profile'];
  if (err) { console.warn('settings read failed:', err); stack.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { stack.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }

  const items = (src.items || []).filter(i => i.category === 'language' && i.status !== 'deleted');
  /* resolve()'s precedence is chat > project > context > global. Settings has no chat, so it
     writes the GLOBAL one; a narrower item still wins where it applies, and saying so is the
     difference between a control and a lie. */
  const global_ = items.find(i => i.scope === 'global');
  const narrower = items.filter(i => i.scope !== 'global');
  const known = new Set(LANGUAGES.map(l => l.label.toLowerCase()).concat(LANGUAGES.map(l => l.code)));
  const readable = (v) => known.has(String(v || '').trim().toLowerCase());

  const sel = el('select', 'inp');
  sel.setAttribute('aria-label', T('settings.row.answer_language.label', 'Answer language'));
  const none = el('option', null, T('settings.answer_language.none', 'No preference — VOOL follows your message'));
  none.value = '';
  sel.appendChild(none);
  LANGUAGES.forEach(l => { const o = el('option', null, l.label); o.value = l.label; sel.appendChild(o); });
  if (global_ && readable(global_.value)) sel.value = String(global_.value);

  const st = el('div', 'state idle');
  const row = el('div', 'inline');
  row.appendChild(sel);
  const clear = el('button', 'btn', T('header.search_clear', 'Clear'));
  clear.type = 'button';
  clear.disabled = !global_;
  row.appendChild(clear);
  stack.appendChild(row);
  stack.appendChild(st);
  /* The row is redrawn after a save; the outcome is carried across that redraw so "Saved" is seen. */
  if (widgetCache.answerLanguageNote) { st.className = 'state saved'; st.textContent = widgetCache.answerLanguageNote; widgetCache.answerLanguageNote = ''; setTimeout(() => { st.className = 'state idle'; st.textContent = ''; }, 2600); }
  /* Paused memory refuses every write to the profile, this one included: say so before a choice is made. */
  if (src.paused) {
    sel.disabled = true; clear.disabled = true;
    st.className = 'state stale'; st.textContent = T('settings.answer_language.paused', 'Memory is paused. Resume it in Memory & Personalisation to change this.');
  }

  const fail = (msg) => { st.className = 'state failed'; st.textContent = msg; };
  const refresh = async () => { await readSource('/api/profile'); renderPane(); };

  sel.addEventListener('change', async () => {
    const value = sel.value;
    if (!value) { clear.click(); return; }
    st.className = 'state saving'; st.textContent = 'Saving…';
    try {
      const r = await fetch('/api/profile/remember', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: 'language', value: value, scope: 'global', replace: true }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) { console.warn('answer language change refused:', r.status, (j && (j.error || (j.change && j.change.report))) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
      await readSource('/api/profile');
      const back = (state.sources['/api/profile'].items || []).find(i => i.category === 'language' && i.scope === 'global');
      if (!back || String(back.value) !== value) {
        console.warn('answer language stored differs from the sent value:', back ? back.value : null);
        st.className = 'state stale';
        st.textContent = T('settings.store_mismatch', 'What Settings stored does not match what was saved. Try again.');
        renderPane();
        return;
      }
      widgetCache.answerLanguageNote = 'Saved';
      renderPane();
    } catch (e) { console.warn(e); fail(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
  });

  clear.addEventListener('click', async () => {
    if (!global_) return;
    st.className = 'state saving'; st.textContent = 'Clearing…';
    try {
      const r = await fetch('/api/profile/forget', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_id: global_.item_id, expected_revision: global_.revision }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) { console.warn('answer language clear refused:', r.status, (j && (j.error || (j.change && j.change.report))) || ''); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
      await refresh();
    } catch (e) { console.warn(e); fail(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
  });

  /* What is actually in force, stated rather than implied. */
  if (global_ && !readable(global_.value)) {
    stack.appendChild(el('div', 'fail-note',
      'VOOL has \u201c' + String(global_.value) + '\u201d remembered as your answer language, but it is not one ' +
      'of the languages VOOL can be set to answer in, so it is not used. Pick one above to replace it, or clear it.'));
  }
  if (narrower.length) {
    stack.appendChild(el('div', 'subtle',
      'A more specific choice also exists (' + narrower.map(i => (PROFILE_SCOPE_TEXT[i.scope] || i.scope) + ': ' + i.value).join(', ') +
      ') and wins where it applies. This setting applies everywhere else.'));
  }
  stack.appendChild(el('div', 'subtle',
    T('settings.answer_language.footer', 'Kept with everything else VOOL remembers, under Memory & Personalisation. For each answer, ' +
    'what your message asks for comes first, then this, then the language you wrote in.')));
}

/* Add a password email account (core/email_setup.py, POST /api/email/accounts/add). The server signs in to
   the incoming server and, when one is given, the outgoing server once each, with certificates verified,
   and saves the account only after both accept; Local Only and an existing account are refused before any
   connection. The password field is never prefilled, it is cleared after every attempt, and no answer from
   the server carries it. Removal (POST /api/email/accounts/remove) deletes the stored entries, clears a
   default that named the account, and changes nothing on the mail server. */
const EMAIL_SETUP_FIELDS = {
  address: () => T('emailadd.address', 'Email address'),
  username: () => T('emailadd.username', 'Username (leave empty to use the email address)'),
  password: () => T('emailadd.password', 'Password'),
  imap_host: () => T('emailadd.imap_host', 'Incoming mail server (IMAP)'),
  imap_port: () => T('emailadd.imap_port', 'Incoming server port'),
  imap_security: () => T('emailadd.imap_security', 'Incoming connection security'),
  smtp_host: () => T('emailadd.smtp_host', 'Outgoing mail server (SMTP), optional'),
  smtp_port: () => T('emailadd.smtp_port', 'Outgoing server port'),
  smtp_security: () => T('emailadd.smtp_security', 'Outgoing connection security'),
  replace: () => T('emailadd.replace', 'Replace the saved details for this address'),
};
const EMAIL_SETUP_ERRORS = {
  invalid: () => T('emailadd.err.invalid', 'Some details are missing or not valid. Nothing was saved.'),
  password_charset: () => T('emailadd.err.password_charset', 'This password has characters a mail server sign-in cannot carry. If your email service offers app passwords, create one and use it here. Nothing was saved.'),
  local_only: () => T('emailadd.err.local_only', 'Local Only is on, so VOOL did not contact this mail server. Nothing was saved.'),
  exists: () => T('emailadd.err.exists', 'This email account is already set up. Tick replace to save the new details.'),
  conflict: () => T('emailadd.err.conflict', 'Another mailbox is already saved under this account name, so nothing was changed.'),
  managed_elsewhere: () => T('emailadd.err.managed_elsewhere', "This account was connected through its email service's sign-in, so it is changed there, not here."),
  auth_failed: () => T('emailadd.err.auth_failed', 'The incoming mail server did not accept this username and password. Some email services need an app password, and some do not allow password sign-in for other apps at all. Nothing was saved.'),
  cannot_reach: () => T('emailadd.err.cannot_reach', 'VOOL could not reach the incoming mail server. Check the server name and port. Nothing was saved.'),
  tls_failed: () => T('emailadd.err.tls_failed', "The incoming mail server's secure connection could not be verified, so VOOL did not send the password. Nothing was saved."),
  timeout: () => T('emailadd.err.timeout', 'The incoming mail server did not answer in time. Nothing was saved.'),
  smtp_auth_failed: () => T('emailadd.err.smtp_auth_failed', 'The outgoing mail server did not accept this username and password. Some email services need an app password, and some do not allow password sign-in for other apps at all. Nothing was saved.'),
  smtp_cannot_reach: () => T('emailadd.err.smtp_cannot_reach', 'VOOL could not reach the outgoing mail server. Check the server name and port. Nothing was saved.'),
  smtp_tls_failed: () => T('emailadd.err.smtp_tls_failed', "The outgoing mail server's secure connection could not be verified, so VOOL did not send the password. Nothing was saved."),
  smtp_timeout: () => T('emailadd.err.smtp_timeout', 'The outgoing mail server did not answer in time. Nothing was saved.'),
  store_failed: () => T('emailadd.err.store_failed', 'VOOL could not save the change securely on this machine. Please try again.'),
  not_found: () => T('emailadd.err.not_found', 'There is no such email account.'),
  owner_local_required: () => T('emailadd.err.forbidden', 'Email accounts can only be changed inside the VOOL app on this machine.'),
};
async function emailSetupCall(action, payload) {
  try {
    const r = await fetch('/api/email/accounts/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && !!j && j.ok === true, http: r.status, j: j || {} };
  } catch (e) { return { ok: false, http: 0, j: {} }; }
}
function emailSetupError(res) {
  const kind = String((res && res.j && res.j.error) || '');
  if (kind === 'invalid' && EMAIL_SETUP_FIELDS[res.j.field]) {
    return tfmt('emailadd.err.invalid_field', 'Check “{field}”. Nothing was saved.', { field: EMAIL_SETUP_FIELDS[res.j.field]() });
  }
  if (EMAIL_SETUP_ERRORS[kind]) return EMAIL_SETUP_ERRORS[kind]();
  if (res && res.http === 403) return EMAIL_SETUP_ERRORS.owner_local_required();
  return T('emailadd.err.failed', 'Something went wrong. Nothing was saved.');
}
/* The ports whose usual security is STARTTLS; any other port suggests SSL/TLS. Only a suggestion: a
   choice the person makes in the menu is kept. Mirrors core/email_setup.py default_security. */
const EMAIL_STARTTLS_PORTS = { imap: [143], smtp: [25, 587] };
/* The big mail providers, so a person picks "Gmail" instead of typing server names they have never seen
   (fresh-user test, 2026-10-29: a raw IMAP/SMTP form with example.com placeholders, which a
   non-technical person could not finish). Each fills the servers and says how to get the app password
   that provider requires; the server fields stay reachable under Server settings. Recognised from the
   address as it is typed, unless the person picked a provider themselves. */
const EMAIL_PROVIDERS = [
  { id: 'gmail', name: 'Gmail', domains: /^(gmail|googlemail)\.com$/i,
    imap: ['imap.gmail.com', 993, 'ssl'], smtp: ['smtp.gmail.com', 465, 'ssl'],
    steps: () => T('emailadd.steps.gmail', 'Gmail needs an app password, not your usual password. Turn on 2-Step Verification in your Google Account, then open App passwords, create one named VOOL, and paste it below.'),
    link: 'https://myaccount.google.com/apppasswords' },
  { id: 'icloud', name: 'iCloud Mail', domains: /^(icloud|me|mac)\.com$/i,
    imap: ['imap.mail.me.com', 993, 'ssl'], smtp: ['smtp.mail.me.com', 587, 'starttls'],
    steps: () => T('emailadd.steps.icloud', 'iCloud Mail needs an app-specific password. Sign in to your Apple Account, open Sign-In and Security, choose App-Specific Passwords, create one named VOOL, and paste it below.'),
    link: 'https://account.apple.com' },
  { id: 'yahoo', name: 'Yahoo Mail', domains: /^(yahoo\.[a-z.]+|ymail\.com|rocketmail\.com)$/i,
    imap: ['imap.mail.yahoo.com', 993, 'ssl'], smtp: ['smtp.mail.yahoo.com', 465, 'ssl'],
    steps: () => T('emailadd.steps.yahoo', 'Yahoo Mail needs an app password. Open Account Security in your Yahoo account, choose Generate app password, name it VOOL, and paste it below.'),
    link: 'https://login.yahoo.com/account/security' },
];
/* Outlook, Hotmail and Live mailboxes refuse password and app-password sign-in from other apps:
   Microsoft requires its own sign-in, which VOOL does not have yet ("Outlook and other apps are
   unable to connect to Outlook.com when using Basic authentication"). A preset would only fail at
   the check, so these addresses get a plain note instead. */
const EMAIL_MICROSOFT_DOMAINS = /^(outlook|hotmail|live|msn)\.[a-z.]+$/i;
function emailDomain(address) {
  return String(address || '').trim().split('@')[1] || '';
}
function emailProviderForAddress(address) {
  const domain = emailDomain(address);
  return EMAIL_PROVIDERS.find(p => p.domains.test(domain)) || null;
}
/* The service a person picked, by the name the preset table already carries -- never the internal
   provider id ("graph", "imap") the account authority reports. The preset names are the one mapping;
   Microsoft's sign-in is not a preset (it cannot be added here yet), and anything unknown still gets
   a plain name instead of its id. */
function emailServiceName(provider) {
  const preset = EMAIL_PROVIDERS.find(p => p.id === provider);
  if (preset) return preset.name;
  if (provider === 'graph') return 'Outlook';
  return T('emailadd.service.other', 'Other email');
}
function openEmailAddDialog(onSaved) {
  document.querySelector('dialog.email-add-dialog')?.remove();
  const dlg = document.createElement('dialog'); dlg.className = 'key-setup-dialog email-add-dialog';
  dlg.setAttribute('aria-label', T('emailadd.dialog_title', 'Add an email account'));
  dlg.appendChild(el('h3', null, T('emailadd.dialog_title', 'Add an email account')));
  dlg.appendChild(el('p', 'subtle', T('emailadd.intro', 'VOOL signs in to your mail server once to check these details. They are saved on this machine only after the server accepts them.')));
  const form = document.createElement('form'); form.className = 'stack email-add-form'; form.noValidate = true;
  let into = form;
  const labelled = (name, control) => {
    const wrap = el('label', 'stack');
    wrap.appendChild(el('span', null, EMAIL_SETUP_FIELDS[name]()));
    control.name = name; control.setAttribute('aria-label', EMAIL_SETUP_FIELDS[name]());
    wrap.appendChild(control); into.appendChild(wrap);
    return control;
  };
  const field = (name, type, value, placeholder) => {
    const input = el('input', 'inp'); input.type = type; input.spellcheck = false;
    input.autocomplete = type === 'password' ? 'new-password' : 'off';
    if (value) input.value = value;
    if (placeholder) input.placeholder = placeholder;
    if (type === 'number') { input.min = '1'; input.max = '65535'; }
    return labelled(name, input);
  };
  const securityMenu = (name) => {
    const select = el('select', 'inp');
    [['ssl', T('emailadd.security_ssl', 'Encrypted from the start (SSL/TLS)')],
     ['starttls', T('emailadd.security_starttls', 'Upgraded to encryption after connecting (STARTTLS)')]].forEach(([value, text]) => {
      const option = document.createElement('option'); option.value = value; option.textContent = text; select.appendChild(option);
    });
    return labelled(name, select);
  };
  const address = field('address', 'email', '', 'name@example.com');
  /* Which provider: one tap fills the servers and shows that provider's own app-password steps. */
  const providerRow = el('div', 'inline email-provider'); providerRow.setAttribute('role', 'group');
  providerRow.setAttribute('aria-label', T('emailadd.provider_label', 'Which email do you use?'));
  form.appendChild(el('span', null, T('emailadd.provider_label', 'Which email do you use?')));
  form.appendChild(providerRow);
  const help = el('div', 'subtle email-provider-help'); help.setAttribute('role', 'note');
  form.appendChild(help);
  const username = field('username', 'text');
  const password = field('password', 'password');
  const servers = document.createElement('details'); servers.className = 'email-servers';
  const serversSummary = document.createElement('summary'); serversSummary.textContent = T('emailadd.servers', 'Server settings');
  servers.appendChild(serversSummary);
  const serversNote = el('p', 'subtle email-servers-note'); servers.appendChild(serversNote);
  form.appendChild(servers);
  into = servers;
  const imapHost = field('imap_host', 'text', '', 'imap.example.com');
  const imapPort = field('imap_port', 'number', '993');
  const imapSecurity = securityMenu('imap_security');
  const smtpHost = field('smtp_host', 'text', '', 'smtp.example.com');
  const smtpPort = field('smtp_port', 'number', '465');
  const smtpSecurity = securityMenu('smtp_security');
  const followPort = (kind, port, menu) => {
    const suggest = () => { if (!menu.dataset.chosen) menu.value = EMAIL_STARTTLS_PORTS[kind].includes(Number(port.value)) ? 'starttls' : 'ssl'; };
    menu.addEventListener('change', () => { menu.dataset.chosen = '1'; });
    port.addEventListener('input', suggest); suggest();
  };
  followPort('imap', imapPort, imapSecurity);
  followPort('smtp', smtpPort, smtpSecurity);
  servers.appendChild(el('p', 'subtle', T('emailadd.smtp_note', 'Without an outgoing server, VOOL can read this mailbox but not send from it.')));
  into = form;
  let provider = null, pickedByHand = false;
  const providerButtons = new Map();
  const fill = (host, port, menu, [h, n, sec]) => { host.value = h; port.value = String(n); menu.value = sec; menu.dataset.chosen = ''; };
  const choose = (next) => {
    if (!next && provider) {
      /* Leaving a provider: its servers are not this mailbox's servers. */
      imapHost.value = ''; smtpHost.value = ''; imapPort.value = '993'; smtpPort.value = '465';
      imapSecurity.value = 'ssl'; smtpSecurity.value = 'ssl';
    }
    provider = next;
    providerButtons.forEach((button, id) => button.setAttribute('aria-pressed', String(id === (next ? next.id : 'other'))));
    help.replaceChildren();
    if (next) {
      fill(imapHost, imapPort, imapSecurity, next.imap);
      fill(smtpHost, smtpPort, smtpSecurity, next.smtp);
      help.appendChild(el('p', null, next.steps()));
      const link = el('a', null, T('emailadd.steps_link', 'Open the app password page'));
      link.href = next.link; link.target = '_blank'; link.rel = 'noopener noreferrer';
      help.appendChild(link);
      serversNote.textContent = tfmt('emailadd.servers_filled', 'Filled in for {provider}. Change them only if your email service tells you to.', { provider: next.name });
      servers.open = false;
    } else if (EMAIL_MICROSOFT_DOMAINS.test(emailDomain(address.value))) {
      help.appendChild(el('p', null, T('emailadd.microsoft_not_yet', "Outlook, Hotmail and Live addresses can't be added here yet. Microsoft only lets other apps in through its own sign-in, which VOOL does not have yet.")));
      serversNote.textContent = T('emailadd.other_help', "Your email service's help pages list these settings: search for its name with “IMAP settings”.");
      servers.open = true;
    } else {
      help.appendChild(el('p', null, T('emailadd.app_password_hint', "Some email services need an app password, and some do not allow password sign-in for other apps at all. Your email service's security settings say which.")));
      serversNote.textContent = T('emailadd.other_help', "Your email service's help pages list these settings: search for its name with “IMAP settings”.");
      servers.open = true;
    }
  };
  [...EMAIL_PROVIDERS, null].forEach((p) => {
    const button = el('button', 'btn chip', p ? p.name : T('emailadd.provider_other', 'Other'));
    button.type = 'button'; button.dataset.provider = p ? p.id : 'other';
    button.addEventListener('click', () => { pickedByHand = true; choose(p); });
    providerButtons.set(p ? p.id : 'other', button); providerRow.appendChild(button);
  });
  address.addEventListener('input', () => {
    if (pickedByHand) return;
    const found = emailProviderForAddress(address.value);
    /* Other's note depends on the address too: a Microsoft address cannot be added yet. */
    if (found !== provider || !found) choose(found);
  });
  choose(null);
  const replaceWrap = el('label', 'inline');
  const replace = el('input'); replace.type = 'checkbox'; replace.name = 'replace';
  replaceWrap.appendChild(replace); replaceWrap.appendChild(el('span', null, EMAIL_SETUP_FIELDS.replace()));
  form.appendChild(replaceWrap);
  const note = el('p', 'subtle email-add-state'); note.setAttribute('role', 'status');
  const save = el('button', 'btn primary email-add-save', T('emailadd.save', 'Check and save')); save.type = 'submit';
  const close = el('button', 'btn', T('keyguide.setup_close', 'Close')); close.type = 'button';
  const actions = el('div', 'inline'); actions.appendChild(save); actions.appendChild(close);
  form.appendChild(note); form.appendChild(actions);
  let busy = false;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy) return;
    busy = true; save.disabled = true; close.disabled = true;
    note.textContent = T('emailadd.checking', 'Signing in to the mail server once…');
    const payload = { address: address.value.trim(), password: password.value, imap_host: imapHost.value.trim(),
                      imap_port: Number(imapPort.value) || 993, imap_security: imapSecurity.value, replace: replace.checked };
    password.value = '';
    if (username.value.trim()) payload.username = username.value.trim();
    if (smtpHost.value.trim()) {
      payload.smtp_host = smtpHost.value.trim(); payload.smtp_port = Number(smtpPort.value) || 465; payload.smtp_security = smtpSecurity.value;
    }
    const res = await emailSetupCall('add', payload);
    payload.password = '';
    busy = false; save.disabled = false; close.disabled = false;
    if (res.ok) {
      const done = tfmt('emailadd.saved', 'Saved. VOOL can now use {address}.', { address: res.j.address || payload.address });
      dlg.close();
      if (onSaved) await onSaved(done);
      return;
    }
    note.textContent = emailSetupError(res);
    password.focus();
  });
  close.addEventListener('click', () => { if (!busy) dlg.close(); });
  /* Escape would close the dialog in the middle of a check and lose its answer: wait for it. */
  dlg.addEventListener('cancel', (ev) => { if (busy) ev.preventDefault(); });
  dlg.appendChild(form);
  dlg.addEventListener('close', () => { password.value = ''; dlg.remove(); });
  document.body.appendChild(dlg);
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  address.focus();
}
/* --- Email accounts: every configured mailbox as the account authority sees it (core/email_accounts.py,
   GET /api/email/accounts): its identity, what it can do, its state, and which one is the default. The
   default is ONE Operator Profile item (default_account.email, an opaque credential NAME), written through
   the same POST /api/profile/remember the profile widget uses and cleared through POST /api/profile/forget;
   the listing is re-read after every action, so the page shows only what the authority reports. */
/* Every state in words a person can read, keyed (email.state.*); the word "grant" never appears --
   needs_reconnect says plainly that the sign-in is no longer stored. */
const EMAIL_STATE_TEXT = {
  configured: () => T('email.state.configured', 'ready'),
  needs_reconnect: () => T('email.state.needs_reconnect', 'needs reconnect: its sign-in is no longer stored'),
  send_only: () => T('email.state.send_only', 'send only: it has no way to read'),
  read_only: () => T('email.state.read_only', 'read only: it has no way to send'),
  mismatch: () => T('email.state.mismatch', 'not one mailbox: its sending and its reading name different mailboxes'),
  unreadable: () => T('email.state.unreadable', 'could not be read as an account')
};
/* A state this page does not know still gets ONE plain sentence -- never the raw state id. */
function emailStateText(state) {
  return EMAIL_STATE_TEXT[state] ? EMAIL_STATE_TEXT[state]() : T('email.state.unknown', 'This account is in a state VOOL does not recognise.');
}
/* Why an account is the one in use, in words, keyed (emailadd.source.*); the internal source
   ids never reach the page -- same shape as EMAIL_STATE_TEXT above. */
const EMAIL_SOURCE_TEXT = {
  global: () => T('emailadd.source.global', 'your default'),
  chat: () => T('emailadd.source.chat', 'chosen for this chat'),
  only_account: () => T('emailadd.source.only_account', 'the only account'),
  legacy_default: () => T('emailadd.source.legacy_default', 'used because it is named “default”')
};
/* A source this page does not know still gets words -- never the raw source id. */
function emailSourceText(source) {
  return EMAIL_SOURCE_TEXT[source] ? EMAIL_SOURCE_TEXT[source]() : T('emailadd.source.other', 'chosen another way');
}
/* How a person knows a mailbox: its address, with the name they gave it when they gave one. An id generated
   from the address plus a hash is never shown. */
function emailAccountName(id, accounts) {
  const a = (accounts || []).find(x => x.account === id);
  if (!a || !a.address) return id;
  return /-[0-9a-f]{10}$/.test(a.account) || a.account === a.address ? a.address : a.account + ' · ' + a.address;
}
  /* Email > Email signature: the signature the email tools add (core/user_preferences.email_signature reads the Operator Profile).
   It is set here through the same profile door as any remembered item (POST /api/profile/remember, replace);
   an empty box forgets it. It lives with Email, its one home (SETTINGS-AUDIT 2026-12-04): under Memory, pausing
   memory switched it off, though it is the owner's own setting, not something VOOL learned. */
function emailSignatureField(items, draw) {
  const wrap = el('div', 'stack profile-signature');
  const sigItem = items.find(it => it.category === 'email_signature' && (it.scope || 'global') === 'global');
  const box = document.createElement('textarea'); box.className = 'inp'; box.id = 'profileSignatureInput'; box.rows = 3;
  box.maxLength = 400; box.setAttribute('aria-label', T('settings.profile.signature_label', 'Email signature'));
  box.value = sigItem ? String(sigItem.value_text || sigItem.value || '') : '';
  const line = el('div', 'inline');
  const save = el('button', 'btn', T('notif.save', 'Save')); save.type = 'button'; save.id = 'profileSignatureSave';
  const st = el('span', 'state idle'); st.setAttribute('role', 'status');
  save.addEventListener('click', async () => {
    const value = box.value.trim();
    save.disabled = true; st.className = 'state saving'; st.textContent = T('settings.switch.saving', 'Saving…');
    let res;
    try {
      const body = value
        ? { url: '/api/profile/remember', payload: { category: 'email_signature', value, scope: 'global', replace: true } }
        : (sigItem ? { url: '/api/profile/forget', payload: { item_id: sigItem.item_id, expected_revision: sigItem.revision } } : null);
      if (body) {
        const r = await fetch(body.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body.payload) });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j || j.ok === false) { console.warn('signature save refused:', r.status, j); throw new Error('refused'); }
      }
      widgetCache.profileSigNote = T('settings.profile.saved', 'Saved.');
      await draw();
    } catch (e) { save.disabled = false; st.className = 'state failed'; st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
  });
  if (widgetCache.profileSigNote) { st.className = 'state saved'; st.textContent = widgetCache.profileSigNote; widgetCache.profileSigNote = ''; }
  line.appendChild(save); line.appendChild(st);
  wrap.appendChild(box); wrap.appendChild(line);
  return wrap;
}

function widgetEmailSignature(stack) {
  const host = el('div', 'stack'); stack.appendChild(host);
  const draw = async () => {
    let p;
    try { p = await getJSON('/api/profile'); } catch (e) { host.replaceChildren(el('div', 'empty', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
    state.sources['/api/profile'] = p; delete state.sourceErr['/api/profile'];
    host.replaceChildren(emailSignatureField((p.items || []).filter(it => it.status !== 'deleted'), draw));
  };
  draw();
}
function widgetEmailAccounts(stack) {
  const src = state.sources['/api/email/accounts'];
  const err = state.sourceErr['/api/email/accounts'];
  const body = el('div', 'stack'); body.id = 'emailAccounts';
  const status = el('div', 'state idle'); status.id = 'emailAccountsStatus'; status.setAttribute('role', 'status');
  /* The list is redrawn after every change, so a message is written to the status line that is live then. */
  const sayNow = (msg, bad) => { const s = document.getElementById('emailAccountsStatus'); if (s) { s.className = 'state ' + (bad ? 'failed' : 'saved'); s.textContent = msg; } };
  const addRow = el('div', 'inline email-add-entry');
  const addBtn = el('button', 'btn email-add-open', T('emailadd.open', 'Add email account')); addBtn.type = 'button';
  addBtn.addEventListener('click', () => openEmailAddDialog(async (msg) => {
    await readSource('/api/email/accounts'); renderPane(); sayNow(msg);
    document.querySelector('button.email-add-open')?.focus();
  }));
  addRow.appendChild(addBtn);
  stack.appendChild(body);
  stack.appendChild(addRow);
  stack.appendChild(status);
  if (err) { console.warn('settings read failed:', err); body.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { body.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const say = (msg, bad) => { status.className = 'state ' + (bad ? 'failed' : 'saved'); status.textContent = msg; };
  const refresh = async () => { await readSource('/api/email/accounts'); renderPane(); };
  const post = async (action, payload) => {
    let r, j;
    try {
      r = await fetch('/api/profile/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      j = await r.json().catch(() => null);
    } catch (e) { return { ok: false, data: { error: 'VOOL did not answer' } }; }
    return { ok: r.ok && !!(j && j.ok !== false), data: j || {} };
  };
  const why = (res, fallback) => (res.data && res.data.change && res.data.change.report) || (res.data && (res.data.error || res.data.detail)) || fallback;
  const accounts = src.accounts || [];
  const def = src.default || {};
  const sel = src.selection || {};
  if (!accounts.length) {
    /* No account: say so once, plainly, and nothing else -- no "Reading uses / Sending uses" lines that
       would name a mailbox that does not exist. The Add email account button above is the way in. */
    body.appendChild(el('div', 'empty', T('emailadd.empty', 'No email account is set up yet. Use Add email account to connect one.')));
    return;
  }
  /* A mailbox is named by its address wherever the page names it: an account added from Settings has a
     generated id (the address plus a hash) that means nothing to a person. */
  const accountName = id => emailAccountName(id, accounts);
  accounts.forEach(a => {
    const rowEl = el('div', 'inline email-account'); rowEl.dataset.emailAccount = a.account;
    const pill = el('span', 'pill' + (a.state === 'configured' ? ' on' : ''));
    pill.appendChild(el('span', 'dot'));
    pill.appendChild(el('span', 'email-account-name', accountName(a.account)));
    rowEl.appendChild(pill);
    rowEl.appendChild(el('span', 'subtle email-account-service', emailServiceName(a.provider)));
    rowEl.appendChild(el('span', 'subtle', (a.read ? 'reads' : 'cannot read') + ' · ' + (a.send ? 'sends' : 'cannot send')));
    const st = el('span', 'subtle email-account-state', emailStateText(a.state)); st.dataset.state = a.state;
    rowEl.appendChild(st);
    if (a.is_default) {
      rowEl.appendChild(el('span', 'pill email-default-badge', 'default' + (def.source && def.source !== 'global' ? ' · ' + emailSourceText(def.source) : '')));
    } else if (a.state !== 'unreadable') {
      /* One profile item, one authority: the value is the credential NAME the account authority names. */
      const use = el('button', 'btn email-use-default', T('emailadd.use_default', 'Use as default')); use.type = 'button'; use.dataset.account = a.account;
      use.addEventListener('click', async () => {
        use.disabled = true; say(tfmt('emailadd.default_choosing', 'Choosing {account} as the default…', { account: accountName(a.account) }));
        const res = await post('remember', { category: 'default_account.email', value: a.binding_ref, scope: 'global', replace: true });
        if (!res.ok) { use.disabled = false; console.warn('default email choice refused:', why(res, '')); say(tfmt('emailadd.default_not_chosen', 'Not chosen — {reason}', { reason: why(res, T('emailadd.default_refused', 'VOOL could not save that choice.')) }), true); return; }
        await refresh();
        const back = ((state.sources['/api/email/accounts'] || {}).default || {}).account;
        if (back === a.account) say(tfmt('emailadd.default_set', 'Default email account: {account}.', { account: accountName(a.account) }));
        else { console.warn('default email account stored differs from the choice:', back); say(T('emailadd.default_not_made', 'VOOL could not make it the default email account.'), true); }
      });
      rowEl.appendChild(use);
    }
    /* A password account can be removed here; an account connected by its provider's sign-in cannot. */
    if (a.provider !== 'gmail' && a.provider !== 'graph') {
      const shown = a.address || a.account;
      const rm = el('button', 'btn danger email-remove', T('keys.remove', 'Remove')); rm.type = 'button'; rm.dataset.account = a.account;
      rm.addEventListener('click', async () => {
        if (!confirm(tfmt('emailadd.remove_confirm', 'Remove the email account “{account}” from this machine?\n\nIts saved password is deleted, and if it is your default account the default is cleared. Nothing changes on the mail server.', { account: shown }))) return;
        rm.disabled = true; say(T('emailadd.removing', 'Removing…'));
        const res = await emailSetupCall('remove', { account: a.account });
        if (!res.ok) { rm.disabled = false; say(tfmt('emailadd.not_removed', 'Not removed. {reason}', { reason: emailSetupError(res) }), true); return; }
        await refresh();
        if (res.j.default_error) sayNow(tfmt('emailadd.removed_default_kept', 'Removed {account}, but its default choice could not be cleared. Clear it below.', { account: shown }), true);
        else sayNow(tfmt('emailadd.removed', 'Removed {account}.', { account: shown }));
      });
      rowEl.appendChild(rm);
    }
    body.appendChild(rowEl);
  });
  const chosen = el('div', 'subtle email-default-summary'); chosen.id = 'emailDefaultSummary';
  if (def.account) {
    chosen.textContent = 'Default: ' + accountName(def.account) + ' (' + emailSourceText(def.source || 'global') + ')' + (def.configured ? '.' : ' — that account is not configured any more.');
    if (def.item_id) {
      const clear = el('button', 'btn danger email-clear-default', 'Clear default'); clear.type = 'button';
      clear.addEventListener('click', async () => {
        clear.disabled = true; say('Clearing the default…');
        const res = await post('forget', { item_id: def.item_id });
        if (!res.ok) { clear.disabled = false; console.warn('default email clear refused:', why(res, '')); say(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."), true); return; }
        await refresh(); say('Default cleared. With several accounts VOOL asks which one instead of guessing.');
      });
      chosen.appendChild(document.createTextNode(' ')); chosen.appendChild(clear);
    }
  } else if (src.legacy_default_configured) {
    chosen.textContent = 'No default chosen: the account named "default" is used.';
  } else if (accounts.length > 1) {
    chosen.textContent = 'No default chosen. With several accounts, VOOL asks which one instead of guessing.';
  } else if (accounts.length === 1) {
    chosen.textContent = 'No default chosen: the only configured account is used.';
  }
  body.appendChild(chosen);
  [['imap', 'Reading uses'], ['smtp', 'Sending uses']].forEach(([kind, label]) => {
    const s = sel[kind] || {};
    const line = el('div', 'subtle email-selection'); line.dataset.kind = kind;
    const name = s.account === 'default' ? 'the account named “default”' : s.account;
    /* The server's reason a lane has no account is diagnosis: the plain sentence names the state. */
    if (!s.ok && s.message) console.warn('email selection status:', s.message);
    line.textContent = label + ': ' + (s.ok ? (name + (s.address ? ' (' + s.address + ')' : '') + (s.source ? ' — ' + emailSourceText(s.source) : '')) : ('none — ' + (s.message || 'no account can do this')));
    body.appendChild(line);
  });
}

/* --- Sending hold: the draft store's recovery state (core/email_drafts.py, GET /api/email/recovery).
   Everything shown is what the store reports: the preserved evidence, the identifiers the damaged bytes
   named, each check recorded, and the exact effect an acknowledgement would have. The two actions are
   the operator's alone -- a check (POST /api/email/recovery/check) records a sent-view lookup and never
   releases anything; the acknowledgement (POST /api/email/recovery/acknowledge) names the exact recovery
   generation this page read, so a stale page cannot release a newer hold -- and the state is re-read
   after each, so "released" is only ever said about what the store persisted. */
function widgetEmailRecovery(stack) {
  const src = state.sources['/api/email/recovery'];
  const err = state.sourceErr['/api/email/recovery'];
  const body = el('div', 'stack'); body.id = 'emailRecovery';
  const status = el('div', 'state idle'); status.id = 'emailRecoveryStatus'; status.setAttribute('role', 'status');
  stack.appendChild(body);
  stack.appendChild(status);
  if (err) { console.warn('settings read failed:', err); body.appendChild(el('div', 'empty', tfmt('settings.widget.unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
  if (!src) { body.appendChild(el('div', 'empty', T('settings.widget.loading', 'Loading…'))); return; }
  const say = (msg, bad) => { status.className = 'state ' + (bad ? 'failed' : 'saved'); status.textContent = msg; };
  const refresh = async () => { await readSource('/api/email/recovery'); renderPane(); };
  const post = async (path, payload) => {
    let r, j;
    try {
      r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      j = await r.json().catch(() => null);
    } catch (e) { return { ok: false, http: 0, data: { status: 'no_answer', message: 'VOOL did not answer' } }; }
    return { ok: r.ok && !!(j && j.ok !== false), http: r.status, data: j || {} };
  };
  const rec = src.recovery || null;
  const summary = el('div', 'email-recovery-summary'); summary.id = 'emailRecoverySummary'; summary.setAttribute('role', 'status');
  summary.textContent = rec ? (src.summary || '') : (src.send_hold ? (src.summary || '') : T('settings.email.no_hold', 'Nothing is on hold. Sending is not paused.'));
  body.appendChild(summary);
  if (!rec) return;
  const evidence = el('div', 'subtle mono email-recovery-evidence');
  evidence.textContent = 'Preserved: ' + (rec.quarantine || '?') + ' · ' + (rec.bytes || 0) + ' bytes · sha256 ' + String(rec.sha256 || '').slice(0, 16) + '…'
    + (rec.unresolved_markers && rec.unresolved_markers.length ? ' · markers: ' + rec.unresolved_markers.join(', ') : '');
  body.appendChild(evidence);
  if (!src.send_hold) {
    if (rec.acknowledged_at) body.appendChild(el('div', 'subtle', 'Acknowledged ' + new Date(rec.acknowledged_at * 1000).toLocaleString() + (rec.acknowledged_via ? ' via ' + rec.acknowledged_via : '') + '. The evidence above is kept.'));
    return;
  }
  const ids = rec.message_ids_in_damaged_store || [];
  const checks = rec.checks || {};
  const accounts = rec.accounts_in_damaged_store || [];
  body.appendChild(el('div', 'row-label', ids.length ? 'Unresolved sends named in the damaged bytes' : 'No Message-ID could be recovered from the damaged bytes'));
  ids.forEach(mid => {
    const rowEl = el('div', 'inline email-recovery-message'); rowEl.dataset.messageId = mid;
    rowEl.appendChild(el('span', 'mono', mid));
    const outcome = el('span', 'subtle email-check-outcome');
    const known = checks[mid];
    outcome.textContent = known ? (known.status + (known.account ? ' in ' + known.account : '') + ' — ' + known.message) : (accounts.length ? 'not checked yet (account ' + accounts.join(', ') + ')' : 'no account named for it; check it with the provider directly');
    if (accounts.length) {
      const check = el('button', 'btn email-check-sent', 'Check sent view'); check.type = 'button';
      check.addEventListener('click', async () => {
        check.disabled = true; outcome.textContent = 'Asking the account\'s sent view…';
        const res = await post('/api/email/recovery/check', { message_id: mid });
        const c = (res.data && res.data.check) || {};
        if (!c.status) console.warn('sent-view check refused:', res.http || 0, (res.data && (res.data.message || res.data.error)) || '');
        outcome.textContent = c.status ? (c.status + (c.account ? ' in ' + c.account : '') + ' — ' + c.message) : T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again.");
        check.disabled = false;
        if (c.status) await refresh();
      });
      rowEl.appendChild(check);
    }
    rowEl.appendChild(outcome);
    body.appendChild(rowEl);
  });
  const effect = el('div', 'email-acknowledge-effect'); effect.id = 'emailAcknowledgeEffect';
  effect.textContent = src.acknowledge_effect || '';
  body.appendChild(effect);
  const confirmRow = el('label', 'inline');
  const tick = document.createElement('input'); tick.type = 'checkbox'; tick.id = 'emailAcknowledgeConfirm';
  confirmRow.appendChild(tick);
  confirmRow.appendChild(el('span', null, 'I have checked the sends named above (or accept that they stay unresolved). Release NEW approved sends.'));
  body.appendChild(confirmRow);
  const ack = el('button', 'btn danger email-acknowledge', 'Acknowledge and release sending'); ack.type = 'button'; ack.id = 'emailAcknowledgeBtn';
  ack.disabled = true;
  tick.addEventListener('change', () => { ack.disabled = !tick.checked; });
  ack.addEventListener('click', async () => {
    ack.disabled = true; say('Acknowledging ' + rec.quarantine + '…');
    const res = await post('/api/email/recovery/acknowledge', { quarantine: rec.quarantine, generation: src.generation, confirm: true });
    const d = res.data || {};
    if (d.status === 'acknowledged' || d.status === 'no_hold') {
      await refresh();
      const now = state.sources['/api/email/recovery'] || {};
      if (now.send_hold === false) say('Sending released. The evidence ' + rec.quarantine + ' is kept; nothing was resent.');
      else say('The store still reports a hold; nothing was released.', true);
      return;
    }
    if (d.status === 'generation_mismatch' || d.status === 'quarantine_mismatch') {
      say('This page is out of date: the store was recovered again since it loaded. Reloading the current hold.', true);
      await readSource('/api/email/recovery', true); renderPane(); return;
    }
    console.warn('sending release refused:', res.http || 0, d.message || d.error || '');
    say(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."), true);
    ack.disabled = !tick.checked;
  });
  body.appendChild(ack);
}

/* --- Operator profile: what VOOL remembers, with every control the authority offers on a STORED
   item -- Edit, Forget, Move scope, Restore previous -- plus Pause/Resume and Export. All of it is
   the ONE Operator Profile authority (core/operator_profile.py) behind POST /api/profile/*: each
   action is one revision on one item, CAS-guarded by expected_revision, and the listing is re-read
   after every action so the page only ever shows what the store reports. A suggestion VOOL made
   from a chat (a candidate) is decided in that chat, where the conversation that produced it is. */
/* Profile records in words: category ids, origins and scopes are the store's vocabulary, not the reader's. */
const PROFILE_CATEGORY_TEXT = { language: T('settings.profile.cat.language', 'Answer language'), preferred_name: T('settings.profile.cat.name', 'Your name'), email_signature: T('settings.profile.cat.signature', 'Email signature'), 'default_account.email': T('settings.profile.cat.default_email', 'Default email account') };
const PROFILE_ORIGIN_TEXT = { explicit: T('settings.profile.origin.explicit', 'You set this'), settings: T('settings.profile.origin.settings', 'You set this in Settings'), inferred: T('settings.profile.origin.inferred', 'VOOL picked this up in a chat'), imported: T('settings.profile.origin.imported', 'Imported') };
const PROFILE_SCOPE_TEXT = { global: T('settings.profile.scope.global', 'applies everywhere'), work: T('settings.profile.scope.work', 'work only'), personal: T('settings.profile.scope.personal', 'personal only'), chat: T('settings.profile.scope.chat', 'one chat only'), project: T('settings.profile.scope.project', 'one project only') };
/* Short scope names for the pill and the Move scope list (the store's ids stay the values). */
const PROFILE_SCOPE_NAME = { global: T('settings.profile.scope_name.global', 'Everywhere'), work: T('settings.profile.scope_name.work', 'Work'), personal: T('settings.profile.scope_name.personal', 'Personal'), chat: T('settings.profile.scope_name.chat', 'One chat'), project: T('settings.profile.scope_name.project', 'One project') };
/* Settings has its own Undo; a chat hint to "say 'undo that'" does not belong in its messages. */
function profileWords(text) {
  return String(text == null ? '' : text).replace(/\s*Say ['\u2018\u2019]undo that['\u2018\u2019] to restore\.?/gi, '').trim();
}
/* What a saved preference holds, as a person reads it. The default mailbox is stored as a credential
   reference (credential:email.smtp.<account>): it is named by its address when Email settings have been read
   in this window (reading them here would reach the Keychain), and otherwise said plainly. */
function profileShownValue(it) {
  const raw = (it.value_text != null && it.value_text !== '') ? it.value_text : (it.value == null ? '' : it.value);
  if (it.category !== 'default_account.email') return raw;
  const m = /^(?:credential:)?email\.(?:smtp|imap|oauth\.[a-z]+)\.(.+)$/.exec(String(raw));
  if (!m) return raw;
  const accounts = (state.sources['/api/email/accounts'] || {}).accounts;
  return accounts ? emailAccountName(m[1], accounts) : T('settings.profile.default_email_value', 'the mailbox chosen in Email settings');
}
function widgetProfile(stack) {
  const body = el('div', 'stack');
  const status = el('div', 'state idle'); status.id = 'profileStatus'; status.setAttribute('role', 'status');
  stack.appendChild(body);
  stack.appendChild(status);
  const say = (msg, bad) => { status.className = 'state ' + (bad ? 'failed' : 'saved'); status.textContent = msg; };
  const post = async (action, payload) => {
    let r, j;
    try {
      r = await fetch('/api/profile/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      j = await r.json().catch(() => null);
    } catch (e) { return { ok: false, status: 0, data: { error: 'VOOL did not answer' } }; }
    return { ok: r.ok && !!(j && j.ok !== false), status: r.status, data: j || {} };
  };
  /* The profile authority's reports end with a chat hint ("Say 'undo that' to restore."); in Settings the
     undo is a button on this page, and a fresh install may have no model to say it to. */
  const report = (res, fallback) => profileWords((res.data && res.data.change && res.data.change.report) || (res.data && (res.data.error || res.data.detail)) || fallback);
  let current = null;

  const draw = async () => {
    body.textContent = '';
    body.appendChild(el('div', 'empty', T('settings.profile.reading', 'Reading what VOOL remembers…')));
    let p;
    try { p = await getJSON('/api/profile'); }
    catch (e) { console.warn('settings read failed:', e); body.textContent = ''; body.appendChild(el('div', 'empty', T('settings.row_unavailable', "Couldn\u2019t load this right now. Try again."))); return; }
    current = p;
    /* The answer-language row in General reads the same profile from the page cache: keep it current,
       so a pause or an edit made here is seen there without a reload. */
    state.sources['/api/profile'] = p; delete state.sourceErr['/api/profile'];
    body.textContent = '';
    /* Store-wide: Pause/Resume (POST /api/profile/pause) and Export (GET /api/profile/export). */
    const bar = el('div', 'inline');
    const pause = el('button', 'btn', p.paused ? T('settings.profile.resume', 'Resume memory') : T('settings.profile.pause', 'Pause memory')); pause.type = 'button'; pause.id = 'profilePauseBtn';
    pause.setAttribute('aria-pressed', p.paused ? 'true' : 'false');
    pause.addEventListener('click', async () => {
      pause.disabled = true;
      const res = await post('pause', { paused: !p.paused });
      if (!res.ok) { pause.disabled = false; console.warn('memory pause change refused:', res.status, report(res, '')); say(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."), true); return; }
      await draw();
      say(res.data.paused ? T('settings.profile.paused_note', 'Memory paused: VOOL keeps what it knows and learns nothing new until you resume.') : T('settings.profile.resumed_note', 'Memory resumed: VOOL learns from conversation again.'));
    });
    const exp = el('button', 'btn', T('settings.profile.export', 'Export profile')); exp.type = 'button'; exp.id = 'profileExportBtn';
    const out = el('pre', 'mono profile-export'); out.id = 'profileExportOut'; out.hidden = true;
    /* Export gives a file. It never overwrites the clipboard, which may hold something the person copied. */
    exp.addEventListener('click', async () => {
      exp.disabled = true;
      try {
        const doc = await getJSON('/api/profile/export');
        const text = JSON.stringify(doc, null, 2);
        out.textContent = text; out.hidden = true; view.hidden = false; view.textContent = T('settings.profile.show_export', 'Show what was exported');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        a.download = 'vool-memory-' + new Date().toISOString().slice(0, 10) + '.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        say('Saved as a file: ' + a.download + '. It holds what VOOL remembers, never a key or password.');
      } catch (e) { console.warn(e); say(T('settings.export_failed', "Couldn\u2019t export this chat. Try again."), true); }
      exp.disabled = false;
    });
    /* The exported document stays folded away; it is there to look at on request, and closes again. */
    const view = el('button', 'btn', T('settings.profile.show_export', 'Show what was exported')); view.type = 'button'; view.hidden = true;
    view.addEventListener('click', () => { out.hidden = !out.hidden; view.textContent = out.hidden ? T('settings.profile.show_export', 'Show what was exported') : T('keys.hide', 'Hide'); });
    bar.appendChild(pause); bar.appendChild(exp); bar.appendChild(view);
    body.appendChild(bar);
    if (p.paused) body.appendChild(el('div', 'subtle', 'Memory is paused: VOOL is not learning anything new right now. What it already remembers stays in force and stays editable below.'));
    body.appendChild(out);
    const items = (p.items || []).filter(it => it.status !== 'deleted');
    body.appendChild(profileNameField(items, !!p.paused));
    if (!items.length) { body.appendChild(el('div', 'empty', T('settings.profile.empty', 'Nothing remembered yet. As you chat, what VOOL learns about you is listed here, and you can edit or forget any of it.'))); return; }
    /* Scopes an item can be moved to from here. A chat- or project-scoped move needs the chat or
       project it belongs to, which Settings does not have -- those two are done where they apply. */
    const movable = (p.scopes || ['global', 'work', 'personal']).filter(s => s !== 'chat' && s !== 'project');
    items.forEach(it => body.appendChild(profileItemRow(it, movable)));
    body.appendChild(el('div', 'subtle', (items.length === 1 ? T('settings.profile.count_one', '1 remembered item.') : tfmt('settings.profile.count_many', '{count} remembered items.', { count: items.length }))
      + ' ' + T('settings.profile.count_note', 'Restore previous undoes the latest change to an item. A suggestion VOOL made in a chat is decided in that chat.')));
  };

  /* "What should VOOL call you?": the setup step points here, so the step can be done here. It writes the
     same preferred_name profile item through the same door the setup page uses (POST /api/settings/prefs
     user_address -> the Operator Profile, origin settings); an empty field forgets the name. */
  function profileNameField(items, paused) {
    const wrap = el('div', 'stack profile-name');
    const nameItem = items.find(it => it.category === 'preferred_name' && (it.scope || 'global') === 'global');
    wrap.appendChild(el('div', 'row-label', T('settings.profile.name_label', 'What should VOOL call you?')));
    const line = el('div', 'inline');
    const input = document.createElement('input'); input.type = 'text'; input.className = 'inp'; input.id = 'profileNameInput';
    input.maxLength = 60; input.autocomplete = 'off'; input.placeholder = T('settings.profile.name_placeholder', 'A first name or nickname');
    input.setAttribute('aria-label', T('settings.profile.name_label', 'What should VOOL call you?'));
    input.value = nameItem ? String(nameItem.value_text || nameItem.value || '') : '';
    const save = el('button', 'btn primary', T('settings.profile.name_save', 'Save name')); save.type = 'button'; save.id = 'profileNameSave';
    const st = el('span', 'state idle'); st.setAttribute('role', 'status');
    if (paused) {
      input.disabled = true; save.disabled = true;
      st.className = 'state stale'; st.textContent = T('settings.profile.name_paused', 'Memory is paused. Resume memory to change your name.');
    }
    const send = async () => {
      const value = input.value.trim();
      save.disabled = true; st.className = 'state saving'; st.textContent = 'Saving…';
      try {
        const r = await fetch('/api/settings/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_address: value }) });
        const j = await r.json().catch(() => null);
        if (!r.ok || (j && j.error)) { console.warn('name save refused:', r.status, profileWords((j && j.error) || '')); throw new Error(T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again.")); }
        widgetCache.profileNote = value ? tfmt('settings.profile.name_saved', 'Saved. VOOL will call you {name}.', { name: value }) : T('settings.profile.name_cleared', 'Name cleared.');
        await draw();
      } catch (e) { save.disabled = false; st.className = 'state failed'; console.warn(e); st.textContent = T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."); }
    };
    save.addEventListener('click', send);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    if (widgetCache.profileNote) { st.className = 'state saved'; st.textContent = widgetCache.profileNote; widgetCache.profileNote = ''; }
    line.appendChild(input); line.appendChild(save); line.appendChild(st);
    wrap.appendChild(line);
    return wrap;
  }

  function profileItemRow(it, movable) {
    const rowEl = el('div', 'stack profile-item'); rowEl.dataset.profileItem = it.item_id;
    const head = el('div', 'inline');
    const shown = profileShownValue(it);
    head.appendChild(el('span', 'profile-value', (PROFILE_CATEGORY_TEXT[it.category] || it.label || it.category || 'Item') + ': ' + String(shown)));
    /* The scope's plain name; the store's ids (global, a project or chat id) stay out of sight. */
    const scopePill = el('span', 'pill profile-scope-pill', PROFILE_SCOPE_NAME[it.scope || 'global'] || PROFILE_SCOPE_NAME.global);
    scopePill.title = PROFILE_SCOPE_TEXT[it.scope || 'global'] || '';
    head.appendChild(scopePill);
    rowEl.appendChild(head);
    const whenUsed = it.last_used_at ? new Date(it.last_used_at).toLocaleString() : '';
    rowEl.appendChild(el('div', 'subtle', (PROFILE_ORIGIN_TEXT[it.origin] || ('From ' + (it.origin || 'VOOL'))) + ' · ' + (PROFILE_SCOPE_TEXT[it.scope || 'global'] || it.scope) + (whenUsed && whenUsed !== 'Invalid Date' ? ' · ' + tfmt('settings.profile.last_used', 'last used {when}', { when: whenUsed }) : ' · ' + T('settings.profile.not_used', 'not used yet'))));
    const run = async (label, action, payload, okText, plainOk) => {
      const res = await post(action, payload);
      if (res.status === 409) { say(T('settings.profile.changed_elsewhere', 'This item changed elsewhere. The list was reloaded; try again.'), true); await draw(); return; }
      /* A refusal's server report is diagnosis: the person reads the keyed sentence. */
      if (!res.ok) console.warn('profile ' + label.toLowerCase() + ' refused:', report(res, ''));
      say(res.ok ? (plainOk ? okText : report(res, okText)) : T('settings.row_not_saved', "Couldn\u2019t save that just now. Try again."), !res.ok);
      if (res.ok) await draw();
    };
    const acts = el('div', 'inline');
    /* Edit: an inline field bound to POST /api/profile/item, CAS-guarded by the revision shown. */
    const edit = el('button', 'btn profile-edit', T('settings.profile.edit', 'Edit')); edit.type = 'button';
    const editor = el('div', 'inline'); editor.hidden = true;
    /* The answer language is edited with the same list the General row offers, so Memory cannot store a
       language VOOL then ignores. */
    let input;
    if (it.category === 'language') {
      input = el('select', 'inp profile-edit-input');
      LANGUAGES.forEach(l => { const o = el('option', null, l.label); o.value = l.label; input.appendChild(o); });
      input.value = String(it.value_text || '');
    } else {
      input = document.createElement('input'); input.className = 'inp profile-edit-input'; input.type = 'text';
      input.value = String(it.value_text || '');
    }
    input.setAttribute('aria-label', tfmt('settings.profile.new_value', 'New value for {item}', { item: PROFILE_CATEGORY_TEXT[it.category] || it.label || it.category }));
    const saveBtn = el('button', 'btn primary profile-edit-save', 'Save'); saveBtn.type = 'button';
    const cancel = el('button', 'btn', T('xsetup.cancel', 'Cancel')); cancel.type = 'button';
    edit.addEventListener('click', () => { editor.hidden = !editor.hidden; if (!editor.hidden) input.focus(); });
    cancel.addEventListener('click', () => { editor.hidden = true; input.value = String(it.value_text || ''); });
    saveBtn.addEventListener('click', () => run('Edit', 'item', { item_id: it.item_id, value: input.value, expected_revision: it.revision }, T('settings.profile.saved', 'Saved.')));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); } });
    editor.appendChild(input); editor.appendChild(saveBtn); editor.appendChild(cancel);
    const forget = el('button', 'btn danger profile-forget', T('settings.profile.forget', 'Forget')); forget.type = 'button';
    /* Forget acts at once, so the page offers its own Undo for a short while: it restores the item's
       previous revision through the same restore door as "Restore previous". */
    forget.addEventListener('click', async () => {
      await run('Forget', 'forget', { item_id: it.item_id, expected_revision: it.revision }, T('settings.profile.forgotten', 'Forgotten. You can undo this for a few seconds.'), true);
      if (status.className.indexOf('failed') >= 0) return;
      const undo = el('button', 'retry', T('settings.profile.undo', 'Undo')); undo.type = 'button';
      undo.addEventListener('click', async () => {
        undo.remove();
        const res = await post('restore', { item_id: it.item_id });
        if (!res.ok) console.warn('profile restore refused:', res.status, report(res, ''));
        say(res.ok ? T('settings.profile.brought_back', 'Brought back.') : (T('settings.profile.undo_failed', 'Could not undo.') + ' ' + T('settings.retry', 'Retry')), !res.ok);
        if (res.ok) await draw();
      });
      status.appendChild(document.createTextNode(' ')); status.appendChild(undo);
      setTimeout(() => undo.remove(), 10000);
    });
    const scopeSel = el('select', 'inp profile-scope-select'); scopeSel.setAttribute('aria-label', tfmt('settings.profile.scope_for', 'Where {item} applies', { item: PROFILE_CATEGORY_TEXT[it.category] || it.label || it.category }));
    const options = movable.includes(it.scope) ? movable : [it.scope].concat(movable);
    options.forEach(s => { const o = el('option', null, PROFILE_SCOPE_NAME[s] || s); o.value = s; if (s === it.scope) o.selected = true; scopeSel.appendChild(o); });
    const move = el('button', 'btn profile-scope-move', T('settings.profile.move', 'Change where it applies')); move.type = 'button';
    move.addEventListener('click', () => {
      if (scopeSel.value === it.scope) { say(T('settings.profile.already_there', 'It already applies there.')); return; }
      run('Move scope', 'scope', { item_id: it.item_id, scope: scopeSel.value, expected_revision: it.revision }, T('settings.profile.moved', 'Moved.'));
    });
    const restore = el('button', 'btn profile-restore', T('settings.profile.restore', 'Restore previous')); restore.type = 'button';
    restore.hidden = Number(it.revision || 1) <= 1;   /* a first version has nothing earlier to restore */
    restore.addEventListener('click', () => run('Restore previous', 'restore', { item_id: it.item_id }, T('settings.profile.restored', 'Restored.')));
    /* The default mailbox has one home, Email, where it is chosen from the connected mailboxes; here it is only
       shown, forgotten or restored (an address typed by hand here could name no mailbox at all). */
    if (it.category === 'default_account.email') {
      const there = el('a', 'btn', T('settings.profile.default_email_change', 'Change it in Email')); there.href = '#email';
      there.addEventListener('click', e => { e.preventDefault(); go('email', 'email_accounts'); });
      acts.appendChild(there);
    } else acts.appendChild(edit);
    acts.appendChild(forget); acts.appendChild(scopeSel); acts.appendChild(move); acts.appendChild(restore);
    rowEl.appendChild(acts);
    rowEl.appendChild(editor);
    return rowEl;
  }
  draw();
}

/* ------------------------------------------------------------------ concurrency
   Another Settings window, or a chat command, can change the same value. On regaining focus the
   open group is re-read: a row the user has not edited follows the runtime, and a row they HAVE
   edited keeps their text and is told the stored value moved. */
async function reconcile() {
  let navChanged = false;
  const group = state.group;
  /* What the open group was drawn from; when a re-read brings back exactly the same, nothing is repainted, so
     coming back to the window (after a Keychain prompt, or copying a wallet's backup elsewhere) never flickers
     the page or moves it. Taken before ANY re-read, the setup state's included, so a step finished elsewhere
     still repaints the open Setup group. */
  const drawnFrom = () => JSON.stringify(urlsForGroup(group).map(u => [state.sources[u], state.sourceErr[u]]));
  const drawn = drawnFrom();
  if (MODEL.some(g => g.id === 'setup')) {
    await readSource(SETUP_STATE_URL);
    const setup = state.sources[SETUP_STATE_URL];
    if (!setup || !setup.show_entry) { removeSetupGroup(); renderNav(); navChanged = true; }
  }
  const before = {};
  ALL_ROWS.filter(r => r.group === group && r.read).forEach(r => { before[r.id] = valueOf(r); });
  await ensureGroupSources(group, true, true);
  ALL_ROWS.filter(r => r.group === group && r.read).forEach(r => {
    const st = rowState(r.id);
    const now = valueOf(r);
    if (same(before[r.id], now)) return;
    if (st.dirty !== undefined && !same(st.dirty, now)) setState(r.id, 'stale', 'Changed elsewhere to ' + JSON.stringify(now) + '.');
    else if (st.status !== 'saving') setState(r.id, 'idle', '');
  });
  if (!navChanged && group === state.group && drawnFrom() === drawn) return;
  renderPane();
}

/* ------------------------------------------------------------------ search + keys */
function onSearch(value) {
  state.query = String(value || '').trim().toLowerCase();
  const pick = state.query ? (preferredRow(state.query) || bestRow(state.query)) : null;
  const first = pick ? MODEL.find(g => g.id === pick.group) : null;
  if (state.query && first) {
    state.revealQuery = state.query;
    go(first.id, pick.id);
    live(ALL_ROWS.filter(r => matches(r, state.query)).length + ' settings match');
  } else {
    renderNav();
    renderPane();
  }
}

function installKeys() {
  const search = $('#search');
  search.addEventListener('input', () => onSearch(search.value));
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { search.value = ''; onSearch(''); }
    if (e.key === 'Enter') { e.preventDefault(); $('#pane').focus(); }
  });

  /* The narrow-window drawer (CSS at the bottom of the style block): the section list overlays
     the page, so it carries its own way out — the scrim, Escape (escapeClosesInnermost treats it
     as the innermost open thing) and any section choice. Opening it puts focus on the search,
     the first thing a hand reaches for in that list. */
  const toggle = $('#sideToggle');
  const scrim = $('#sideScrim');
  if (toggle) toggle.addEventListener('click', () => {
    const open = document.body.classList.toggle('side-open');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { search.focus(); search.select(); } else $('#pane').focus();
  });
  if (scrim) scrim.addEventListener('click', closeSide);
  window.matchMedia('(max-width: 720px)').addEventListener('change', (e) => { if (!e.matches) closeSide(); });
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); search.focus(); search.select(); return; }
    if (e.key === '/' && !typing) { e.preventDefault(); search.focus(); return; }
    if (e.key === 'Escape') { if (!e.defaultPrevented && escapeClosesInnermost(typing)) e.preventDefault(); return; }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && document.activeElement && document.activeElement.classList.contains('nav-item')) {
      e.preventDefault();
      const items = [...document.querySelectorAll('.nav-item')];
      const i = items.indexOf(document.activeElement);
      const next = items[e.key === 'ArrowDown' ? Math.min(i + 1, items.length - 1) : Math.max(i - 1, 0)];
      if (next && next.dataset.group) go(next.dataset.group);   /* renderNav re-focuses the new current item */
    }
  });
  window.addEventListener('focus', () => { reconcile(); });
  /* Typed-but-unsaved text in the pane keeps Escape from closing Settings (escapeClosesInnermost). */
  document.addEventListener('input', e => { const t = e.target; if (t && t.closest && t.closest('#paneBody') && t.dataset) t.dataset.typed = '1'; });
  document.addEventListener('change', e => { const t = e.target; if (t && t.dataset && t.dataset.typed && t.type !== 'password') delete t.dataset.typed; });
}

/* Escape closes the innermost open thing, never more: an open dialog or sheet first (a native
   <dialog> closes itself), then nothing at all while focus sits on a control or a field in the
   content. Settings itself closes on Escape only when nothing is open and focus is on the page or
   the section list, and never while a field in the pane holds typed text. Returns whether it acted. */
function closeSide() {
  document.body.classList.remove('side-open');
  const toggle = $('#sideToggle');
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
}
function escapeClosesInnermost(typing) {
  if (document.querySelector('dialog[open]')) return false;           /* the dialog handles its own Escape */
  const sheets = [...document.querySelectorAll('.mp-sheet, [role="dialog"], [aria-modal="true"]')]
    .filter(n => !n.hidden && n.offsetParent !== null);
  if (sheets.length) {
    const top = sheets[sheets.length - 1];
    const close = top.querySelector('.mp-sheet-close, [data-close], .btn-close');
    if (close) close.click();
    return true;
  }
  if (document.body.classList.contains('side-open')) { closeSide(); return true; }   /* the drawer, under any sheet */
  if (typing) return false;
  const a = document.activeElement;
  const onPage = !a || a === document.body || a === document.documentElement || a.id === 'pane'
    || a.id === 'back' || (a.classList && a.classList.contains('nav-item'));
  if (!onPage) return false;
  const typed = [...document.querySelectorAll('#paneBody [data-typed="1"]')].some(i => i.value);
  if (typed) return false;
  closeSettingsWindow();
  return true;
}

/* Closing Settings closes THIS window only. The chat window, its draft and the daemon are
   untouched — Settings is a second window on the same runtime, never a second runtime. */
function closeSettingsWindow() {
  try {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.close_settings) {
      window.pywebview.api.close_settings();
      return;
    }
  } catch (e) { /* fall through to the browser paths */ }
  if (window.top !== window.self) {
    // Framed inside the chat page (the popup-blocked browser fallback): the host hides the frame.
    // Navigating here would load the chat INSIDE the frame; closing cannot close a frame.
    try { window.parent.postMessage({ type: 'vool-settings-close' }, window.location.origin); } catch (e) {}
    return;
  }
  try { window.close(); } catch (e) { /* a tab the user opened themselves cannot be closed */ }
  if (!window.closed) window.location.href = '/chat';
}

/* ------------------------------------------------------------------ boot */
/* A deep link picks the section: /settings#memory lands on Memory. Callers that used to scroll
   an element inside the chat page's own panel use this instead, now that Settings is a separate
   window and cannot be scrolled from the chat document. */
function sectionFromHash() {
  const raw = String(location.hash || '').replace(/^#/, '').trim();
  const parts = raw.split('/');
  const group = MODEL.find(g => g.id === parts[0]);
  state.onlyRow = ''; state.focusPart = '';
  /* A link to the setup checklist after it was hidden says so instead of quietly opening another section. */
  state.notice = (!group && parts[0] === 'setup') ? 'setup_hidden' : '';
  if (group && parts[1] && group.rows.some(r => r.id === parts[1])) {
    state.focusRow = parts[1]; state.onlyRow = parts[1]; state.focusPart = parts[2] || '';
  }
  return group ? group.id : '';
}

/* Every switch says On or Off in words beside it, the ones a panel draws itself included
   (Web lookups, Browser, Go online on its own, phone, special web addresses). */
function switchWordFor(holder, on) {
  let word = holder.nextElementSibling;
  if (!word || !word.classList.contains('sw-state')) {
    word = el('span', 'sw-state'); word.appendChild(el('span', 'sw-dot')); word.appendChild(document.createTextNode(''));
    const parent = holder.parentElement;
    const inline = parent && /flex|grid/.test(getComputedStyle(parent).display) && getComputedStyle(parent).flexDirection !== 'column'
      && !parent.classList.contains('stack');
    if (inline || !parent) holder.after(word);
    else {
      /* In a column the word would drop under the switch: the two share one line instead. */
      const pair = el('span', 'sw-row vs-sw-pair');
      holder.replaceWith(pair); pair.appendChild(holder); pair.appendChild(word);
    }
  }
  word.classList.toggle('on', on); word.classList.toggle('off', !on);
  word.lastChild.textContent = on ? T('settings.switch.on', 'On') : T('settings.switch.off', 'Off');
}
function switchWord(sw) {
  if (!sw.parentElement || LEGACY_GROUPS.has(state.group)) return;   /* Crypto keeps its own look */
  const own = sw.parentElement.classList.contains('sw-row') && !sw.parentElement.classList.contains('vs-sw-pair');
  if (own) return;   /* an ordinary row paints its own word */
  switchWordFor(sw, sw.getAttribute('aria-checked') === 'true');
}
function installSwitchWords() {
  const scan = (root) => {
    if (root.matches && root.matches('button.sw')) switchWord(root);
    if (root.querySelectorAll) root.querySelectorAll('button.sw').forEach(switchWord);
  };
  new MutationObserver(list => list.forEach(m => {
    if (m.type === 'attributes') { if (m.target.matches && m.target.matches('button.sw')) switchWord(m.target); }
    else m.addedNodes.forEach(n => { if (n.nodeType === 1) scan(n); });
  })).observe($('#pane'), { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-checked'] });
}
async function boot() {
  installSwitchWords();
  $('#back').addEventListener('click', closeSettingsWindow);
  $('#offlineRetry').addEventListener('click', () => { reconcile(); recheckUnsure(true); });
  $('#skipToPane').addEventListener('click', e => { e.preventDefault(); $('#pane').focus(); });
  installKeys();
  // Registered BEFORE the first read: an already-open window that is re-pointed at a section
  // changes its hash while boot is still awaiting, and a listener attached afterwards would miss
  // exactly that navigation.
  window.addEventListener('hashchange', () => { const g = sectionFromHash(); if (g) go(g); });
  // The "Complete setup" group exists only while setup is unfinished and not dismissed. Its state
  // is a plain local read (no provider, no model, no Keychain), decided before the first paint so
  // a finished install never flashes the entry.
  if (MODEL.some(g => g.id === 'setup')) {
    await readSource(SETUP_STATE_URL);
    const setup = state.sources[SETUP_STATE_URL];
    if (!setup || !setup.show_entry) removeSetupGroup();
  }
  const deep = sectionFromHash();
  /* The first paint below consumes the linked setting; the paint after the group's reads rebuilds the pane, so it
     is handed the setting again (or it would land at the top, with the cursor nowhere). */
  const deepRow = state.focusRow;
  if (deep) state.group = deep;
  renderNav();
  renderPane();
  await go(state.group, deepRow);  /* reads ONLY the first group's sources */
  const late = sectionFromHash();  /* the hash may have arrived during that await */
  if (late && late !== state.group) await go(late);
}
boot();

/* Test surface: the same shape the chat page exposes, so a drive can act without pixel hunting. */
window.__voolSettings = {
  groups: () => MODEL.map(g => g.id),
  go: (g, r) => go(g, r),
  search: (q) => { $('#search').value = q; onSearch(q); },
  valueOf: (rowId) => { const r = ALL_ROWS.find(x => x.id === rowId); return r ? valueOf(r) : undefined; },
  stateOf: (rowId) => ({ ...rowState(rowId) }),
  commit: (rowId, v) => { const r = ALL_ROWS.find(x => x.id === rowId); return r ? commit(r, v) : null; },
  reconcile: () => reconcile(),
  sources: () => JSON.parse(JSON.stringify(state.sources)),
  readUrls: () => [...new Set(ALL_ROWS.filter(r => r.read).map(r => r.read.url))],
};
</script>
</body>
</html>
"""


def _ui_locale_head(ui_locale: str) -> tuple[str, str, str]:
    """(tag, dir, bootstrap script) for one resolved UI locale. Deterministic, catalog-backed.

    The tag/dir pair rides on <html>; the bootstrap is the page's ONE i18n authority
    (core/i18n/page_bundle): it publishes the resolved bundle, defines VOOLT with the
    English-then-key fallback, applies the data-i18n attributes already in this markup, and
    wires the locale picker the selector below carries. Nothing here invents a second
    localization system.
    """
    from core.i18n.catalog import catalog_for
    from core.i18n.locales import get_locale
    from core.i18n.page_bundle import render_i18n_bootstrap

    tag = catalog_for(ui_locale).locale
    spec = get_locale(tag)
    return tag, (spec.direction if spec else "ltr"), render_i18n_bootstrap(tag)


def _locale_coverage_note(tag: str) -> str:
    """The completeness line for the selected locale, computed from the real catalog.

    A locale with a shipped catalog serves its strings; anything the catalog does not carry
    falls back to English VISIBLY (the i18n engine's law). The line states exactly that, so
    the selector never implies a fully translated product it cannot deliver. A catalog where
    every key resolves in-locale is called complete — but surfaces not yet wired to the
    catalog stay named here in English until they are, so "complete catalog" never gets read
    as "every screen ships in this language".
    """
    from core.i18n.catalog import catalog_for

    catalog = catalog_for(tag)
    total = len(catalog.keys)
    # Supplied-and-accepted keys, not text-difference: a technical identifier ("PIN") is a
    # legitimate byte-identical translation and still counts toward completeness.
    translated = len(catalog.locale_keys & set(catalog.keys))
    # A string count is translator metadata, not something a reader acts on: English and a complete
    # catalog get no count, and only a partial translation is mentioned at all.
    if tag == "en":
        return "English (the source language)"
    fallback = total - translated
    if fallback == 0:
        return ""
    return catalog.format("settings.language_coverage_partial", translated=translated, total=total, fallback=fallback)


# The always-discoverable app-language control, top-left of Settings (top of the side nav,
# above search). Globe symbol + each language's own name (the picker fills the options from
# the locale registry's endonyms — never flags, never English exonyms alone). This is the
# APP UI language: it changes these screens only. The model ANSWER language keeps its own
# existing Settings widget (General → Answer language) and dictation recognition keeps its
# own control next to the microphone; the note under the select says so in the selected
# language (settings.language_help, an existing catalog key).
_LOCALE_BLOCK = """<div id="uiLocaleWrap">
  <label class="loc-label" for="uiLocaleSelect"><span class="loc-globe vi" data-ico="globe" aria-hidden="true"></span><span class="loc-word" data-i18n-html="settings.language_heading">Language <span class="set-sub">screens only &mdash; never the answer language</span></span></label>
  <select id="uiLocaleSelect" aria-label="App language — these screens only, never the answer language" title="Choose the language of these screens and controls. It never changes the language VOOL answers in." data-i18n-aria-label="settings.language_select_aria" data-i18n-title="settings.language_select_title"></select>
  <p class="loc-note" data-i18n-html="settings.language_help">Choose the language of these screens and controls. It never changes the language VOOL answers in &mdash; that has its own setting.</p>
  <p class="loc-note" id="uiLocaleCoverage"></p>
</div>
"""
_LOCALE_HELP_KEYED = (
    '<p class="loc-note" data-i18n-html="settings.language_help">Choose the language of these screens and controls. '
    "It never changes the language VOOL answers in &mdash; that has its own setting.</p>"
)
_LOCALE_HELP_EN = (
    '<p class="loc-note">Language of menus and buttons. To change the language VOOL replies in, see '
    '<a href="#general/answer_language">General &rarr; Answer language</a>.</p>'
)


def _localized_settings_groups(ui_locale: str) -> list[dict]:
    """The settings model with its operator-facing strings resolved through the i18n catalog.

    English is byte-identical to ``settings_groups()`` — the model's own literals ARE the
    English catalog source (a test pins the byte equality). Any other locale swaps each
    group title/blurb and row label/help/placeholder/effect/option-label for the catalog
    text under the stable ``settings.group.<id>.*`` / ``settings.row.<id>.*`` keys, falling
    back visibly to English per the engine's law. Search keywords stay as authored: they
    are a match aid against typed queries, not displayed prose, and translated keywords
    would silently narrow what the search box finds.
    """
    import copy

    from core.i18n.catalog import catalog_for

    groups = settings_groups()
    catalog = catalog_for(ui_locale)
    if catalog.locale == "en":
        return groups
    english = catalog_for("en")
    en_keys = set(english.keys)

    def resolved(key: str, fallback: str) -> str:
        if key not in en_keys:
            return fallback
        # Per-key form of the catalog's staleness law: a translation is only as current as the
        # English it was made from. When the English text in the model has changed since the
        # catalog's source, the old translation may say something no longer true (a removed
        # file path, an old option name), so the current English is shown until the catalog
        # is refreshed.
        if english.text(key) != fallback:
            return fallback
        return catalog.text(key)

    localized = copy.deepcopy(groups)
    for group in localized:
        group["title"] = resolved(f"settings.group.{group['id']}.title", group["title"])
        if group.get("blurb"):
            group["blurb"] = resolved(f"settings.group.{group['id']}.blurb", group["blurb"])
        for card in group.get("cards") or []:
            card["title"] = resolved(f"settings.card.{group['id']}.{card['id']}.title", card["title"])
        for row in group.get("rows", []):
            rid = row["id"]
            row["label"] = resolved(f"settings.row.{rid}.label", row["label"])
            for field in ("help", "hint", "placeholder", "effect"):
                if row.get(field):
                    row[field] = resolved(f"settings.row.{rid}.{field}", row[field])
            for option in row.get("options") or []:
                option["label"] = resolved(
                    f"settings.row.{rid}.option.{option['value']}", option["label"]
                )
    return localized


_PANEL_KEYS_CACHE: dict[str, str] = {}


def _panel_label_keys(page: str) -> str:
    """The page's panel label index as JSON; the page's script is the same for every language, so once per process."""
    import hashlib

    from core.i18n.catalog import catalog_for
    from core.settings_search_index import panel_keys

    digest = hashlib.sha256(page.encode("utf-8")).hexdigest()
    if digest not in _PANEL_KEYS_CACHE:
        english = catalog_for("en")
        _PANEL_KEYS_CACHE.clear()
        _PANEL_KEYS_CACHE[digest] = json.dumps(panel_keys(page, {key: english.text(key) for key in english.keys}), separators=(",", ":"))
    return _PANEL_KEYS_CACHE[digest]


def render_vool_settings_html(*, build_commit: str = "", ui_locale: str = "en", appearance: tuple[str, int] | None = None) -> str:
    """The Settings page: one declarative model, rendered by one script, bound to the authorities
    that already own each value."""
    model = json.dumps(_localized_settings_groups(ui_locale), separators=(",", ":"), ensure_ascii=False)
    catalog = json.dumps(language_catalog(), separators=(",", ":"), ensure_ascii=False)
    from core.addon_store_fragment import render_addon_store_fragment
    from core.calendar_settings_fragment import render_calendar_settings_fragment
    from core.chat_import_settings_fragment import render_chat_import_settings_fragment
    from core.disclosure.settings_fragment import render_settings_fragment
    from core.drop_settings_fragment import render_drop_settings_fragment
    from core.lend_fragment import render_lend_fragment

    # the wallet section and the settings extras (learned facts, privacy disclosure, Toolbelt) live
    # here: each fragment renders itself into the host its group provides
    from core.local_model_picker_fragment import LOCAL_MODEL_PICKER_CSS, LOCAL_MODEL_PICKER_JS
    from core.my_things_fragment import render_my_things_fragment
    from core.notification_settings_fragment import render_notification_settings_fragment
    from core.page_poll_scheduler import POLL_SCHEDULER_JS
    from core.provider_cards import connections_catalog
    from core.provider_key_guide import provider_key_guide
    from core.routines_fragment import render_routines_fragment
    from core.settings_extras_fragment import render_settings_extras_fragment
    from core.settings_ui_kit import SETTINGS_KIT_CSS
    from core.wallet_fragment import _qr_vendor_js, render_wallet_fragment
    from core.x_settings_fragment import X_FEATURES_JS
    from core.x_social_fragment import render_x_social_fragment

    page = (_SETTINGS_HTML + _SETTINGS_JS + _SETTINGS_JS2).replace("/*__X_FEATURES__*/", X_FEATURES_JS, 1).replace(
        "/*__PHONE_QR_VENDOR__*/", _qr_vendor_js(), 1
    ).replace(
        "__VOOL_PALETTE_CSS__", DARK_PALETTE_CSS + "\n" + LIGHT_PALETTE_CSS + "\n" + ICON_CSS + "\n" + SETTINGS_KIT_CSS
    ).replace("/*__VOOL_APPEARANCE_JS__*/", APPEARANCE_JS, 1).replace(
        "</body>", "<style>" + LOCAL_MODEL_PICKER_CSS + "</style>\n<script>" + LOCAL_MODEL_PICKER_JS + "</script>\n" + render_addon_store_fragment() + "\n" + render_settings_fragment() + "\n" + render_wallet_fragment() + "\n" + render_settings_extras_fragment() + "\n" + render_calendar_settings_fragment()
        + "\n" + render_x_social_fragment() + "\n" + render_my_things_fragment() + "\n" + render_routines_fragment() + "\n" + render_notification_settings_fragment() + "\n" + render_chat_import_settings_fragment() + "\n" + render_drop_settings_fragment() + "\n" + render_lend_fragment() + "\n</body>", 1
    )
    tag, direction, bootstrap = _ui_locale_head(ui_locale)
    # The same VOOL mark the chat tab uses, inline, so the Settings tab is recognisable and the
    # browser does not request a /favicon.ico that is not served.
    from base64 import b64encode
    from pathlib import Path

    logo = Path(__file__).with_name("assets") / "vool-logo-dark.png"
    logo_uri = ("data:image/png;base64," + b64encode(logo.read_bytes()).decode("ascii")) if logo.is_file() else "data:,"
    return (
        page.replace("__PANEL_LABEL_KEYS__", _panel_label_keys(page))
        .replace("__SETTINGS_MODEL__", model)
        .replace("__VOOL_LOGO_URI__", logo_uri, 1)
        .replace("__LANGUAGE_CATALOG__", catalog)
        .replace("__KEY_PROVIDER_GUIDE__", json.dumps(provider_key_guide(tag), ensure_ascii=False).replace("<", "\\u003c"))
        .replace("__CONNECTIONS__", json.dumps(connections_catalog(tag), ensure_ascii=False).replace("<", "\\u003c"))
        .replace("__PAGE_BUILD_COMMIT__", str(build_commit or "").strip())
        # The i18n bootstrap must run before the page's own script: it defines VOOLT.
        # The shared poll scheduler (window.VoolPoll) comes next, before the page's own script and
        # every appended fragment, which register their reads with it.
        .replace(
            "<script>\nconst MODEL",
            bootstrap + "\n<script>" + POLL_SCHEDULER_JS + "</script>\n<script>\nconst MODEL",
            1,
        )
        .replace('<html lang="en">', f'<html lang="{tag}" dir="{direction}"{appearance_html_attrs(appearance)}>')
        .replace('<div id="backRow">', _LOCALE_BLOCK + '<div id="backRow">', 1)
        .replace('<p class="loc-note" id="uiLocaleCoverage"></p>',
                 f'<p class="loc-note" id="uiLocaleCoverage">{_locale_coverage_note(tag)}</p>', 1)
        # English: the help names the real place of the answer-language control, as a link. The keyed
        # catalog text ("…in the operator profile") points at a place that does not exist; other
        # locales keep their translation until the catalog carries the corrected sentence.
        # English gets the same sentence with a working link; other languages get the catalog's
        # translation of it (a catalog message carries no link markup).
        .replace(_LOCALE_HELP_KEYED, _LOCALE_HELP_EN if tag == "en" else _LOCALE_HELP_KEYED, 1)
    )
