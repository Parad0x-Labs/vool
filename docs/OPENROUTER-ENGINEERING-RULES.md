# OpenRouter Engineering Rules (`VOOL` Cloud Provider Stack)

These six rules govern every OpenRouter request emitted by `src/openrouter.mjs`, `src/tools.mjs`, and `src/chat_runtime.mjs`. Do not regress them in future RCs.

1. **Top-20 OpenRouter Empirical Prompt Caching Strategy (Explicit vs. Implicit Families)**
   - `resolveOpenRouterCacheStrategy` enables `explicit_breakpoints: true` (`cache_control: { type: 'ephemeral' }`) + sticky `session_id` strictly on verified `openrouter.ai` / `api.openrouter.ai` endpoints (or `/models` advertising explicit cache support). Unverified custom OpenRouter-compatible URLs (`custom_endpoint_unverified`) and `provider_prompt_caching: 'off'` (`explicit_markers_off`) emit zero `cache_control` markers; unknown slugs remain on `none_unsupported`.

   | Family Regex | Strategy `mode` | `explicit_breakpoints` | Empirical Live Hit Rate / Notes |
   | :--- | :--- | :--- | :--- |
   | `^anthropic\/claude-` | `anthropic_ephemeral_breakpoints` | `true` (2-bp) | `21,852 / 21,867` (`99.93%`, `12.3×` cheaper; `0%` without `cache_control`) |
   | `^google\/gemini` | `gemini_ephemeral_breakpoints` | `true` (2-bp) | `99.3%` (`3.5-flash-lite`), `79.8%–99%` (`gemini-4-neon`, `4×–15×`; clears `4,096-token` minimum cache floor) |
   | `^tencent\/hy` | `tencent_ephemeral_breakpoints` | `true` (2-bp) | `tencent/hy4-flash`: `3,177 / 3,178` (`99.97%`, `17.4×` cheaper; `0.0%` without `cache_control`) |
   | `^(?:openai\|deepseek\|qwen\|z-ai\|moonshotai\|minimax\|meta\|meta-llama\|typesafe\|nvidia\|x-ai\|mistralai\|cohere\|amazon\|liquid\|stepfun-ai\|bytedance\|arcee-ai\|perplexity\|microsoft\|ai21)\/` | `implicit_prefix_stable_order` | `false` (`0` markers + `session_id`) | Flat string content ONLY (never emit `cache_control` arrays, which drop `z-ai/glm-*` & `moonshotai/kimi-*` to `0%`): `deepseek-v4.1-flash-1214` `98.5%` (`25×`), `meta/muse-ember-1.1` `99.2%` (`20×`), `moonshotai/kimi-k3.1-pro` `99.5%`, `minimax/minimax-m3.1-flash` `98.7%` (`8.6×`), `z-ai/glm-5.3-flash` `98.6%`, `typesafe/jev-*` `96.2%`, `openai/gpt-6-luna` `94.7%`, plus `cohere/*`, `amazon/*`, `liquid/*`, `stepfun-ai/*`, `bytedance/*`, `arcee-ai/*`, `perplexity/*`, `microsoft/*`, `ai21/*` (`CACHE-03`) |
   | Unknown slugs (e.g. `custom/unsupported-model`) | `none_unsupported` | `false` | Zero `cache_control` markers (`F015-3`) |

2. **Two-Breakpoint Rolling Cache + Volatile-Memory & Attachment Privacy Split**
   - **Breakpoint #1** sits strictly on `messages[0].content[0]` (the validated app-owned `staticPrefix`), leaving any volatile `tail` (`messages[0].content[1]`, such as consented Tier-1 personal preferences, workspace notes, OS locale, or skill summaries) outside Block 0.
   - **Breakpoint #2** sits on the nearest non-`tool` non-empty text message (`user` or text-bearing `assistant`, skipping `msg.role === 'tool'` per `CACHE-01`) starting at `startIdx = out.length === 2 ? 1 : out.length - 2` when `out.length >= 2` (`CACHE-02`: placing BP2 on `out[1]` on Turn 1 Call 1 clears Anthropic's `4,096`-token minimum cache floor so Turn 1 Call 2 and Turn 2 Call 1 hit immediately) and:
     - `provider_prompt_caching === 'conversation'` (explicit rolling conversation cache across all explicit-breakpoint families), OR
     - `provider_prompt_caching === 'auto'` across **all** explicit-breakpoint families (`anthropic_ephemeral_breakpoints`, `gemini_ephemeral_breakpoints`, `tencent_ephemeral_breakpoints`) whenever zero personal memory (`Active owner-stated personal preferences:` in `tail` or Tier-2 memory/follow-up blocks) and zero chat attachments (`[Chat attachment` / `[Turn Attachment` / `images` / `attachment_read` / `image_url`) sit in the payload — unlocking `95%–99.97%` out-of-the-box caching with macOS locale, scratchpad, and skill headers in `tail` while keeping `F015c-1` & `F015c-4` 100% protected (emitting ONLY Breakpoint #1 whenever personal memory or attachments are present).

3. **Sticky Zero-PII `session_id` Without Rigid `provider.order`**
   - On verified `openrouter.ai` requests when `cacheMode !== 'off'`, include deterministic `session_id = sha256(processBootSalt + ':' + chatId).slice(0, 24)` in the JSON body so OpenRouter keeps multi-step tool loops and follow-up turns pinned to the same upstream provider cache replica without hardcoding fragile `provider.order` arrays or leaking local chat IDs.

4. **Immutable Tool-Schema Array Across Every Step (`dropToolsOnForcedFinal = false`)**
   - Upstream providers hash `tools` ahead of `messages`. Never drop or mutate `body.tools` mid-turn (including forced-final synthesis steps after duplicate tool errors or step caps); keep `dropToolsOnForcedFinal = false` so the final synthesis step hits the warm tool+conversation KV prefix at ~90–99% cache discount.

5. **Zero Mid-Turn Prompt Clock Churn**
   - Never inject wall-clock timestamps (`new Date().toISOString()`, per-step timers, or dynamic counters) into `staticPrefix` or prior turn messages. All time checks happen via tools (`system_info`, `continuity_manage`, skills) or out-of-band watcher intervals.

6. **`VOOL/<semver>` Attribution Headers**
   - Outbound OpenRouter requests carry `User-Agent: VOOL/<semver> (+https://vool.dev)`, `X-Client-Name: VOOL`, `HTTP-Referer`, `X-OpenRouter-Title`, `X-OpenRouter-Categories`, and `X-Title` (using clean semver without internal `-goblin.NNN` build suffixes).

7. **55s Cloud HTTPS Keep-Alive, Break-Even `5,200 / 18,000` `wire_tool_history`, & Never Array-Wrap `role: 'tool'`**
   - OpenRouter omits `Keep-Alive: timeout=...`, so Node's default Undici pool closes PQ-TLS sockets after `4s`. Reuse `getCloudHttpsDispatcher(url)` (`keepAliveTimeout: 55_000`, `keepAliveMaxTimeout: 300_000`) for `https://` requests only (`undefined` for loopback `http://127.0.0.1` mocks).
   - On high-context Cloud chats (`native_context_length >= 200000` or `effective_context >= 131072`), `buildImmutableWireToolHistory` uses `{ maxSingleChars: 12000, maxTotalChars: 36000 }` (`CACHE-04`, preventing multi-file coding `DB_COMPACT_FALLBACK` KV busts); on standard `64K–199K` Cloud chats (`effective_context >= 65536`), it uses break-even `maxSingleChars: 5200` / `maxTotalChars: 18000` (`5,200 / 18,000`, while Local & Cloud → Local replay strictly cap at `1800 / 4800` to protect 24K RAM).
   - Never array-wrap `role: 'tool'` messages with `cache_control` (`CACHE-01`: `if (msg.role === 'tool') continue;` in `#formatMessages`): live probes proved array-wrapping `role: 'tool'` yields `0` cache writes and `+5.46%` JSON-escape bloat versus RC21's 2-breakpoint strategy (`system[0]` + last prior non-`tool` text message, `99.96%` cache on `google/gemini-3.5-flash-lite`).
