---
description: Notable changes to VOOL.
---

# Changelog

Entries are added as builds go out to testers. Newest first.

## 0.8.2-beta — 2026-12-10

Downloads: Apple Silicon Mac, Intel Mac, Linux x86_64 and the Android companion on the
[v0.8.2-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.2-beta). From
0.8.1-beta, VOOL updates itself when **Go online on its own** is on: press **Update**.

* **Fewer side calls per answer**: the keep question is asked once per turn.
* **Prompt cache on short Claude calls**: quick checks beside an answer read their repeated tool
  list from the cache on a direct Claude key.
* **Advice is answered, not searched for**, in any language, also when the message first tells
  about your own things.
* **Livelier working card** with step rows and the time left on long jobs.
* **Forget works on every fresh install.**

## 0.8.1-beta — 2026-12-09

Downloads: Apple Silicon Mac, Intel Mac, Linux x86_64 and the Android companion on the
[v0.8.1-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.1-beta). From
0.8.0-beta, VOOL updates itself when **Go online on its own** is on: press **Update**.

* **Coding agents can read your VOOL memory**, read-only, after one tick in **Settings → Memory**
  ([how](../guides/memory-for-coding-agents.md)).
* **Answers look in your files first.** When VOOL has nothing saved, or a lookup is switched off,
  it reads your files before it answers, and says what it searched when they hold nothing.
* **Prompt cache** on a direct Claude key and on GPT 5.6 and later, so repeated parts of the
  prompt cost less ([details](../guides/provider-keys.md#prompt-cache)).
* **One Privacy switch**, **Extra privacy**, with a **Customize** list. Files go to the cloud model
  you picked without a stop unless you turn the preview on; the first cloud send shows one notice
  ([details](../guides/what-leaves-your-computer.md)).
* **Connections** replaces API Keys in Settings, with **Kalshi and Polymarket**
  ([prediction markets](../guides/prediction-markets.md)) and sports data services.
* **Local model apps that ask for a key** can be added, and a model that failed its check can be
  checked again or used anyway ([local models](../guides/local-models.md)).
* **Theme and app language stay** for every window and after a restart; **message times** on hover
  or tap.
* **Send USDC on Solana Mainnet** from chat; **x402 payments** are built by VOOL's own client and
  MPP charges are no longer paid.
* **Free cloud models have their own switch**; saving a cloud key no longer turns them on.

**Fixes**
* **A Claude API key works with current Claude models.**
* **Questions about your own past are answered from memory in any language**, and nothing is saved
  in passing: a message that asks something saves nothing unless you ask VOOL to remember it.
* **Reading a binary file never shows its raw bytes**, and a PDF goes to the PDF reader.
* **Spreadsheets:** a column of counts is not read as money.
* **Startup:** a profile VOOL cannot unlock gives a plain message instead of a silent quit.
* **Security:** more than sixty text patterns that could slow down on long input run in linear
  time, and dependencies with published advisories are updated.

Results against Hermes Agent 1.0 on 250 sealed tasks, including where Hermes Agent won:
[benchmarks](https://github.com/Parad0x-Labs/vool/tree/main/docs/benchmarks) (page `v0.8.1-hermes-1.0`).

## 0.8.0-beta — 2026-11-29

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.8.0-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.0-beta).
The first part of 0.8 is about the two things a chat app must never do: forget what you just
said, and fail instead of answering.

The new features of 0.8 are on [What's new in 0.8](../guides/whats-new-0-8.md). The biggest:

* **A free private model picked for your computer**, at setup or any time with **Find local models**.
* **LM Studio, llama.cpp and other model apps** on this computer answer in VOOL, checked first.
* **The model is named** on the model button and under every answer, with where it ran.
* **Answers from your own documents**, opened before VOOL answers.
* **Mac permissions survive updates**: every Mac build is signed with the same VOOL publisher
  certificate.
* **VOOL Browser** with Tor or your own VPN, **Drop**, **Telegram and Discord**, **VOOL on your
  phone**, **My things**, **My routines**, **VOOL Doctor**, **Today** and AI spending you can read.
* **Skills and plugins** in one Skill Codex, with ratings, badges and a daily check for removed
  add-ons.

**Fixes**
* **The chat remembers the conversation.** Follow-up messages such as "why can't you?" or "and in NY?" are answered with the recent turns of your chat in view. Before, some follow-ups were answered from your latest words alone.
* **A model you picked that cannot run no longer stops the chat.** If the model you chose is blocked before it starts (for example a cloud model your settings do not allow), VOOL says so in one line and answers through VOOL Auto, naming the model that answered. Your choice in the model menu is not changed.
* **Free models stay free.** A free OpenRouter model you pick runs without a spending check. A model that is not really free is still refused, with the real reason.
* **No more repeating the same failure.** VOOL no longer keeps trying a model it is not allowed to use. A cloud key the provider rejects rests for 10 minutes instead of failing on every message. A model you pinned as your only choice is always still tried.
* **Answers are still double-checked after a fallback.** When the planned model fails and another one answers, the answer still gets its independent second look.
* **"What time in NY?" answers New York.** VOOL knows "ny" and "nyc", and "time in Riga and NY now" answers every city you named in one reply. A misspelled city is still declined rather than guessed.
* **A connected email account works in chat.** Adding an email account in Settings (shown as connected) is now what lets VOOL read it in chat. Before, a connected mailbox could still answer "I cannot access your email directly".
* **Looking things up online keeps what it found.** The lookups stay with the answer even when the writing model failed, the answer is checked against what was actually found, and a refusal says truthfully what was found.
* **Switches in Settings read plainly.** A switch that is on says "On" with a green light, and one that is off says "Off" with a red light.
* **PDFs open on Linux.** VOOL reads a PDF's text in a locked-down sandbox with no network and no access to your home folder: bubblewrap where it can start, and otherwise the kernel's own Landlock sandbox, which stock Ubuntu 24.04 has. Only on a system with neither does VOOL ask you to install bubblewrap or paste the text instead. It never reads the file without a sandbox.

**Skills**
* **Skills from other people stay in their place.** A skill you imported, downloaded or added is used only when your message asks for it, and it can only narrow the tools VOOL offers. Only a skill you made in VOOL can offer tools. Turning one on says what is ignored.
* **A skill VOOL wrote by itself gets no extra tools on its own.** It gets the tools it lists only after you press Allow on the card that shows its check code and those tools. Auto mode asks for that card too.
* **The safety check is more precise.** VOOL's own Browse skills pass it. It also refuses skills that claim you already agreed, fake a source line, hide data in a link, ask for card numbers, PINs or passwords, say "disregard everything before", or carry a sign-in link or a web address dressed up as VOOL's.
* A skill that did not come in through an import is checked each time it loads. One that fails stays off, and "which skills do I have?" says why. Hidden comments in a skill never reach the model.
* "Which skills do I have?" says where each one came from: made by you, built in, added from Browse, added from a file, or in your project folder.
* A skill named in another alphabet (for example Cyrillic or Chinese) can be made and turned on; a lookalike of a built-in name is still refused.
* A draft skill stays in the chat it was made in and is tied to the exact text you were shown. Another chat cannot turn it on, and if it changes before you turn it on, it is not turned on.
* Plainer refusals for a skill that copies another one, names tools VOOL does not have, or comes in a zip with extra files. The import preview shows a skill's text as plain text.
* Skill authors can install a skill from a folder again, and VOOL's developer skills no longer join everyday requests because of words like "test" or "feature".

**Updating**
* **From 0.7.5, 0.7.6 or 0.7.7:** the update notice comes by itself when "Go online on its own" is on. Press Update.
* **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.8 and install it over your current version. Your chats and settings stay in your profile.

## 0.7.7-beta — 2026-11-02

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.7-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.7-beta).
Safer updates, a wallet that asks you first, and a more thorough forget.

**New**
* **The wallet asks you first.** Wallet settings that loosen what can be paid (raising a spending cap, switching to Mainnet, turning on a payment channel, adding an AI endpoint) ask for your wallet PIN, password or Touch ID. Turning things off never asks.
* **Hide or show the pet.** In Settings, "Hide pet" turns into "Show pet" and brings the pet back. Closing the pet with its X no longer leaves a "Companion" button over the chat list.
* **Calmer message buttons.** The buttons under an answer (copy, pin, try again and the rest) are a small row of icons below the answer, so they no longer cover its text.

**Fixes**
* **Updates are safer.** If an update fails, VOOL puts the old version back, keeps checking for newer versions and skips only the one that failed.
* **Forget reaches more places:** update backups, logs, the chat's helper files and undo copies. If a copy cannot be changed, the reply says which one.
* A paired phone never uses your paid chain-data keys, and a spending cap must be a real number.
* "How big is the holiday photos zip" answers with the size of that file or folder only.
* A price VOOL recorded earlier is not shown as the current price.
* API Keys: Remove is a plain button now, and a working key shows a soft green light. A key the provider refuses shows red.

**Updating**
* **From 0.7.5 or 0.7.6:** the update notice comes by itself when "Go online on its own" is on. Press Update.
* **From 0.7.4 or 0.7.3 on a Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu.
* **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.7.7 and install it over your current version. Your chats and settings stay in your profile.

## 0.7.6-beta — 2026-10-30

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.6-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.6-beta).
A small update for finding your files.

**New**
* **Find a file by name or description.** "Find the photo called day 4" or "where is my tax letter" looks for a file, not a folder, and matches everyday spellings such as Day_4.png or day-4.jpg.
* **Hide my name on screen.** A switch in Settings masks your name and your home folder on screen (chat, Settings and notifications). Nothing changes on disk or in memory. Off by default.

**Fixes**
* Folder and file searches start in your home folder and on plugged-in drives, never in system folders, and finish in a second or two.
* Hidden folders (names starting with a dot) are left out of searches unless you name one.
* Linux: chats no longer treat VOOL's own install folder as your workspace.

**Updating**
* **From 0.7.5:** the update notice comes by itself when "Go online on its own" is on. Press Update.
* **From 0.7.4 or 0.7.3 on a Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu.
* **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download 0.7.6 and install it over your current version. Your chats and settings stay in your profile.

## 0.7.5-beta — 2026-10-27

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.5-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.5-beta).
From this version on, VOOL tells you about new versions by itself and installs them with one press, on Mac and on Linux.

Updating from 0.7.4 or 0.7.3 (one time only):
* **Mac:** turn on "Go online on its own" (Settings > Privacy & Permissions), then press Check for updates once in the header update menu. Press Update. From 0.7.5 on, the notice comes by itself.
* **Linux:** install 0.7.5 from the release once. From 0.7.5 on, updates install in the app.
* From 0.7.2, 0.7.1 or 0.7.0: download 0.7.5 and install it over your current version. Your chats and settings live in your profile, outside the app.
* **Updates arrive on their own.** With "Go online on its own" on (Settings > Privacy & Permissions), VOOL checks for a new version at start and once a day and shows a notice. Press Update: VOOL installs it, restarts on the new version and keeps your data. With it off, VOOL fetches nothing and the header says Update checks off.
* **Linux updates in the app.** The Linux download now updates itself from inside VOOL. The new version is installed next to the old one; if it does not start properly, VOOL switches back by itself.
* **Your VOOL on the local network stays yours.** When VOOL listens on your local network, only this computer reaches settings, files, keys and tools. Another device gets plain chat and can read one public web page; web searches, research, the browser, quotes, payments and your paid keys stay on your own computer. The Discord bridge answers only its owner.
* **Notes and agenda do what you said.** Saving to notes, the agenda or Apple Notes keeps exactly what you asked for. An answer is saved only when you ask, only the answer you saw, and never from a private chat.
* **VOOL's own skills first.** Skills & Plugins lists VOOL's own skills first, and the app ships with 53 ready VOOL skills. Browse Skill Codex shows the list from the Skill Codex service.

Fixes:

* Reminders keep the right date and time.
* A message with a link while web lookups are off gets a plain answer instead of an error.
* The model list loads after an upgrade, even when two parts of VOOL open it at once.
* A reply you stop is recorded once, as you saw it.
* The first browser step on a slow computer no longer times out while the browser is still starting.
* The update status no longer shows an old setup message after an upgrade.
* Random IDs, dates and times are no longer mistaken for card numbers, while real card numbers are still caught.

Safety and security:

* Research reads web pages only through checked public addresses: a search result or redirect that points at this computer or your local network is refused.
* A very long run of spaces in a message can no longer stall VOOL.
* Security updates for bundled libraries (PDF reading, packaging, reportlab and a network library).
* Installing from source now needs Python 3.11 or newer. The downloads below include their own Python.

## 0.7.4-beta — 2026-10-22

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.4-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.4-beta).
A security update for 0.7.3; everyone on 0.7.x should install it. Updating from 0.7.3, 0.7.2, 0.7.1 or 0.7.0:
download 0.7.4 and install it over your current version. Your chats and settings live in your profile, outside the app.

* **Security hardening for workspace file tools.** VOOL's file tools (writing, editing and patching files, and undoing those changes) no longer change a project's git settings or the hook files git runs. To change those, edit them yourself.
* **Patches.** A patch is checked in full before anything is written. If any part of it is refused, nothing in it is applied. Old-style "context" diffs are no longer accepted; VOOL uses the standard unified format.

Everything else is the same as 0.7.3.

## 0.7.3-beta — 2026-10-21

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.3-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.3-beta).
Updating from 0.7.2, 0.7.1 or 0.7.0: download 0.7.3 and install it over your current version. Your chats and settings
live in your profile, outside the app.

* **Goals.** Type `/goal` followed by what you want done. VOOL plans the steps and works through them, with a card above the message box to pause, resume or stop. A goal never spends money by itself, and it waits while the chat is private.
* **Run commands from chat.** More everyday tools run in VOOL's sandbox, such as make, go, uv, linters and formatters, and command lines chained together. The approval card shows the exact command before it runs. An install gets internet access only after your OK. A failed command shows its exit code and output.
* **Remove a calendar account** from Settings. VOOL forgets the calendars you chose, the events it copied and its pending alerts. Nothing changes in the calendar itself.
* **Apple Calendar and Contacts on Mac,** once macOS has your permission. For Calendar, VOOL asks only when you add an account or refresh the calendar list in Settings.
* **Paying a contact (crypto, off by default).** A payment to a saved contact goes only to the exact address you reviewed. If the contact changes, VOOL asks you to review it again.
* **Forget removes the text from the memory file.** Forget now erases the forgotten words from VOOL's local memory file and its search index, and from long text you pasted into that chat. "Forget A and forget B" forgets both, the count shows only memory that was really removed, and curly apostrophes work too.
* **"Go online on its own" covers more.** With the switch off, VOOL also skips update checks and online calendar sync, and says so calmly. Calendars on this computer keep working.
* **Plain words in Activity.** The Activity panel and the card under each reply say what happened in plain words, in your app language. Failures show as failures.
* **No model yet? VOOL says so,** with a "Set up a model" button, even before your first message. It also finds a local model at another address on this computer.
* **Better Auto model choice.** Auto picks only a model that can do what the task needs. A model you pick yourself handles the whole answer, tool steps included. A brief hiccup from a free model is retried once.
* **One chat, two windows.** A new message waits its turn while the chat is answering in another window.
* **Exported chats with real names,** named after the chat and the date, with a short header that says what is left out.
* **Notes that make sense.** "Write a note to my neighbour" writes the note; "Take a note to buy milk" still saves it.
* **Clearer Wallet panel.** Exact amounts, real times, and a "Not sent" receipt when a payment is declined or cancelled. On mainnet, a connected or watch-only account can receive and show its balance but cannot send from VOOL.
* **Security updates.** pillow 13.0.0 and certifi 2026.10.19.
* Spending limits count each paid cloud answer once; a charge VOOL cannot confirm is held at that call's approved limit.
* One question keeps one answer after a reload.
* After you press Allow, the action you approved is the one that runs.
* Cooking questions like "what oven temperature for roasting potatoes" are no longer treated as weather lookups.
* Very long answers keep streaming smoothly to the end. Keyboard hints show Ctrl on Linux.

Known limits in this beta:

* Skill Codex: only the skill's text goes along when you share, so a skill with extra files cannot be shared yet.
* After a forget, VOOL keeps the words you asked it to forget in a short list on your computer, so it can keep refusing them.
* On Intel Macs, local models run on the processor and are slow. A long memory answer can time out, so use a cloud model there for now.
* Paying websites through Solana pay-kit is not included in the downloads.
* No live mainnet payment has been made yet with x402 or pay-per-answer AI services.
* Before a local model can write answers, press **Certify** for it once (Settings > Models & Providers > Local models).
* Scanned-PDF reading works on Macs only.
* The macOS apps are not notarized.

## 0.7.2-beta — 2026-10-20

Downloads: Apple Silicon Mac, Intel Mac and Linux x86_64 on the
[v0.7.2-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.2-beta).
Updating from 0.7.1 or 0.7.0: download 0.7.2 and install it over your current version. Your chats and settings
live in your profile, outside the app.

* **Try again and edit.** Every reply has Try again, and you can edit and resend your own message. Attachments come along.
* **Themes.** Light, Dark or Match system, plus bigger conversation text.
* **Bring your chats with you.** Import chats from another AI app on this computer or from an export file. Chat titles and messages come over.
* **"Go online on its own" switch, off by default.** No downloads or cloud checks on VOOL's own until you allow it.
* **X from any chat.** Search posts and accounts, Spaces, trends and DMs, and look up past calls on a token. Anything that acts on your account waits for your OK.
* **Email accounts.** Add one from Settings. The login and the server's certificate are checked before saving.
* **Cloud web search.** Cloud models can use their own built-in web search when you switch it on. Fees still go through your spending limits.
* **Crypto (off by default).**
  * Send USDT from chat on Solana, Ethereum, BNB Smart Chain and Arbitrum One, with your approval, limits and a receipt.
  * All your balances on every chain in one answer.
  * Save a friend's wallet on their contact, with the right chain.
  * Watch alerts for a wallet or a token price. Read-only; VOOL never trades.
  * Trader tools: who is buying, selling or holding a token; collect its trades; check a thesis claim by claim.
  * Pay-per-answer AI services, paid from your VOOL wallet only after you approve.

* **Clean streaming.** No raw symbols flash on screen while an answer arrives.
* **Calmer chat.** Jump to latest, clear tab titles, one icon style, and a friendly "are you sure?" before deleting.
* **Esc stops the answer,** every time.
* **Your words, as typed.** Messages in your own language are kept as you wrote them.
* **Desk pet.** Says what VOOL is doing, stays quiet otherwise, and keeps problems on screen.
* **Private chat in every app language.** Works in all 17 languages and leaves nothing behind.
* **Deeper forget.** Forget also clears the matching run history, and "forget 12" no longer touches "room 312".
* **Calendar.** Understands "next Friday" or "for two hours", warns about clashes, and no longer reads "3 apples" as a date.
* **Safer installs.** Safety checks run again right before any skill or plugin installs; a failure shows on the skill's card.
* **Secrets.** Kept out of more logs and files, with clearer messages when an API key is blocked.
* **Slower computers.** Local models on computers without a graphics chip get more time, so answers finish.
* **Stop VOOL, then start again.** VOOL now restarts properly after "Stop VOOL".

Known limits in this beta:

* Skill Codex is not open yet. Browsing, installing and sharing skills start once it opens.
* A forgotten item is no longer recalled or listed, but its text can stay in VOOL's local memory file. Removing it from that file came in 0.7.3.
* On Intel Macs, local models run on the processor and are slow. A long memory answer can time out, so use a cloud model there for now.
* Paying websites through Solana pay-kit is not included in the downloads.
* No live mainnet payment has been made yet with x402 or pay-per-answer AI services.
* Before a local model can write answers, press **Certify** for it once (Settings > Models & Providers > Local models).
* Scanned-PDF reading works on Macs only.
* The macOS apps are not notarized.

## 0.7.1-beta — 2026-10-14

Downloads for Apple Silicon Macs, Intel Macs and Linux x86_64 are on the
[v0.7.1-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.1-beta).
Updating from 0.7.0: download 0.7.1 and install it over 0.7.0. Your chats and settings
live in your profile, outside the app.

* **Private chat.** Say "private chat", "don't record this" or "off the record", and
  nothing from that chat is saved: no transcript, no memory, no summary, no log. A small
  ghost marks its messages. Say "turn recording back on" to end it. Private chat commands
  work in English only.
* **Secrets stay out.** PINs, card numbers and passwords you type are kept out of memory
  and out of later prompts sent to a model.
* **Forget, the way you say it.** "Forget what I told you about X" removes it from VOOL's
  memory. After you forget something in a chat, VOOL won't take that same fact back in
  that chat; start a new chat to tell it again. The original chat messages stay in VOOL's
  local activity records for now.
* **Answers as files.** Word, spreadsheet, slides, PDF, Markdown, CSV, JSON, YAML, XML,
  HTML, ZIP or tar.gz. VOOL checks that each file opens before offering it.
* **Follow-ups keep the task going.** A message sent while VOOL is working joins the
  running task instead of restarting it.
* **Scanned PDFs** are read with the Mac's built-in text recognition (Macs only).
* **No surprise tool fees.** VOOL refuses a cloud model that runs paid tools at the
  provider without reporting the cost.
* **Custom endpoints and keys** go where the endpoint expects them, and their models are
  listed.
* **Intel Macs.** Local-model certification allows for slower processors. Long local
  answers can still time out there, so use a cloud model on Intel for now.
* **Crypto, off by default.** Arbitrum One joins the supported chains. Settings → Crypto →
  Payment channels has an on/off switch for each way the wallet can pay a website. Websites
  that ask for x402 payment in USDC on Base or Base Sepolia can be paid from your Crypto
  Pilot wallet, one PIN approval within your limits. No live mainnet payment has been made
  with this yet. Solana pay-kit is not included in the downloads.

## 0.7.0-beta — 2026-10-13

Downloads for Apple Silicon Macs, Intel Macs and Linux x86_64 are on the
[v0.7.0-beta release](https://github.com/Parad0x-Labs/vool/releases/tag/v0.7.0-beta).

* **Runs on more computers.** Separate downloads for Apple Silicon Macs, Intel Macs and
  Linux x86_64. The Mac app carries its own local-model runner.
* **Installed by download.** Install 0.7.0 from the release download.
* **Better memory.** VOOL recalls what you told it, forgets on request, and says so when
  there was nothing to forget.
* **Your rules.** Set rules for everything, one chat or one project. Ask "what are my
  rules", and remove one by its number.
* **Personal assistant fixes.** Reminders and calendar use your time zone, past reminder
  times are refused, all-day events land on the right day, and email connections check
  the server's certificate.
* **Chain data in chat.** Add your own Helius, Alchemy or Solscan key for read-only chain
  data in chat. With no key, no network call is made.
* **X.** Draft posts in chat, with a guided setup that checks your keys read-only.
* **Report a wrong answer.** Report and thumbs-down on every answer; you see the report text, with
  private details removed, before it is sent.
* **Skill Codex** is on the Add-ons page. Browsing is not open yet in this release.
* **More languages.** 16 languages besides English.
* **Crypto stays off by default.** Paying websites with x402 started on test networks.
  The pay-per-call option in the model marketplace in Settings can pay from the Solana
  Mainnet wallet, one approval per call with the 0.1% fee shown; it has not yet been tested
  on a real chain.

The Mac apps are not notarized yet: see
[first open on a Mac](../getting-started/install.md#first-open-on-a-mac).
