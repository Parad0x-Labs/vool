# Tests and benchmarks

Every benchmark VOOL has published, with the release it belongs to. Each page lists every run,
including the ones that went worse for VOOL, the setup, the spend and what limits the numbers.

## Newest: head to head on four models

Sealed rerun, 27-28 November 2026: 57 tasks no agent had seen (12 memory questions, 45 jobs in a made-up
home folder), the same model for VOOL, OpenClaw and Hermes Agent, graded blind. Right answers out of 57:

| Same model for all three | VOOL | OpenClaw | Hermes |
| --- | --- | --- | --- |
| qwen3:8b (local) | **29** | 10 | about 2 |
| GPT 6.1 Terra | **34** | 28 | 25 |
| GLM 5.3 flashx | 32 | **40** | 38 |
| Claude Haiku 5.5 | 34 | **45** | 42 |

VOOL used 3 to 14 times fewer prompt tokens and was the cheapest on every cloud model in that run (all
through OpenRouter); it lost on GLM and Haiku. On a direct Claude key, where Hermes Agent caches its
prompt and VOOL does not yet, a December 2026 run had Hermes Agent about as cheap as VOOL and faster. It ran on builds from the week before 0.8.0. Costs, times and the weak spots:
[v0.8-computer-tasks.md](v0.8-computer-tasks.md#round-3-sealed-rerun-on-four-models-27-28-november-2026).

## Memory (VOOL 0.7)

On 150 never-used [LoCoMo](https://github.com/snap-research/locomo) questions, same reader model for
every agent, same GPT-4o grader:

| | VOOL | OpenClaw | Hermes |
| --- | --- | --- | --- |
| Right answers | **82.7%** (124 / 150) | 71.3% (107) | 62.7% (94) |
| Confidently wrong | **18** | 31 | 35 |
| Tokens per question | **9.6k** | 51.8k | 33.5k |
| Cost per question | **$0.0033** | $0.0100 | $0.0046 |
| Median answer time | **11.2 s** | 15.6 s | 16.2 s |

VOOL's lead is more than noise: p = 0.005 against OpenClaw and p < 0.001 against Hermes (exact McNemar
on matched questions). The memory shipped in VOOL 0.7 scored 123 of 150 on the same set. This test has not been rerun on 0.8 yet. Full method,
every round and the weak spots: [v0.7-memory-locomo.md](v0.7-memory-locomo.md).

## All benchmarks

| Benchmark | What it measures | Release | Page |
| --- | --- | --- | --- |
| Memory (LoCoMo) | How well VOOL remembers a long conversation, against Hermes Agent, OpenClaw and the whole chat pasted into the prompt | Released in 0.7 | [v0.7-memory-locomo.md](v0.7-memory-locomo.md) |
| Prompt caching and cost | What caching saves on Claude, and VOOL's cost and answer quality next to Claude Code on the same messages | Off by default; on by default is planned, not released yet | [v0.7.3-prompt-caching.md](v0.7.3-prompt-caching.md) |
| Computer tasks | Everyday "do this on my computer" requests against OpenClaw and Hermes Agent, blind-graded (rounds 1-2 publish every task and answer) | Released in 0.8 (rounds 1-2 on a 0.8 development build; round 3 a sealed rerun on four models, with the losses) | [v0.8-computer-tasks.md](v0.8-computer-tasks.md) |

Page names start with the VOOL release they test. "Released" means that build is out; "planned" means
the feature is still on its way and the page describes a development build.

## Files

* [`results.json`](results.json) and [`make_charts.py`](make_charts.py): numbers and charts for the memory benchmarks.
* [`prompt-caching-results.json`](prompt-caching-results.json) and
  [`make_prompt_caching_charts.py`](make_prompt_caching_charts.py): numbers and charts for prompt caching.
* Both scripts use the standard library only and write to [`charts/`](charts/), for example
  `python docs/benchmarks/make_prompt_caching_charts.py`.
* [`computer-tasks-0.8/`](computer-tasks-0.8/): the full proof pack for the computer-task page (tasks, keys,
  answers, jury verdicts, sandbox profiles, scripts; `SHA256SUMS` lists every file).
