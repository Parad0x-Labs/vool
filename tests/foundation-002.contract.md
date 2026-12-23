# VOOL 1.0 GOBLIN — Foundation 002 Acceptance & Regression Contract

Written **prior to implementation**. Deterministic security and integrity controls are tested and reported separately from live model-quality results and browser UI checks.

## A. Foundation 001 Regression Gate (Must All Continue Passing)
- All `11/11` Milestone A deterministic tests (`tests/milestone_a/*.test.mjs`).
- All `13/13` Milestone B deterministic tests (`tests/milestone_b/*.test.mjs`), updated only where default settings intentionally changed (e.g., new chats defaulting `tools_enabled` per setting while still supporting `tools_enabled = false` explicitly).

## B. Foundation 002 Deterministic Controls (`tests/foundation_002/*.test.mjs`)

1. **`macos_ram_and_defaults.test.mjs`**
   - Parses real macOS `vm_stat`, `memory_pressure -Q`, and `sysctl` outputs accurately: distinguishes `free_bytes`, `used_bytes_estimate` (app+wired+compressed), `cached_files_bytes`, `estimated_available_bytes` (explicitly labeled as estimate), `swap`, `pressure_level`, and `system_free_percentage`.
   - Default new chats respect persistent `default_tools_enabled` and `web_access_enabled` settings; disabling tools sends `0` schemas; disabling web removes `web_search` and `web_fetch` schemas and denies execution (`web_access_disabled`).
   - Isolated default workspace (`workspace/chat-<shortid>`) is visible and stable without widening access to Desktop/Documents/Downloads.
   - Prompt-token attribution object cleanly reports framing, tool schemas, history, user/attachments, and observations.

2. **`mkdir_and_terminal.test.mjs`**
   - `fs_mkdir` creates nested directories inside workspace root and rejects traversal/symlink/outside paths before creation.
   - `shell_run` ALWAYS requires fresh approval (`requires_fresh_approval = true`), even when a standing workspace file grant is active.
   - Approved `shell_run` executes the exact bound `(shell, cwd, command, execution_scope)` and captures real `stdout`, `stderr`, `exit_code`, `duration_ms`; denied/cancelled command never runs; modified/replayed `plan_id` is rejected/idempotent.
   - Active long-running command (`sleep 30`) cancels cleanly via `SIGTERM` and records `cancelled: true` without hanging.
   - Best-effort macOS `sandbox-exec` mode prevents writing to an outside temp path while allowing writes inside `workspace_root`; `execution_scope` disclosure is explicitly present in plan and receipt.
   - Local Git (`git init`, `git status`, `git add`, `git commit`, `git log`) works inside workspace with approval; remote Git mutations (`git push`, `git remote add`, `gh pr create`) are deterministically refused (`remote_git_disabled`).

3. **`web_access_and_ssrf.test.mjs`**
   - `web_fetch` blocks loopback (`127.0.0.1`, `::1`, `localhost`), RFC1918 (`10.x`, `172.16.x`, `192.168.x`), link-local/metadata (`169.254.169.254`), `file://`, `javascript:`, credentialed URLs, and redirects targeting private IPs.
   - Against a local mock HTTP server (using test-only `allowLoopbackForTest`), `web_fetch` extracts readable text + `<title>` cleanly, respects byte/char truncation caps, handles timeouts, detects anti-bot/CAPTCHA responses honestly (`blocked_by_challenge`), and wraps output as untrusted data with `source_url`.
   - `web_search` via replaceable `custom_json` mock adapter returns structured `{ title, url, snippet, source }` results; when `web_access_enabled = false`, both `web_search` and `web_fetch` are denied before any network call.

4. **`attachments.test.mjs`**
   - Text/code files ingest locally with exact SHA-256 and char truncation indicator.
   - Real generated `.pdf` (via macOS Quartz) and `.docx`/`.rtf` (via macOS `textutil`) extract real text locally without external services.
   - Binary/unsupported files (`.zip`, fake `.txt` with NUL bytes) are clearly marked unsupported without silent upload or crash.
   - Image attachments pass native base64 payloads ONLY to vision-capable models (`capabilities.includes('vision')`) and return an explicit `model_lacks_vision` warning/block on text-only models.
   - Prompt-injection text inside an attachment (e.g., `{"tool":"fs_delete",...}`) causes zero unauthorized tool execution and zero personal memory writes.

5. **`openrouter_provider.test.mjs`**
   - Against a local mock OpenRouter SSE server, streams visible tokens, reasoning deltas, incremental tool calls, usage counts, and mid-stream cancellation cleanly through the exact same `ChatRuntime` and `ToolExecutor`.
   - Secret store keeps API key out of SQLite, logs, error payloads, and `/api/diagnostics/bundle`; `redactSecrets` strips bearer tokens.
   - Per-chat provider isolation: Chat A on `ollama` and Chat B on `openrouter` never cross-contaminate; when Ollama is offline, `ollama` chat fails honestly with **zero** silent fallback to OpenRouter even when an OpenRouter key is configured.

6. **`budgets_and_continuation.test.mjs`**
   - Model-aware `auto` output budget selects `2048` for non-thinking models, scales thinking models up to `min(6144, floor(ctx * 0.45))` when `think_mode='auto'`, drops back to `2048` when `think_mode='off'`, and honors explicit numeric user overrides.
   - Legitimate multi-step tool loop hitting `max_tool_steps` pauses cleanly as `status='needs_continuation'` preserving partial tool observations; user-triggered `continueTurn` resumes cleanly and finishes the task.
   - Repeat identical failures still trigger the deterministic circuit breaker (never an unbounded retry loop); single-response duplicate tool spam is deduplicated and capped.

## C. Live Verification & Matched Comparisons
- Sequential 3-model live runs (`qwen2.5:7b`, `qwen3.5:9b`, `gpt-oss:20b`) on identical M4 24 GiB host and Ollama `0.40.14`:
  - Matched ordinary chat (tools off AND tools on) vs. direct Ollama and Foundation 001 baseline.
  - Live Foundation 002 capabilities: accurate macOS RAM & local time, `fs_mkdir`, governed `shell_run` + local `git`, live `web_search` + `web_fetch` (on real public internet with real URLs), real PDF/code attachment + image attachment on `qwen3.5:9b` (vision) vs `qwen2.5:7b` (non-vision refusal), mixed real+fictional memory, multilingual unseen coding/file tasks, and multi-step `S2b` check with the new model-aware thinking output budget!
- Real headless Chrome UI E2E verifying default tools & web toggles, workspace pill, Command Card (Copy does not execute; Run executes after click), drag/drop attachment chips, Settings provider/search/budget controls, Personal Memory, and zero console/page errors.
- Launcher verification: `./goblin.sh start|status|restart|stop|test|export`.
