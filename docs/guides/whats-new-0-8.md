---
description: What is new in VOOL 0.8.1 - a free private model picked for your computer, LM Studio and llama.cpp, the model named on every answer, answers from your own documents, the browser window, Drop, chatting from Telegram and Discord, VOOL on your phone, a preview of what leaves your computer and one Privacy switch, coding agents reading your memory, My things and routines, Doctor and Today, clearer spending, safer skills and plugins, named wallets and backups, and a chat that keeps up.
---

# What's new in 0.8.1

VOOL 0.8.1 is built on trust: you can see where each answer came from, what VOOL did, and what it
cost. It also reaches further: a real browser window, chats from Telegram and Discord, and a
way to send files to another VOOL. Everything here is off or asks you first until you choose
otherwise. The full list of fixes is in the [changelog](../help/changelog.md).

## New in 0.8.1

* **Coding agents can read your VOOL memory**, read-only, after one tick in **Settings → Memory**.
  [Let coding agents read your VOOL memory](memory-for-coding-agents.md)
* **Answers look in your files first.** When VOOL has nothing saved, or a lookup is switched off,
  it reads your files before it answers, and says what it searched when they hold nothing.
* **Lower cloud cost with a prompt cache** on a direct Claude key and on GPT 5.6 and later.
  [Provider keys](provider-keys.md#prompt-cache)
* **One Privacy switch.** **Extra privacy** turns the file preview on and the online extras off in
  one go; **Customize** chooses each one. Files go to the model you picked without a stop while it
  is off. [What leaves your computer](what-leaves-your-computer.md)
* **Connections** in Settings for every outside service, **Kalshi and Polymarket**
  ([Prediction markets](prediction-markets.md)), and **sports data services**.
* **Local model apps that ask for a key**, and **Use anyway** for a model that failed its check.
  [Local models](local-models.md)
* **Your theme and app language stay** for every window and after a restart, and **message times**
  show when you rest the mouse on a message or tap it.
* **Send USDC on Solana Mainnet** from chat, with the usual card, PIN and limits. [Wallet](wallet.md)

Everything below arrived with 0.8 and is part of 0.8.1.

## See what VOOL did

* **Which model wrote each answer, and where.** The line under an answer names the model that
  wrote it and says whether it ran on your computer or at a cloud service.
  [Check your VOOL](check-your-vool.md)
* **Receipts for actions.** When VOOL says it did something, such as saving a memory, the
  receipt reads it back so you can see it really happened. [Receipts](../concepts/receipts.md)
* **VOOL Doctor.** One page in Settings checks every part of VOOL and says in plain words what
  is wrong and what to do. [Check your VOOL](check-your-vool.md)
* **Today.** A new chat opens with a short box of what is coming up today.
  [Check your VOOL](check-your-vool.md)
* **AI spending you can read.** Settings shows what paid models cost, billed or estimated, and
  lets you set your own limits. [Check your VOOL](check-your-vool.md)
* **Report this answer.** Tell VOOL an answer was wrong, out of date, remembered the wrong thing
  or did the wrong action. [Bug reporting and privacy](../trust/bug-reporting.md)
* **A clearer first run.** Setup walks you through a few short steps.
  [First run](../getting-started/first-run.md)
* **See what leaves your computer.** With the preview on, VOOL shows the whole request before
  files or remembered information go to a cloud model. You can **Send only these parts**,
  **Replace names and details**, or **Try this with another model**, and nothing is sent until you
  choose. From 0.8.1 the preview is off until you turn it on with **Extra privacy**.
  [See what leaves your computer](what-leaves-your-computer.md)

## Your own private model

* **A free private model at setup.** The first setup step, **Get a free private model**, lists
  the free models that fit this computer's memory, chip and free disk. VOOL ticks the best one
  for speed and quality, plus a small helper that keeps quick checks fast. Bigger models are
  offered too, each with a plain warning when it may make the computer lag. Nothing downloads
  until you press **Download**. [First run](../getting-started/first-run.md)
* **Find local models any time.** Skipped setup? **Find local models** in the chat's model menu
  and in **Settings → Models & Providers** opens the same list. [Run a local model](local-models.md)
* **LM Studio, llama.cpp and other model apps.** Already run models in another app? Press **Find
  local servers** under **Other model apps on this computer**. VOOL finds LM Studio, llama.cpp's
  server and similar apps on this computer, adds their models and checks them before they answer.
  A chat with one of them is checked by that same model, in that same app.
  [Run a local model](local-models.md#use-lm-studio-llamacpp-or-another-model-app)
* **The model button names the model.** It reads, for example, **AUTO qwen3:8b**: the model VOOL
  Auto will answer your next message with. The model list marks the model **running now** and the
  one that **wrote the last reply**.

## Your Mac and your files

* **Answers from your own documents.** Ask "how much was the last gas bill?" or "when does our
  lease end?" and VOOL looks in the documents you keep in the folders it may read, even when your
  words are not the file's words. It opens the file before it answers.
* **Updates keep your Mac permissions.** Every Mac build is now signed with the same VOOL publisher
  certificate, so macOS keeps Calendar, Contacts, Files and the microphone allowed from one update
  to the next. [Updates and migration](../reference/updates-migration.md)
* **Open Mac settings.** When macOS keeps Calendar, Contacts, Notes, voice typing or a plugin
  folder from VOOL, the message carries an **Open Mac settings** button that opens the right page
  of System Settings.
* **Apple Calendar with Full Access.** A Full Access grant in System Settings is read correctly,
  and the calendar card shows each calendar with the time it was last read.
  [Everyday assistant](everyday-assistant.md#calendars)
* **Reminders in one plain line.** VOOL confirms what and when, to the minute, for example
  **Reminder set: call the bank, Sat 28 Nov 2026 at 10:00.**
  [Everyday assistant](everyday-assistant.md#reminders-and-notes)
* **Fast.** A chat opens in under a second, and an idle VOOL window asks the app for updates far
  less often.

## Reach further

* **VOOL Browser.** Browse in your own browser window, open a private window, and send web
  traffic through Tor or your own VPN with one button. VOOL works on web pages only with your
  OK. It uses the Google Chrome or Chromium browser already on your computer. [VOOL Browser](browser.md)
* **Private web in the chat header.** The same button sits at the top of every chat: one click
  turns Tor on or off, and its colour shows the route in use. [VOOL Browser](browser.md#private-web-tor-or-your-vpn)
* **Drop.** Send a note and a file, sealed, to another person's VOOL through a folder you both
  already sync. Drop is an early test version. [Send with Drop](drop.md)
* **Telegram and Discord.** Make a bot in a few steps and chat with your VOOL from either app.
  You choose what the bot may do; anything that needs approval is approved on your computer.
  Your message is answered in place: **Your computer is working on it…** turns into the answer.
  Ask for "the top one from the list" and VOOL sends that file, or up to ten at once. Reading your
  mail from the chat app is its own switch, off until you turn it on.
  [Chat from Telegram and Discord](telegram-and-discord.md)
* **Use VOOL from your phone.** Get the VOOL Companion app for Android by scanning the code in
  **Settings → Phone and chat apps** (the page that opens offers **Download for Android**), pair
  it from the same page and choose what the phone may do. Chat with VOOL, take
  photos with the private camera, open the VOOL Vault, get alerts, see the wallet, approve or
  deny requests with **Allow once** or **Deny**, and reach VOOL away from home if you switch it
  on. Each paired phone is listed by its own name, and a phone moves to a newly set up computer
  with **Pair with this computer**. [Use VOOL from your phone](phone.md)
* **X drafts, ratings and results.** Rate VOOL's X drafts so later ones fit your voice, and ask
  how your own posts did. Every post still needs your approval. [X drafts, ratings and
  results](x-social.md)

## Memory you control

* **Forget leaves no words behind.** After "forget X", the list that keeps the words from
  coming back holds only scrambled fingerprints, never the words themselves.
  [Memory](../concepts/memory.md)
* **The chat keeps up.** Follow-up questions are answered with your recent messages in view.
* **New run modes.** The model menu offers **Computer + web** (no cloud AI, web lookups still
  work) and **Offline** (nothing leaves this computer). [Local and
  cloud](../concepts/local-and-cloud.md)
* **My things.** Keep receipts, manuals and details about your equipment on this computer.
  [My things](my-things.md)
* **My routines.** Show VOOL a folder task once, check the exact list of changes, and run it
  again when you choose. [My routines](routines.md)
* **Lend a job to a friend.** Your Mac can do a small job for a friend's VOOL over Drop: a
  photo contact sheet, a clean PDF or a trimmed recording. An early test version, off until you
  switch it on. [Lend a job to a friend](lend-a-job.md)

## Skills and plugins

* **Anyone can publish plugins in the Skill Codex**, next to skills. A plugin never overrides
  VOOL's rules.
* **Ratings, badges and listings.** Ratings come from people who installed the add-on. A badge
  holds for one exact version and runs out. Installed cards show **Checked on this device**.
* **A daily check for removed add-ons**, on by default.
* **Other people's skills stay in their place.** They are used only when you ask for them and can
  only narrow the tools VOOL offers. A skill VOOL wrote by itself needs your **Allow**.

Read [Skills and plugins](skills-and-plugins.md) and [Add-on security](addon-security.md).

## Wallet

The wallet is off until you turn it on, and every payment needs your OK.

* **Named wallets:** Main, Everyday and Burner, with rename, make main and delete.
* **Backups** sealed with a backup password in your computer's secure store or on a USB stick,
  to get back in after a forgotten PIN or bring back a deleted wallet.
* **A Skills & plugins wallet** with its own limit for each plugin.

Read [Wallet](wallet.md).

## Everything else

* **Ten new pets**, painted and animated, whose bubble shows what VOOL is actually doing.
  [The pet](pet.md)
* **PDFs open on Linux**, read in a locked-down sandbox.
* **Switches in Settings read plainly**: On with a green light, Off with a red light.
