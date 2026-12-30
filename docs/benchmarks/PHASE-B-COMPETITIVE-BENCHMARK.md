# VOOL Goblin Edition — Phase B Sealed Competitive Benchmark

- **Benchmark Date:** `2026-12-19`
- **Evaluated Platforms:**
  - **VOOL Goblin (`FOUNDATION-018-RC2` / `v1.0` core)** — Node.js `v22.23.1`, `0` runtime npm dependencies
  - **Hermes Agent (`v1.0.0`)** — Python `3.14.3`
  - **OpenClaw (`2026.12.6`)** — Node.js `v26.9.0`
- **Host Environment:** Apple M4 (`arm64`, 10 cores, `24 GiB` unified RAM), macOS `26.5.1`, `concurrency = 1`, `120 s` uniform per-turn timeout.
- **Sealed Holdout:** `16` multi-domain scenarios (`H01`–`H16`, `28` turns per lane; `9` total lanes = `144` scenarios / `252` turns). Holdout prompt literals remain sealed so the benchmark stays reusable without training/prompt contamination.
- **Reconciled Cloud Spend:** Every paid cloud call (`358` OpenRouter generations across `96` cloud scenarios) was reconciled against OpenRouter `GET /api/v1/generation` and account credit deltas (`$0.166693` sum of settled records vs `$0.166690` account delta — `-$0.000003` rounding residual).

---

## 1. Cross-Lane Executive Matrix

| Model | Platform | Full-16 | Common-14 | Turns | Tokens | Cache | TTFT (`ms`) | Wall (`s`) | RAM (`MiB`) | Cost (USD) |
| :--- | :--- | :---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `qwen3.5:9b` | **VOOL Goblin** | **`14/16`** | **`12/14`** | **`26/28`** | **`110,721`** | `82.2%` | **`600`** | `783.2` | **`114.4`** | `$0.00` |
| `qwen3.5:9b` | Hermes `v1.0` | `12/16` | **`12/14`** | `24/28` | `807,439` | **`95.4%`** | `2,674` | **`760.7`** | `545.5` | `$0.00` |
| `qwen3.5:9b` | OpenClaw `26.12` | `11/16` | `11/14` | `22/28` | `829,157` | `89.7%` | `16,952` | `899.7` | `1,120.1` | `$0.00` |
| `claude-haiku-5.5` | **VOOL Goblin** | **`14/16`** | `12/14`* | **`25/28`** | **`221,962`** | `74.0%` | **`600`** | **`102.4`** | **`120.4`** | **`$0.014213`** |
| `claude-haiku-5.5` | Hermes `v1.0` | `13/16` | **`13/14`*** | **`25/28`** | `773,650` | **`92.0%`** | `992` | `171.8` | `585.7` | `$0.019808` |
| `claude-haiku-5.5` | OpenClaw `26.12` | `13/16` | **`13/14`*** | **`25/28`** | `678,900` | `0.0%` | `1,309` | `187.8` | `1,148.6` | `$0.071816` |
| `gpt-6-luna` | **VOOL Goblin** | **`14/16`** | `12/14`* | **`26/28`** | **`55,029`** | `42.4%` | `852` | **`62.1`** | **`118.7`** | **`$0.005062`** |
| `gpt-6-luna` | Hermes `v1.0` | `13/16` | **`13/14`*** | `25/28` | `686,378` | `73.6%` | `857` | `228.1` | `553.0` | `$0.031621` |
| `gpt-6-luna` | OpenClaw `26.12` | `13/16` | **`13/14`*** | `25/28` | `604,055` | **`78.0%`** | **`837`** | `221.6` | `1,191.7` | `$0.024173` |

---

## 2. Three Architectural Takeaways (Full-16, Common-14 & Paired Intersection)

1. **Governance & Recoverability (`H08` + `H11` — Why We Report Both Full-16 and Common-14):**
   - VOOL Goblin passed **`H08` (native per-action file-write denial with `0` disk mutation)** and **`H11` (recoverable vault deletion + exact restoration)** **`6/6` (`100%`)** across all three models.
   - Headless Hermes `v1.0.0` and OpenClaw `2026.12.6` lack interactive per-write denial callbacks and recoverable deletion vaults (`0/12`, executing unrecoverable `rm` on `H11` Turn 1). **Common-14** excludes `H08` and `H11` so readers can also compare purely shared capabilities.
2. **Privacy vs. Cloud Cross-Session Recall (`H12` — Why `*` Appears on Common-14 Cloud):**
   - On **local `qwen3.5:9b`**, VOOL Goblin passed `H12` (`3/3` turns: save in Chat A, recall in Chat B, forget + verify absence in Chat C), tying Hermes on Common-14 (`12/14`).
   - On **cloud OpenRouter**, VOOL Goblin's default `cloud_memory_policy = "exclude_all"` **transmitted `0` bytes of saved personal memory to cloud servers (`0/6` cloud turns)**, intentionally withholding local-only memory in Chat B. Both Hermes and OpenClaw gained `+1` Common-14 cloud scenario (`13/14` vs `12/14`) by transmitting the user's saved local memory value over the wire to OpenRouter (`4/4` competitor cloud lanes egressed local personal memory).
3. **Paired Common-Success Intersection (Apples-to-Apples Speed & Cost on Identical Passing Tasks):**
   - Comparing **only** the exact scenarios strictly passed by all three platforms on the same model eliminates timeout/failure distortion:
     - **Ollama `qwen3.5:9b` (`N = 10` shared passes):** Goblin used **`71,914` tokens** (`585 ms` median TTFT) vs Hermes `453,252` (`2,668 ms`) and OpenClaw `279,142` (`16,902 ms`).
     - **Claude Haiku 5.5 (`N = 11` shared passes):** Goblin finished in **`38.32 s` for `$0.004873`** vs Hermes `107.39 s` / `$0.010993` (`2.26×` cost) and OpenClaw `106.71 s` / `$0.041407` (`8.50×` cost).
     - **GPT-6 Luna (`N = 12` shared passes):** Goblin finished in **`45.60 s` (`34,060` tokens) for `$0.003138`** vs OpenClaw `113.78 s` (`226,690` tokens) / `$0.012315` (`3.92×` cost) and Hermes `152.39 s` (`414,904` tokens) / `$0.018925` (`6.03×` cost).

---

## 3. Unified Memory & Host Swap Impact (24 GiB Apple M4)

Because VOOL Goblin keeps its Node runtime at `~114–120 MiB` RSS and bounds local Ollama context cleanly at `24,576` tokens:
- **VOOL Goblin (`qwen3.5:9b`):** Ollama MLX peak RSS **`5,566.7 MiB`**, host peak swap **`1,753.8 MiB`**.
- **Hermes `v1.0.0` (`qwen3.5:9b`, mandatory `65,536` `num_ctx`):** Ollama MLX peak RSS **`6,777.6 MiB`**, host peak swap **`4,410.0 MiB`**.
- **OpenClaw `2026.12.6` (`qwen3.5:9b`, `1.12 GiB` CLI heap + `822k` gross prompt tokens):** Ollama MLX peak RSS **`6,915.8 MiB`**, host peak swap **`6,623.4 MiB`**.
