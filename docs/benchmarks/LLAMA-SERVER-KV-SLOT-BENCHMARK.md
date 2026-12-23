# VOOL Goblin `v1.0.0` — Live `llama-server` (`llama.cpp`) KV Slot Prefix-Caching Benchmark

- **Benchmark Date:** `2026-12-23`
- **VOOL Runtime:** **VOOL Goblin `v1.0.0`** (`provider: "local_openai"`, `cache_strategy: "custom_endpoint_unverified"`, `0` runtime npm dependencies)
- **Inference Engine:** **`llama-server` (`llama.cpp` build `9690` / commit `0843245cb`)**, Apple Silicon `arm64` Metal (`AppleClang 21.0.0`)
- **Host Hardware:** Apple M4 (`arm64`, `24 GiB` unified memory), `4` active server slots (`n_ctx = 16384` per slot, default `--cache-prompt` + `8192 MiB` `--cache-ram`, `--jinja`)
- **Model Weights:** `ggml-org/Qwen3-1.7B-GGUF` (`Qwen3-1.7B-Q4_K_M.gguf`, `1.19 GiB`)
- **Workload:** 5-turn iterative multi-tool coding & verification loop (`fs_mkdir`, `fs_create`, `fs_edit`, `shell_run` executing `node --test` and throughput benchmarks, plus final synthesis — `10` sequential `/v1/chat/completions` SSE calls, `$0.00` spend)

---

## 1. Per-Call Wire & `llama-server` KV Slot Telemetry (`10` Live Calls)

Captured simultaneously at the raw HTTP `/v1/chat/completions` wire boundary and from `llama-server`'s SSE `timings` (`cache_n` = tokens served directly from the `llama-server` KV slot without re-evaluation; `prompt_n` = newly evaluated prompt tokens):

| Call | Turn / Phase | Wire Messages (`role:"tool"`) | Gross Prompt Tokens | KV Slot Reused (`cache_n`) | Newly Evaluated (`prompt_n`) | KV Slot Hit % | Prompt Eval (`ms`) | TTFT (`ms`) | Flat Strings (`0` Arrays) | `0` `cache_control` |
| :---: | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `#01` | Turn 1 · Cold Prefill | `2` (`0`) | `2,390` | `0` | `2,390` | `0.0%` | `3,680` | `3,697` | `true` | `true` |
| `#02` | Turn 1 · Tool Loop | `8` (`4`) | `3,747` | **`2,390`** | `1,357` | `63.8%` | `2,882` | `2,905` | `true` | `true` |
| `#03` | Turn 1 · Verification | `9` (`4`) | `3,936` | **`3,712`** | `224` | **`94.3%`** | **`524`** | **`548`** | `true` | `true` |
| `#04` | Turn 2 · Post-Compaction | `7` (`3`) | `3,777` | `2,332` | `1,445` | `61.7%` | `3,234` | `3,333` | `true` | `true` |
| `#05` | Turn 2 · Tool Loop | `8` (`3`) | `3,244` | `2,421` | `823` | `74.6%` | `1,851` | `1,875` | `true` | `true` |
| `#06` | Turn 3 · Multi-Tool Loop | `14` (`7`) | `4,530` | **`3,244`** | `1,286` | `71.6%` | `3,029` | `3,053` | `true` | `true` |
| `#07` | Turn 3 · Post-Compaction | `9` (`4`) | `3,840` | `2,332` | `1,508` | `60.7%` | `3,102` | `3,330` | `true` | `true` |
| `#08` | Turn 4 · Bench Creation | `6` (`2`) | `3,405` | `2,332` | `1,073` | `68.5%` | `2,388` | `2,408` | `true` | `true` |
| `#09` | Turn 4 · Warm Tool Step | `7` (`2`) | `3,461` | **`3,370`** | **`91`** | **`97.4%`** | **`205`** | **`230`** | `true` | `true` |
| `#10` | Turn 5 · Final Synthesis | `9` (`3`) | `3,928` | **`3,461`** | `467` | **`88.1%`** | `1,001` | `1,024` | `true` | `true` |
| **Warm** | **Calls `#02`–`#10`** | — | **`33,868`** | **`25,594`** | **`8,274`** | **`75.6%`** | — | **`230 ms` min** | **`100%`** | **`100%`** |
| **All** | **Calls `#01`–`#10` (incl. cold)** | — | **`36,258`** | **`25,594`** | **`10,664`** | **`70.6%`** | — | **`16.1×` max speedup** | **`100%`** | **`100%`** |

- **`system[0]` Byte Stability:** `1,426` bytes across **`10 / 10` calls (`0` bytes of prefix drift, `0` injected timestamps, `0` disabled-skill schema tokens)**.
- **Peak TTFT Collapse:** Cold Call `#01` required `3,697 ms` (`2,390` tokens evaluated); warm tool step Call `#09` reused `3,370 / 3,461` tokens (`97.4%`) and evaluated only `91` new tokens, delivering the first streamed token in **`230 ms` (`16.1×` faster)**.

---

## 2. Raw `llama-server` LCP Slot Matcher & Timing Log Excerpt

With `4` initialized slots (`id 0..3`, `n_ctx = 16384`), `llama-server`'s Longest Common Prefix (LCP) slot matcher automatically locked VOOL's sequential requests onto Slot `#3` (`sim_best = 0.881`, `f_keep = 0.993`) while archiving idle slots cleanly:

```text
srv    load_model: initializing slots, n_slots = 4
slot   load_model: id  0..3 | task -1 | new slot, n_ctx = 16384
srv    load_model: prompt cache is enabled, size limit: 8192 MiB
slot      release: id  3 | task 5305 | stop processing: n_tokens = 3487, truncated = 0
srv  update_slots: all slots are idle
slot get_availabl: id  3 | task -1 | selected slot by LCP similarity, sim_best = 0.881 (> 0.100 thold), f_keep = 0.993
slot launch_slot_: id  3 | task 5334 | processing task, is_child = 0
slot print_timing: id  3 | task 5334 | prompt eval time =  1001.36 ms /   467 tokens (  2.14 ms per token,  466.36 tokens per second)
slot print_timing: id  3 | task 5334 |        eval time =  5982.71 ms /   238 tokens ( 25.14 ms per token,   39.78 tokens per second)
slot print_timing: id  3 | task 5334 |    graphs reused =     5512
slot      release: id  3 | task 5334 | stop processing: n_tokens = 4165, truncated = 0
```

---

## 3. Three Local `/v1` Wire Engineering Details (`llama-server`, `vLLM` & `LM Studio`)

1. **Automatic Content-Array & `cache_control` Stripping (`CACHE-01` + `custom_endpoint_unverified`):**
   - When `providerId === 'local_openai'` (`http://127.0.0.1:8080/v1`, `:1234/v1`, or `:8000/v1`), `resolveOpenRouterCacheStrategy` in `src/openrouter.mjs` switches to `custom_endpoint_unverified` (`explicit_breakpoints: false`).
   - Every `system`, `user`, `assistant`, and `role: "tool"` message is transmitted as a **flat UTF-8 string** (`0` `[{ type: "text", cache_control }]` arrays), ensuring `llama-server`'s `--jinja` chat template renders byte-identical token prefixes across multi-step tool loops (`Call #01 → #02` reused `2,390 / 2,390` tokens — `100.0%` of Call `#01`'s prompt).
2. **Why Top-Level `cache_prompt` Is Intentionally Omitted on `/v1/chat/completions`:**
   - Modern `llama-server` enables `--cache-prompt` (`default: enabled`) and LCP slot matching automatically on `/v1/chat/completions`, whereas sending a non-OpenAI top-level `"cache_prompt": true` key causes **`vLLM`'s strict Pydantic validator** to reject the request with `HTTP 400 Extra inputs are not permitted`. Keeping the `/v1` JSON body strictly spec-clean allows VOOL's single `Local Server` connector to drive `llama-server`, `vLLM --enable-prefix-caching`, and `LM Studio` (`mlx-engine`) without dialect errors.
3. **Why Intra-Turn Steps Hit `94.3%–97.4%` While Cross-Turn Boundaries Pin `2,332` Tokens (`1.8K / 4.8K` Local VRAM Guard):**
   - Within an active multi-step turn (`Call #02 → #03` and `Call #08 → #09 → #10`), raw tool results stay uncompacted in memory, yielding **`94.3%–97.4%` KV slot reuse**.
   - At completed turn boundaries (`Call #04`, `#07`, `#08`), VOOL's local RAM guard (`maxSingleChars: 1800, maxTotalChars: 4800` in `src/tools.mjs`) compacts old finished-turn tool outputs so `16K–24K` local GPU slots never overflow into host swap — while keeping the entire **`2,332`-token `tools + system[0]` prefix `100%` pinned in the KV slot across every single turn** (contrasting with `>= 200K`-context Cloud mode, where `CACHE-04` retains `12,000 / 36,000` chars uncompacted across turns).

---

## 4. Reproduce Locally (`$0.00` Spend)

```bash
# 1. Start llama-server (llama.cpp >= b9500) on port 8080 with Jinja tool templates enabled:
llama-server -hf ggml-org/Qwen3-4B-GGUF:Q4_K_M --host 127.0.0.1 --port 8080 -c 16384 --jinja --metrics

# 2. Point VOOL Goblin v1.0 Settings -> Local Server (:1234 / :8080) to:
#    http://127.0.0.1:8080/v1
```
