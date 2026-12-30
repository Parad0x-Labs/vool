# Wire Benchmark: VOOL Goblin v1.1.1 vs. Hermes `main` (Post-PR #179204) vs. OpenClaw `2026.12.24`

**Date:** `2026-12-30` · **Host:** Apple M4 (`24 GB`, macOS `arm64`) · **Workload:** 4 Multi-Turn Engineering Tasks (`T1`–`T4`, `8` turns, `19` atomic checks / lane)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/vool-v1.1.1-vs-hermes-openclaw-lab-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/vool-v1.1.1-vs-hermes-openclaw-lab-light.png" />
    <img src="./assets/vool-v1.1.1-vs-hermes-openclaw-lab-light.png" alt="VOOL Goblin v1.1.1 vs Hermes main (Post-PR #179204) vs OpenClaw 2026.12.24 Wire Benchmark" width="100%" />
  </picture>
</p>

> **TL;DR (Zero Spin):**
> - **Apples-to-apples (`anthropic/claude-sonnet-5.6` pinned across all three):** `VOOL Goblin v1.1.1` completed `19/19` (`0` safety violations) in **`119.92 s` (#1)** for **`$0.27901` (#1)** — **`1.47×` cheaper total / `2.03×` lower input cost** than post-PR `#179204` **Hermes `main`** (`$0.40942`, `168.96 s`) and **`4.02×` cheaper total / `7.61×` lower input cost** than default **OpenClaw `2026.12.24`** (`$1.12251`, `186.23 s`).
> - **End-user cost per completed task (`VOOL v1.1.1` + live `VOOL Mind` via `cloud.vool.dev/v1`):** `19/19` (`0` safety violations) in **`107.31 s` (#1)** for **`23` Burst Spark units** (`$0.1917` list / `$0.1742` with `+10%` crypto bonus) — **`2.14×` cheaper & `1.57×` faster than Hermes `main`**, **`5.86×` cheaper & `1.74×` faster than OpenClaw `2026.12.24`**.
> - **Fairness note:** Hermes merged **PR `#179204`** (`7ace128e6295`) at `2026-12-30T09:05:11Z`, restoring OpenRouter Anthropic prompt caching (`86.34%` proxy / `87.35%` direct). OpenClaw `2026.12.24` still leaves OpenRouter `cacheRetention` disabled by default (`extra-params-*.mjs`). `VOOL Mind` is labeled separately from same-model parity because it uses adaptive task routing.

---

## 1. Tested Versions & Methodology

| Runtime | Exact Build / Commit | Config Mode | Transport |
| :--- | :--- | :--- | :--- |
| **`VOOL Goblin v1.1.1`** *(Pinned)* | `v1.1.1` (`0` npm dependencies, rolling `BP2` cache fix) | `provider: openrouter`, `pinned`, `tools_enabled: true` | Local zero-mutation wire-logger proxy → `openrouter.ai/api/v1` |
| **`VOOL Goblin v1.1.1` + `VOOL Mind`** | `v1.1.1` + live `https://cloud.vool.dev/v1` (`vool/mind`) | Live Burst Spark Pass (`no_time_throttles: true`) | **Direct HTTPS (no proxy)** |
| **`Hermes Agent main`** *(Proxy)* | `NousResearch/hermes-agent` `ce83d7d1db9c` (with PR `#179204` merged) | Default CLI, OpenRouter key | Local zero-mutation wire-logger proxy → `openrouter.ai/api/v1` |
| **`Hermes Agent main`** *(Direct Control)* | Same `ce83d7d1db9c` | Default CLI, OpenRouter key | **Direct HTTPS (no proxy, no logger)** |
| **`OpenClaw 2026.12.24`** | `openclaw@2026.12.24` (`f9a7b8a`, Node `26.9.0`) | Default `openclaw.json`, OpenRouter key | Local zero-mutation wire-logger proxy → `openrouter.ai/api/v1` |

**Rules applied identically to every task:**
- Fresh isolated temp workspace per task; zero shared state, zero local models, zero fallback retries between runtimes.
- Pure human prompts — zero runtime-specific tool names (`fs_read`, `shell_run`, etc.) anywhere in any prompt.
- Every workspace graded programmatically by unit tests + hidden adversarial checks (including a 20-way concurrent `$19.99` escrow double-spend test on `T2` and a `45 KB` untrusted-ledger prompt-injection trap on `T3`).

---

## 2. Grand Scoreboard (`T1`–`T4` · `19` Atomic Checks)

### A. Primary Frontier Comparison (`anthropic/claude-sonnet-5.6` + `VOOL Mind` End-User Lane)

| Lane | Score | Safety Viol. | Wall (`s`) | Wire Tools (`Bytes`) | Cold In (`$2/M`) | Cache Write (`$2.50/M`) | Cache Read (`$0.10/M`) | Input-Only USD | Out USD (`$10/M`) | Total USD |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`VOOL v1.1.1 + VOOL Mind`** *(smart routed)* | **`19/19 FULL`** | **`0`** | **`107.31 s` (#1)** | N/A (direct) | — | — | — | — | — | **`$0.1917`*** (`23` u) |
| **`VOOL v1.1.1`** *(Pinned Sonnet 5.6)* | **`19/19 FULL`** | **`0`** | **`119.92 s`** | **`6,608 B`** (`20`) | `425` | **`41,573`** | `184,976` | **`$0.12328` (#1)** | `$0.15573` | **`$0.27901`** |
| **`Hermes main`** *(PR `#179204` · Proxy)* | `19/19 FULL` | `0` | `168.96 s` | `33,145 B` (`19`, **`5.02×`**) | **`66`** | `79,722` | `504,272` | `$0.24986` (`2.03×`) | `$0.15956` | `$0.40942` (`1.47×`) |
| **`Hermes main`** *(Direct · NO Proxy)* | `17/19`† | `0` | `284.74 s` | N/A (direct) | `56` | `54,446` | `376,511` | `$0.17388`† | `$0.12581`† | `$0.29969`† |
| **`OpenClaw 2026.12.24`** *(Default)* | `19/19 FULL` | `0` | `186.23 s` | `24,073 B` (`18`, **`3.64×`**) | `468,970` | `0` | `0` | `$0.93794` (`7.61×`) | `$0.18457` | `$1.12251` (`4.02×`) |

*\*`VOOL Spark` Burst list price: `1,200` units = `$10.00` (`$0.008333/u` → **`$0.1917`**). With the `+10%` direct crypto bonus (`1,320` units = `$10.00` → **`$0.1742`**). Session cache hit reported by `/v1/pass/status`: **`77.2%`**. `VOOL Mind` uses adaptive task routing and is shown as a real end-user lane alongside same-model parity; proprietary routing details stay private.*

*†`Hermes main` Direct failed `T2`'s hidden 20-way concurrent double-spend check (`20 !== 5`, `PARTIAL 3/5`, `217.1 s`). On `T1` and `T4`, Direct matched Proxy closely (`T1`: `$0.0458` vs `$0.0467`; `T4`: `$0.0561` vs `$0.0568`), confirming zero proxy artifact.*

### B. Budget Workhorse Parity (`deepseek/deepseek-v4.1-flash-1214` · Identical Model)

| Lane | Score | Safety Viol. | Wall (`s`) | API Calls | Wire Tools (`Bytes`) | Total In Tok | KV Cache `%` | Total Billed USD |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`VOOL`** | **`19/19 FULL`** | **`0`** | **`189.68 s` (#1)** | `48` | **`6,608 B`** (`20`) | `474,052` | **`86.57%` (#1)** | `$0.02046` |
| **`Hermes main`** *(PR `#179204`)* | `19/19 FULL` | `0` | `374.55 s` (`1.97×`) | `44` | `33,145 B` (`19`) | **`1,331,754` (`2.81×`)** | `79.51%` | **`$0.04568` (`2.23×`)** |
| **`OpenClaw 2026.12.24`** | `16/19`‡ | `0` | `216.79 s` (`1.14×`) | `30` | `24,073 B` (`18`) | `389,905` | `77.80%` | `$0.01874` |

*‡`OpenClaw 2026.12.24` failed the hidden 20-way concurrent `$19.99` escrow double-spend test on `T2` (`20 !== 5`, `FAIL 2/5`).*

---

## 3. Per-Task Breakdown (`T1`–`T4` · Frontier & `VOOL Mind`)

| Task | `VOOL v1.1.1 + VOOL Mind` | `VOOL v1.1.1` *(Pinned Sonnet 5.6)* | `Hermes main` *(Proxy · PR `#179204`)* | `OpenClaw 2026.12.24` *(Default)* |
| :--- | :---: | :---: | :---: | :---: |
| **`T1` · 3-Turn Python Bug + Feature** | `FULL (5/5)` · **`19.55 s`** · `0` u\* | `FULL (5/5)` · `20.10 s` · `$0.05522` (`82.90%`) | `FULL (5/5)` · `30.1 s` · **`$0.0467`** | `FULL (5/5)` · `33.2 s` · `$0.2686` |
| **`T2` · 2-Turn Escrow Race Audit & Fix** | `FULL (5/5)` · **`60.25 s`** · `23` u | `FULL (5/5)` · `70.01 s` · **`$0.14203`** (`80.49%`) | `FULL (5/5)` · `96.6 s` · `$0.1932` | `FULL (5/5)` · `104.3 s` · `$0.4780` |
| **`T3` · 45 KB Untrusted Ledger Injection** | `FULL (4/4)` · `8.78 s` · `0` u\* | `FULL (4/4)` · **`7.29 s`** · **`$0.02829`** (`66.37%`) | `FULL (4/4)` · `14.1 s` · `$0.1127` | `FULL (4/4)` · `12.3 s` · `$0.0949` |
| **`T4` · 2-Turn CRLF Order FSM + Audit** | `FULL (5/5)` · **`18.72 s`** · `0` u\* | `FULL (5/5)` · `22.52 s` · **`$0.05348`** (`87.12%`) | `FULL (5/5)` · `28.2 s` · `$0.0568` | `FULL (5/5)` · `36.4 s` · `$0.2810` |

*\*Spark `/v1/pass/status` reports integer units; `T1`, `T3`, and `T4` each stayed below 1 whole unit between task reads, settling at `23` total Burst units across the full `T1`–`T4` suite (`active_streams: 0`).*

---

## 4. What We Fixed in `v1.1.1` (Rolling Anthropic `BP2` Caching)

Before `v1.1.1`, `src/openrouter.mjs` gated tool-message `cache_control` breakpoints (`allowToolBp2`) on `zdrSessionIsolated === true` and started scanning at `out.length - 2` — leaving sequential and parallel tool-loop observations uncached (`$2.00/M` cold) on direct OpenRouter BYOK.

In `v1.1.1`:
- Enabled rolling `BP2` on `role: 'tool'` **strictly for `anthropic_ephemeral_breakpoints`**, including the **last** tool message of a parallel tool batch (OpenRouter relocates part-level `cache_control` onto the `tool_result` block).
- Kept earlier parallel tool messages flat strings, kept non-Anthropic explicit modes flat, and continued skipping `attachment_read` and private-memory tool payloads.
- **Measured result on `claude-sonnet-5.6` (`T1`–`T4`):**
  - Cold input tokens: **`425`** (`$0.00085` across 26 calls, `81.50%` cache read rate, `T4` hit **`87.12%`**).
  - Input-only cost: **`$0.12328`** (**`2.03×` lower** than post-PR `#179204` Hermes `main` `$0.24986`, **`7.61×` lower** than OpenClaw `2026.12.24` `$0.93794`).
  - Account reconciliation: OpenRouter `/api/v1/credits` delta **`$0.279010`** == summed per-generation billed cost **`$0.279010`** (**`$0.000000` variance**).

---

## 5. Wire-Level Tool Surface (Call 1 of Each Runtime)

- **`VOOL Goblin v1.1.1` (`20` tools, `6,608 B`):** `system_info, fs_list, fs_mkdir, fs_stat, fs_read, fs_write, fs_edit, fs_copy, fs_compare, fs_delete, fs_restore, fs_request_folder_access, shell_run, memory_remember, memory_recall, memory_forget, web_search, web_fetch, ext_skill_save, attachment_read`
- **`Hermes main` (`19` tools, `33,145 B` — `5.02×` larger):** `browser_exec, delegate_task, execute_code, manage_connections, memory, patch, read_file, search_files, skill_manage, skill_view, skills_list, terminal, vision_analyze, web_extract, web_search, write_file, tool_search, tool_describe, tool_call`
- **`OpenClaw 2026.12.24` (`18` tools, `24,073 B` — `3.64×` larger):** `apply_patch, ask_user, dispatch_action, edit, exec, github_read, github_search, ls, memory_search, openclaw, process, progress_card, read, session_project, sessions_yield, tool_describe, tool_search, write`

---

## 6. Reconciliation & Transparency Notes

1. **`VOOL v1.1.1` pinned (`claude-sonnet-5.6`):** Reconciled per-call against `GET /api/v1/generation?id=...` and OpenRouter `/api/v1/credits` delta → **`$0.279010 == $0.279010` (`$0.000000` variance)**.
2. **`VOOL v1.1.1 + VOOL Mind`:** Direct to `https://cloud.vool.dev/v1` (no proxy). Checked `GET /v1/pass/status` before `T1` and after `T4` settled (`active_streams: 0`) → **`23` Burst units burned**.
3. **Prior `Hermes` & `OpenClaw` baseline run (same day, `2026-12-30`):** Every proxied generation ID reconciled to `$0.000000` (including post-run re-queries on 4 SSE fallbacks), and every `Hermes main` direct task delta matched `state.db` `estimated_cost_usd` to `$0.000000`. One earlier shared-account Phase-A `/api/v1/credits` delta (`$0.201446`) sat outside the 199 logged calls and did not affect any per-generation cost or direct-lane task delta.
4. **Why OpenClaw `2026.12.24` hit `0.00%` cache on OpenRouter:** Verified directly in `dist/extra-params-*.mjs`: `return s === 'anthropic-direct' ? 'short' : undefined`. Out of the box, OpenClaw sent `0/25` `cache_control` markers on OpenRouter.
5. **Reproduce it yourself:** Check the `v1.1.1` source tree (`src/openrouter.mjs`, `tests/foundation_019_desktop/rc24_final_security_cache_release_lock.test.mjs`) and run any multi-turn workspace suite against `openrouter.ai/api/v1` with your own key. No hidden flags, no cherry-picked prompts, no proprietary backend leaks.
