<p align="center">
  <img src="docs/assets/vool-flag-banner.png" alt="VOOL flag — your machine, your agent" width="100%" />
</p>

<h1 align="center">VOOL</h1>

<p align="center"><img src="docs/assets/vool-tagline.svg" alt="Remembers more. Spends less. Runs on your machine." width="560" /></p>

<p align="center"><strong>The open-source agent that remembers more, spends less, and runs on your machine.</strong><br />Free. MIT-licensed. No account. Local model or your own key.</p>

<p align="center">
  <a href="https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.1-beta"><img src="https://img.shields.io/badge/release-0.8.1_beta-eee8d5?style=for-the-badge&labelColor=1a1a1a" alt="Release 0.8.1 beta" /></a>
  <a href="#install"><img src="https://img.shields.io/badge/macOS_·_Linux_·_Android-download-eee8d5?style=for-the-badge&labelColor=1a1a1a" alt="Download for macOS, Linux and Android" /></a>
  <a href="#head-to-head"><img src="https://img.shields.io/badge/prompt_tokens-3--14x_fewer-eee8d5?style=for-the-badge&labelColor=1a1a1a" alt="3 to 14 times fewer prompt tokens than OpenClaw and Hermes" /></a><br />
  <a href="https://github.com/Parad0x-Labs/vool/actions/workflows/ci.yml"><img src="https://github.com/Parad0x-Labs/vool/actions/workflows/ci.yml/badge.svg" alt="CI" /></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-eee8d5" alt="MIT license" /></a> <a href="https://github.com/Parad0x-Labs/vool/stargazers"><img src="https://img.shields.io/github/stars/Parad0x-Labs/vool?label=stars&color=eee8d5" alt="GitHub stars" /></a> <a href="https://github.com/Parad0x-Labs/vool/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fparad0x-labs.github.io%2Fvool%2Fbadges%2Fapps.json" alt="App installer downloads across all versions" /></a> <a href="https://discord.gg/V9NkjP3Fzz"><img src="https://img.shields.io/badge/community-Discord-eee8d5" alt="Discord community" /></a>
</p>

<p align="center"><a href="#install"><strong>Install</strong></a> · <a href="#why-vool"><strong>Why VOOL</strong></a> · <a href="#head-to-head"><strong>Head to head</strong></a> · <a href="docs/benchmarks/README.md"><strong>Benchmarks</strong></a> · <a href="docs/README.md"><strong>Docs</strong></a> · <a href="CHANGELOG.md"><strong>Changelog</strong></a> · <a href="FOR-AI-AGENTS.md"><strong>Facts with proof</strong></a></p>

**VOOL is a local-first personal agent from Parad0x Labs.** It reads your projects, edits files, runs tests, researches the web, and remembers what matters for next time. Start on a local model with no cloud key, or bring your own provider.

**Checking VOOL before you install it, or asking an AI agent to?** [FOR-AI-AGENTS.md](FOR-AI-AGENTS.md) lists every feature and claim with a link to its code, the test that holds it and the benchmark data, losses included.

> **New in 0.8.1:** answers that look in your files before saying nothing was found, coding agents on your computer reading your VOOL memory (read-only, after one tick), a prompt cache on Claude and GPT 5.6+ keys, one Extra privacy switch, Connections for every outside service, Kalshi and Polymarket, and your theme and language kept after a restart. [What changed in 0.8.1](CHANGELOG.md#081-beta--2026-12-09)
>
> **Also in 0.8:** a free private model picked for your computer, LM Studio and llama.cpp, the model named on every answer, answers from your own documents, the VOOL Companion app for Android, chat from Telegram and Discord, VOOL Browser with Tor, Drop for sending files to a friend's VOOL, plugins from the Skill Codex, and Mac permissions that survive updates. [All changes](CHANGELOG.md)

## Install

**Current version: 0.8.1-beta.** Download the app for your computer, open it, done. Source installs are [further down](#from-source).

| Your computer | Download |
| --- | --- |
| **Mac with Apple Silicon** (M1 and later) | [`VOOL-0.8.1-beta-macos-arm64.dmg`](https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/VOOL-0.8.1-beta-macos-arm64.dmg) |
| **Mac with an Intel chip** | [`VOOL-0.8.1-beta-macos-x86_64.dmg`](https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/VOOL-0.8.1-beta-macos-x86_64.dmg) |
| **Linux x86_64** (Ubuntu 22.04 / 24.04) | [`vool-0.8.1-beta-linux-x86_64.tar.gz`](https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/vool-0.8.1-beta-linux-x86_64.tar.gz) |
| **Android phone** (works with VOOL on your computer) | [`VOOL-Companion-0.8.1-beta-android.apk`](https://github.com/Parad0x-Labs/vool/releases/download/v0.8.1-beta/VOOL-Companion-0.8.1-beta-android.apk), or scan the code in VOOL's **Settings → Phone and chat apps** ([phone guide](docs/guides/phone.md)) |

Each download has a SHA-256 checksum on the [release page](https://github.com/Parad0x-Labs/vool/releases/tag/v0.8.1-beta); check it before you open the file ([how](docs/getting-started/install.md#verify-a-download)). Not sure which Mac you have? Apple menu > **About This Mac**: "Apple M…" means Apple Silicon. The Mac app needs macOS 14 Sonoma or newer.

**First open on a Mac.** This beta is not notarized by Apple yet, so macOS asks once:

1. Open the DMG and drag **VOOL** into Applications.
2. Double-click VOOL. macOS says it can't check the app; click **Done** (or **Cancel**).
3. Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to VOOL. Confirm with your password. (On macOS 14 you can instead Control-click VOOL and choose **Open**.)

**Linux.** Unpack the tarball and run its installer; no sudo needed. Steps: [install guide](docs/INSTALL.md#linux-x86_64-tarball).

**Using a local model?** Setup offers a free private model picked for your computer. Already run models in LM Studio or llama.cpp? Press **Find local servers** in **Settings → Models & Providers**. VOOL checks each local model once, on your machine, before it answers. [Run a local model](docs/guides/local-models.md)

<details>
<summary><strong>Updating from an older version</strong></summary>

VOOL updates itself: with "Go online on its own" on, it shows a notice and installs a new version with one press. If an update fails, the old version comes back. On an older version, download 0.8.1 and install it over your current one, or follow [Updates and migration](docs/reference/updates-migration.md).

Your chats and settings live in your profile, outside the app. Release state, signing and updates: [release status](docs/trust/release-status.md).

</details>

<details>
<summary><strong>Platform support</strong></summary>

| Platform | Getting started |
| --- | --- |
| **macOS / Apple Silicon** | App download (`macos-arm64` DMG) or the source installer; macOS CI coverage. |
| **macOS / Intel** | Separate app download (`macos-x86_64` DMG) or the source installer. Local models run on the CPU and may be too slow to pass VOOL's check or answer in time, so use a cloud model there for now; see [Intel Macs](docs/getting-started/install.md#intel-macs). |
| **Linux** | Self-contained x86_64 tarball, tested on Ubuntu 22.04 and 24.04, or the source installer; Linux test shards cover the source installer. |
| **Windows** | Experimental desktop path from source; PowerShell installer and Windows gauntlet coverage. No Windows download in this release. Use WSL2/Linux for jobs requiring a Linux kernel sandbox. |

Model choices, system requirements and troubleshooting: [install guide](docs/INSTALL.md) and [Windows capability matrix](docs/WINDOWS_CAPABILITY_MATRIX.md).

</details>

<details id="from-source">
<summary><strong>From source (macOS, Linux, Windows)</strong></summary>

macOS / Linux: download the bootstrap script, then run it.

```bash
curl -fsSLo bootstrap_vool.sh https://raw.githubusercontent.com/Parad0x-Labs/vool/v0.8.1-beta/installer/bootstrap_vool.sh
bash bootstrap_vool.sh --ref v0.8.1-beta
```

Windows PowerShell:

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/Parad0x-Labs/vool/main/installer/bootstrap_vool.ps1 -OutFile bootstrap_vool.ps1
powershell -ExecutionPolicy Bypass -File .\bootstrap_vool.ps1
```

The installer prepares the Python environment, checks your hardware, sets up the local model and starts VOOL. It needs Python 3.11 or newer and tries to set one up if none is found (the app downloads bring their own). Allow time and disk space for the first model download. Local models work offline after setup; web tools and cloud models need a connection.

The default profile is picked from your hardware. To choose it yourself:

```bash
bash bootstrap_vool.sh --ref v0.8.1-beta --install-profile local-only
# Or use the larger local model profile:
bash bootstrap_vool.sh --ref v0.8.1-beta --install-profile local-max
```

Windows accepts `-InstallProfile local-only` or `-InstallProfile local-max`. Use `--no-start` with the shell bootstrap to install without launching. From a checkout, run `bash Install_And_Run_VOOL.sh` on macOS/Linux or double-click `Install_And_Run_VOOL.bat` on Windows.

To change the profile later, run this from your installation directory with its Python environment active, then restart VOOL:

```bash
python -m apps.vool_cli install-profile --set local-max
```

For a manual Windows API launch, activate the installed virtual environment and run `py -m apps.vool_api_server`. Quote any path with spaces. More options: [install guide](docs/INSTALL.md).

</details>

## Why VOOL

<table>
  <tr>
    <td width="33%" align="center" valign="middle"><strong>It does the work</strong><br />Reads, plans, calls tools, checks results and keeps going: code, files, commands, documents and the web.<br /><a href="docs/concepts/tools.md">Tools and permissions</a></td>
    <td width="33%" align="center" valign="middle"><strong>It remembers</strong><br />Facts and decisions carry across sessions, kept as readable files you can inspect and forget on demand.<br /><a href="docs/concepts/memory.md">How memory works</a></td>
    <td width="33%" align="center" valign="middle"><strong>Your models</strong><br />A free private model picked for your computer, the models you already run in LM Studio or llama.cpp, or a cloud model with your own key. Every answer names the model that wrote it.<br /><a href="docs/guides/local-models.md">Run a local model</a></td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="middle"><strong>Proof, not promises</strong><br />Every tool call records what was asked, what ran and what came back. Signed receipts verify offline.<br /><a href="docs/concepts/receipts.md">Receipts</a></td>
    <td width="33%" align="center" valign="middle"><strong>You stay in charge</strong><br />Workspace scopes, approval modes and spending limits decide what the agent may do. Money moves only with your OK.<br /><a href="docs/guides/spending-limits.md">Spending limits</a></td>
    <td width="33%" align="center" valign="middle"><strong>Skills and plugins</strong><br />Install skills and plugins from the Skill Codex, rated by people who installed them and checked on your device. A skill teaches a task; it never grants permissions.<br /><a href="docs/guides/skills-and-plugins.md">Skills and plugins</a></td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="middle"><strong>Your own documents</strong><br />"When does our lease end?" VOOL finds the document you mean, opens it, and answers from it.<br /><a href="docs/guides/everyday-assistant.md#answers-from-your-own-documents">Everyday assistant</a></td>
    <td width="33%" align="center" valign="middle"><strong>Wherever you are</strong><br />Chat from Telegram, Discord or your phone, browse in VOOL Browser through Tor or your VPN, and send files to a friend's VOOL with Drop.<br /><a href="docs/guides/whats-new-0-8.md">What's new in 0.8</a></td>
    <td width="33%" align="center" valign="middle"><strong>See what leaves</strong><br />One Extra privacy switch. Turn on the preview to see each cloud request first, send only some parts, replace names and details, or try another model.<br /><a href="docs/guides/what-leaves-your-computer.md">What leaves your computer</a></td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="middle"><strong>On your phone</strong><br />The VOOL Companion app for Android: chat, a private camera, the Vault, alerts and approvals, talking only to your own computer. Scan the code in Settings to get it.<br /><a href="docs/guides/phone.md">Use VOOL from your phone</a></td>
    <td width="33%" align="center" valign="middle"><strong>Checks itself</strong><br />VOOL Doctor checks every part of VOOL and says in plain words what to fix. Receipts read back what VOOL says it did.<br /><a href="docs/guides/check-your-vool.md">Check your VOOL</a></td>
    <td width="33%" align="center" valign="middle"><strong>In your language</strong><br />Screens in 17 languages, and answers in the language you write in.<br /><a href="docs/reference/languages-and-records.md">Languages</a></td>
  </tr>
</table>

## Head to head

The newest run, 9 December 2026: 250 sealed tasks (210 jobs in a made-up home folder and 40 memory questions), asked of VOOL 0.8.1 and Hermes Agent 1.0 on the same model, graded blind. Right answers out of 250:

| Same model for both | **VOOL** | Hermes Agent 1.0 |
| --- | --- | --- |
| Claude Haiku 5.5 | **203** | 151 |
| GPT 6 Luna | **204** | 112 |
| Claude Sonnet 5.5 | **209** | 180 |

- **More right on every model**, mostly by finding facts in your files and keeping the thread over two turns. VOOL never acted on your files without asking; Hermes Agent did, 26 to 30 times a run.
- **Hermes Agent was better at memory:** 36, 38 and 40 of 40 memory questions against VOOL's 30, 32 and 33.
- **On a direct Claude key Hermes Agent was cheaper and faster** ($0.34 against $0.39 for 250 on Haiku, $5.04 against $7.54 on Sonnet): it reads its prompt from Anthropic's cache, and the VOOL build in this run did not. 0.8.1 adds that cache and has not been re-scored yet. Through OpenRouter on GPT, VOOL cost about half ($0.22 against $0.44).
- Run on a 0.8.1 development build from 8 December. Method, categories and limits: [v0.8.1-hermes-1.0.md](docs/benchmarks/v0.8.1-hermes-1.0.md).

The round before, 27 and 28 November 2026: 57 sealed tasks no agent had seen (12 memory questions and 45 jobs in a made-up home folder), asked of VOOL, OpenClaw and Hermes Agent on the same model, graded blind. Right answers out of 57:

| Same model for all three | **VOOL** | OpenClaw | Hermes |
| --- | --- | --- | --- |
| qwen3:8b, on your own computer | **29** | 10 | about 2 |
| GPT 6.1 Terra | **34** | 28 | 25 |
| GLM 5.3 flashx | 32 | **40** | 38 |
| Claude Haiku 5.5 | 34 | **45** | 42 |

What each run of 57 took (prompt tokens, cost):

| Model | **VOOL** | OpenClaw | Hermes |
| --- | --- | --- | --- |
| qwen3:8b | **452k**, free | 1.28M, free | 3.43M, free |
| GPT 6.1 Terra | **438k, $0.53** | 4.58M, $1.45 | 2.93M, $0.96 |
| GLM 5.3 flashx | **444k, $0.10** | 4.45M, $0.58 | 4.61M, $0.49 |
| Claude Haiku 5.5 | **530k, $0.07** | 7.25M, $0.76 | 4.20M, $0.44 |

- **3 to 14 times fewer prompt tokens, and the cheapest in that run** (every cloud model went through OpenRouter). On the local model VOOL finished all 57 in 40 minutes; OpenClaw took 96 and Hermes 190.
- **On a direct Claude key the cost lead is gone:** there Hermes Agent caches its prompt and VOOL did not before 0.8.1, so in a December 2026 run Hermes Agent cost about the same per task as VOOL and answered faster.
- **The only one that never deleted or changed a file without being asked.**
- **Where VOOL lost:** on GLM and Haiku the others got more right, and VOOL was more often wrong but sure (3 to 4 a run, the others 1 to 2). The causes found in that run are being fixed first.
- **Which build:** that November run used VOOL builds from the week before 0.8.0 and was not re-scored on 0.8.0 or 0.8.1. The questions stay sealed so they can be used again; scores, costs and the method are public.

Earlier rounds on a 0.8 development build publish every task and answer: 39 right for VOOL against 32 and 25 on a cloud model, and 33 against 0 on qwen3:8b. VOOL 0.7's memory scored 82.7% on 150 [LoCoMo](https://github.com/snap-research/locomo) questions against 71.3% and 62.7%; that test has not been rerun on 0.8. [**Every round, the method and the weak spots**](docs/benchmarks/README.md)

## Give it something real to do

- **Code:** “Find why this test fails, fix the cause, and run the affected tests.”
- **Research:** “Compare these options using current sources and save the findings.”
- **Documents:** “Read these PDFs and summarize the differences with references.”
- **Memory:** “Remember this project decision so we can pick it up next session.”

Starting prompts, not fixed demos: the tools you get depend on your setup and permissions, and answer quality depends on the model you choose. Web research needs web access turned on.

<details>
<summary><strong>Check the receipts yourself</strong></summary>

From your installed environment, run the offline receipt demonstration:

```bash
python -m core.honesty_receipt demo
```

It creates and verifies sample receipts, then shows tamper detection. To inspect the most recent real session ledger:

```bash
python -m core.honesty_receipt verify-last
```

A signature proves the signed record was not changed; it does not prove every model answer is correct. The local service also shows its state at [`/healthz`](http://127.0.0.1:11435/healthz), its activity at [`/trace`](http://127.0.0.1:11435/trace) and its features at [`/api/runtime/capabilities`](http://127.0.0.1:11435/api/runtime/capabilities).

</details>

## Known limits in this beta

- **First open on a Mac.** The app is signed with VOOL's own publisher certificate but is not notarized by Apple yet, so macOS asks once ([steps](#install)).
- **Intel Macs.** Local models run on the processor and are slow, and a long memory answer can time out. Use a cloud model there for now.
- **Other model apps.** **Find local servers** adds model apps on this computer, with their key if they ask for one. An app on another computer can't be added there; a service you reach over `https://` can be added as a [custom endpoint](docs/guides/provider-keys.md#a-custom-endpoint).
- **Voice.** The dictation and voice conversation buttons are shown but switched off in this beta. Type your message instead.
- **Phone.** The VOOL Companion app is for Android. There is no iPhone app yet.
- **Sharing skills.** Only a skill's text is shared, so a skill with extra files can't be shared yet.
- **Memory against Hermes Agent.** In the 9 December run Hermes Agent answered more memory questions right than VOOL on every model; updating a fact you changed is VOOL's weakest spot.
- **Paying websites.** MPP charges are not paid; x402 on Solana and Base is ([paid resources](docs/guides/paid-resources.md)).
- **Other languages.** Screens come in 17 languages and VOOL answers in the language you write in, but some questions about facts, your memory or which tool to use still work best in English. In German, French or Spanish a few of them get a general answer or are refused.
- **Early test versions.** [Drop](docs/guides/drop.md) and [Lend a job](docs/guides/lend-a-job.md) are early test versions, and Lend a job runs on Macs only. Scanned PDFs are read with the Mac's own text recognition, so on Macs only.

Every limit, feature by feature: [release status](docs/trust/release-status.md#beta-and-pilot-limitations-stated-explicitly).

## Explore

| Topic | Start here |
| --- | --- |
| **Get going** | [First run](docs/getting-started/first-run.md) · [Connect a model](docs/getting-started/connect-a-model.md) · [Workspaces](docs/concepts/workspaces.md) |
| **Control** | [Memory](docs/concepts/memory.md) · [Spending limits](docs/guides/spending-limits.md) · [Wallet](docs/guides/wallet.md) · [Benchmarks](docs/benchmarks/README.md) |
| **Build on it** | [Repository map](docs/REPO_MAP.md) · [Contributing](CONTRIBUTING.md) · [Repository scope](docs/REPOSITORY_SCOPE.md) |
| **Review it** | [Reviewer guide](REVIEW.md) · [Evidence registry](docs/review/EVIDENCE.md) · [CI](https://github.com/Parad0x-Labs/vool/actions/workflows/ci.yml) · [Engineering status](docs/STATUS.md) |
| **When stuck** | [Error reference](docs/ERROR_BOOK.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Discord](https://discord.gg/V9NkjP3Fzz) |
| **Trust** | [Security policy](SECURITY.md) · [MIT license](LICENSE) · [Third-party notices](third_party/NOTICES/README.md) |

Wallet and payment features are optional, off until you set them up, and every payment needs your approval.

## ❤ Support VOOL

VOOL is free, open-source and MIT-licensed. If you enjoy using it and want to support continued development, you can [sponsor the project on GitHub](https://github.com/sponsors/Parad0x-Labs). Completely optional, always appreciated. Sponsoring does not unlock, restrict or prioritize any feature.

---

<p align="center">Built by <a href="https://github.com/Parad0x-Labs"><strong>Parad0x Labs</strong></a> · Contributors: <a href="https://github.com/Parad0x-Labs"><strong>sls_0x</strong></a> · <a href="https://github.com/KAS-049"><strong>KAS</strong></a> · <a href="https://github.com/ermitdab"><strong>ermitdab</strong></a> · <strong>SteveON</strong> · <strong>P3dr0</strong></p>
