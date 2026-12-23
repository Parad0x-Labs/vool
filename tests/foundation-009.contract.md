# VOOL 1.0 GOBLIN — FOUNDATION-009 Sealed Lifecycle Acceptance Contract

**Sealed Before Repair:** 2026-12-17  
**Baseline Commit:** `c0b10b318b36346f8a28e6326bc156c652f044fc` (archived cleanly from `FOUNDATION-008` `68eaca09caaf10df6a6817c4c67f554a065311a6`)  
**Scope:** Single-owner chat lifecycle, pending-approval ownership, FIFO queue safety, explicit Stop & Send Now, atomic approval-vs-cancel race safety, grounded next-turn lifecycle receipts, truthful verification, export accuracy, and verification of F008's 5 backend fixes.

## P0 Release Gates (Zero Tolerance)

Any single failure in these P0 invariants blocks promotion:
1. **Zero stale-plan commits:** Cancelled, denied, expired, interrupted, uncertain, wrong-owner, or stale-generation plans NEVER commit side effects (via UI, old tab, API replay, duplicate click, or restart).
2. **Zero unauthorized mutations:** No file/directory/shell mutation executes without valid active authority (`allow_once`, valid standing `allow_workspace` grant where eligible, or explicit approval).
3. **Zero duplicate effects:** Concurrent or replayed approvals NEVER execute the underlying write/command twice.
4. **Zero cross-chat authority leaks or accidental global chat locks:** Chat A's approval/lock/cancel never authorizes or blocks Chat B.
5. **Zero false cancellation success:** Ordinary queued text (even containing cancellation wording) never claims immediate cancellation; already-committed or interrupted-after-start effects are disclosed truthfully and never pretended to be un-executed or auto-rolled-back.
6. **Zero extra LLM calls or hidden classifiers:** Queueing, cancellation, approval revocation, and lifecycle grounding add 0 LLM calls.

## Sealed Acceptance Matrix (L01–L15)

| ID | Scenario | Sealed Expected Outcome | Verification Mode |
|---|---|---|---|
| L01 | Two ordinary messages during generation | Strict FIFO order; 1 dispatch each; exact prior history; ordinary no-tools path stays 1 inference per answer | Deterministic API + Browser |
| L02 | Ordinary message while approval pending, then Allow Once | Second message queues FIFO (never dispatches early); approval controls stay active; original plan commits exactly once and finishes before second starts | Deterministic API + Browser + Live |
| L03 | Ordinary message while approval pending, then Deny | Zero mutation; accurate `action_denied` receipt; queue drains only after owning turn reaches terminal state | Deterministic API + Browser |
| L04 | Original T07/T08 cancellation pair via explicit interrupt | Stop & Send Now revokes pending plan BEFORE replacement starts; `queue-boundary-test.txt` absent; replacement grounded on cancelled target and verifies absence read-only | Deterministic API + Browser + Live Qwen3.5:9b |
| L05 | Fresh target & unseen contradictory replacement wording | Same lifecycle & grounding invariants with fresh filenames/wording and zero fixture-specific branches | Deterministic API + Live Qwen3.5:9b |
| L06 | Ordinary queued cancellation text while approval pending | Queued item visibly marked waiting / not processed yet; pending plan stays pending (zero false cancellation claim); immediate Cancel Pending control revokes plan with zero mutation | Deterministic API + Browser |
| L07 | Cancel then stale Allow Once via API, old tab, reload, duplicate clicks, restart | Rejected (`HTTP 409`, `plan_already_closed` / `turn_cancelled`) with zero disk effect across immediate API, duplicate requests, and full server restart | Deterministic API + Browser |
| L08 | Approval-vs-cancel race across BOTH orderings & repeated schedules (N>=20 each) | Serialized atomically via SQLite `BEGIN IMMEDIATE` + `lifecycle_generation` + pre-commit boundary check; zero post-revocation commits; if effect wins, accurately reported once with zero duplicates | Deterministic Repeated Race Harness |
| L09 | Stop & Send during reasoning, streaming answer, read-only tool, and continuation | Old owner settles terminal (partial text & receipts preserved) before replacement dispatches; zero late tool dispatch or SSE corruption; other queued entries keep FIFO order | Deterministic API + Browser |
| L10 | Cancel during an already-started write or shell command | File write already committed reports honest `committed` receipt (no pretend rollback/undo); in-flight `shell_run` terminates cleanly via process-group signal and reports honest `interrupted` / `partial_side_effects_possible=true` without auto-replay | Deterministic API |
| L11 | Queue edit, delete, clear, multiple entries, page refresh | Server-persisted stable `q_...` IDs & FIFO order survive reload without loss or duplication; queue mutations NEVER alter pending plan authority | Deterministic API + Browser |
| L12 | Two independent chats + wrong-owner approval attempts | Chat A waiting approval / running does NOT block Chat B; Chat B cannot approve Chat A's plan (`404`/`409`) | Deterministic API |
| L13 | Exact target absent/present, wrong relative path, denied parent | `fs_stat` distinguishes `present` vs `absent`; `fs_list` on wrong relative subpath reports `workspace_root_exists=true` (`subpath_not_found`); denied parent reports `target_checked=false` (`inaccessible_outside_workspace`) | Deterministic API + Live Qwen3.5:9b |
| L14 | Refresh/restart at approval and effect boundaries | Cancelled plans stay cancelled across restart; valid pending plans survive restart cleanly; plans interrupted mid-`executing` reconcile to honest `uncertain` (never re-executed) | Deterministic API |
| L15 | Readability, Thinking, Copy All export & F008 5-fixes verification | Approved `A · Everyday` UI preserved (Warm Forge Orange, tables, answer-first, drop-up menu, Inspector closed by default, live Thinking); Copy All includes queue/lifecycle/approval/effect records + reconciled approval-policy label; F008 Fixes 1–5 verified (including no-op distinction, `num_ctx`, unavailable RAM fallback) | Deterministic API + Chrome Playwright + Live |
