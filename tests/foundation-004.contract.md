# Foundation 004 Verification Contract

## Invariants Inherited Unchanged
1. All 46 inherited deterministic tests (`milestone_a`, `milestone_b`, `foundation_002`, `foundation_003`) continue to pass with unchanged semantic meaning.
2. Ordinary chat (`tools_enabled=false`) executes strictly 1 provider call with `tools_offered_count=0`, `schema_tokens_est=0`, zero hidden secondary inference, zero silent model/provider switching.
3. Strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`) preserved across all pages and components (including native SVG charts).
4. Frozen prior foundations (`FOUNDATION-001`, `FOUNDATION-002`, `FOUNDATION-003`) remain completely unmodified.

## Foundation 004 Deterministic Contracts (`tests/foundation_004/`)
1. **Copy All Structured Export (`copy_all_export.test.mjs`):**
   - `GET /api/chats/:id/export` returns chronological Markdown/plain text from underlying SQLite records (user messages, attachments, initial + resumed reasoning, approval proposals + settled decisions, assistant text, Trusted Runtime Records, full Activity metrics & per-call breakdown, full tool calls with complete `plan_id`/`effect_id`/`deletion_id` and full 64-hex SHA-256 hashes, failures/retries/recovery outcomes, chat/build/model IDs, export timestamp).
   - Redacts registered secrets, Bearer tokens, and API keys; excludes hidden system prompt, unrelated chats, and unsent drafts; marks streaming turns clearly as incomplete snapshot.
   - Zero inference, zero network calls.
2. **Lossless Compaction, Restore & Memory (`structured_evidence_restore_memory.test.mjs`):**
   - History compaction NEVER truncates opaque IDs (`deletion_id`, `effect_id`, `plan_id`) or full 64-hex `sha256`/`before_sha256` hashes, even when multiple fields exceed 240 chars.
   - Randomized filenames/content test: delete two distinct files, attempt restore with wrong `deletion_id` (fails closed, no mutation), deny exact-path restore (vault entry preserved, `vault_entry_preserved: true`, `permanently_deleted: false`), then approve exact-path restore without `deletion_id` (byte-identical on disk, other file remains absent and recoverable in vault, backup file untouched, `separate_content_read_performed: false`).
   - `fs_stat` absence reports `verified_absent_from_workspace: true` and `vault_not_checked: true`.
   - `buildExecutionSummary` reports `memory_remember` stored keys accurately (`obs.stored`) and distinguishes `recovered_after_failures` from unresolved `partial_with_failures` while retaining every failed attempt.
   - Cross-chat explicit memory remember/recall/forget with clear `user_name` / `assistant_name` keys and fictional clauses excluded, verified directly in SQLite.
3. **Prefix-Stable Efficiency (`efficiency_kv_prefix.test.mjs`):**
   - `post_denial_final_answer` and `empty_thinking_only_recovery` keep `tools` stable when native tools are enabled (preserving KV cache prefix) while enforcing client-side final-answer enforcement (ignoring any unexpected tool call proposals on forced-final pass) and bounded recovery.
4. **General Web Extraction & Safety (`web_usefulness.test.mjs`):**
   - Distinguishes transport HTTP 200 from usable extracted content (`redirect_only_stub` for Google News JS redirects, `empty_or_js_shell` for tiny boilerplate pages like `"MSN"`).
   - Preserves SSRF blocks, bounded sizes, canonical URL preference/deduplication, and honest error reporting on unavailable sources.
5. **Markdown & Safe Native SVG Charts (`markdown_and_charts.test.mjs`):**
   - Inline bold/italic containing inline code (``**`file.txt`**``), `_italic_`, escaped punctuation (`\*`, `\_`, `\|`), malformed/1-dash/ragged GFM tables, and XSS neutralization render cleanly.
   - Declarative ```chart JSON blocks (`bar`, `donut`, `pie`, `line`, `progress`) render safe pure-DOM SVG with zero inline JS/styles/HTML, accurately reflect supplied values (64/37/19 of 120, zero values), and fall back cleanly to Markdown code blocks on invalid JSON, non-finite/negative invalid data, unknown chart types, or oversized datasets (`> 24` items).

## Browser E2E Verification (`scripts/verify_foundation_004_ui.py`)
- Real headless Chrome verification covering:
  - One-click **Copy All** button with collapsed Thinking/Activity panels, approvals, failures/recoveries, reload persistence, and Unicode — verifying exact clipboard/exported text completeness.
  - Smart scrolling during active streaming: user scrolling upward stays detached with **Jump to latest** visible; clicking **Jump to latest** re-attaches; expanding Activity/Thinking never jumps scroll; scrolling never disabled during generation.
  - Per-chat draft isolation across existing chats and `+ New chat` (drafts preserved per chat, never leaked or sent/copied as history).
  - Zero horizontal page overflow (`document.documentElement.scrollWidth <= window.innerWidth`) with long URLs, 64-hex hashes, paths, unbroken 300-char lines, and wide tables.
  - Literal escaped Markdown & bold-code & GFM tables render cleanly; post-denial processing state immediately replaces `Approval needed` chip and disables buttons; recovered-vs-failed badge renders accurately; native SVG charts render cleanly under strict CSP with zero console/page errors.

## Matched Live Verification (`scripts/verify_foundation_004_live.mjs`)
- Paired frozen F003 (`41819`) vs candidate F004 (`41820`) comparison on `qwen3.5:9b` (identical digest, context cap, settings, warm/cold protocol):
  - Ordinary chat tools-off parity
  - Fresh & long-chat tool turns, approval, denial (measuring post-denial `prompt_eval_ms` improvement!), recovery
  - Diverse public web tasks (latest completed official decision vs predictions, public documentation question, dated public announcement, unavailable source)
- Bounded compatibility smoke test on `qwen2.5:7b` (all raw runs including failures preserved honestly).
