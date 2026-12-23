# Milestone A Test Contract — Everyday Local Chat

Defined **before** Milestone A implementation. Every deterministic test must pass before live Ollama tests; live Ollama tests and actual browser UI end-to-end tests must pass and be checkpointed before Milestone B begins.

## A1. Deterministic Unit & Provider-Mock Integration Tests (`tests/milestone_a/`)
1. **Model discovery & honest metadata (`ollama.test.mjs`):**
   - Discovers models from `/api/tags` and enriches via `/api/show`.
   - Preserves reported capabilities (`completion`, `tools`, `thinking`, `vision`), digest, parameter size, quantization, runner, and `*.context_length`.
   - Marks `context_length_verified: false` when `/api/show` omits `context_length` (never invents verified limits).
   - Surfaces actionable error state when Ollama is unreachable or returns HTTP 5xx.
2. **Thinking separation & empty-turn protection (`thinking_and_empty.test.mjs`):**
   - Streams native Ollama `message.thinking` separately from `message.content`.
   - Handles inline `<think>...</think>` tags split across chunk boundaries without swallowing prose that merely mentions `<think>` mid-line.
   - Provider finishing with thinking-only / zero visible content produces an explicit recoverable `failed` turn (`error_code: 'empty_thinking_only'`), never a blank `completed` turn.
   - Provider returning empty stream / network drop produces an explicit recoverable `failed` turn with preserved partial text if any.
3. **Context budget arithmetic (`budget.test.mjs`):**
   - Exact-fit and one-over boundary tests including system prompt, messages, schema allowance, framing, and output reserve (`total + schema + reserve <= effective_ctx` enforced on every trim exit and final check).
   - Preserves system prompt and active user turn (and active tool round when present) while shedding oldest completed history turns first.
   - Marks `truncated: true` and reports dropped turn count honestly when shedding occurs.
   - Rejects cleanly (`fit: false`, `reason: 'context_exhausted'`) if protected active content + schema + reserve exceeds effective context.
   - Unknown capacity explicitly reports `capacity_verified: false`.
   - Fractional token estimates always round up (`Math.ceil`), never truncate.
4. **Chat isolation, model pinning & restart persistence (`session_and_persistence.test.mjs`):**
   - Two chats maintain completely isolated histories and distinct `selected_model` pins.
   - Switching chats or changing Chat B's model never affects Chat A's model or history.
   - Changing a chat's model while a turn is in-flight does NOT alter the in-flight turn; affects only subsequent turns and records `chat_model_changes`.
   - Deterministic title is derived on Turn 1 (`title_source = 'derived'`), never clobbers a user rename (`title_source = 'user'`), and triggers zero extra provider calls.
   - Closing and reopening the SQLite database restores all chats, messages, models, telemetry, and titles identically.
   - Deleting a chat removes its turns/calls cleanly without touching sibling chats.
5. **Cancellation (`cancellation.test.mjs`):**
   - Aborting an in-flight stream aborts the upstream Ollama HTTP request immediately, persists status `'cancelled'` with accurately marked partial text, prevents any further chunk writes or queued continuations, and leaves the chat cleanly usable for the next turn.
6. **Zero hidden inference & zero tool-schema leakage (`overhead.test.mjs`):**
   - Ordinary chat turn issues **exactly 1** provider call (`provider_calls` count = 1), `tools` field omitted (0 schemas sent), zero background extraction, zero external calls.
   - Missing provider metrics remain `null` (unavailable), never coerced to `0`.
7. **XSS-safe Markdown renderer (`markdown.test.mjs`):**
   - Renders headings, paragraphs, bold/italic/inline code, lists, blockquotes, tables, safe links, and fenced code blocks with copy buttons.
   - Raw HTML (`<script>`, `<img onerror=...>`, `javascript:` URLs) is rendered strictly as inert escaped text / stripped URL, never executable DOM.

## A2. Live Local Ollama & Long-Conversation Tests (Milestone A Gate)
1. **Direct Ollama parity check:** Single-turn ordinary chat on `qwen2.5:7b` and `qwen3.5:9b` via GOBLIN API vs direct native Ollama `/api/chat`: verify 1 provider call, 0 tool schemas, real streaming deltas, accurate requested & reported model, and real Ollama timing/token counters.
2. **30+ turn coherent conversation:** 32-turn continuous conversation in one chat (coding, writing, translation, corrections, hypothetical discussion, multilingual Lithuanian/German/English, explicit callbacks to Turns 1, 5, and 15) verifying zero extra inference calls, clean context budgeting, and restart persistence.
3. **Live cancellation:** Start a long generation, click Stop mid-stream, verify upstream stream halts promptly, partial text is preserved with `cancelled` badge, and next turn succeeds cleanly.
4. **Live model pinning & isolation:** Run Chat 1 on `qwen2.5:7b` and Chat 2 on `qwen3.5:9b` sequentially; verify zero cross-chat contamination and accurate per-turn `requested_model` / `reported_model`.

## A3. Real Browser UI End-to-End Verification (Playwright / Chrome)
- Launch isolated `node src/server.mjs` on `127.0.0.1:41817`.
- Verify default screen opens directly to a working chat (no blocking popup/wizard).
- Test creating chats, selecting models, streaming a live reply, copying a fenced code block, renaming a chat, deleting a chat with native `<dialog>` confirmation, stopping a stream mid-generation, reloading the browser and restarting the server to confirm persistence, and opening Settings dialog.
