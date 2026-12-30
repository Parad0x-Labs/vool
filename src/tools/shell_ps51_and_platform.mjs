import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SHELL = '/bin/zsh';
export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_TIMEOUT_MS = 120_000;
export const MAX_CAPTURE_BYTES = 64 * 1024;

export const SAFE_SHELL_ENV_ALLOWLIST = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM',
  'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_TIME', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'OS', 'PUBLIC',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'DRIVERDATA',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'HOMEDRIVE', 'HOMEPATH',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'LOGONSERVER', 'SESSIONNAME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  'PATHEXT', 'PSMODULEPATH', 'POWERSHELL_TELEMETRY_OPTOUT', 'POWERSHELL_UPDATECHECK',
  'DOTNET_CLI_TELEMETRY_OPTOUT', 'DOTNET_NOLOGO', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE', 'NODE_NO_WARNINGS',
  'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONDONTWRITEBYTECODE',
]);

const QUOTED_EXE_STAGE_RE =
  /^\s*(?:"(?:[A-Za-z]:[\\/]|\\\\|\.\.?[\\/]|\/)[^"]+\.(?:exe|cmd|bat|ps1|com)"|'(?:[A-Za-z]:[\\/]|\\\\|\.\.?[\\/]|\/)[^']+\.(?:exe|cmd|bat|ps1|com)')(?=\s|$|;|\|)/i;

function normalizePairedBackslashQuotesForPs51(src) {
  if (!src.includes('\\"')) return src;
  let out = '';
  let inSingle = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] || '';
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (next === "'") { out += next; i++; } else inSingle = false;
      }
      continue;
    }
    if (ch === "'") { inSingle = true; out += ch; continue; }
    if (ch === '"') {
      const rest = src.slice(i + 1);
      const isWinPath = /^(?:[A-Za-z]:[\\/]|\\\\|\.\.?[\\/]|~[\\/])/.test(rest);
      let pairedEnd = -1;
      let bsQuotes = 0;
      if (!isWinPath) {
        for (let j = i + 1; j < src.length; j++) {
          const c = src[j], nx = src[j + 1] || '';
          if (c === '`' && nx) { j++; continue; }
          if (c === '\\' && nx === '"') { bsQuotes++; j++; continue; }
          if (c === '"') {
            if (nx === '"') { j++; continue; }
            const after = src[j + 1] || '';
            if (bsQuotes >= 2 && bsQuotes % 2 === 0 && (!after || /[\s;|&)\]}]/.test(after))) pairedEnd = j;
            break;
          }
        }
      }
      if (pairedEnd !== -1) {
        out += '"';
        for (let j = i + 1; j < pairedEnd; j++) {
          if (src[j] === '`' && src[j + 1]) { out += src[j] + src[j + 1]; j++; continue; }
          if (src[j] === '\\' && src[j + 1] === '"') { out += '`"'; j++; continue; }
          out += src[j];
        }
        out += '"';
        i = pairedEnd;
        continue;
      }
      out += '"';
      for (let j = i + 1; j < src.length; j++) {
        const c = src[j], nx = src[j + 1] || '';
        out += c;
        if (c === '`' && nx) { out += nx; j++; continue; }
        if (c === '"') {
          if (nx === '"') { out += nx; j++; continue; }
          i = j;
          break;
        }
        if (j === src.length - 1) i = j;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function rewriteNestedPs51Groups(stageText, depthLevel) {
  if ((!stageText.includes('(') && !stageText.includes('{')) || (!stageText.includes('&&') && !stageText.includes('||'))) {
    return stageText;
  }
  let out = '', inSingle = false, inDouble = false;
  for (let i = 0; i < stageText.length; i++) {
    const ch = stageText[i], next = stageText[i + 1] || '';
    if (inSingle) {
      out += ch;
      if (ch === "'") { if (next === "'") { out += next; i++; } else inSingle = false; }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '`' && next) { out += next; i++; }
      else if (ch === '"') { if (next === '"') { out += next; i++; } else inDouble = false; }
      continue;
    }
    if (ch === "'") { inSingle = true; out += ch; continue; }
    if (ch === '"') { inDouble = true; out += ch; continue; }
    if (ch === '(' || ch === '{') {
      const closeCh = ch === '(' ? ')' : '}';
      let d = 1, s = false, db = false, endIdx = -1;
      for (let j = i + 1; j < stageText.length; j++) {
        const c = stageText[j], nx = stageText[j + 1] || '';
        if (s) { if (c === "'") { if (nx === "'") j++; else s = false; } continue; }
        if (db) { if (c === '`' && nx) j++; else if (c === '"') { if (nx === '"') j++; else db = false; } continue; }
        if (c === "'") { s = true; continue; }
        if (c === '"') { db = true; continue; }
        if (c === '(' || c === '{' || c === '[') d++;
        else if (c === ')' || c === '}' || c === ']') {
          d--;
          if (d === 0 && c === closeCh) { endIdx = j; break; }
        }
      }
      if (endIdx !== -1) {
        const inner = stageText.slice(i + 1, endIdx);
        const rewrittenInner = rewritePs51ChainInternal(inner, depthLevel + 1);
        if (rewrittenInner !== inner) {
          out += ch === '(' ? `${out.endsWith('$') ? '(' : '$('}${rewrittenInner})` : `{ ${rewrittenInner.trim()} }`;
          i = endIdx;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

export function rewritePs51ChainInternal(src, depthLevel = 0) {
  const normStage = (st) => {
    const withGroups = rewriteNestedPs51Groups(st, depthLevel);
    return QUOTED_EXE_STAGE_RE.test(withGroups) ? `& ${withGroups.trimStart()}` : withGroups;
  };
  if (!src.includes('&&') && !src.includes('||')) return normStage(src);
  const stages = [], ops = [];
  let cur = '', inSingle = false, inDouble = false, depth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], next = src[i + 1] || '';
    if (inSingle) { cur += ch; if (ch === "'") { if (next === "'") { cur += next; i++; } else inSingle = false; } continue; }
    if (inDouble) { cur += ch; if (ch === '`' && next) { cur += next; i++; } else if (ch === '"') { if (next === '"') { cur += next; i++; } else inDouble = false; } continue; }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') { depth++; cur += ch; continue; }
    if ((ch === ')' || ch === '}' || ch === ']') && depth > 0) { depth--; cur += ch; continue; }
    if (depth === 0 && ch === '&' && next === '&' && src[i + 2] !== '&') {
      if (!cur.trim()) return normStage(src);
      stages.push(normStage(cur.trim())); ops.push('&&'); cur = ''; i++; continue;
    }
    if (depth === 0 && ch === '|' && next === '|' && src[i + 2] !== '|') {
      if (!cur.trim()) return normStage(src);
      stages.push(normStage(cur.trim())); ops.push('||'); cur = ''; i++; continue;
    }
    cur += ch;
  }
  if (inSingle || inDouble || depth !== 0 || stages.length === 0 || !cur.trim()) return normStage(src);
  stages.push(normStage(cur.trim()));
  if (depthLevel === 0 && !ops.includes('||')) {
    return stages
      .map((st, idx) => (idx < stages.length - 1 ? `${st}; if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }` : st))
      .join('; ');
  }
  const vok = depthLevel === 0 ? '$__vok' : `$__vok${depthLevel}`;
  const parts = [`${stages[0]}; ${vok} = $?`];
  for (let i = 0; i < ops.length; i++) {
    const resetExit = ops[i] === '||' ? '$global:LASTEXITCODE = 0; ' : '';
    parts.push(`if (${ops[i] === '&&' ? vok : `-not ${vok}`}) { ${resetExit}${stages[i + 1]}; ${vok} = $? }`);
  }
  parts.push(
    depthLevel === 0
      ? `if (-not ${vok}) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }`
      : `if (-not ${vok}) { Write-Error '' -ErrorAction Ignore }`,
  );
  return parts.join('; ');
}

export function rewritePowerShell51AndChain(rawCommand) {
  return rewritePs51ChainInternal(normalizePairedBackslashQuotesForPs51(String(rawCommand ?? '')), 0);
}

const PS51_UTF8_PREAMBLE =
  '$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)';
const PS51_EXITCODE_EPILOGUE = 'if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }';

export function wrapPowerShellUtf8AndExitCode(psCommand) {
  return `${PS51_UTF8_PREAMBLE}; $global:LASTEXITCODE = 0; ${psCommand}; ${PS51_EXITCODE_EPILOGUE}`;
}

export function wrapWindowsCommandWithJobObject(psCommand) {
  const jobPreamble =
    `${PS51_UTF8_PREAMBLE}; ` +
    "try { if (-not ('VoolJob' -as [type])) { " +
    "$__da = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName('VoolJobAsm')), [Reflection.Emit.AssemblyBuilderAccess]::Run); " +
    "$__dm = $__da.DefineDynamicModule('VoolJobMod'); " +
    "$__tb = $__dm.DefineType('VoolJob', 'Public,Abstract,Sealed'); " +
    "[void]$__tb.DefinePInvokeMethod('CreateJobObjectW', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [IntPtr], @([IntPtr], [string]), 'Winapi', 'Unicode'); " +
    "[void]$__tb.DefinePInvokeMethod('SetInformationJobObject', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [bool], @([IntPtr], [int], [IntPtr], [uint32]), 'Winapi', 'Unicode'); " +
    "[void]$__tb.DefinePInvokeMethod('AssignProcessToJobObject', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [bool], @([IntPtr], [IntPtr]), 'Winapi', 'Unicode'); " +
    "[void]$__tb.DefinePInvokeMethod('GetCurrentProcess', 'kernel32.dll', 'Public,Static,PinvokeImpl', 'Standard', [IntPtr], @(), 'Winapi', 'Unicode'); " +
    "[void]$__tb.CreateType() }; " +
    "$__jh = [VoolJob]::CreateJobObjectW([IntPtr]::Zero, $null); " +
    "if ($__jh -ne [IntPtr]::Zero) { " +
    "$__sz = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }; " +
    "$__jb = [Runtime.InteropServices.Marshal]::AllocHGlobal($__sz); " +
    "try { [Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $__sz), 0, $__jb, $__sz); " +
    "[Runtime.InteropServices.Marshal]::WriteInt32($__jb, 16, 0x2000); " +
    "[void][VoolJob]::SetInformationJobObject($__jh, 9, $__jb, [uint32]$__sz); " +
    "[void][VoolJob]::AssignProcessToJobObject($__jh, [VoolJob]::GetCurrentProcess()); " +
    "$global:__voolJob = $__jh } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($__jb) } } } catch {}; " +
    "$global:LASTEXITCODE = 0";
  return `${jobPreamble}; ${psCommand}; ${PS51_EXITCODE_EPILOGUE}`;
}

export function resolvePlatformShell({
  platform = process.platform,
  env = process.env,
  pathExists = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    const preferCmd = String(env?.GOBLIN_WINDOWS_SHELL || '').trim().toLowerCase() === 'cmd';
    if (preferCmd) {
      const cmdBin = env?.ComSpec || env?.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
      return { shell: cmdBin, kind: 'cmd', windowsVerbatimArguments: true, buildArgs: (command) => ['/d', '/s', '/c', command] };
    }
    const sysRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows';
    const psFull = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const psBin = pathExists === fs.existsSync && process.platform !== 'win32' ? psFull : pathExists(psFull) ? psFull : 'powershell.exe';
    return {
      shell: psBin,
      kind: 'powershell',
      buildArgs: (command) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', rewritePowerShell51AndChain(command)],
    };
  }
  if (pathExists(DEFAULT_SHELL)) {
    return { shell: DEFAULT_SHELL, kind: 'zsh', buildArgs: (command) => ['-lc', command] };
  }
  return { shell: '/bin/sh', kind: 'sh', buildArgs: (command) => ['-lc', command] };
}

export const REMOTE_GIT_PATTERNS = [
  { code: 'remote_git_disabled', re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+push\b/i, reason: 'Remote Git push is disabled in Foundation 002. Local Git operations only.' },
  { code: 'remote_git_disabled', re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+remote\s+(?:add|set-url|remove|rm|rename)\b/i, reason: 'Modifying Git remotes is disabled in Foundation 002. Local Git operations only.' },
  { code: 'remote_git_disabled', re: /(?:^|[;&|(\s])git(?:\s+(?:-[Cc]\s+\S+|-\w))*?\s+send-email\b/i, reason: 'Git send-email is disabled in Foundation 002.' },
  { code: 'remote_git_disabled', re: /(?:^|[;&|(\s])gh\s+(?:pr|issue|repo|release|api|gist|auth|workflow)\b/i, reason: 'GitHub CLI remote operations are disabled in Foundation 002.' },
];

export const DESTRUCTIVE_WARNING_PATTERNS = [
  { re: /(?<!\bgit\s)\brm\s+(?:-[a-zA-Z]*[rRf]|--(?:recursive|force)\b)/, label: 'Recursive or forced file removal (rm)' },
  { re: /\bsudo\b/, label: 'Privilege escalation (sudo)' },
  { re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)/, label: 'Destructive local Git reset/clean' },
  { re: /\b(?:chmod\s+-R|chown|mkfs|dd\s+if=|diskutil\s+(?!list\b|info\b|activity\b)\w+|launchctl|killall|pkill)\b/, label: 'System or recursive permission/process change' },
  { re: /\b(?:rmdir|rd)\s+\/[a-zA-Z]*s\b/i, label: 'Recursive directory removal (rmdir /s)' },
  { re: /\bdel\s+\/[a-zA-Z]*[fsq]/i, label: 'Forced or recursive file deletion (del)' },
  { re: /\bRemove-Item\b[^\r\n]*-Recurse/i, label: 'Recursive PowerShell item removal (Remove-Item -Recurse)' },
  { re: /\b(?:Format-Volume|Clear-Disk|reg\s+delete|taskkill\s+\/f|Stop-Process\s+-Force)\b/i, label: 'System volume, registry, or forced process operation' },
];

export function hasSandboxExec({ platform = process.platform, pathExists = fs.existsSync } = {}) {
  return platform === 'darwin' && pathExists('/usr/bin/sandbox-exec');
}
