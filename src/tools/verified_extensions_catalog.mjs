/**
 * Static Offline Verified Extensions Vault Catalog (Zero Telemetry · Zero Network Fetches).
 * Curates 12 pre-audited, 1-click local skills across 4 categories with confinement metadata.
 */

export const CATALOG_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'security', label: 'Privacy & Security' }),
  Object.freeze({ id: 'coding', label: 'Coding & Data' }),
  Object.freeze({ id: 'research', label: 'Research & Docs' }),
  Object.freeze({ id: 'integrations', label: 'Integrations' }),
]);

export const VALID_CONFINEMENT_BADGES = Object.freeze([
  'Workspace Sandbox',
  'Seatbelt + Blind Keychain',
  'Zero-Network Skill',
]);

function buildSkillMarkdown({ name, version, description, domain, network = false, bodyLines }) {
  const head = [
    '---',
    `name: ${name}`,
    `version: ${version}`,
    `description: ${description}`,
    `domain: ${domain}`,
    ...(network ? ['network: true'] : []),
    '---',
    '',
  ];
  return [...head, ...bodyLines, ''].join('\n');
}

function freezeCatalogEntry(entry) {
  const reqSec = entry.required_secret ? Object.freeze({ ...entry.required_secret }) : null;
  return Object.freeze({
    id: entry.id,
    display_name: entry.display_name,
    category: entry.category,
    publisher: 'Parad0x Labs Verified',
    version: entry.version || '1.2.0',
    confinement_badge: entry.confinement_badge,
    required_secret: reqSec,
    summary: entry.summary,
    skill_markdown: buildSkillMarkdown({
      name: entry.display_name,
      version: entry.version || '1.2.0',
      description: entry.summary,
      domain: entry.category,
      network: entry.confinement_badge === 'Seatbelt + Blind Keychain',
      bodyLines: entry.body_lines,
    }),
  });
}

export const VERIFIED_EXTENSIONS_CATALOG = Object.freeze([
  freezeCatalogEntry({
    id: 'devscrub',
    display_name: 'DevScrub — Telemetry & Tracker Guard',
    category: 'security',
    confinement_badge: 'Workspace Sandbox',
    required_secret: null,
    summary: 'Parad0x Labs official telemetry, CNAME tracker, and AI-app spyware scanner & active guard with 0% app breakage.',
    body_lines: [
      '# DevScrub — Telemetry, CNAME Tracker & AI-App Spyware Guard',
      '',
      'Follow this governed workflow when auditing or sterilizing workstation and developer-tool telemetry:',
      '',
      '1. **Read-Only Discovery First**: Run `npx --yes github:Parad0x-Labs/devscrub scan --json` via governed `shell_run` to inventory active CNAME trackers, social binders, crash uploaders, and AI-app background collectors without mutating host state.',
      '2. **Blast-Radius Disclosure**: Present a concise Markdown table of findings grouped by vendor, telemetry endpoint, data class exposed, and verified 0%-breakage status before proposing changes.',
      '3. **Dry-Run Preview Before Sterilization**: Always run `npx --yes github:Parad0x-Labs/devscrub sterilize --dry-run` and wait for explicit user confirmation before applying host or config changes.',
      '4. **Active Guard Check**: Verify guard posture with `npx --yes github:Parad0x-Labs/devscrub guard --status`. Never disable core OS security daemons, auth endpoints, or signed updater channels.',
    ],
  }),
  freezeCatalogEntry({
    id: 'security-redteam-audit',
    display_name: 'Security Red-Team Code Auditor',
    category: 'security',
    confinement_badge: 'Zero-Network Skill',
    required_secret: null,
    summary: 'Static OWASP, SSRF, strict CSP, secret-hygiene, path-traversal, and supply-chain dependency-bloat code reviewer.',
    body_lines: [
      '# Security Red-Team Static Code Audit',
      '',
      'Execute a deterministic, zero-network static security review across the bound workspace using `fs_list` and `fs_read`:',
      '',
      '1. **Injection & DOM XSS / CSP**: Flag any `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, `new Function`, inline `style=""`, unparameterized SQL string concatenation, or shell interpolation (`shell: true`).',
      '2. **SSRF & Origin Boundaries**: Verify outbound HTTP fetchers block loopback (`127.0.0.0/8`, `::1`), RFC1918 LAN, link-local metadata (`169.254.169.254`), and DNS-rebinding redirects; verify loopback APIs check `Host`, `Origin`, and session tokens.',
      '3. **Filesystem & Archive Confinement**: Check `realpath` containment, symlink escape guards, Zip-Slip tar/zip extraction checks, and `0600`/`0700` file permissions.',
      '4. **Secret Hygiene & Dependency Bloat**: Flag hardcoded API keys, tokens, developer machine paths, and unpinned or unnecessary third-party dependencies. Report findings by severity (`Critical`, `High`, `Medium`) with exact `file:line` citations and minimal remediations.',
    ],
  }),
  freezeCatalogEntry({
    id: 'sqlite-analyst',
    display_name: 'SQLite Schema & Query Analyst',
    category: 'coding',
    confinement_badge: 'Workspace Sandbox',
    required_secret: null,
    summary: 'Zero-dependency node:sqlite local schema discovery, read-only query verification, and CSV/XLSX export workflow.',
    body_lines: [
      '# Zero-Dependency Local SQLite Analyst (`node:sqlite`)',
      '',
      'Inspect and analyze `.sqlite` / `.db` files inside the bound workspace using Node 22 built-in `node:sqlite` (`0` npm packages):',
      '',
      '1. **Strict Read-Only Connection**: Open databases exclusively with `new DatabaseSync(dbPath, { readOnly: true })` via `node -e` in `shell_run` unless the user explicitly asks to mutate a database.',
      '2. **Schema & Index Discovery**: Query `sqlite_master` (`type IN (\'table\',\'index\',\'view\')`), `PRAGMA table_info(...)`, and `PRAGMA index_list(...)` before writing analytical SQL.',
      '3. **Query Verification & Performance**: Run `EXPLAIN QUERY PLAN` on joins or aggregations over large tables, use bound `?` parameters, and double-check row counts and NULL handling.',
      '4. **Structured Export**: When requested, export verified result sets to `.csv` or formula-backed `.xlsx` in the workspace using `fs_write`.',
    ],
  }),
  freezeCatalogEntry({
    id: 'git-release-forensics',
    display_name: 'Git Release & Diff Forensics',
    category: 'coding',
    confinement_badge: 'Zero-Network Skill',
    required_secret: null,
    summary: 'Conventional-commit, regression bisect, diff-risk, and zero-PII / zero-secret pre-release audit workflow.',
    body_lines: [
      '# Git Release & Pre-Push Diff Forensics',
      '',
      'Audit local Git history and working-tree changes before commits, merges, or public releases:',
      '',
      '1. **Full Diff & Untracked Sweep**: Inspect `git status -sb`, `git diff --stat`, and `git diff` (staged and unstaged) to verify zero unintended file edits, debug artifacts, or binary bloat.',
      '2. **Zero-PII & Zero-Secret Gate**: Scan added lines for personal filesystem paths, LAN IPs, SSH aliases, tokens, API keys, emails, or informal chat phrasing.',
      '3. **Regression & Bisect Triage**: Pinpoint breaking changes via `git log -S` / `git log -L` or non-destructive `git bisect`, citing exact commit SHAs and root causes.',
      '4. **Crisp Engineering Commits**: Draft concise conventional commit messages (`feat:`, `fix:`, `security:`, `test:`, `docs:`) describing technical intent and verification proof.',
    ],
  }),
  freezeCatalogEntry({
    id: 'playwright-ui-verifier',
    display_name: 'Playwright Headless UI Verifier',
    category: 'coding',
    confinement_badge: 'Workspace Sandbox',
    required_secret: null,
    summary: 'Headless browser E2E layout, zero-console-error, strict-CSP, and WCAG contrast verification workflow.',
    body_lines: [
      '# Headless Browser UI & Accessibility Verifier',
      '',
      'Verify web and desktop UI flows deterministically against a live loopback server:',
      '',
      '1. **Ephemeral Loopback Harness**: Bind test servers on `127.0.0.1` port `0` (ephemeral free port) with isolated temporary state so test runs never collide with active user profiles.',
      '2. **Zero Console / Page / CSP Error Gate**: Attach `console` (`type === "error"`) and `pageerror` listeners before navigation; treat any runtime exception or CSP violation as a hard failure.',
      '3. **Layout & Responsive Geometry**: Measure `getBoundingClientRect()` across desktop (`1360x880`) and compact (`820x880`) viewports to ensure zero clipped tabs, zero horizontal overflow, and interactive controls `>= 28px` target height.',
      '4. **WCAG Contrast & Keyboard Semantics**: Verify native `<dialog>` / `aria-label` / `aria-pressed` states, keyboard focus visibility, and `>= 4.5:1` text contrast across light and dark themes.',
    ],
  }),
  freezeCatalogEntry({
    id: 'filesystem-architecture-map',
    display_name: 'Filesystem Architecture Mapper',
    category: 'coding',
    confinement_badge: 'Zero-Network Skill',
    required_secret: null,
    summary: 'Token-efficient codebase module boundary, import-cycle, dead-code, and line-budget architecture mapper.',
    body_lines: [
      '# Codebase Architecture & Module Boundary Mapper',
      '',
      'Build high-signal architectural maps of unfamiliar or large repositories with minimal token overhead:',
      '',
      '1. **Breadth-First Structural Index**: Start with `fs_list` and targeted symbol/import scans before reading full implementation bodies.',
      '2. **Dependency & Boundary Graph**: Trace module entrypoints, route handlers, data stores, and cross-layer imports; highlight circular dependencies, monolith hotspots (`> 400` LOC helpers), and dead exports.',
      '3. **Data-Flow & Trust Boundaries**: Document where untrusted external inputs enter, where validation/auth gates execute, and where persistent state or side effects commit.',
      '4. **Deliverable Format**: Produce concise Markdown architecture summaries with exact file links, LOC tables, and Mermaid `flowchart` diagrams.',
    ],
  }),
  freezeCatalogEntry({
    id: 'pdf-xlsx-briefing-studio',
    display_name: 'PDF, XLSX & DOCX Briefing Studio',
    category: 'research',
    confinement_badge: 'Zero-Network Skill',
    required_secret: null,
    summary: 'Executive multi-page PDF, formula-verified .xlsx, and .docx deliverable producer via VOOL zero-dep compiler.',
    body_lines: [
      '# Executive PDF, Excel (.xlsx) & Word (.docx) Briefing Studio',
      '',
      'Produce publication-ready office documents inside the chat workspace using VOOL’s built-in zero-dependency `fs_write` compiler:',
      '',
      '1. **Executive PDF & DOCX Briefings**: Structure `.pdf` and `.docx` deliverables with a clear title block, executive summary table, numbered analytical sections, and explicit assumptions/citations.',
      '2. **Formula-Backed `.xlsx` Workbooks**: Use live spreadsheet formulas (`=SUM(...)`, `=AVERAGE(...)`, `=IF(...)`) rather than hardcoded summary totals so downstream edits recompute accurately.',
      '3. **Cross-Total & Readback Verification**: After writing `.pdf`, `.xlsx`, or `.docx` via `fs_write`, verify output byte size and read back structured cells/text via `fs_read` to confirm zero broken formulas or truncated tables.',
      '4. **Hot-Edit Friendly Structure**: Keep clean tabular headers and semantic Markdown/sheet sections so the user can tweak cells in VOOL’s 1-click Hot-Edit preview.',
    ],
  }),
  freezeCatalogEntry({
    id: 'obsidian-local-notes',
    display_name: 'Obsidian Local Vault Organizer',
    category: 'research',
    confinement_badge: 'Workspace Sandbox',
    required_secret: null,
    summary: 'Local Markdown vault organizer, daily-note linker, and frontmatter skill strictly confined to approved folders.',
    body_lines: [
      '# Local Obsidian & Markdown Knowledge Vault Organizer',
      '',
      'Organize, search, and cross-link local Markdown vaults without cloud sync or external plugins:',
      '',
      '1. **Strict Folder Confinement**: Operate only inside the bound workspace; call `fs_request_folder_access` first if the user references an external Obsidian vault folder.',
      '2. **YAML Frontmatter Preservation**: Preserve existing `---` YAML frontmatter keys (`title`, `date`, `tags`, `aliases`) byte-for-byte when updating notes via `fs_edit`.',
      '3. **Wikilink & Orphan Hygiene**: Resolve `[[Note Title]]` and `[[Note#Heading|Alias]]` links across subfolders, surface broken links or untagged orphan notes, and maintain clean index (`MOC`) pages.',
      '4. **Non-Destructive Archival**: Never delete user notes without explicit confirmation (VOOL automatically backs up any `fs_delete` target in the SHA-256 Deletion Vault).',
    ],
  }),
  freezeCatalogEntry({
    id: 'brave-deep-research',
    display_name: 'Brave Deep Citation Research',
    category: 'research',
    confinement_badge: 'Seatbelt + Blind Keychain',
    required_secret: {
      key: 'brave_search_api_key',
      label: 'Brave Search API Key',
      placeholder: 'BSA… (saved in OS Keychain)',
      optional: true,
    },
    summary: 'Multi-source timestamped citation and primary-source fact-verification workflow paired with Keychain brave_search_api_key.',
    body_lines: [
      '# Multi-Source Deep Research & Fact Verification (Brave Search)',
      '',
      'Conduct rigorous, zero-CAPTCHA primary-source web research using `web_search` and `web_fetch` (paired with OS Keychain `brave_search_api_key` when configured):',
      '',
      '1. **Query Decomposition**: Break complex questions into 2–4 targeted factual queries targeting official documentation, regulatory filings, release tags, and primary datasets.',
      '2. **Full-Text Verification**: Use `web_fetch` on top authoritative URLs rather than relying solely on search snippets; verify publication dates and exact version numbers.',
      '3. **Contradiction Triangulation**: Cross-check quantitative claims across at least two independent primary sources and explicitly note any discrepancies or staleness.',
      '4. **Inline Timestamped Citations**: Attribute every factual claim with a clickable Markdown link `[Source](https://...)` and observed date.',
    ],
  }),
  freezeCatalogEntry({
    id: 'exa-semantic-research',
    display_name: 'Exa Neural Technical Research',
    category: 'research',
    confinement_badge: 'Seatbelt + Blind Keychain',
    required_secret: {
      key: 'exa_api_key',
      label: 'Exa AI Search API Key',
      placeholder: 'exa_… (saved in OS Keychain)',
      optional: true,
    },
    summary: 'Technical documentation, RFC, and benchmark paper retrieval workflow paired with Keychain exa_api_key.',
    body_lines: [
      '# Neural Technical Documentation & Paper Retrieval (Exa Search)',
      '',
      'Retrieve high-precision technical specifications, SDK references, and research papers via `web_search` and `web_fetch` (accelerated by OS Keychain `exa_api_key` neural highlights):',
      '',
      '1. **Semantic Technical Queries**: Phrase searches around exact API signatures, RFC sections, arXiv/DOI concepts, or benchmark methodology terms.',
      '2. **Primary Spec Priority**: Prefer canonical upstream repositories, official specification pages, and peer-reviewed preprints over secondary blog summaries.',
      '3. **Version-Locked Synthesis**: Record exact library/protocol versions, parameter constraints, and edge-case semantics before recommending implementation code.',
      '4. **Token-Disciplined Evidence**: Summarize verified excerpts concisely with direct URL citations.',
    ],
  }),
  freezeCatalogEntry({
    id: 'github-workflow-assistant',
    display_name: 'GitHub PR & CI Triage Assistant',
    category: 'integrations',
    confinement_badge: 'Seatbelt + Blind Keychain',
    required_secret: {
      key: 'ext:github-api:GITHUB_TOKEN',
      label: 'GitHub Token (Blind Keychain)',
      placeholder: 'ghp_… or github_pat_… (OS Keychain)',
      optional: false,
    },
    summary: 'Governed gh / GitHub REST PR, CI log triage, and issue workflow paired with Blind Keychain ext:github-api:GITHUB_TOKEN.',
    body_lines: [
      '# Governed GitHub PR, Issue & CI Triage Assistant',
      '',
      'Inspect pull requests, failing CI runs, and repository issues safely without ever exposing raw credentials in chat or command logs:',
      '',
      '1. **Zero-Leak Credential Discipline**: Credentials live in OS Keychain (`ext:github-api:GITHUB_TOKEN`) or local `gh auth status`. Never print, echo, curl-dump, or log token values or `Authorization` headers.',
      '2. **Read-Only Triage First**: Inspect PR diffs, check-run statuses, and failing CI step logs (`gh pr view`, `gh pr checks`, `gh run view --log-failed`) before proposing fixes.',
      '3. **Explicit Approval Before Remote Writes**: Never push branches, merge PRs, close issues, create releases, or post public comments without presenting the exact target repo/PR and obtaining explicit user approval.',
      '4. **Public Repo Hygiene**: Ensure PR titles, review comments, and commit descriptions use crisp, neutral engineering prose with zero local machine paths or PII.',
    ],
  }),
  freezeCatalogEntry({
    id: 'postgres-readonly-inspector',
    display_name: 'PostgreSQL Read-Only Inspector',
    category: 'integrations',
    confinement_badge: 'Seatbelt + Blind Keychain',
    required_secret: {
      key: 'ext:postgres-inspector:DATABASE_URL',
      label: 'PostgreSQL Read-Only URL (Blind Keychain)',
      placeholder: 'postgresql://readonly_user:…@host:5432/db',
      optional: false,
    },
    summary: 'Governed read-only PostgreSQL schema, index, and slow-query analyzer paired with Blind Keychain ext:postgres-inspector:DATABASE_URL.',
    body_lines: [
      '# Governed PostgreSQL Read-Only Schema & Query Inspector',
      '',
      'Analyze PostgreSQL schemas, index coverage, and slow queries while enforcing read-only transaction safety and Blind Keychain secrecy:',
      '',
      '1. **Blind Connection Hygiene**: Keep `ext:postgres-inspector:DATABASE_URL` inside OS Keychain. Never echo connection URIs, passwords, or internal hostnames into chat transcripts or workspace files.',
      '2. **Read-Only Session Lock**: Prefix every inspection session with `SET default_transaction_read_only = on;` and `SET statement_timeout = \'10s\';` so queries cannot mutate rows or hold long locks.',
      '3. **Schema & Index Diagnostics**: Inspect `information_schema.columns`, `pg_indexes`, `pg_stat_user_tables`, and `pg_stat_statements` to identify missing composite indexes, sequential-scan bottlenecks, and dead-tuple bloat.',
      '4. **Safe Query Planning**: Use `EXPLAIN (FORMAT TEXT)` (never `EXPLAIN ANALYZE` on `INSERT`/`UPDATE`/`DELETE`) and enforce explicit `LIMIT` clauses on exploratory `SELECT` queries.',
    ],
  }),
]);

const CATALOG_BY_ID = new Map(VERIFIED_EXTENSIONS_CATALOG.map((entry) => [entry.id, entry]));

export function getCatalogEntryById(rawId) {
  if (typeof rawId !== 'string') return null;
  const clean = rawId.trim();
  return CATALOG_BY_ID.get(clean) || null;
}
