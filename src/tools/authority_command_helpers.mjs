import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWorkspaceRoot } from '../workspace.mjs';

export const WORKSPACE_GRANT_ACTIONS = Object.freeze(['fs_create', 'fs_copy_new', 'fs_edit', 'fs_mkdir', 'fs_restore']);
export const WORKSPACE_YOLO_ACTIONS = Object.freeze([
  'fs_create',
  'fs_copy_new',
  'fs_edit',
  'fs_overwrite',
  'fs_mkdir',
  'fs_restore',
]);
export const WORKSPACE_YOLO_VAULT_DELETE_ACTIONS = Object.freeze([
  ...WORKSPACE_YOLO_ACTIONS,
  'fs_delete',
]);
export const DEFAULT_PLAN_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_GRANT_TTL_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_CHAT_SHELL_GRANT_TTL_MS = 15 * 60 * 1000;

export const SCOPED_CHAT_COMMAND_ALLOWLIST = new Set([
  'icalbuddy', 'date', 'cal', 'mdfind', 'mdls',
  'pbcopy', 'pbpaste', 'say', 'ls', 'stat', 'wc', 'head', 'tail',
  'cat', 'grep', 'jq', 'diskutil', 'df', 'du',
  'uname', 'which', 'whoami',
]);

const BENIGN_UNCONFINED_SCOPE_WARNING_RE =
  /^(?:BROADER HOST SCOPE:|Windows host has no OS write sandbox;|macOS sandbox-exec is unavailable|OS write sandbox \(macOS sandbox-exec\) is unavailable)/;

export function isPayloadEligibleForScopedShellGrant(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (
    payload.allow_network ||
    payload.has_destructive_pattern ||
    payload.refs_outside_workspace ||
    payload.cwd_outside_workspace ||
    payload.touches_protected_git_or_shell_config
  ) {
    return false;
  }
  const warns = Array.isArray(payload.warnings) ? payload.warnings : [];
  if (payload.execution_scope === 'workspace_sandbox') return warns.length === 0;
  return warns.every((w) => BENIGN_UNCONFINED_SCOPE_WARNING_RE.test(String(w || '')));
}

export function extractScopedGrantExecutable(command) {
  const src = String(command || '').trim();
  if (!src) return null;
  let inSingle = false, inDouble = false, escaped = false, cur = '', inTok = false;
  const unquotedTokens = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], next = src[i + 1] || '';
    if (escaped) { cur += ch; inTok = true; escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; inTok = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; inTok = true; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; inTok = true; continue; }
    if (!inSingle && (ch === '`' || (ch === '$' && next === '('))) return null;
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '\n' || ch === '\r') return null;
      if (/\s/.test(ch)) {
        if (inTok) { unquotedTokens.push(cur); cur = ''; inTok = false; }
        continue;
      }
    }
    cur += ch;
    inTok = true;
  }
  if (inSingle || inDouble) return null;
  if (inTok) unquotedTokens.push(cur);
  const rawBin = unquotedTokens[0];
  if (!rawBin || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawBin)) return null;
  if (rawBin.includes('\\') || rawBin.startsWith('.')) return null;
  if (rawBin.includes('/') && !/^\/(?:usr\/)?bin\/[A-Za-z0-9._-]+$/.test(rawBin)) return null;
  const base = path.basename(rawBin).toLowerCase();
  return SCOPED_CHAT_COMMAND_ALLOWLIST.has(base) ? base : null;
}

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computePlanDigest(fields) {
  return crypto.createHash('sha256').update(canonicalJson(fields)).digest('hex');
}

export function resolveWorkspaceBindingPath(rawRoot) {
  if (!rawRoot || typeof rawRoot !== 'string' || !rawRoot.trim()) return '(no_workspace)';
  if (fs.existsSync(rawRoot)) return resolveWorkspaceRoot(rawRoot, { createIfMissing: false });
  const abs = path.resolve(rawRoot);
  const tail = [];
  let cur = abs;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const baseReal = cur && fs.existsSync(cur) ? fs.realpathSync.native(cur) : cur;
  return tail.length > 0 ? path.join(baseReal, ...tail) : baseReal;
}
