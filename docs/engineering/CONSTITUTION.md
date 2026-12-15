# VOOL Engineering Constitution

This document is the canonical policy for engineering changes, verification, and release
qualification in VOOL. Tool entrypoints (`AGENTS.md`, `CONTRIBUTING.md`, `CLAUDE.md`,
`GEMINI.md`) link here instead of duplicating rules.

## Non-Negotiable Rules

1. **Root cause first.** Reproduce the failure, trace the real call path, and inspect the
   owning module before editing. Distinguish confirmed causes from hypotheses. Any bounded
   short-term mitigation must be disclosed and tracked for removal.
2. **No symptom camouflage.** No prompt-specific keyword hacks, canned answers, output deletion,
   swallowed exceptions, fake receipts, or silent fallbacks that conceal failures. General
   deterministic parsing, validation, and exact arithmetic are encouraged when backed by a
   documented contract and tested beyond the trigger example.
3. **Simplify before extending.** Check existing owners first and repair the owning seam
   before adding another wrapper, router, fallback, model call, or module. Explain unavoidable
   duplication and its retirement path. Never strip necessary safety controls for line count.
4. **No test gaming.** Never weaken assertions, skip failing cases, force hidden non-default
   settings, or alter expectations just to obtain green runs. Intentional contract changes
   require explicit rationale, old-vs-new evidence, and retained security/failure coverage.
   Report every skip, xfail, quarantine, and changed expectation.
5. **Real-system proof.** Mocked tests verify contracts; live models verify semantic behavior;
   browser E2E verifies DOM workflows; OS/filesystem checks verify effects; packaged builds
   verify clean-install behavior. Never present a lower tier as proof of a higher tier.
6. **Independent oracle.** Verify side effects using external filesystem snapshots, parsed data,
   controlled HTTP fixtures, exact reference calculations, and real DOM/wire receipts rather
   than VOOL's self-reported text. Test decoys and negative controls. Product code must never
   modify evaluator fixtures or grading criteria.
7. **Security invariants.** Preserve `ExecutionGate`, user consent, cloud disclosure, spending
   caps, grounding gates, vault/Keychain handling, path containment, and symlink safety.
   Unknown model readiness differs from an explicit failed probe; any readiness override must
   be explicit, scoped, and auditable. Never bypass execution-time enforcement.
8. **Observable degradation.** Disclose real model identity (when attested), helper calls,
   retries, fallbacks, and tool failures with proper redaction. Never silently burst local
   turns to cloud providers or report a failed/denied operation as completed.
9. **Measurements before claims.** Record actual token counts, provider-reported cache
   reads/writes, latency, request counts, cost, accuracy, retries, and failure categories.
   Character counts or docs alone never prove speed, quality, or savings. Mark missing
   telemetry `unknown`.
10. **Scope discipline.** Separate bug fixes, architecture audits/migrations, features, and
    experiments into small, scoped, reversible commits and PRs.
11. **Cross-platform and multilingual correctness.** Avoid English-only prompt assumptions; test
    paraphrases, non-English prompts, Unicode/spaced paths, OS differences, and persistence.
    Do not claim unreviewed machine translations are native-speaker verified.
12. **No false completion.** Distinguish local commit, pushed branch, CI pending, merged, and
    release-verified states. Every handover lists exact commits, commands, denominators,
    failures, skips, and untested surfaces.
13. **No destructive cleanup without evidence.** Map call sites, persisted data, migrations,
    and compatibility before retiring code. Never delete or rewrite solely to shrink LOC.
14. **Small controlled iterations.** Record a baseline -> add a failing regression test -> apply
    the minimal owner fix -> run targeted checks and cumulative regression including security
    contracts.
15. **Truthful uncertainty.** Separate provider capacity/outage errors from code defects, model
    capability limits, and harness gaps. Never guess causality; after interrupts or resets,
    recover strictly from recorded repository and handover state.

## Enforcement Matrix (Existing Tooling + Review)

| Rule Group | Existing Automated Check | Required Human / Reviewer Evidence | Exceptions |
|---|---|---|---|
| Root cause & reuse (1–3, 13) | `ops/impact/governor.py gate`, `ops/verify.py`, `ruff check .` | Baseline repro trace + owner seam rationale in PR/handover | Bounded temporary mitigation with expiry |
| Test integrity & security (4, 7) | CI test shards, `CodeQL`, `Keep Floor local`, `test_ci_verification_contract.py` | Reviewer sign-off on any changed test expectation, skip, or security edit | Explicit maintainer approval recorded |
| Real proof & metrics (5–6, 8–9, 12) | `Linux desktop acceptance`, `CI/macos` | Raw live Ollama + Chromium DOM + packaged app pass/fail tables | Explicitly labeled `UNVERIFIED` |
| Scope & i18n (10–11, 14–15) | `tests/i18n/test_app_language_completion.py`, pre-push hygiene/identity hooks | Scoped commits, unseen holdout results (when provided) | Explicit maintainer approval only |

*Note:* Automated checks verify syntax, contracts, and traced impact coverage; they cannot by
themselves detect test gaming or judge architectural design, which remain reviewer duties.
