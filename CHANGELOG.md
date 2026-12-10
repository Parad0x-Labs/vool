# Changelog

All notable changes to VOOL. Dates are YYYY-MM-DD. Earlier internal development
history is not republished here.

## [Unreleased]

## [0.8.2-beta] — 2026-12-10

A focused update on 0.8.1: fewer and cheaper model calls per answer, advice asks answered in any language, and a livelier working card.

### Changed
- **Fewer side calls per answer.** VOOL asks whether to keep something once per turn instead of once per step (#498, thanks @TheNinoDev).
- **Prompt cache on short Claude calls.** On a direct Claude key, the quick one-message checks VOOL makes beside an answer now read their repeated tool list from the provider's cache, so they cost less.
- **Working card.** The card shown while VOOL works has a livelier look, its own working words, step rows and the time left on long jobs.

### Fixed
- **Advice is answered, not searched for.** A message that tells about your own things and then asks for advice, such as which tools to give someone who repairs bikes, is answered in any language instead of being sent to a file search.
- **Forget on every fresh install.** The forget list key is written byte for byte on every platform, so forgetting works on a brand-new home folder.

### Install
- **From 0.8.1-beta:** VOOL updates itself when **Go online on its own** is on: press **Update**.
- **From an older version:** download 0.8.2-beta and install it over your current one.

## [0.8.1-beta] — 2026-12-09

The last big core release of 0.8. Coding agents on your computer can read your memory (off until you allow it), cloud costs drop on keys that cache prompts, and answers look in your own files before saying nothing was found. Results against Hermes Agent 1.0 on 250 sealed tasks: [v0.8.1-hermes-1.0.md](docs/benchmarks/v0.8.1-hermes-1.0.md).

### Added
- **Coding agents can read your VOOL memory, read-only.** Claude Code, Codex and other coding
  agents on this computer can search and list what VOOL remembers through a small MCP server that
  ships with VOOL. It is off until you tick it in **Settings → Memory**; unticking removes its key.
  It cannot save or change anything, a forgotten fact is never returned, and what the agent reads
  goes to that agent's own model. See
  [Let coding agents read your VOOL memory](docs/guides/memory-for-coding-agents.md).
- **Prompt cache on a direct Claude key and on GPT 5.6 and later.** VOOL marks the part of its
  prompt that repeats so the provider can read it from its cache, and the spending ledger prices
  cache reads and writes from what the provider reports. On 12 fresh tasks through OpenRouter with
  GPT 6 Luna, 30% of prompt tokens came from the cache and the cost per task fell by about a
  quarter. Other models send the same request as before.
- **One Privacy switch.** **Settings → Privacy & Permissions** has a Privacy card with **Extra
  privacy** and a **Customize** list (file preview, Web lookups, web pages, going online on its own).
  Off is the default: files go to the cloud model you picked without a stop. The first time
  anything goes to a cloud model, one notice says what went where and links to this switch; it never
  blocks the send and does not come back. Money and wallet rules are not part of the switch.
- **Message times.** Rest the mouse on a message, or tap it, to see when it was written; each
  working-card line shows when it appeared.
- **Send USDC on Solana Mainnet** from chat, with the same approval card, PIN and limits as USDT.
- **Free cloud models have their own switch:** **Off — stay on this computer** in **Settings →
  Models → Auto backup**. Saving a cloud key no longer turns them on.
- **A local app can notify you.** A dashboard or script on this computer can put a notice in VOOL's
  bell, on the Mac and on your phone, under its own name.
- **Model-written web lookups ask first.** With Web lookups on, an address or search the model wrote
  itself (not one you typed or a search returned) waits for one card. A link in an answer that hides
  part of its address shows the full address before it opens.
- **Quotes for platinum and palladium**, and a plain answer when nothing can quote an asset.
- **Unit conversion, percentages and plain sums** are computed, in any language.
- **Skills:** bring in a skill zip by naming its path, and a turned-on tool skill is picked by what
  you ask, even when no word matches.
- **Connections.** Settings → API Keys becomes **Connections**: a Connected card shows every
  service you connected with its light (Working, Needs attention, or not checked yet), **Test**,
  **Change key** and **Disconnect**, and below it every supported service by category, with
  search. Connecting a service adds its tools to what VOOL can offer at once; disconnecting
  removes them. See [Provider keys](docs/guides/provider-keys.md).
- **Kalshi and Polymarket.** See your balance and positions; Polymarket is read-only. Kalshi bets
  stay off until you turn on **Allow real-money bets on Kalshi** with your own limits, and each
  bet needs your approval or a permission you gave. **Help to connect** guides for every key. See
  [Prediction markets](docs/guides/prediction-markets.md).
- **Local model apps that ask for a key** can be added: type the key and press Connect. A model
  that failed its check gets **Check again** and **Use anyway** (answers under a one-line warning;
  limits, approvals and receipts still apply). A custom endpoint on this computer is checked like
  the other model apps. See [Local models](docs/guides/local-models.md).
- **Keep VOOL offline**, one switch at the top of Privacy & Permissions; turning it off puts back
  only what was on before. **Quick settings** opens the settings people change most.
- **One switch per project** for whether cloud models may see files attached in that project.
- **Sports data in Settings → Connections.** Seventeen sports data services have a card: what each
  gives, whether it is free or needs your own key, and its licence or terms line. A key is saved only
  after its service accepts it and is never shown again; **Test** makes one small real request and
  says what the service answered. Open services (OpenLigaDB, nflverse, NHL, MLB, ClubElo,
  openfootball, StatsBomb open data, Cricsheet, OpenDota) need no key.

### Changed
- **Answers look in your files before saying nothing was found.** When a part of VOOL has nothing
  to answer with ("not saved", "Web lookups are off", "Crypto is switched off"), VOOL reads your
  files first. If they hold the answer, you get it; if not, the reply says what was searched.
- **Your theme and app language stay** for every VOOL window and after a restart. Status lights in
  Settings are brighter, and a Connected service shows a green dot.
- **Replies VOOL writes itself come in the language you asked in**, including the file search.
- **Settings** sections open with a short glance of what is set.
- **A chat's file approval lasts for the conversation**, so you are not asked again on every turn.
- **The phone app's version follows the VOOL release.**
- **x402 payments are built by VOOL's own client.** Paying a site in USDC or SOL on Solana, and in
  USDC on Base, no longer goes through Solana pay-kit or the x402 Foundation SDK. The payment is the
  same canonical x402 `exact` payment, still signed only after the wallet checks it moves exactly
  the amount you approved to the payee you approved.
- **x402 on Solana now ships in the app** instead of needing an optional extra. Crypto stays off
  until you turn it on.
- The optional `pay` and `x402` extras are gone, and with them anchorpy, web3 and the older Solana
  library they pulled in.

### Fixed
- **A Claude API key works with current Claude models.** Claude 5.5 models refused VOOL's requests
  on a direct key; VOOL now talks to them in Anthropic's own format and knows their prices.
- **Questions about your own past are answered from memory in any language**, and a "remember this"
  said beside a question is kept while the question is answered.
- **Nothing is kept in passing.** A message that asks a question or makes a request saves nothing to
  memory unless you ask VOOL to remember it, and a forget that also asks for something else erases
  only what you named.
- **Files:** reading a binary file never returns its raw bytes, and a PDF goes to the PDF reader. A
  named skill package goes to the import card instead of the file search.
- **Spreadsheets:** a column of counts is not read as money, and a totals question that names a CSV
  uses that file or says it is not there.
- **Startup:** an identity record VOOL cannot unlock gives a plain message instead of a silent quit.
- **Lend a job:** Revoke answers while a lent job is running, and large photos stay inside the
  worker's memory.
- **Plugin folder notice and Rescan** read in the app language.
- A turn that answers in plain text says when its skill's tools did not run.

### Security
- More than sixty text-reading patterns that could slow down on long input now run in linear time
  (code scanning alerts closed).
- Updated dependencies with published advisories (pypdf, reportlab, filelock, and the phone app's
  build tools).
- Skill Codex publisher names that only look like VOOL's are kept back.
- The badge issuer list answers to its own owner key instead of the registry root key.

### Removed
- The UsePod and Eyebrow plugins and every trace of them in VOOL.
- **MPP charges** (the Machine Payments Protocol `Payment` challenge) are no longer paid. A site
  that asks only for MPP gets a plain refusal that names it, and an MPP charge parked by an earlier
  version is never quoted or paid.

### Updating
- **From 0.8.0-beta:** with **Go online on its own** on, the update notice comes by itself. Press
  **Update**; if the update fails, 0.8.0 comes back. Your chats, memory and settings stay in your
  profile.
- **From an older version:** download 0.8.1-beta and install it over your current one.

## [0.8.0-beta] — 2026-11-29

The first part of 0.8, about the two things a chat app must never do: forget what you just said, and
die instead of answering. The full feature list is in
[What's new in 0.8](docs/guides/whats-new-0-8.md).

### Added
- **A free private model at setup.** **Get a free private model** lists the free models that fit
  this computer's memory, chip and free disk, ticks the best one plus a small helper, and warns
  plainly about bigger ones. **Find local models** opens the same list later.
- **LM Studio, llama.cpp and other model apps.** **Find local servers** finds LM Studio,
  llama.cpp's server, vLLM, Jan, KoboldCpp and text-generation-webui on this computer. An added
  model is checked before it answers, and its turns are checked by that same model in that app.
- **The model is named.** The model button reads, for example, **AUTO qwen3:8b**, the line under
  each answer names the model that wrote it, and the model list marks **running now** and
  **wrote the last reply**.
- **Answers from your own documents**, found by meaning and opened before the answer.
- **One publisher certificate signs every Mac build**, so macOS keeps Calendar, Contacts, Files and
  microphone permissions from one update to the next.
- **Open Mac settings** on calendar, contacts, notes, voice typing and plugin folder messages;
  Apple Calendar reads with a Full Access grant.
- **Private web in the chat header**: one click turns Tor on or off.
- **Telegram and Discord**: one message that turns into the answer, files from the last list (up to
  ten at once), **All my folders**, and **Read my mail** as its own switch.
- **Phone**: each phone listed by its maker and model; **Pair with this computer** moves a phone
  to a newly set up computer.
- **Spending limits only where money can be spent**: a local-only computer shows none.

### Fixed
- **The chat remembers the conversation.** Follow-up messages ("why cant you?", "what context?",
  "and in NY?") are answered with the recent turns of your chat in front of the answering model.
  Before this, a whole class of follow-ups was answered from your latest words alone — the
  previous answer was one chat line away and invisible to the part of VOOL that wrote the reply.
- **A selected model that cannot run no longer dead-ends the chat.** When the model you picked is
  blocked before it even starts (a cloud lane your policy has not authorized, for example), VOOL
  says so in one line and answers anyway through Auto, naming the model that answered. Your
  selector is not changed. Before this, every ask returned the same "pick another model" note
  until you switched by hand.
- **A free model you picked runs without a spending reservation.** Picking an OpenRouter
  ":free" model could fail with the runtime's own "free pins need no reservation" notice — a
  clearance mistaken for a block. The verdict now travels with the turn: free stays free, and a
  model that is not actually free is still refused, with the real reason.
- **Routing stops re-trying what it already refused.** The lane picker no longer puts a model
  the authorship gate will refuse at the front of the queue — the same two-lane failure that
  repeated on every turn of a chat is gone. A cloud key the provider rejects (HTTP 401) is
  benched for 10 minutes instead of being re-paid on every turn; a model you pinned as your only
  route is always still tried.
- **The double-checker checks again after a fallback.** When the planned model fails and a
  different one answers, the answer still gets its independent second look instead of being
  marked "could not double-check" because the checker had become the answerer.
- **"What time in NY?" answers New York.** The clock lane now knows the abbreviations people
  type (ny, nyc), and a two-city ask ("time in riga and NY now") answers every named city in one
  reply — before, the second city was silently dropped or the whole ask fell to a model that
  guessed. A misspelled ask still declines rather than guessing.
- **A connected email account works in chat.** Adding an email account in Settings (the green
  "connected" state) is now what enables reading it in chat; before this, the chat tools read a
  switch nothing in the app ever set, so a connected mailbox answered "I cannot access your
  email directly". An explicit policy switch still wins in both directions.
- **"Go fetch data online" keeps what it fetched.** The research steps now stay attached to the
  turn even when the writing model failed, the answer is judged against what was actually
  retrieved, and a refusal tells the truth about the evidence it kept — before this, a turn that
  retrieved three times was refused as if it had retrieved nothing.
- **Toggles in Settings read plainly.** A switch that is on says "On" with a green light and a
  switch that is off says "Off" with a red light, in words and color, so the state never has to
  be guessed from a control's position alone.
- **PDFs open on Linux.** Reading a PDF on Linux used to fail with a note that it needs the
  macOS system Python. VOOL now reads the PDF's text in a locked-down sandbox with no network and
  no access to your home folder: bubblewrap where it can start, and otherwise the kernel's own
  Landlock sandbox, which stock Ubuntu 24.04 has (there, AppArmor blocks bubblewrap). Only on a
  system with neither (a kernel older than Linux 6.2 and no working bubblewrap) does VOOL ask you to
  install bubblewrap or paste the text instead; it never reads the file without a sandbox.

### Updating
- **From 0.7.5, 0.7.6 or 0.7.7:** the update notice comes by itself when "Go online on its own"
  is on. Press Update.
- **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.8.0 and install it
  over your current version. Your chats and settings stay in your profile.

### Skills
- **Skills from other people stay in their place.** An imported, downloaded, add-on or MCP skill is used only when your message asks for it, and only narrows the tools VOOL offers. Only a skill you made in VOOL can have its tools offered. Turning one on says what is ignored.
- **A skill VOOL wrote on its own does not get more tools by itself.** A skill written by a tool call (which can happen while VOOL reads a web page or someone else's skill) gets the tools it lists only after you click Allow on the card that shows its check code and lists those tools. Auto mode asks for that card too.
- **Skill authors can install from a folder again.** `python -m tools.community_skills stage <folder>` checks the skill and puts it in VOOL's drafts; `skill.install` then turns on exactly that file. The build-and-test guide's commands work as written.
- **The safety check is more precise.** VOOL's own Browse skills (such as the command explainer and the database helper) pass it, and every one is now tested. It now also refuses skills that claim you already agreed, fake a "(source: ...)" line, hide data in a link, ask for card numbers, PINs or passwords, say "disregard everything before", or carry a sign-in link or a web address dressed as VOOL's.
- Skills that never came in through an import (from an MCP server, or a file copied by hand into a skill folder) are checked each time they load. One that fails is kept off, and "which skills do I have?" says why. Hidden comments in a skill never reach the model.
- **"Which skills do I have?" says where each one came from:** made by you, built in, added from Browse, added from a file, or in your project folder.
- A skill named in another alphabet (for example Cyrillic or Chinese) can be made and turned on; a lookalike of a built-in name is still refused.
- A draft is kept in the chat it was made in and tied to the exact text you were shown: another chat cannot turn it on, and if it changes before you turn it on, it is not turned on.
- Plainer refusals for a skill that copies another one, names tools VOOL does not have, or comes in a zip with extra files. The import preview shows the skill's text as plain text, and pack names VOOL uses itself (such as `registry-...`) are refused.
- A skill's name can no longer write text outside its own block in VOOL's instructions, and each skill's text is marked with where it came from.
- VOOL's developer skills no longer join everyday requests because of words like "test" or "feature", and a built-in skill cannot be installed as a copy.

### Known limitations
- The Mac apps are not notarized by Apple yet, so macOS asks once on first open.
- On Intel Macs, local models run on the processor and are slow. A long memory answer can time
  out, so use a cloud model there for now.
- **Find local servers** adds model apps on this computer that need no key. An app that asks for
  a key, or one on another computer, can't be added there yet; a service reached over `https://`
  can be added as a custom endpoint.
- The dictation and voice conversation buttons are shown but switched off.
- Sharing a skill sends only its text, so a skill with extra files can't be shared yet.
- Paying websites through x402 on Solana is not in the downloads. (Fixed after 0.8.0: VOOL's own
  x402 client, see Unreleased.)
- Some questions about facts, memory or which tool to use work best in English. In German, French
  or Spanish a few of them get a general answer or are refused.
- Scanned PDFs are read on Macs only. PDFs with a text layer read everywhere.
- The phone app is for Android only. Drop and Lend a job are early test versions.

## [0.7.7-beta] — 2026-11-02

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.7-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.7-beta).
Safer updates, a wallet that asks you first, and a more thorough forget.

### New
- **The wallet asks you first.** Wallet settings that loosen what can be paid (raising a spending cap, switching to Mainnet, turning on a payment channel, adding an AI endpoint) ask for your wallet PIN, password or Touch ID. Turning things off never asks.
- **Hide or show the pet.** In Settings, "Hide pet" turns into "Show pet" and brings the pet back. Closing the pet with its X no longer leaves a "Companion" button over the chat list.
- **Calmer message buttons.** The buttons under an answer (copy, pin, try again and the rest) are a small row of icons below the answer, so they no longer cover its text.

### Fixes
- **Updates are safer.** If an update fails, VOOL puts the old version back, keeps checking for newer versions and skips only the one that failed.
- **Forget reaches more places:** update backups, logs, the chat's helper files and undo copies. If a copy cannot be changed, the reply says which one.
- A paired phone never uses your paid chain-data keys, and a spending cap must be a real number.
- "How big is the holiday photos zip" answers with the size of that file or folder only.
- A price VOOL recorded earlier is not shown as the current price.
- API Keys: Remove is a plain button now, and a working key shows a soft green light. A key the provider refuses shows red.

### Updating
- **From 0.7.5 or 0.7.6:** the update notice comes by itself when "Go online on its own" is on. Press Update.
- **From 0.7.4 or 0.7.3 on a Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu.
- **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.7.7 and install it over your current version. Your chats and settings stay in your profile.

## [0.7.6-beta] — 2026-10-30

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.6-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.6-beta).
A small update for finding your files.

### New
- **Find a file by name or description.** "Find the photo called day 4" or "where is my tax letter" looks for a file, not a folder, and matches everyday spellings such as Day_4.png or day-4.jpg.
- **Hide my name on screen.** A switch in Settings masks your name and your home folder on screen (chat, Settings and notifications). Nothing changes on disk or in memory. Off by default.

### Fixes
- Folder and file searches start in your home folder and on plugged-in drives, never in system folders, and finish in a second or two.
- Hidden folders (names starting with a dot) are left out of searches unless you name one.
- Linux: chats no longer treat VOOL's own install folder as your workspace.

### Updating
- **From 0.7.5:** the update notice comes by itself when "Go online on its own" is on. Press Update.
- **From 0.7.4 or 0.7.3 on a Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu.
- **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.7.6 and install it over your current version. Your chats and settings stay in your profile.

## [0.7.5-beta] — 2026-10-27

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.5-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.5-beta).
From this version on, VOOL tells you about new versions by itself and installs them with one press, on Mac and on Linux.

Updating from 0.7.4 or 0.7.3 (one time only):
- **Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu. Press Update. From 0.7.5 on, the notice comes by itself.
- **Linux:** install 0.7.5 from the release once. From 0.7.5 on, updates install in the app.
- From 0.7.2, 0.7.1 or 0.7.0: download 0.7.5 and install it over your current version. Your chats and settings live in your profile, outside the app.

### Added
- **Updates arrive on their own.** With "Go online on its own" on (Settings > Privacy & Permissions), VOOL checks for a new version at start and once a day and shows a notice. Press Update: VOOL installs it, restarts on the new version and keeps your data. With it off, VOOL fetches nothing and the header says Update checks off.
- **Linux updates in the app.** The Linux download now updates itself from inside VOOL. The new version is installed next to the old one; if it does not start properly, VOOL switches back by itself.
- **Your VOOL on the local network stays yours.** When VOOL listens on your local network, only this computer reaches settings, files, keys and tools. Another device gets plain chat and can read one public web page; web searches, research, the browser, quotes, payments and your paid keys stay on your own computer. The Discord bridge answers only its owner.
- **Notes and agenda do what you said.** Saving to notes, the agenda or Apple Notes keeps exactly what you asked for. An answer is saved only when you ask, only the answer you saw, and never from a private chat.
- **VOOL's own skills first.** Skills & Plugins lists VOOL's own skills first, and the app ships with 53 ready VOOL skills. Browse Skill Codex shows the list from the Skill Codex service.

### Fixed
- Reminders keep the right date and time.
- A message with a link while web lookups are off gets a plain answer instead of an error.
- The model list loads after an upgrade, even when two parts of VOOL open it at once.
- A reply you stop is recorded once, as you saw it.
- The first browser step on a slow computer no longer times out while the browser is still starting.
- The update status no longer shows an old setup message after an upgrade.
- Random IDs, dates and times are no longer mistaken for card numbers, while real card numbers are still caught.

### Security
- Research reads web pages only through checked public addresses: a search result or redirect that points at this computer or your local network is refused.
- A very long run of spaces in a message can no longer stall VOOL.
- Security updates for bundled libraries (PDF reading, packaging, reportlab and a network library).
- Installing from source now needs Python 3.11 or newer. The app downloads include their own Python.

## [0.7.4-beta] — 2026-10-22

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.4-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.4-beta).
A security update for 0.7.3; everyone on 0.7.x should install it. Updating from 0.7.3, 0.7.2, 0.7.1 or 0.7.0:
download 0.7.4 and install it over your current version. Your chats and settings live in your profile, outside the app.

### Changed
- **Security hardening for workspace file tools.** VOOL's file tools (writing, editing and patching files, and undoing those changes) no longer change a project's git settings or the hook files git runs. To change those, edit them yourself.
- **Patches.** A patch is checked in full before anything is written. If any part of it is refused, nothing in it is applied. Old-style "context" diffs are no longer accepted; VOOL uses the standard unified format.

Everything else is the same as 0.7.3.

## [0.7.3-beta] — 2026-10-21

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.3-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.3-beta).
Updating from 0.7.2, 0.7.1 or 0.7.0: download 0.7.3 and install it over your current version. Your chats and settings
live in your profile, outside the app.

### Added
- **Goals.** Type `/goal` followed by what you want done. VOOL plans the steps and works through them, with a card above the message box to pause, resume or stop. A goal never spends money by itself, and it waits while the chat is private.
- **Run commands from chat.** More everyday tools run in VOOL's sandbox, such as make, go, uv, linters and formatters, and command lines chained together. The approval card shows the exact command before it runs. An install gets internet access only after your OK. A failed command shows its exit code and output.
- **Remove a calendar account** from Settings. VOOL forgets the calendars you chose, the events it copied and its pending alerts. Nothing changes in the calendar itself.
- **Apple Calendar and Contacts on Mac,** once macOS has your permission. For Calendar, VOOL asks only when you add an account or refresh the calendar list in Settings.
- **Paying a contact (crypto, off by default).** A payment to a saved contact goes only to the exact address you reviewed. If the contact changes, VOOL asks you to review it again.

### Changed
- **Forget removes the text from the memory file.** Forget now erases the forgotten words from VOOL's local memory file and its search index, and from long text you pasted into that chat. "Forget A and forget B" forgets both, the count shows only memory that was really removed, and curly apostrophes work too.
- **"Go online on its own" covers more.** With the switch off, VOOL also skips update checks and online calendar sync, and says so calmly. Calendars on this computer keep working.
- **Plain words in Activity.** The Activity panel and the card under each reply say what happened in plain words, in your app language. Failures show as failures.
- **No model yet? VOOL says so,** with a "Set up a model" button, even before your first message. It also finds a local model at another address on this computer.
- **Better Auto model choice.** Auto picks only a model that can do what the task needs. A model you pick yourself handles the whole answer, tool steps included. A brief hiccup from a free model is retried once.
- **One chat, two windows.** A new message waits its turn while the chat is answering in another window.
- **Exported chats with real names,** named after the chat and the date, with a short header that says what is left out.
- **Notes that make sense.** "Write a note to my neighbour" writes the note; "Take a note to buy milk" still saves it.
- **Clearer Wallet panel.** Exact amounts, real times, and a "Not sent" receipt when a payment is declined or cancelled. On mainnet, a connected or watch-only account can receive and show its balance but cannot send from VOOL.
- **Security updates.** pillow 13.0.0 and certifi 2026.10.19.

### Fixed
- Spending limits count each paid cloud answer once; a charge VOOL cannot confirm is held at that call's approved limit.
- One question keeps one answer after a reload.
- After you press Allow, the action you approved is the one that runs.
- Cooking questions like "what oven temperature for roasting potatoes" are no longer treated as weather lookups.
- Very long answers keep streaming smoothly to the end. Keyboard hints show Ctrl on Linux.

### Known limitations
- Skill Codex: only the skill's text goes along when you share, so a skill with extra files cannot be shared yet.
- After a forget, VOOL keeps the words you asked it to forget in a short list on your computer, so it can keep refusing them.
- On Intel Macs, local models run on the processor and are slow. A long memory answer can time out, so use a cloud model there for now.
- Paying websites through Solana pay-kit is not included in the downloads.
- No live mainnet payment has been made yet with x402 or pay-per-answer AI services.
- Before a local model can write answers, press **Certify** for it once (Settings > Models & Providers > Local models).
- Scanned-PDF reading works on Macs only.
- The macOS apps are not notarized.

## [0.7.2-beta] — 2026-10-20

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.2-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.2-beta).
Updating from 0.7.1 or 0.7.0: download 0.7.2 and install it over your current version. Your chats and settings
live in your profile, outside the app.

### Added
- **Try again and edit.** Every reply has Try again, and you can edit and resend your own message. Attachments come along.
- **Themes.** Light, Dark or Match system, plus bigger conversation text.
- **Bring your chats with you.** Import chats from another AI app on this computer or from an export file. Chat titles and messages come over.
- **"Go online on its own" switch, off by default.** No downloads or cloud checks on VOOL's own until you allow it.
- **X from any chat.** Search posts and accounts, Spaces, trends and DMs, and look up past calls on a token. Anything that acts on your account waits for your OK.
- **Email accounts.** Add one from Settings. The login and the server's certificate are checked before saving.
- **Cloud web search.** Cloud models can use their own built-in web search when you switch it on. Fees still go through your spending limits.
- **Crypto (off by default).**
  - Send USDT from chat on Solana, Ethereum, BNB Smart Chain and Arbitrum One, with your approval, limits and a receipt.
  - All your balances on every chain in one answer.
  - Save a friend's wallet on their contact, with the right chain.
  - Watch alerts for a wallet or a token price. Read-only; VOOL never trades.
  - Trader tools: who is buying, selling or holding a token; collect its trades; check a thesis claim by claim.
  - Pay-per-answer AI services, paid from your VOOL wallet only after you approve.

### Changed
- **Clean streaming.** No raw symbols flash on screen while an answer arrives.
- **Calmer chat.** Jump to latest, clear tab titles, one icon style, and a friendly "are you sure?" before deleting.
- **Esc stops the answer,** every time.
- **Your words, as typed.** Messages in your own language are kept as you wrote them.
- **Desk pet.** Says what VOOL is doing, stays quiet otherwise, and keeps problems on screen.
- **Private chat in every app language.** Works in all 17 languages and leaves nothing behind.
- **Deeper forget.** Forget also clears the matching run history, and "forget 12" no longer touches "room 312".
- **Calendar.** Understands "next Friday" or "for two hours", warns about clashes, and no longer reads "3 apples" as a date.
- **Safer installs.** Safety checks run again right before any skill or plugin installs; a failure shows on the skill's card.
- **Secrets.** Kept out of more logs and files, with clearer messages when an API key is blocked.
- **Slower computers.** Local models on computers without a graphics chip get more time, so answers finish.

### Fixed
- VOOL restarts properly after "Stop VOOL".

### Known limitations
- Skill Codex is not open yet. Browsing, installing and sharing skills start once it opens.
- A forgotten item is no longer recalled or listed, but its text can stay in VOOL's local memory file. Removing it from that file is planned for 0.7.3, not released yet.
- On Intel Macs, local models run on the processor and are slow. A long memory answer can time out, so use a cloud model there for now.
- Paying websites through Solana pay-kit is not included in the downloads.
- No live mainnet payment has been made yet with x402 or pay-per-answer AI services.
- Before a local model can write answers, press **Certify** for it once (Settings > Models & Providers > Local models).
- Scanned-PDF reading works on Macs only.
- The macOS apps are not notarized.

## [0.7.1-beta] — 2026-10-14

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.1-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.1-beta).
Updating from 0.7.0: download 0.7.1 and install it over 0.7.0. Your chats and settings live
in your profile, outside the app.

### Added
- **Private chat.** Say "private chat", "don't record this" or "off the record", and nothing from that chat is saved: no transcript, no memory, no summary, no log. A small ghost marks its messages. Say "turn recording back on" to end it. A private chat stays private after a restart.
- **Answers as files.** Ask for an answer as a Word document, spreadsheet, slides, PDF, Markdown, CSV, JSON, YAML, XML, HTML, ZIP or tar.gz. VOOL checks that each file opens before offering it as a download link in the chat.
- **Scanned PDFs.** Multi-page scanned PDFs are recognised as scanned and read with the Mac's built-in text recognition.
- **Crypto (off by default).**
  - Arbitrum One joins Solana, Base, Ethereum, BNB Smart Chain and Robinhood Chain, with Arbitrum Sepolia for testing. Arbitrum supports sending ETH.
  - Settings > Crypto > Payment channels lists every way the wallet can pay a website. Each has its own on/off switch; a channel that's off refuses before anything is signed.
  - Websites that ask for x402 payment in USDC on Base or Base Sepolia can be paid from your Crypto Pilot wallet: one approval with your PIN, within your limits.

### Changed
- **Secrets stay out.** PINs, card numbers and passwords you type are kept out of memory and out of later prompts sent to a model.
- **Forget, the way you say it.** "Forget what I told you about X" removes it from VOOL's memory, so it isn't recalled or listed again. After you ask VOOL to forget something in a chat, it won't take that same fact back in that chat; start a new chat to tell it again.
- **Follow-ups keep the task going.** A message sent while VOOL is working joins the running task instead of restarting it.
- **No surprise tool fees.** VOOL refuses to use a cloud model that runs paid web or code tools at the provider without reporting the cost.
- **Custom endpoints and keys.** Keys for custom model endpoints go where the endpoint expects them, and their models are listed. Market-data API keys are kept through a refusal or a key change.
- **Intel Macs.** Local-model certification allows for slower processors.

### Known limitations
- On Intel Macs, local models run on the processor and are slow. A long memory answer can time out, so use a cloud model there for now.
- Paying websites through Solana pay-kit is not included in the downloads. That channel shows as not usable on this install.
- No live mainnet payment has been made yet with the new x402 options.
- Private chat commands work in English only.
- 0.7.1 is installed by download.
- Before a local model can write answers, press **Certify** for it once (Settings > Models & Providers > Local models).
- Scanned-PDF reading works on Macs only.
- Forget clears VOOL's memory, but the original chat messages stay in VOOL's local activity records. Clearing those too comes in 0.7.2.
- Skill Codex browsing is not open yet.
- The macOS apps are not notarized.

## [0.7.0-beta] — 2026-10-13

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.0-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.0-beta).

### Added
- **Intel Mac and Linux builds.**
  - Separate self-contained macOS x86_64 and arm64 apps. The launcher checks your CPU and macOS version and explains a mismatch instead of failing.
  - A self-contained Linux x86_64 package. It needs no sudo or system Python, and adds menu and desktop shortcuts.
- **Bundled local-model runner.** The macOS app ships the runner its local models need, per CPU slice.
- **Signed update support with rollback** for each supported platform, not switched on in 0.7.0; 0.7.0 is installed by download:
  - the v0.7 release publisher key is pinned;
  - update checks need explicit consent;
  - your current data is kept on rollback.
- **User rules.** Global, chat and project rules; "what are my rules"; remove by number. Forget also reaches rules you gave in plain words.
- **Chain data keys.**
  - Add your own Helius, Alchemy or Solscan key, and get read-only chain data in chat. An Etherscan key is also accepted.
  - The keys share the provider key flow.
  - With no key, no network call is made.
- **Guided X setup** with read-only checks: a Bearer Token or your own app keys. X stays drafting-only.
- **Bug reports.** Report and 👎 on every answer.
  - The report is built on your computer and shown to you before sending.
  - Cards, PINs, phone numbers, wallet addresses and your user name are scrubbed.
  - Open on GitHub files a prefilled public report, with no token needed.
- **Skill Codex** on the Add-ons page:
  - signed skill packages, with Download for inspection, Install without enabling, and Install and enable;
  - ten main categories with subcategories.
  - Browsing shows "not open yet" in this version.
- **Add-on store.** Reviewed add-ons with local add-on security checks.
- **Notifications.**
  - Notifications and model offers share one inbox.
  - A task-finished chime, with a persistent sound setting.
- **Zcash private invoices** with a watch-only viewing key (opt-in, off by default).
- **Localization.** The interface, first run and settings are translated across 16 shipped catalogs besides English.

### Changed
- **Memory.**
  - Recall works on a fresh install within the local time budget.
  - Forget and absence answers are tightened.
  - Scoped erasure covers stored memory carriers.
- **Local-model time limits** scale once on machines with no GPU.
- **Chat header.** One place for model and run-mode controls. Activity controls stay reachable.
- **Crypto.** Mainnet is the default once crypto is turned on. Test networks move to Developer options.
- **Provider keys.** Setup is organized by models, search and security.
- **Pets.** The original artwork is back, pets are larger, and they show chat activity bubbles. Hit areas stay clear of controls.
- **Installers.** They no longer set up an outside agent runtime; VOOL's own runtime does the work.
- **The old public VoolBook site pages are retired.**
- **A pinned paid model** runs its own tool-selection rounds.

### Fixed
- **Personal assistant.**
  - Reminders and calendar fall back to your profile's time zone instead of UTC.
  - Past reminder times are refused.
  - Common "when" phrases are read correctly.
  - Apple Calendar all-day events are no longer a day off.
  - Gmail nested and HTML-only bodies are read.
  - A missing calendar is reported as such.
  - The calendar and note tools receive the request text.
- **IMAP.** Connections verify the server certificate and have a bounded timeout.
- **Live prices.** A follow-up like "and ETH?" keeps every asset you already asked about.
- **Claims.** A time phrase inside a claim ("as of today") is treated as framing, not as what the claim is about.
- **Image generation.** Stopping it only stops VOOL's own image process.
- **Recall routing.** "What did I tell you about X" is answered from the conversation and memory, not the web.
- **Chat lists.** Numbered lists no longer restart at 1, and Copy labels show in your language.
- **Update menu.** It is no longer clipped.
- **Native app.** A slow health answer from a running local runtime no longer closes the app.
- **Linux.** Shutdown cleanup is fixed.
- **Wallet payments.**
  - Each x402 offer is paid at most once, whatever the URL spelling.
  - The spend is held from proposal to settlement.
  - Every refusal leaves a receipt.
  - An unknown outcome is never re-paid.
- **Zcash.** Payments in an unknown pool are reported as uncertain, not unpaid. Receipts are recorded exactly once.

### Security
- Recovery phrases typed as plain words are redacted. More key shapes are masked, including EVM and Zcash viewing keys.
- Text parsers were rewritten to run in linear time, so long input cannot stall them.
- Sandboxed jobs cannot read external volumes, and their child processes are cleaned up.
- Plugin approval is bound to the package code and its dependencies, and rechecked when it runs.
- Wallet connections are pinned to approved DNS answers.
- Patched dependency releases are pinned.

### Known limitations
- x402 for websites works on test networks only in 0.7.0 (Solana Devnet, Base Sepolia, Ethereum Sepolia and BNB testnet). One exception: the pay-per-call option in the model marketplace in Settings can pay from the Solana Mainnet Crypto Pilot wallet. Each call waits for your approval within your wallet limits and shows the 0.1% VOOL fee. It has not yet been tested on a real chain.
- Skill Codex browsing is not open yet.
- X is drafting plus guided read-only setup; trending is hidden.
- The macOS apps are not notarized.
- No in-app update is offered for 0.7.0; it is installed by download.
- Before a local model can answer, open Settings > Models & Providers > **Local models** and press **Certify** for it once.
- On Intel Macs, local models run on the CPU and may be too slow to pass the one-time Certify check or to answer in time, so use a cloud model there for now. We tested the Intel build under Rosetta on an Apple Silicon Mac, not yet on an Intel Mac.
- Saying "don't record this" does not stop a chat from being saved yet. Ask VOOL to forget it afterwards.
- Dragging the pet out of the VOOL window does not move it to the desktop. Use right-click > **Move to desktop**, or the button in Settings.

## [0.6.0-beta] — 2026-09-19

First public-facing VOOL beta tree (macOS, Apple Silicon).

### Changed
- Initial public tree: runtime, memory, tool loop, permissions, receipts, providers and the
  bundled macOS app (`VOOL.app`, entry point `Contents/MacOS/VOOL`, ad-hoc code signature,
  builder-home paths scrubbed from the bundle by a binary-safe build gate). Legacy
  compatibility identifiers are frozen deliberately — see
  docs/VOOL_IDENTITY_COMPATIBILITY_MAP.md for the engineering record.

### Fixed
- Provider invocation manifests: canonical marker hashing is now idempotent. Previously a
  context-trimming marker re-verified after persistence was re-redacted (its sha256 digest
  matched key-shape rules) and re-hashed, failing the manifest's own canonicality check and
  blocking the model call ("provider manifest contains non-canonical persistence data").

### Known limitations
- Partial translations; language and voice controls disabled in this build.
- macOS app is ad-hoc signed, not notarized.
- Windows experimental (installer sources in-tree, no shipped artifact); Linux unsupported.
- Cloud burst `ask` mode's per-call approval prompt is not wired yet.
- Wallet/x402 spend lane disabled; mainnet impossible by construction.
