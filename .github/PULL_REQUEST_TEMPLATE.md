## Summary

<!-- 1–3 sentences: exact root cause fixed or capability added, and owning module(s) touched. -->

## Area Touched

- [ ] **Docs / Skills** (`README.md`, `docs/**`, Skills recipes)
- [ ] **Frontend UI** (`public/**` — strict CSP: `0` `.innerHTML`, `0` `eval`, `0` inline `style=""`)
- [ ] **Node Runtime / CLI** (`bin/**`, `src/**`, `goblin.sh`, `packaging/**` — `0` npm deps, modular files `<= 400` LOC)
- [ ] **Tauri v2 Desktop Shell** (`desktop/src-tauri/**`)
- [ ] **Security / Authority / KV Prompt Prefix** *(high-blast-radius — document exact invariants preserved below)*

## Blast-Radius Audit

<!-- Briefly note how each affected boundary was verified (or mark N/A if untouched): -->
- **KV Cache & Wire Format (`F018-10` / `CACHE-01..04`):**
- **Authority, Seatbelt & NTFS Confinement (`STANDARD` / `STRICT` / `FULL YOLO`):**
- **Cross-OS Parity (`macOS` / `Linux` / `Windows 10–11` `windowsHide: true`, CRLF, NTFS paths):**
- **SQLite Migration & Server Restart Recovery:**

## Real-Behavior & Tree-Locked Presubmit Verification (Zero Fake Tests, Zero Red CI)

- [ ] Added/updated real behavioral `node:test` assertions (`tests/**/*.test.mjs`) exercising real runtime/HTTP/SQLite/process execution (**`0` Python test scripts, `0` `readFileSync` source-grep fake tests, `0` hollowed-out mocks**) covering both happy + edge/refusal cases
- [ ] Verified live end-to-end user flow in the running app/CLI (unit tests alone are not sufficient)
- [ ] Ran `node scripts/ci_presubmit_gate.mjs` **after the final committed edit** (plus `env -u GOBLIN_TEST_ALLOW_UNAUTH_LOOPBACK npm run test:f021` if touching auth/CLI) — `100%` green on exact `HEAD^{tree}`
- [ ] Zero runtime `npm` dependencies, modular helpers `<= 400` LOC, strict technical commit/PR prose (no chat slang), and zero PII / developer paths / secrets / `profile/` files
