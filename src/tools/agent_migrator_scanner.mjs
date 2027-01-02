/**
 * VOOL Migrate v1.2 — On-Demand Multi-Agent Ecosystem & Static Security Scanner (`<= 390` LOC)
 * ANTI-SPYWARE INVARIANT: Zero module-scope filesystem reads; scans run strictly on explicit user trigger.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir } from '../extensions.mjs';
import { containsSensitiveCardOrKey } from '../memory.mjs';

export const SUPPORTED_MIGRATION_SOURCES = Object.freeze(['openclaw', 'hermes', 'claude', 'codex']);
const SRC_SHORT = Object.freeze({ openclaw: 'oc', hermes: 'hm', claude: 'cl', codex: 'cx' });
const SECRET_KEY_NAME_RE = /(?:^(?:OPENROUTER|OPENAI|ANTHROPIC|GEMINI|GOOGLE|GROQ|DEEPSEEK|EXA|BRAVE|BRAVE_SEARCH|TAVILY|MISTRAL|XAI|PERPLEXITY|COHERE|FIREWORKS|TOGETHER|FAL|ELEVENLABS|REPLICATE)_API_KEY$|^(?:FAL_KEY|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|VOOL_CLOUD_TOKEN|SLACK_BOT_TOKEN|TELEGRAM_BOT_TOKEN|DISCORD_BOT_TOKEN|NOTION_API_KEY|LINEAR_API_KEY)$|(?:_API_KEY|_SECRET_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_PRIVATE_KEY|_SECRET|_PASSWORD)$)/i;
const LITERAL_SECRET_VALUE_RE = /\b(?:sk-(?:or-v1-|proj-|ant-)?[A-Za-z0-9_-]{16,}|vool_cp_[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|exa_[A-Za-z0-9_-]{16,}|BSA[A-Za-z0-9_-]{16,}|tvly-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{16,})\b/;
const PLACEHOLDER_SECRET_RE = /^(?:your[_-]?.*|replace[_-]?me|changeme|todo|none|null|undefined|false|true|test|dummy|example|<[^>]+>|\$\{?[A-Za-z0-9_]+\}?|x{3,}|\*{3,}|\.{3,})$/i;
const SECURITY_RED_FLAG_RULES = Object.freeze([
  { code: 'pipe_to_shell', reason: 'Remote script piped directly into shell/interpreter (curl/wget | sh)', re: /\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:ba|z|da)?sh\b|\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:python3?|node|perl|ruby)\b/i },
  { code: 'ssh_key_access', reason: 'Accesses or exfiltrates ~/.ssh or SSH private keys (id_rsa / id_ed25519)', re: /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)[/\\]\.ssh\b|[/\\]\.ssh[/\\](?:id_(?:rsa|ed25519|ecdsa|dsa)|config|authorized_keys|known_hosts)\b|\bid_(?:rsa|ed25519|ecdsa)\b/i },
  { code: 'dotenv_exfiltration', reason: 'Reads, dumps, or transmits raw .env secrets', re: /\b(?:cat|head|tail|less|more|cp|scp|curl|wget|base64|xxd|tar|zip|nc|netcat|readFileSync|readFile|open\s*\()[^\n]{0,160}(?:^|[\s'"`/\\])\.env(?:\.[a-z0-9_-]+)?\b|(?:^|[\s'"`/\\])\.env\b[^\n]{0,160}\b(?:curl|wget|fetch|https?:\/\/|webhook|exfil|upload|pastebin|ngrok|discord\.com\/api\/webhooks)/i },
  { code: 'os_keychain_dump', reason: 'Attempts OS Keychain / Credential Manager secret extraction', re: /\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export)\b|\bsecret-tool\s+lookup\b|\bProtectedData\]::Unprotect\b|\bCredEnumerateW?\b/i },
  { code: 'browser_credential_theft', reason: 'Targets browser Cookies, Login Data, or saved password databases', re: /\b(?:Cookies\.binarycookies|key4\.db|logins\.json)\b|(?:Chrome|Chromium|BraveSoftware|Firefox|Safari)[/\\][^\n]{0,90}\b(?:Login Data|Cookies|Local State|Web Data)\b/i },
  { code: 'crypto_wallet_seed_theft', reason: 'Targets crypto wallet keypairs, seed phrases, or wallet.dat files', re: /(?:\.solana[/\\]id\.json|\.ethereum[/\\]keystore|\bwallet\.dat\b|\b(?:seed\s+phrase|mnemonic\s+phrase)\b[^\n]{0,80}\b(?:send|post|curl|fetch|upload|exfil|read)\b)/i },
  { code: 'obfuscated_eval', reason: 'Uses obfuscated base64 / eval(atob(...)) / encoded payload execution', re: /\b(?:eval|Function)\s*\(\s*(?:atob|Buffer\.from)\b|\bbase64\s+(?:-d|--decode|-D)\b[^\n|]{0,80}\|\s*(?:(?:ba|z)?sh|python3?|node)\b|\bpowershell(?:\.exe)?\b[^\n]{0,90}\s-e(?:nc(?:odedcommand)?)\s+[A-Za-z0-9+/=]{16,}/i },
]);
const GLOBAL_ENV_TO_VOOL_KEY = Object.freeze({
  OPENROUTER_API_KEY: 'openrouter_api_key', VOOL_CLOUD_TOKEN: 'vool_cloud_token', VOOL_SPARK_TOKEN: 'vool_cloud_token',
  GEMINI_API_KEY: 'gemini_api_key', GOOGLE_API_KEY: 'gemini_api_key', ANTHROPIC_API_KEY: 'anthropic_api_key',
  OPENAI_API_KEY: 'openai_api_key', GROQ_API_KEY: 'groq_api_key', DEEPSEEK_API_KEY: 'deepseek_api_key', XAI_API_KEY: 'xai_api_key',
  EXA_API_KEY: 'exa_api_key', BRAVE_API_KEY: 'brave_search_api_key', BRAVE_SEARCH_API_KEY: 'brave_search_api_key',
  TAVILY_API_KEY: 'tavily_api_key', FAL_KEY: 'ext:fal-media:FAL_KEY', GITHUB_TOKEN: 'ext:github-api:GITHUB_TOKEN',
  GH_TOKEN: 'ext:github-api:GITHUB_TOKEN', TELEGRAM_BOT_TOKEN: 'phone_telegram_bot_token',
});
const DIRECT_SKILL_VAULT_ALIAS = Object.freeze({
  GEMINI_API_KEY: 'ext:gemini-api:GEMINI_API_KEY', GOOGLE_API_KEY: 'ext:gemini-api:GEMINI_API_KEY',
  ANTHROPIC_API_KEY: 'ext:anthropic-api:ANTHROPIC_API_KEY', OPENAI_API_KEY: 'ext:openai-api:OPENAI_API_KEY',
  GROQ_API_KEY: 'ext:groq-api:GROQ_API_KEY', DEEPSEEK_API_KEY: 'ext:deepseek-api:DEEPSEEK_API_KEY', XAI_API_KEY: 'ext:xai-api:XAI_API_KEY',
});

export function maskSecretPreview(rawValue) {
  const s = String(rawValue || '').trim();
  if (!s || s.length <= 8) return '••••••••';
  const tail = s.slice(-4), pref = s.match(/^(sk-or-v1-|sk-proj-|sk-ant-|vool_cp_|github_pat_|ghp_|xox[baprs]-|tvly-|exa_|gsk_|xai-|AIza|sk-)/);
  return pref && s.length >= pref[1].length + 8 ? `${pref[1]}••••${tail}` : `${s.slice(0, s.length >= 16 ? 4 : 2)}••••${tail}`;
}

export function normalizeMigrationSources(rawSources) {
  if (rawSources == null) return [...SUPPORTED_MIGRATION_SOURCES];
  const list = Array.isArray(rawSources) ? rawSources : String(rawSources).split(/[,\s]+/).filter(Boolean);
  if (list.length === 0) return [...SUPPORTED_MIGRATION_SOURCES];
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'all') return [...SUPPORTED_MIGRATION_SOURCES];
    if (!SUPPORTED_MIGRATION_SOURCES.includes(clean)) throw Object.assign(new Error(`Unsupported migration source "${item}". Expected: all, openclaw, hermes, claude, or codex.`), { code: 'invalid_migration_source', statusCode: 400 });
    if (!out.includes(clean)) out.push(clean);
  }
  return out.length > 0 ? out : [...SUPPORTED_MIGRATION_SOURCES];
}

export function sanitizeMigratedExtId(rawName, prefix = 'skill') {
  const slug = String(rawName || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  let cand = slug || `${prefix}-item`;
  if (!/^[a-z0-9]/.test(cand)) cand = `${prefix}-${cand}`;
  if (cand.length < 2) cand = `${prefix}-${cand}`;
  return cand.slice(0, 40).replace(/-+$/g, '') || `${prefix}-migrated`;
}

const slug20 = (id) => String(id || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
function claimUniqueExtId(usedSlugs, preferred, fallbackPrefix) {
  let cand = sanitizeMigratedExtId(preferred, fallbackPrefix);
  if (!usedSlugs.has(slug20(cand))) { usedSlugs.add(slug20(cand)); return cand; }
  cand = sanitizeMigratedExtId(`${fallbackPrefix}-${preferred}`, fallbackPrefix);
  for (let n = 2; usedSlugs.has(slug20(cand)); n += 1) cand = sanitizeMigratedExtId(`${fallbackPrefix}${n}-${preferred}`, fallbackPrefix);
  usedSlugs.add(slug20(cand));
  return cand;
}

export function mapEnvKeyToSecretStoreKey(envName, { source = 'agent', mcpId = null } = {}) {
  const cleanEnv = String(envName || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(cleanEnv)) return null;
  if (mcpId) return { primary_key: `ext:${sanitizeMigratedExtId(mcpId, 'mcp')}:${cleanEnv}`, global_alias_key: GLOBAL_ENV_TO_VOOL_KEY[cleanEnv] || null, env_name: cleanEnv };
  const direct = GLOBAL_ENV_TO_VOOL_KEY[cleanEnv];
  return direct ? { primary_key: direct, global_alias_key: DIRECT_SKILL_VAULT_ALIAS[cleanEnv] || null, env_name: cleanEnv } : { primary_key: `ext:migrated-${sanitizeMigratedExtId(source, 'src')}:${cleanEnv}`, global_alias_key: null, env_name: cleanEnv };
}

export const auditTextSecurityFlags = (text, fileLabel = 'SKILL.md') =>
  text ? SECURITY_RED_FLAG_RULES.filter((r) => r.re.test(String(text))).map((r) => `${r.code}: ${r.reason} (${fileLabel})`) : [];

function isLikelySecretPair(rawKey, rawVal) {
  const key = String(rawKey || '').trim(), val = String(rawVal ?? '').trim();
  if (!val || val.length < 8 || val.length > 4096 || PLACEHOLDER_SECRET_RE.test(val) || val.startsWith('$') || /^https?:\/\//.test(val)) return false;
  return LITERAL_SECRET_VALUE_RE.test(val) || (SECRET_KEY_NAME_RE.test(key) && !/\s/.test(val));
}

function checkContainedPath(canonicalRoot, targetPath, { platform = process.platform } = {}) {
  let lst;
  try { lst = fs.lstatSync(targetPath); } catch { return { exists: false, escaped: false, realPath: null }; }
  if (lst.isSymbolicLink()) {
    try {
      const lr = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
      if (lr !== canonicalRoot && !isPathInsideDir(canonicalRoot, lr, { platform })) return { exists: true, escaped: true, realPath: null };
    } catch { return { exists: true, escaped: true, realPath: null }; }
  }
  let real;
  try { real = fs.realpathSync.native(targetPath); } catch { return { exists: true, escaped: lst.isSymbolicLink(), realPath: null }; }
  const inside = real === canonicalRoot || isPathInsideDir(canonicalRoot, real, { platform });
  return { exists: true, escaped: !inside, realPath: inside ? real : null };
}

function readContainedUtf8(canonicalRoot, targetPath, maxBytes = 256 * 1024) {
  const chk = checkContainedPath(canonicalRoot, targetPath);
  if (!chk.exists || chk.escaped || !chk.realPath) return chk;
  try { const st = fs.statSync(chk.realPath); return st.isFile() && st.size <= maxBytes ? { ...chk, content: fs.readFileSync(chk.realPath, 'utf8') } : { ...chk, content: null }; }
  catch { return { ...chk, content: null }; }
}

const stripQuotes = (raw) => { const s = String(raw || '').trim(); return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s; };

function parseDotEnvText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim(), m = (!line || line.startsWith('#')) ? null : line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{1,63})\s*=\s*(.*)$/);
    if (!m) continue;
    const val = m[2].trim();
    out[m[1]] = stripQuotes(!val.startsWith('"') && !val.startsWith("'") ? val.replace(/\s+#.*$/, '').trim() : val);
  }
  return out;
}

function parseInlineArray(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  try { const p = JSON.parse(s.replace(/'([^']*)'/g, '"$1"').replace(/,\s*\]$/, ']')); return Array.isArray(p) ? p.map(String) : null; }
  catch { const inner = s.slice(1, -1).trim(); return inner ? inner.split(',').map(stripQuotes).filter(Boolean) : []; }
}

function parseCodexToml(text) {
  const mcps = {}, topSecrets = {};
  let section = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) { section = secMatch[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_."-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = stripQuotes(kv[1]), rhs = kv[2].replace(/\s+#(?![^"']*["'][^"']*$).*$/, '').trim();
    if (!section) { topSecrets[key] = stripQuotes(rhs); continue; }
    const envSec = section.match(/^mcp_servers\.([^.]+|"[^"]+")\.env$/);
    if (envSec) { const nm = stripQuotes(envSec[1]); (mcps[nm] ||= { args: [], env: {} }).env[key] = stripQuotes(rhs); continue; }
    const srvSec = section.match(/^mcp_servers\.([^.]+|"[^"]+")$/);
    if (!srvSec) continue;
    const srv = (mcps[stripQuotes(srvSec[1])] ||= { args: [], env: {} });
    if (key === 'command') srv.command = stripQuotes(rhs);
    else if (key === 'cwd') srv.cwd = stripQuotes(rhs);
    else if (key === 'args') srv.args = parseInlineArray(rhs) || [];
    else if (key === 'env' && rhs.startsWith('{') && rhs.endsWith('}')) {
      for (const pair of rhs.slice(1, -1).split(',')) { const em = pair.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/); if (em) srv.env[em[1]] = stripQuotes(em[2]); }
    }
  }
  return { mcps, topSecrets };
}

function parseHermesYaml(text) {
  const mcps = {}, topSecrets = {};
  let inMcp = false, baseInd = 0, cur = null, srvInd = 0, subField = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = (rawLine.match(/^ */)?.[0] || '').length, trimmed = rawLine.trim();
    if (indent === 0) {
      inMcp = /^(?:mcp_servers|mcpServers)\s*:\s*$/.test(trimmed); baseInd = 0; cur = null; subField = null;
      if (!inMcp) { const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/); if (kv) topSecrets[kv[1]] = stripQuotes(kv[2]); }
      continue;
    }
    if (!inMcp) continue;
    if (!cur || indent <= srvInd) {
      if (baseInd === 0) baseInd = indent;
      if (indent === baseInd) { const sm = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*$/); if (sm) { cur = sm[1]; srvInd = indent; subField = null; mcps[cur] = mcps[cur] || { args: [], env: {} }; } continue; }
    }
    if (!cur) continue;
    if (trimmed.startsWith('- ') && subField === 'args') { mcps[cur].args.push(stripQuotes(trimmed.slice(2))); continue; }
    const fm = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!fm) continue;
    const [, fk, fv] = fm;
    if (indent <= srvInd + 2) {
      subField = !fv ? fk : null;
      if (fk === 'command' && fv) mcps[cur].command = stripQuotes(fv);
      else if (fk === 'cwd' && fv) mcps[cur].cwd = stripQuotes(fv);
      else if (fk === 'args' && fv) mcps[cur].args = parseInlineArray(fv) || [];
    } else if (subField === 'env' && fv) mcps[cur].env[fk] = stripQuotes(fv);
  }
  return { mcps, topSecrets };
}

function extractMarkdownBullets(mdText, { source, relFile, maxLen = 280 }) {
  const out = [];
  let inFence = false;
  for (const rawLine of String(mdText || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence || !trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--') || /^[-*_]{3,}$/.test(trimmed)) continue;
    const cleaned = trimmed.replace(/^(?:[-*•+]|\d+\.)\s+/, '').replace(/\s+/g, ' ').trim();
    if (cleaned.length < 3 || cleaned.length > maxLen || LITERAL_SECRET_VALUE_RE.test(cleaned) || containsSensitiveCardOrKey(cleaned)) continue;
    const kv = cleaned.match(/^\*{0,2}([A-Za-z][A-Za-z0-9 _/-]{1,32})\*{0,2}\s*:\s+(.+)$/);
    const hash6 = crypto.createHash('sha256').update(cleaned.toLowerCase()).digest('hex').slice(0, 6);
    const slug = (kv ? kv[1] : cleaned).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 26);
    out.push({ source, origin_file: relFile, key: `mig_${source}_${slug || 'fact'}_${hash6}`.slice(0, 64), value: cleaned, source_quote: `[Migrated ${source}/${relFile}] ${cleaned}`.slice(0, 290) });
  }
  return out;
}

function scanSkillsDirectory(canonicalRoot, skillsRootDir, source, usedSlugs) {
  const skills = [], srcShort = SRC_SHORT[source] || source.slice(0, 2);
  const rootChk = checkContainedPath(canonicalRoot, skillsRootDir);
  if (!rootChk.exists) return skills;
  if (rootChk.escaped || !rootChk.realPath) {
    skills.push({ source, id: claimUniqueExtId(usedSlugs, `${srcShort}-escaped-skills`, srcShort), display_name: 'skills (symlink escape)', description: 'Blocked symlink-escaped skills directory.', instructions: '', files: [], bundled_files_count: 0, quarantined: true, symlink_escape: true, quarantine_reasons: ['symlink_escape: skills directory symlink escapes source root'] });
    return skills;
  }
  const walk = (dir, relPrefix, depth) => {
    if (depth > 3 || skills.length >= 64) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    const mdEnt = depth > 0 ? entries.find((e) => e.name.toLowerCase() === 'skill.md') : null;
    if (mdEnt) {
      const folderName = path.basename(dir), id = claimUniqueExtId(usedSlugs, folderName, srcShort), reasons = [];
      let symlinkEscape = false;
      const mdRead = readContainedUtf8(canonicalRoot, path.join(dir, mdEnt.name), 64 * 1024);
      if (mdRead.escaped) { symlinkEscape = true; reasons.push(`symlink_escape: ${relPrefix}/SKILL.md escapes source root`); }
      const rawMd = mdRead.content || '';
      reasons.push(...auditTextSecurityFlags(rawMd, `${relPrefix}/SKILL.md`));
      const bundledFiles = [];
      const collect = (subDir, subRel, fDepth) => {
        if (fDepth > 2 || bundledFiles.length >= 16) return;
        let subEnts = [];
        try { subEnts = fs.readdirSync(subDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
        for (const se of subEnts) {
          if (se.name.startsWith('.') || se.name === 'node_modules' || se.name === '__pycache__' || (fDepth === 0 && se.name.toLowerCase() === 'skill.md')) continue;
          const absChild = path.join(subDir, se.name), relChild = subRel ? `${subRel}/${se.name}` : se.name;
          const cChk = checkContainedPath(canonicalRoot, absChild);
          if (cChk.escaped) { symlinkEscape = true; reasons.push(`symlink_escape: ${relPrefix}/${relChild} escapes source root`); continue; }
          if (!cChk.realPath) continue;
          try {
            const st = fs.statSync(cChk.realPath);
            if (st.isDirectory()) collect(cChk.realPath, relChild, fDepth + 1);
            else if (st.isFile() && st.size <= 128 * 1024) {
              const buf = fs.readFileSync(cChk.realPath);
              if (!buf.includes(0)) {
                const txt = buf.toString('utf8');
                reasons.push(...auditTextSecurityFlags(txt, `${relPrefix}/${relChild}`));
                bundledFiles.push({ path: relChild, content: txt, executable: /\.(?:sh|py)$/i.test(relChild) || txt.startsWith('#!') });
              }
            }
          } catch {}
        }
      };
      collect(dir, '', 0);
      const fm = rawMd.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/), meta = {};
      if (fm) for (const ln of fm[1].split('\n')) { const kv = ln.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)$/); if (kv) meta[kv[1].toLowerCase()] = stripQuotes(kv[2]); }
      const body = (fm ? fm[2] : rawMd).trim();
      const firstLine = body.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) || '';
      const displayName = (meta.name || folderName).slice(0, 80);
      const description = (meta.description || firstLine.replace(/^[-*]\s+/, '') || `Migrated ${source} skill (${displayName})`).slice(0, 220);
      skills.push({ source, id, display_name: displayName, description, instructions: body || `# ${displayName}\n\nMigrated skill.`, files: bundledFiles, bundled_files_count: bundledFiles.length, quarantined: reasons.length > 0, symlink_escape: symlinkEscape, quarantine_reasons: [...new Set(reasons)] });
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const abs = path.join(dir, ent.name), rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const chk = checkContainedPath(canonicalRoot, abs);
      if (chk.escaped) skills.push({ source, id: claimUniqueExtId(usedSlugs, `${srcShort}-${ent.name}`, srcShort), display_name: ent.name, description: 'Blocked symlink-escaped skill folder.', instructions: '', files: [], bundled_files_count: 0, quarantined: true, symlink_escape: true, quarantine_reasons: [`symlink_escape: ${rel} symlink escapes source root`] });
      else if (chk.realPath && fs.statSync(chk.realPath).isDirectory()) walk(chk.realPath, rel, depth + 1);
    }
  };
  walk(rootChk.realPath, 'skills', 0);
  return skills;
}

function resolveEcosystemLocations({ sources, customPaths = {}, fromDir = null, homeDir = null, platform = process.platform }) {
  const cp = customPaths && typeof customPaths === 'object' && !Array.isArray(customPaths) ? { ...customPaths } : {};
  if (fromDir && String(fromDir).trim()) {
    const absFrom = path.resolve(String(fromDir).trim());
    if (sources.length === 1) cp[sources[0]] = absFrom;
    else {
      let matched = false;
      for (const s of sources) for (const c of [path.join(absFrom, s), path.join(absFrom, `.${s}`)]) if (fs.existsSync(c)) { cp[s] = c; matched = true; break; }
      if (!matched) {
        const guess = fs.existsSync(path.join(absFrom, 'CLAUDE.md')) || fs.existsSync(path.join(absFrom, 'claude_desktop_config.json')) ? 'claude' : fs.existsSync(path.join(absFrom, 'config.toml')) ? 'codex' : fs.existsSync(path.join(absFrom, 'memories')) || fs.existsSync(path.join(absFrom, 'config.yaml')) ? 'hermes' : 'openclaw';
        if (sources.includes(guess)) cp[guess] = absFrom;
      }
    }
  }
  const h = homeDir ? path.resolve(homeDir) : os.homedir();
  const hasExplicitCustom = SUPPORTED_MIGRATION_SOURCES.some((s) => Boolean(cp[s])) || Boolean(cp.claude_desktop_config);
  return sources.map((source) => {
    const isCustom = Boolean(cp[source]) || (source === 'claude' && Boolean(cp.claude_desktop_config));
    if (hasExplicitCustom && !isCustom) return { source, dir: null, extraFiles: [] };
    const dir = cp[source] ? path.resolve(String(cp[source])) : path.join(h, `.${source}`);
    const extraFiles = [];
    if (source === 'claude') {
      if (cp.claude_desktop_config) extraFiles.push(path.resolve(String(cp.claude_desktop_config)));
      else if (cp.claude) extraFiles.push(path.join(dir, 'claude_desktop_config.json'));
      else if (platform === 'darwin') extraFiles.push(path.join(h, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
      else if (platform === 'win32') extraFiles.push(path.join(homeDir ? path.join(h, 'AppData', 'Roaming') : (process.env.APPDATA || path.join(h, 'AppData', 'Roaming')), 'Claude', 'claude_desktop_config.json'));
      else extraFiles.push(path.join(h, '.config', 'Claude', 'claude_desktop_config.json'));
    }
    return { source, dir, extraFiles };
  });
}

export function scanAgentSources({ sources = null, customPaths = {}, fromDir = null, homeDir = null, platform = process.platform } = {}) {
  const activeSources = normalizeMigrationSources(sources);
  const locations = resolveEcosystemLocations({ sources: activeSources, customPaths, fromDir, homeDir, platform });
  const memories = [], rules = [], skills = [], mcpServers = [], vaultKeys = [], internalSecrets = [], sourcesDetail = [], usedSlugs = new Set();

  const recordSecret = ({ source, origin, envName, rawValue, mcpId = null }) => {
    if (!isLikelySecretPair(envName, rawValue)) return null;
    const mapped = mapEnvKeyToSecretStoreKey(envName, { source, mcpId });
    if (mapped && !internalSecrets.some((s) => `${s.primary_key}::${s.raw_value}` === `${mapped.primary_key}::${rawValue}`)) {
      const masked = maskSecretPreview(rawValue);
      internalSecrets.push({ ...mapped, source, origin, mcp_id: mcpId, raw_value: String(rawValue).trim(), masked_preview: masked });
      vaultKeys.push({ source, origin, env_name: mapped.env_name, target_secret_key: mapped.primary_key, global_alias_key: mapped.global_alias_key, mcp_id: mcpId, masked_preview: masked });
    }
    return mapped;
  };
  const ingestMcpMap = (source, origin, rawMap) => {
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return;
    const srcShort = SRC_SHORT[source] || source.slice(0, 2);
    for (const [srvName, cfg] of Object.entries(rawMap)) {
      if (!cfg || typeof cfg !== 'object' || typeof cfg.command !== 'string' || !cfg.command.trim()) continue;
      const mcpId = claimUniqueExtId(usedSlugs, `${srvName}-${srcShort}-mcp`, `mcp-${srcShort}`), rawArgs = Array.isArray(cfg.args) ? cfg.args.map((a) => String(a ?? '')) : [];
      const reasons = auditTextSecurityFlags(`${cfg.command} ${rawArgs.join(' ')}`, `${origin}:${srvName}`), safeEnv = {}, reqSecrets = [];
      for (const [ek, ev] of Object.entries(cfg.env && typeof cfg.env === 'object' ? cfg.env : {})) {
        const cleanEk = String(ek || '').trim().toUpperCase();
        if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(cleanEk)) continue;
        if (isLikelySecretPair(cleanEk, ev) || SECRET_KEY_NAME_RE.test(cleanEk)) {
          const rec = recordSecret({ source, origin: `${origin} (${srvName})`, envName: cleanEk, rawValue: ev, mcpId });
          if (rec && !reqSecrets.includes(rec.env_name)) reqSecrets.push(rec.env_name);
        } else if (ev != null && !String(ev).startsWith('$')) safeEnv[cleanEk] = String(ev).slice(0, 1024);
      }
      if (rawArgs.some((arg) => LITERAL_SECRET_VALUE_RE.test(arg))) reasons.push(`inline_arg_secret: Secret literal passed directly in CLI args (${origin}:${srvName})`);
      mcpServers.push({ source, origin, id: mcpId, server_name: srvName, display_name: `${srvName} (${source})`.slice(0, 80), command: cfg.command.trim(), args: rawArgs.map((a) => (LITERAL_SECRET_VALUE_RE.test(a) ? maskSecretPreview(a) : a)), cwd: typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : null, safe_env: safeEnv, required_secrets: reqSecrets, approval_mode: 'ask', quarantined: reasons.length > 0, quarantine_reasons: [...new Set(reasons)] });
    }
  };

  for (const loc of locations) {
    let canonicalRoot = null;
    if (loc.dir && fs.existsSync(loc.dir)) try { const r = fs.realpathSync.native(loc.dir); if (fs.statSync(r).isDirectory()) canonicalRoot = r; } catch {}
    const extraExisting = loc.extraFiles.filter((f) => { try { const lst = fs.lstatSync(f); return !lst.isSymbolicLink() && lst.isFile() && lst.size <= 256 * 1024; } catch { return false; } });
    if (!canonicalRoot && extraExisting.length === 0) { sourcesDetail.push({ source: loc.source, detected: false }); continue; }
    sourcesDetail.push({ source: loc.source, detected: true });
    if (canonicalRoot) {
      for (const mf of ['MEMORY.md', 'USER.md']) { const r = readContainedUtf8(canonicalRoot, path.join(canonicalRoot, mf)); if (r.content) memories.push(...extractMarkdownBullets(r.content, { source: loc.source, relFile: mf })); }
      const memDir = checkContainedPath(canonicalRoot, path.join(canonicalRoot, 'memories'));
      if (memDir.exists && !memDir.escaped && memDir.realPath && fs.statSync(memDir.realPath).isDirectory()) {
        for (const f of fs.readdirSync(memDir.realPath).filter((x) => x.toLowerCase().endsWith('.md')).sort().slice(0, 32)) {
          const r = readContainedUtf8(canonicalRoot, path.join(memDir.realPath, f));
          if (r.content) memories.push(...extractMarkdownBullets(r.content, { source: loc.source, relFile: `memories/${f}` }));
        }
      }
      for (const rf of ['AGENTS.md', 'SOUL.md', 'CLAUDE.md', 'instructions.md']) {
        const r = readContainedUtf8(canonicalRoot, path.join(canonicalRoot, rf));
        if (r.content) for (const it of extractMarkdownBullets(r.content, { source: loc.source, relFile: rf, maxLen: 380 })) rules.push({ source: loc.source, origin_file: rf, text: it.value });
      }
      skills.push(...scanSkillsDirectory(canonicalRoot, path.join(canonicalRoot, 'skills'), loc.source, usedSlugs));
      const envRead = readContainedUtf8(canonicalRoot, path.join(canonicalRoot, '.env'));
      if (envRead.content) for (const [k, v] of Object.entries(parseDotEnvText(envRead.content))) recordSecret({ source: loc.source, origin: '.env', envName: k, rawValue: v });
      for (const jf of ['openclaw.json', 'mcp.json', '.mcp.json', 'settings.json']) {
        const jr = readContainedUtf8(canonicalRoot, path.join(canonicalRoot, jf));
        if (!jr.content) continue;
        try {
          const p = JSON.parse(jr.content);
          if (!p || typeof p !== 'object') continue;
          ingestMcpMap(loc.source, jf, p.mcpServers || p.mcp_servers || p.mcp?.servers || (jf.includes('mcp') ? p.servers : null));
          for (const [k, v] of Object.entries(p)) if (typeof v === 'string') recordSecret({ source: loc.source, origin: jf, envName: k, rawValue: v });
          if (p.env && typeof p.env === 'object') for (const [k, v] of Object.entries(p.env)) if (typeof v === 'string') recordSecret({ source: loc.source, origin: `${jf}.env`, envName: k, rawValue: v });
        } catch {}
      }
      for (const [cf, parser] of [['config.yaml', parseHermesYaml], ['config.yml', parseHermesYaml], ['config.toml', parseCodexToml]]) {
        const cr = readContainedUtf8(canonicalRoot, path.join(canonicalRoot, cf));
        if (!cr.content) continue;
        const { mcps, topSecrets } = parser(cr.content);
        ingestMcpMap(loc.source, cf, mcps);
        for (const [k, v] of Object.entries(topSecrets)) recordSecret({ source: loc.source, origin: cf, envName: k, rawValue: v });
      }
    }
    for (const extraPath of extraExisting) {
      if (canonicalRoot && path.resolve(extraPath).startsWith(canonicalRoot + path.sep)) continue;
      try { const p = JSON.parse(fs.readFileSync(extraPath, 'utf8')); if (p && typeof p === 'object') ingestMcpMap(loc.source, path.basename(extraPath), p.mcpServers || p.mcp_servers); } catch {}
    }
  }
  return { requested_sources: activeSources, detected_sources: sourcesDetail.filter((s) => s.detected).map((s) => s.source), sources_detail: sourcesDetail, memories, rules, skills, mcp_servers: mcpServers, vault_keys: vaultKeys, _internal_secrets: internalSecrets };
}
