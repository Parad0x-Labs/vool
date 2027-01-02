import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GENERIC_WORDS = new Set([
  'dark', 'light', 'auto', 'fast', 'true', 'false', 'english',
  'brief', 'short', 'concise', 'ollama', 'openrouter', 'standard', 'yolo',
]);

export function createBugReportScrubber({ secretStore, memory, ownerId }) {
  return (rawInput) => {
    let out = secretStore.redactText(String(rawInput ?? ''));
    out = out
      .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_PEM_KEY]')
      .replace(/\bsk-or-(?:v1-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_OPENROUTER_KEY]')
      .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
      .replace(/\bBSA[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_BRAVE_KEY]')
      .replace(/\btvly-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TAVILY_KEY]')
      .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]')
      .replace(/\b\d{7,12}:[A-Za-z0-9_-]{24,}\b/g, '[REDACTED_TELEGRAM_TOKEN]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]')
      .replace(/\bvool_c[ps]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_CLOUD_PASS]')
      .replace(/\bVOOL-GIFT-[A-Za-z0-9-]{20,45}\b/gi, '[REDACTED_GIFT_CODE]');
    const home = os.homedir();
    if (home && home.length > 2) out = out.split(home).join('~');
    try {
      const uname = os.userInfo()?.username || '';
      if (uname.length >= 3 && !/^(?:root|user|admin|test)$/i.test(uname)) {
        out = out.replace(new RegExp(uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<USER>');
      }
    } catch {}
    try {
      const hname = os.hostname() || '';
      if (hname.length >= 4 && !/^localhost$/i.test(hname)) {
        out = out.replace(new RegExp(hname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<HOST>');
      }
    } catch {}
    out = out
      .replace(/\/Users\/[^/\s"'`)\]:]+/g, '/Users/<USER>')
      .replace(/\/home\/[^/\s"'`)\]:]+/g, '/home/<USER>')
      .replace(/[A-Za-z]:\\Users\\[^\\\s"'`)\]:]+/g, 'C:\\Users\\<USER>')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
      .replace(/(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '[REDACTED_PHONE]')
      .replace(/\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]');
    const personalTokens = new Set();
    for (const entry of memory.listActive(ownerId) || []) {
      const k = String(entry.key || '').toLowerCase();
      const v = String(entry.value || '').trim();
      if (v.length >= 4 && !GENERIC_WORDS.has(v.toLowerCase())) personalTokens.add(v);
      if (/(?:name|surname|owner|person|user|author|founder|email|company|address|city|phone|handle)/.test(k)) {
        for (const tok of v.split(/[\s,;/|()]+/)) {
          const cleanTok = tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
          if (cleanTok.length >= 3 && !GENERIC_WORDS.has(cleanTok.toLowerCase())) personalTokens.add(cleanTok);
        }
      }
    }
    for (const tok of Array.from(personalTokens).sort((a, b) => b.length - a.length)) {
      const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = /^\w+$/.test(tok) ? new RegExp(`\\b${esc}\\b`, 'gi') : new RegExp(esc, 'gi');
      out = out.replace(re, '[REDACTED_PERSONAL]');
    }
    return out;
  };
}

export function resolveIssueTemplatePlatformOption({
  platform = process.platform,
  arch = process.arch,
  isDesktopShell = false,
  useOsAppData = false,
} = {}) {
  if (platform === 'win32') {
    if (isDesktopShell) {
      return useOsAppData
        ? 'Windows 10/11 x64 Installer (.exe / VOOL.exe)'
        : 'Windows 10/11 x64 Portable (.zip)';
    }
    return 'Source / Headless CLI (Node.js >= 22.13.0)';
  }
  if (platform === 'darwin') {
    if (isDesktopShell) {
      return arch === 'arm64'
        ? 'macOS Apple Silicon (.dmg / VOOL.app)'
        : 'macOS Intel (.dmg / VOOL.app)';
    }
    return 'Source / Headless CLI (Node.js >= 22.13.0)';
  }
  if (platform === 'linux') {
    return isDesktopShell
      ? 'Linux Universal Portable (.tar.gz)'
      : 'Source / Headless CLI (Node.js >= 22.13.0)';
  }
  return 'Source / Headless CLI (Node.js >= 22.13.0)';
}

function buildPrefilledPublicIssueUrl({ cleanTitle, cleanBody, provenance, settings, isDesktopShell, useOsAppData }) {
  const platformOpt = resolveIssueTemplatePlatformOption({
    platform: process.platform,
    arch: process.arch,
    isDesktopShell,
    useOsAppData,
  });
  const prov = settings?.default_provider || 'ollama';
  const model = settings?.default_model || (prov === 'vool_cloud' ? 'vool/mind' : 'default');
  const shortSha = String(provenance?.git_commit || '').slice(0, 10);
  const versionLine = `v${provenance?.version || '1.1.5'} Goblin${shortSha ? ` (${shortSha})` : ''} · ${prov} (${model})`;

  const sec1Match = cleanBody.match(/## 1\. What Happened\s+([\s\S]*?)(?=\n## 2\.|$)/);
  const sec2Match = cleanBody.match(/## 2\. Runtime & Environment\s+([\s\S]*?)$/);
  const happenedPart = (sec1Match ? sec1Match[1] : cleanBody).trim();
  const contextPart = (sec2Match ? `## Runtime & Sanitized Context\n${sec2Match[1].trim()}` : cleanBody).trim();

  const stepsRaw = happenedPart.slice(0, 1800) || '1. Open VOOL\n2. Reproduce issue';
  const expectedMax = 2400;
  const truncated = happenedPart.length > 1800 || contextPart.length > expectedMax;
  const expectedRaw =
    contextPart.slice(0, expectedMax) +
    (truncated ? '\n\n_(Full scrubbed report copied to clipboard — paste if additional context is needed.)_' : '');

  const params = new URLSearchParams({
    template: 'bug_report.yml',
    title: `[Bug]: ${cleanTitle.replace(/^\[Bug\]:\s*/i, '')}`.slice(0, 120),
    platform: platformOpt,
    version: versionLine.slice(0, 160),
    steps: stepsRaw,
    expected: expectedRaw,
  });
  return {
    url: `https://github.com/Parad0x-Labs/vool/issues/new?${params.toString()}`,
    truncated,
  };
}

export async function handleBugReportRoutes(ctx) {
  const {
    method, pathname, req, res, db, config, overrides, secretStore, memory,
    provenance, isTestEphemeral, isTauriDesktopShell, readJsonBody, sendJson,
  } = ctx;
  if (method !== 'POST' || (pathname !== '/api/support/prepare-bug-report' && pathname !== '/api/support/submit-bug-report')) {
    return false;
  }
  const scrubTextForBugReport = createBugReportScrubber({ secretStore, memory, ownerId: config.ownerId });

  if (pathname === '/api/support/prepare-bug-report') {
    const body = await readJsonBody(req).catch(() => ({}));
    const scope = ['selected_turn', 'all_chat', 'metadata_only'].includes(body.scope) ? body.scope : 'selected_turn';
    const chatId = typeof body.chat_id === 'string' ? body.chat_id.trim() : '';
    const reqTurnId = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
    const userTitle = scrubTextForBugReport(String(body.title || '').trim()).slice(0, 140);
    const userNotes = scrubTextForBugReport(String(body.description || '').trim()).slice(0, 3000);
    const curSettings = db.getSettings();
    const chat = chatId ? db.getChat(chatId) : null;
    const turns = chat ? db.listTurns(chat.id) : [];
    const lines = [
      `# VOOL Private Bug Report${userTitle ? `: ${userTitle}` : ''}`,
      '',
      '> Visibility: **PRIVATE TEAM TRIAGE ONLY** (personal names, local paths, emails, and API keys auto-scrubbed locally before review).',
      '',
      '## 1. What Happened',
      userNotes || '_(Describe what went wrong or felt confusing before submitting)_',
      '',
      '## 2. Runtime & Environment',
      `- VOOL Version: \`${provenance.version}\` (\`${String(provenance.git_commit || '').slice(0, 10)}\`)`,
      `- Platform: \`${process.platform}-${process.arch}\` · RAM: \`${Math.round(os.totalmem() / 1024 ** 3)} GB\``,
      `- Active Provider / Model: \`${chat?.provider || curSettings.default_provider || 'ollama'}\` / \`${chat?.selected_model || curSettings.default_model || 'none'}\``,
      `- Permissions / Think Mode: \`${curSettings.default_permission_mode || 'standard'}\` / \`${curSettings.think_mode || 'auto'}\``,
      `- Report Scope: \`${scope}\``,
    ];
    if (scope !== 'metadata_only' && chat && turns.length > 0) {
      const pickedTurns =
        scope === 'selected_turn'
          ? [turns.find((t) => t.id === reqTurnId) || turns[turns.length - 1]].filter(Boolean)
          : turns.slice(-12);
      lines.push('', `## 3. Sanitized ${scope === 'selected_turn' ? 'Selected Message' : 'Chat Context'} (${pickedTurns.length} turn${pickedTurns.length === 1 ? '' : 's'})`);
      for (const t of pickedTurns) {
        const tCalls = (db.listToolCallsForTurn(t.id) || []).map(
          (c) => `${c.tool_name}:${c.status}${c.error_code ? `(${c.error_code})` : ''}`,
        );
        lines.push(
          `### Turn #${t.seq ?? '?'} · status=\`${t.status}\` · model=\`${t.resolved_model || t.requested_model || 'none'}\``,
          ...(tCalls.length > 0 ? [`- Tool calls: \`${tCalls.join(', ')}\``] : []),
          ...(t.error_message ? [`- Runtime error: \`${scrubTextForBugReport(t.error_message).slice(0, 400)}\``] : []),
          `- User: ${scrubTextForBugReport(t.user_text || '').slice(0, 900) || '_(empty)_'}`,
          `- Assistant: ${scrubTextForBugReport(t.assistant_text || '').slice(0, 1400) || '_(empty)_'}`,
          '',
        );
      }
    } else {
      lines.push('', '## 3. Chat Context', '_(No chat messages included — metadata-only report)_');
    }
    return sendJson(res, 200, {
      ok: true,
      scope,
      visibility: 'private_team_only',
      report_markdown: lines.join('\n').slice(0, 18_000),
    });
  }

  const body = await readJsonBody(req).catch(() => ({}));
  const cleanTitle = scrubTextForBugReport(String(body.title || 'VOOL Bug Report').trim()).slice(0, 140) || 'VOOL Bug Report';
  const cleanBody = scrubTextForBugReport(String(body.report_markdown || '').trim()).slice(0, 20_000);
  if (cleanBody.length < 20) {
    return sendJson(res, 400, { ok: false, error: 'Bug report content is empty — describe the issue first.' });
  }
  const reportId = `bug_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const reportsDir = path.join(config.profileDir, 'bug-reports');
  fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
  const localFile = path.join(reportsDir, `${reportId}.md`);
  fs.writeFileSync(localFile, cleanBody + '\n', { encoding: 'utf8', mode: 0o600 });
  const ingestUrl = String(
    overrides.bugReportIngestUrl ?? process.env.VOOL_BUG_REPORT_INGEST_URL ?? 'https://vool.dev/api/v1/bug-reports',
  ).trim();
  const ingestFetch = overrides.bugReportFetchImpl || (isTestEphemeral ? null : fetch);
  let deliveredRemote = false;
  let remoteTicketId = null;
  if (ingestUrl && ingestFetch) {
    try {
      const r = await ingestFetch(ingestUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': `VOOL/${provenance.version}` },
        body: JSON.stringify({
          report_id: reportId,
          version: provenance.version,
          visibility: 'private_team_only',
          title: cleanTitle,
          report_markdown: cleanBody,
        }),
        signal: AbortSignal.timeout(4500),
      });
      if (r?.ok) {
        deliveredRemote = true;
        const j = await r.json().catch(() => ({}));
        remoteTicketId = j?.ticket_id || reportId;
      }
    } catch {
      deliveredRemote = false;
    }
  }
  const advParams = new URLSearchParams({
    title: `[Private Bug] ${cleanTitle}`.slice(0, 120),
    body: cleanBody.slice(0, 6500),
  });
  const privateGithubAdvisoryUrl = `https://github.com/Parad0x-Labs/vool/security/advisories/new?${advParams.toString()}`;
  const useOsAppData = String(process.env.GOBLIN_USE_OS_APPDATA || '') === '1';
  const publicIssue = buildPrefilledPublicIssueUrl({
    cleanTitle,
    cleanBody,
    provenance,
    settings: db.getSettings(),
    isDesktopShell: Boolean(isTauriDesktopShell),
    useOsAppData,
  });
  return sendJson(res, 200, {
    ok: true,
    report_id: remoteTicketId || reportId,
    visibility: 'private_team_only',
    delivered_remote: deliveredRemote,
    saved_filename: path.basename(localFile),
    sanitized_markdown: cleanBody,
    private_github_advisory_url: privateGithubAdvisoryUrl,
    public_github_issue_url: publicIssue.url,
    github_issue_url_truncated: publicIssue.truncated,
  });
}
