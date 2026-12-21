## Summary

<!-- 1–3 sentences: what problem does this PR solve or what capability does it add? -->

## Area Touched

- [ ] **Docs / Skills** (`README.md`, `docs/**`, Skills recipes — runs ~15s Docs Fast-Lane)
- [ ] **Frontend UI** (`public/**` — strict CSP: `0` `.innerHTML`, `0` inline `style=""`)
- [ ] **Node Runtime** (`src/**`, `goblin.sh`, `packaging/**` — `0` runtime npm dependencies)
- [ ] **Tauri v2 Desktop Shell** (`desktop/src-tauri/**`)
- [ ] **Security / Authority / Prompt Prefix** *(requires prior Issue/RFC discussion)*

## Verification

- [ ] Ran `npm test` locally (`GOBLIN_SECRET_STORE=memory npm test`) — all suites pass
- [ ] Zero runtime `npm` dependencies added to `package.json`
- [ ] No secrets, API keys, personal filesystem paths, or runtime `profile/` files included
- [ ] Updated relevant docs if user-facing behavior changed
