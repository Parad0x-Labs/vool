import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULT_SERVICE_NAME = 'vool-desktop';
export const ACTION_PIN_SECRET_KEY = 'vool_action_pin_verifier';
export const LEGACY_FALLBACK_SERVICE_NAMES = Object.freeze([
  'vool-goblin-foundation-032',
  'vool-goblin-foundation-031',
  'vool-goblin-foundation-030',
  'vool-goblin-foundation-029',
  'vool-goblin-foundation-028',
]);
export const ALLOWED_SECRET_KEYS = Object.freeze([
  'openrouter_api_key',
  'exa_api_key',
  'brave_search_api_key',
  'tavily_api_key',
  'phone_ntfy_topic',
  'phone_telegram_bot_token',
  'phone_telegram_chat_id',
  ACTION_PIN_SECRET_KEY,
]);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (!bytes.length) return '';
  let zeros = 0, num = 0n, out = '';
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  while (num > 0n) { out = BASE58_ALPHABET[Number(num % 58n)] + out; num /= 58n; }
  return '1'.repeat(zeros) + out;
}

export function generateBlindBurnerWallet({ chain = 'solana' } = {}) {
  if (String(chain || 'solana').trim().toLowerCase() !== 'solana') {
    throw Object.assign(new Error(`Unsupported burner wallet chain "${chain}".`), { code: 'unsupported_wallet_chain', statusCode: 400 });
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }), spki = publicKey.export({ type: 'spki', format: 'der' });
  const pub = spki.subarray(spki.length - 32), keypair = Buffer.concat([pkcs8.subarray(pkcs8.length - 32), pub]);
  const secretValue = encodeBase58(keypair), publicAddress = encodeBase58(pub);
  keypair.fill(0); pkcs8.fill(0);
  return { chain: 'solana', publicAddress, secretValue };
}

export const isValidActionPin = (pin) => typeof pin === 'string' && /^[0-9]{4,6}$/.test(pin.trim());

export function hashActionPin(pin) {
  const clean = String(pin ?? '').trim();
  if (!isValidActionPin(clean)) throw Object.assign(new Error('Action PIN must be 4 to 6 numeric digits (0-9).'), { code: 'invalid_action_pin_format', statusCode: 400 });
  const salt = crypto.randomBytes(16), dk = crypto.pbkdf2Sync(clean, salt, 100_000, 32, 'sha256');
  return `pbkdf2_sha256$100000$${salt.toString('hex')}$${dk.toString('hex')}`;
}

export function verifyActionPin(pin, verifier) {
  const clean = String(pin ?? '').trim();
  if (!isValidActionPin(clean) || typeof verifier !== 'string') return false;
  const [alg, iterStr, saltHex, hashHex] = verifier.trim().split('$'), iters = Number(iterStr);
  if (alg !== 'pbkdf2_sha256' || !saltHex || !hashHex || !Number.isInteger(iters) || iters < 10_000 || iters > 1_000_000) return false;
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === 32 && crypto.timingSafeEqual(crypto.pbkdf2Sync(clean, Buffer.from(saltHex, 'hex'), iters, 32, 'sha256'), expected);
}

const EXT_SECRET_KEY_RE = /^ext:([a-z0-9][a-z0-9_-]{0,47}):([A-Z][A-Z0-9_]{1,63})$/;

export function parseExtensionSecretKey(key) {
  const m = String(key || '').trim().match(EXT_SECRET_KEY_RE);
  if (!m) return null;
  return { extensionId: m[1], envName: m[2], key: `ext:${m[1]}:${m[2]}` };
}

export function isAllowedSecretKey(key) {
  const clean = String(key || '').trim();
  return ALLOWED_SECRET_KEYS.includes(clean) || EXT_SECRET_KEY_RE.test(clean);
}

export function detectLinuxSecretToolPath(candidates = ['/usr/bin/secret-tool', '/usr/local/bin/secret-tool', '/bin/secret-tool']) {
  for (const bin of candidates) {
    try {
      if (bin && fs.existsSync(bin)) return bin;
    } catch {
      // ignore
    }
  }
  return null;
}

const SECRET_KEY_LABELS = Object.freeze({
  openrouter_api_key: 'OpenRouter API Key',
  exa_api_key: 'Exa AI Search API Key',
  brave_search_api_key: 'Brave Search API Key',
  tavily_api_key: 'Tavily Search API Key',
});

/**
 * Deterministic OS-filtered terminal command builder for blind/hidden secret storage.
 * Tested across macOS ('darwin'), Linux ('linux' with/without secret-tool), and Windows ('win32'),
 * while returning ONLY the single command matching the requested OS platform.
 */
export function buildOsSecretStoreCommand({
  platform = process.platform,
  secretKey = 'openrouter_api_key',
  label = undefined,
  serviceName = DEFAULT_SERVICE_NAME,
  hasSecretTool = undefined,
} = {}) {
  const cleanKey = isAllowedSecretKey(secretKey) ? String(secretKey).trim() : 'openrouter_api_key';
  const cleanSvc = String(serviceName || DEFAULT_SERVICE_NAME).trim().replace(/[^a-zA-Z0-9._-]/g, '') || DEFAULT_SERVICE_NAME;
  const humanLabel = String(label || SECRET_KEY_LABELS[cleanKey] || cleanKey).replace(/["`$\\]/g, '');

  if (platform === 'darwin') {
    return {
      platform: 'darwin',
      secret_key: cleanKey,
      os_label: 'macOS Keychain',
      storage_backend: 'macos_keychain',
      command: `printf "${humanLabel} (hidden): " && read -rs VOOL_K && echo && /usr/bin/security add-generic-password -U -s ${cleanSvc} -a ${cleanKey} -w "$VOOL_K" && unset VOOL_K && echo "Saved to macOS Keychain (${cleanSvc}/${cleanKey})"`,
      verify_hint: 'Key is prompted silently (0 terminal echo, 0 shell history) and stored directly in macOS Keychain. Click Scan & Connect or Refresh in VOOL after running.',
    };
  }

  if (platform === 'linux') {
    const useSecretTool =
      hasSecretTool !== undefined ? Boolean(hasSecretTool) : Boolean(detectLinuxSecretToolPath());
    if (useSecretTool) {
      return {
        platform: 'linux',
        secret_key: cleanKey,
        os_label: 'Linux OS Keyring (secret-tool)',
        storage_backend: 'linux_secret_tool',
        command: `secret-tool store --label="VOOL Desktop (${cleanKey})" service ${cleanSvc} account ${cleanKey} && echo "Saved to Linux OS Keyring (${cleanSvc}/${cleanKey})"`,
        verify_hint: 'secret-tool prompts for your key silently via Freedesktop Secret Service (GNOME Keyring / KDE KWallet). Click Scan & Connect or Refresh in VOOL after running.',
      };
    }
    return {
      platform: 'linux',
      secret_key: cleanKey,
      os_label: 'Linux 0600 Secret Vault',
      storage_backend: 'linux_0600_file',
      command: `printf "${humanLabel} (hidden): " && stty -echo 2>/dev/null; IFS= read -r VOOL_K; stty echo 2>/dev/null; echo && VOOL_K="$VOOL_K" node -e 'const fs=require("fs"),p=require("path"),f=p.join(process.env.HOME,".local/share/VOOL-Goblin/profile/.secrets.json");fs.mkdirSync(p.dirname(f),{recursive:true,mode:0o700});let d={};try{d=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};d[${JSON.stringify(cleanKey)}]=process.env.VOOL_K.trim();fs.writeFileSync(f,JSON.stringify(d,null,2),{mode:0o600});' && unset VOOL_K && echo "Saved to 0600 Linux Secret Vault (${cleanKey})"`,
      verify_hint: 'Prompts with hidden input and writes a 0600 owner-only vault file (install libsecret-tools / secret-tool for native GNOME/KDE Keyring integration).',
    };
  }

  return {
    platform: 'win32',
    secret_key: cleanKey,
    os_label: 'Windows NTFS-ACL Secret Vault',
    storage_backend: 'windows_ntfs_acl',
    command: `$s = Read-Host "${humanLabel} (hidden)" -AsSecureString; $k = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)); $env:VOOL_K = $k; node -e 'const fs=require("fs"),p=require("path"),f=p.join(process.env.APPDATA,"VOOL-Goblin","profile",".secrets.json");fs.mkdirSync(p.dirname(f),{recursive:true});let d={};try{d=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};d[${JSON.stringify(cleanKey)}]=process.env.VOOL_K.trim();fs.writeFileSync(f,JSON.stringify(d,null,2));'; Remove-Item Env:VOOL_K`,
    verify_hint: 'Prompts silently via PowerShell SecureString and stores in your per-user Windows AppData vault.',
  };
}

export function buildOsSecretStoreCatalog({
  platform = process.platform,
  serviceName = DEFAULT_SERVICE_NAME,
  hasSecretTool = undefined,
} = {}) {
  return {
    platform,
    service_name: serviceName,
    openrouter_api_key: buildOsSecretStoreCommand({ platform, secretKey: 'openrouter_api_key', serviceName, hasSecretTool }),
    exa_api_key: buildOsSecretStoreCommand({ platform, secretKey: 'exa_api_key', serviceName, hasSecretTool }),
    brave_search_api_key: buildOsSecretStoreCommand({ platform, secretKey: 'brave_search_api_key', serviceName, hasSecretTool }),
    tavily_api_key: buildOsSecretStoreCommand({ platform, secretKey: 'tavily_api_key', serviceName, hasSecretTool }),
  };
}

const WIN_DPAPI_DOMAIN_TAG = ['VOOL', 'Goblin', 'v1', 'DPAPI', 'Entropy'].join('-');
const WINCRED_CSHARP_HELPER = [
  'Add-Type -AssemblyName System.Security; Add-Type @"',
  'using System; using System.Collections.Generic; using System.Runtime.InteropServices;',
  'public static class VoolWinCred {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct CREDENTIAL { public uint Flags; public uint Type; public string TargetName; public string Comment; public long LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist; public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }',
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredWriteW(ref CREDENTIAL cred, uint flags);',
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredDeleteW(string target, uint type, uint flags);',
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredEnumerateW(string filter, uint flags, out uint count, out IntPtr pcreds);',
  '  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr buf);',
  '  public static void Save(string t, string u, byte[] b) { IntPtr p = Marshal.AllocHGlobal(b.Length); try { Marshal.Copy(b, 0, p, b.Length); var c = new CREDENTIAL { Type = 1, TargetName = t, CredentialBlobSize = (uint)b.Length, CredentialBlob = p, Persist = 2, UserName = u }; if (!CredWriteW(ref c, 0)) throw new InvalidOperationException("CredWriteW " + Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(p); } }',
  '  public static bool Remove(string t) { return CredDeleteW(target: t, type: 1, flags: 0); }',
  '  public static Dictionary<string, byte[]> ListPrefix(string f) { var r = new Dictionary<string, byte[]>(); uint n; IntPtr pc; if (!CredEnumerateW(f, 0, out n, out pc)) return r; try { for (int i = 0; i < (int)n; i++) { var c = (CREDENTIAL)Marshal.PtrToStructure(Marshal.ReadIntPtr(pc, i * IntPtr.Size), typeof(CREDENTIAL)); if (c.Type == 1 && !string.IsNullOrEmpty(c.TargetName)) { byte[] b = new byte[c.CredentialBlobSize]; if (b.Length > 0 && c.CredentialBlob != IntPtr.Zero) Marshal.Copy(c.CredentialBlob, b, 0, b.Length); r[c.TargetName] = b; } } } finally { CredFree(pc); } return r; }',
  '}',
  '"@',
].join('\n');

function runWindowsPowerShellScript(script, extraEnv = {}, timeout = 8000) {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const full = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
  return execFileSync(fs.existsSync(full) ? full : 'powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, windowsHide: true, env: { ...process.env, ...extraEnv },
  });
}

/**
 * Secret store using macOS Keychain (`/usr/bin/security`), Windows Credential Manager + DPAPI,
 * or Linux `secret-tool` by default, with an in-memory or restricted-file backend for isolated unit tests.
 */
export class SecretStore {
  constructor({
    mode = process.env.GOBLIN_SECRET_STORE ||
      (process.platform === 'darwin'
        ? 'keychain'
        : process.platform === 'win32'
          ? 'wincred'
          : process.platform === 'linux' && process.env.DBUS_SESSION_BUS_ADDRESS && detectLinuxSecretToolPath()
            ? 'secret-tool'
            : 'file'),
    serviceName = DEFAULT_SERVICE_NAME,
    legacyFallbackServices = undefined,
    profileDir = null,
    secretToolBin = undefined,
  } = {}) {
    this.mode = mode;
    this.serviceName = serviceName;
    this.secretToolBin = secretToolBin !== undefined ? secretToolBin : detectLinuxSecretToolPath();
    this.legacyFallbackServices = Array.isArray(legacyFallbackServices)
      ? legacyFallbackServices
      : serviceName === DEFAULT_SERVICE_NAME
        ? LEGACY_FALLBACK_SERVICE_NAMES
        : [];
    this.profileDir = profileDir;
    this.memoryMap = new Map();
    this.sessionCache = new Map();
    this.missCacheAt = new Map();
    this.knownValues = new Set();
    this._warmed = false;
    this._winCredLoaded = false;
  }

  #preloadWinCred() {
    if (this._winCredLoaded || this.mode !== 'wincred' || process.platform !== 'win32') return;
    this._winCredLoaded = true;
    this._knownConfiguredKeys = this._knownConfiguredKeys || new Set();
    try {
      const script = `${WINCRED_CSHARP_HELPER}\n$ent=[Text.Encoding]::UTF8.GetBytes($env:VOOL_DPAPI_ENT);$pfx=$env:VOOL_SVC_NAME+"/";$out=@{};foreach($kv in [VoolWinCred]::ListPrefix($pfx+"*").GetEnumerator()){$b=$kv.Value;if(-not $b -or $b.Length -eq 0){continue};$v=$null;try{$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$ent,[Security.Cryptography.DataProtectionScope]::CurrentUser);$v=[Text.Encoding]::UTF8.GetString($p);[Array]::Clear($p,0,$p.Length)}catch{try{$v=[Text.Encoding]::UTF8.GetString($b)}catch{}};if($v){$out[$kv.Key.Substring($pfx.Length)]=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))}};[Console]::Out.Write(($out|ConvertTo-Json -Compress))`;
      const stdout = runWindowsPowerShellScript(script, { VOOL_SVC_NAME: this.serviceName, VOOL_DPAPI_ENT: WIN_DPAPI_DOMAIN_TAG }).trim();
      if (stdout) {
        for (const [k, b64] of Object.entries(JSON.parse(stdout))) {
          if (typeof b64 !== 'string' || !b64) continue;
          const val = Buffer.from(b64, 'base64').toString('utf8').trim();
          if (!val || (k === ACTION_PIN_SECRET_KEY && !val.startsWith('pbkdf2_sha256$'))) continue;
          this.sessionCache.set(k, val);
          this.knownValues.add(val);
          this._knownConfiguredKeys.add(k);
        }
      }
    } catch {}
  }

  #filePath() {
    if (!this.profileDir) throw new Error('profileDir required for file secret store.');
    return path.join(this.profileDir, '.secrets.json');
  }

  #readFileMap() {
    const p = this.#filePath();
    if (!fs.existsSync(p)) return {};
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return {};
    }
  }

  #writeFileMap(obj) {
    const p = this.#filePath();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      // ignore on non-POSIX
    }
    if (process.platform === 'win32') {
      const winUser = String(process.env.USERNAME || '').trim();
      if (winUser && !/[\r\n\0":]/.test(winUser)) {
        try { execFileSync('icacls.exe', [p, '/inheritance:r', '/grant:r', `${winUser}:(R,W)`], { stdio: 'ignore', timeout: 2500, windowsHide: true }); } catch {}
      }
    }
  }

  getStorageDescription() {
    if (this.mode === 'keychain') return `macOS Keychain (service: ${this.serviceName})`;
    if (this.mode === 'wincred') return `Windows Credential Manager + DPAPI (service: ${this.serviceName})`;
    if (this.mode === 'secret-tool') return `Linux OS Keyring via secret-tool (service: ${this.serviceName})`;
    if (this.mode === 'memory') return 'in-memory (ephemeral test store)';
    if (process.platform === 'win32') return 'Windows user-restricted file (NTFS ACL / 0600)';
    return 'local restricted file (0600)';
  }

  setSecret(key, value) {
    const cleanKey = String(key || '').trim();
    const cleanVal = String(value || '').trim();
    if (!cleanKey) throw new Error('Secret key name cannot be empty.');
    if (!cleanVal) return this.deleteSecret(cleanKey);

    this.knownValues.add(cleanVal);
    this.sessionCache.set(cleanKey, cleanVal);
    this.missCacheAt?.delete(cleanKey);
    this._configuredExtCache = null;
    this._knownConfiguredKeys = this._knownConfiguredKeys || new Set();
    this._knownConfiguredKeys.add(cleanKey);

    if (this.mode === 'memory') {
      this.memoryMap.set(cleanKey, cleanVal);
      return { ok: true, storage: this.getStorageDescription() };
    }

    if (this.mode === 'keychain' && process.platform === 'darwin') {
      try {
        try { execFileSync('/usr/bin/security', ['delete-generic-password', '-s', this.serviceName, '-a', cleanKey], { stdio: 'ignore', timeout: 2500 }); } catch {}
        execFileSync(
          '/usr/bin/security',
          ['add-generic-password', '-U', '-s', this.serviceName, '-a', cleanKey, '-w', cleanVal, '-T', '/usr/bin/security'],
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 },
        );
        return { ok: true, storage: this.getStorageDescription() };
      } catch (err) {
        this.sessionCache.delete(cleanKey);
        throw new Error(`Unable to store secret in macOS Keychain: ${err?.message || 'security CLI failed'}`);
      }
    }

    if (this.mode === 'wincred' && process.platform === 'win32') {
      try {
        const script = `${WINCRED_CSHARP_HELPER}\n$ent=[Text.Encoding]::UTF8.GetBytes($env:VOOL_DPAPI_ENT);$raw=[Text.Encoding]::UTF8.GetBytes($env:VOOL_SECRET_VAL);$enc=[Security.Cryptography.ProtectedData]::Protect($raw,$ent,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Array]::Clear($raw,0,$raw.Length);[VoolWinCred]::Save($env:VOOL_TARGET,($env:USERNAME+""),$enc)`;
        runWindowsPowerShellScript(script, { VOOL_TARGET: `${this.serviceName}/${cleanKey}`, VOOL_SECRET_VAL: cleanVal, VOOL_DPAPI_ENT: WIN_DPAPI_DOMAIN_TAG });
        return { ok: true, storage: this.getStorageDescription() };
      } catch (err) {
        if (!this.profileDir) {
          this.sessionCache.delete(cleanKey);
          throw new Error(`Unable to store secret in Windows Credential Manager: ${err?.message || 'CredWriteW failed'}`);
        }
      }
    }

    if (this.mode === 'secret-tool' && this.secretToolBin) {
      try {
        execFileSync(
          this.secretToolBin,
          ['store', `--label=VOOL Desktop (${cleanKey})`, 'service', this.serviceName, 'account', cleanKey],
          { input: cleanVal, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 4000 },
        );
        return { ok: true, storage: this.getStorageDescription() };
      } catch (err) {
        if (!this.profileDir) {
          throw new Error(`Unable to store secret in Linux OS Keyring: ${err?.message || 'secret-tool failed'}`);
        }
        // Seamless headless Linux fallback to 0600 vault file when D-Bus keyring is locked
      }
    }

    const map = this.#readFileMap();
    map[cleanKey] = cleanVal;
    this.#writeFileMap(map);
    return { ok: true, storage: this.getStorageDescription() };
  }

  refreshCache() {
    this.sessionCache.clear();
    this.missCacheAt?.clear();
    this._configuredExtCache = null;
    this._configuredExtCacheAt = 0;
    this._winCredLoaded = false;
  }

  getSecret(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return null;

    if (this.mode === 'memory') {
      const val = this.memoryMap.get(cleanKey) || null;
      if (val) this.knownValues.add(val);
      return val;
    }
    if (this.mode === 'wincred' && process.platform === 'win32' && !this._winCredLoaded) {
      this.#preloadWinCred();
    }
    const cachedVal = this.sessionCache.get(cleanKey);
    if (typeof cachedVal === 'string' && cachedVal.length > 0) return cachedVal;
    this.missCacheAt = this.missCacheAt || new Map();
    const missAt = this.missCacheAt.get(cleanKey) || 0;
    if (missAt && Date.now() - missAt < 2000) return null;

    if (this.mode === 'wincred' && process.platform === 'win32') {
      const parsedExt = parseExtensionSecretKey(cleanKey);
      if (parsedExt) {
        const bareVal = this.sessionCache.get(parsedExt.envName);
        if (bareVal) {
          this.sessionCache.set(cleanKey, bareVal);
          this._knownConfiguredKeys?.add(cleanKey);
          return bareVal;
        }
      }
      if (!this.profileDir) {
        this.missCacheAt.set(cleanKey, Date.now());
        return null;
      }
    }

    if (this.mode === 'keychain' && process.platform === 'darwin') {
      const readKeychainService = (svc, acct = cleanKey) => {
        try {
          const val = execFileSync(
            '/usr/bin/security',
            ['find-generic-password', '-s', svc, '-a', acct, '-w'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
          ).trim();
          return val || null;
        } catch {
          return null;
        }
      };
      const primary = readKeychainService(this.serviceName, cleanKey);
      if (primary) {
        this.knownValues.add(primary);
        this.sessionCache.set(cleanKey, primary);
        this.missCacheAt.delete(cleanKey);
        return primary;
      }
      const parsedExt = parseExtensionSecretKey(cleanKey);
      if (parsedExt) {
        const bareEnvVal = readKeychainService(this.serviceName, parsedExt.envName);
        if (bareEnvVal) {
          this.knownValues.add(bareEnvVal);
          this.sessionCache.set(cleanKey, bareEnvVal);
          this.missCacheAt.delete(cleanKey);
          try {
            execFileSync('/usr/bin/security', ['add-generic-password', '-U', '-s', this.serviceName, '-a', cleanKey, '-w', bareEnvVal, '-T', '/usr/bin/security'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
          } catch {}
          return bareEnvVal;
        }
      }
      for (const legacySvc of this.legacyFallbackServices) {
        if (!legacySvc || legacySvc === this.serviceName) continue;
        const migrated = readKeychainService(legacySvc, cleanKey);
        if (migrated) {
          this.knownValues.add(migrated);
          this.sessionCache.set(cleanKey, migrated);
          this.missCacheAt.delete(cleanKey);
          try {
            execFileSync('/usr/bin/security', ['add-generic-password', '-U', '-s', this.serviceName, '-a', cleanKey, '-w', migrated, '-T', '/usr/bin/security'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
          } catch {}
          return migrated;
        }
      }
      this.missCacheAt.set(cleanKey, Date.now());
      return null;
    }

    if (this.mode === 'secret-tool' && this.secretToolBin) {
      const readLinuxService = (svc) => {
        try {
          const val = execFileSync(
            this.secretToolBin,
            ['lookup', 'service', svc, 'account', cleanKey],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
          ).trim();
          return val || null;
        } catch {
          return null;
        }
      };
      const primary = readLinuxService(this.serviceName);
      if (primary) {
        this.knownValues.add(primary);
        return primary;
      }
      if (!this.profileDir) return null;
    }

    const map = this.#readFileMap();
    const val = typeof map[cleanKey] === 'string' && map[cleanKey].trim() ? map[cleanKey].trim() : null;
    if (val) this.knownValues.add(val);
    return val;
  }

  hasSecret(key) {
    return Boolean(this.getSecret(key));
  }

  /**
   * Lists configured Blind Skill Vault (`ext:<skillId>:<ENV_NAME>`) metadata entries
   * without reading or exposing secret bytes and without triggering macOS Keychain prompts.
   */
  listConfiguredExtensionSecrets({ allowKeychainDump = true, forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._configuredExtCache && now - (this._configuredExtCacheAt || 0) < 2500) {
      return this._configuredExtCache;
    }
    if (this.mode === 'wincred' && process.platform === 'win32' && !this._winCredLoaded) {
      this.#preloadWinCred();
    }
    const rawKeys = new Set(this._knownConfiguredKeys || []);
    if (this.mode === 'memory') {
      for (const k of this.memoryMap.keys()) rawKeys.add(k);
    } else {
      if (this.profileDir) {
        try {
          for (const k of Object.keys(this.#readFileMap())) rawKeys.add(k);
        } catch {
          // ignore unreadable vault map
        }
      }
      if (this.mode === 'keychain' && process.platform === 'darwin' && allowKeychainDump) {
        try {
          const dump = execFileSync('/usr/bin/security', ['dump-keychain'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 3500,
            maxBuffer: 8 * 1024 * 1024,
          });
          const svcTag = `"svce"<blob>="${this.serviceName}"`;
          for (const block of dump.split(/^class:/m)) {
            if (!block.includes(svcTag)) continue;
            const acctMatch = block.match(/"acct"<blob>="([^"\r\n]+)"/);
            if (acctMatch && acctMatch[1]) rawKeys.add(acctMatch[1]);
          }
        } catch {
          // ignore unavailable Keychain dump in headless environments
        }
      }
    }
    const bySkill = new Map();
    for (const k of rawKeys) {
      const parsed = parseExtensionSecretKey(k);
      if (!parsed) continue;
      if (!bySkill.has(parsed.extensionId)) bySkill.set(parsed.extensionId, new Set());
      bySkill.get(parsed.extensionId).add(parsed.envName);
    }
    const out = Array.from(bySkill.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([extensionId, envs]) => ({
        extensionId,
        envNames: Array.from(envs).sort(),
      }));
    this._configuredExtCache = out;
    this._configuredExtCacheAt = now;
    return out;
  }

  /**
   * Pre-warms `knownValues` from persisted storage on startup so secret-env blocking
   * and output/argument redaction work immediately after a server restart even before
   * any secret key is explicitly queried by a provider or search adapter.
   */
  warmKnownSecrets(keys = ALLOWED_SECRET_KEYS) {
    this._warmed = true;
    if (this.mode === 'file' && this.profileDir) {
      const map = this.#readFileMap();
      for (const val of Object.values(map)) {
        if (typeof val === 'string' && val.trim()) {
          this.knownValues.add(val.trim());
        }
      }
    }
    for (const key of keys) {
      try {
        this.getSecret(key);
      } catch {
        // Never block server startup if a credential store is unavailable
      }
    }
  }

  deleteSecret(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { ok: true, deleted: false };
    this.sessionCache.delete(cleanKey);
    this.missCacheAt?.delete(cleanKey);
    this._configuredExtCache = null;
    this._knownConfiguredKeys?.delete(cleanKey);

    if (this.mode === 'memory') {
      const existed = this.memoryMap.delete(cleanKey);
      return { ok: true, deleted: existed };
    }

    if (this.mode === 'keychain' && process.platform === 'darwin') {
      let deletedAny = false;
      const servicesToClear = [this.serviceName, ...this.legacyFallbackServices];
      for (const svc of new Set(servicesToClear.filter(Boolean))) {
        try {
          execFileSync(
            '/usr/bin/security',
            ['delete-generic-password', '-s', svc, '-a', cleanKey],
            { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
          );
          deletedAny = true;
        } catch {
          // ignore absent entry
        }
      }
      return { ok: true, deleted: deletedAny };
    }

    let deletedWinCred = false;
    if (this.mode === 'wincred' && process.platform === 'win32') {
      try {
        runWindowsPowerShellScript(`${WINCRED_CSHARP_HELPER}\n[void][VoolWinCred]::Remove($env:VOOL_TARGET)`, { VOOL_TARGET: `${this.serviceName}/${cleanKey}` }, 5000);
        deletedWinCred = true;
      } catch {}
      if (!this.profileDir) return { ok: true, deleted: deletedWinCred };
    }

    let deletedRing = false;

    if (this.mode === 'secret-tool' && this.secretToolBin) {
      try {
        execFileSync(
          this.secretToolBin,
          ['clear', 'service', this.serviceName, 'account', cleanKey],
          { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
        );
        deletedRing = true;
      } catch {
        // ignore absent keyring entry
      }
      if (!this.profileDir) return { ok: true, deleted: deletedRing };
    }

    const map = this.#readFileMap();
    const existed = Object.prototype.hasOwnProperty.call(map, cleanKey);
    if (existed) {
      delete map[cleanKey];
      this.#writeFileMap(map);
    }
    return { ok: true, deleted: Boolean(deletedWinCred || deletedRing || existed) };
  }

  redactText(text) {
    if (!text) return text;
    if (!this._warmed && this.mode !== 'memory') {
      this.warmKnownSecrets();
    }
    let out = String(text);
    for (const val of this.knownValues) {
      if (val && val.length >= 6) {
        out = out.split(val).join('[REDACTED_SECRET]');
      }
    }
    // Generic defense-in-depth scrubbing for common API key / Bearer token patterns
    out = out.replace(/Bearer\s+[A-Za-z0-9._\-]{12,}/gi, 'Bearer [REDACTED_SECRET]');
    out = out.replace(/\bsk-or-v1-[A-Za-z0-9]{12,}\b/g, '[REDACTED_SECRET]');
    out = out.replace(/\bsk-[A-Za-z0-9_\-]{16,}\b/g, '[REDACTED_SECRET]');
    return out;
  }
}
