import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { computeBuildProvenance } from './config.mjs';
import { resolveEffectiveContext } from './budget.mjs';
import { buildOsSecretStoreCatalog } from './secrets.mjs';

const PQ_ECDH_CURVE_PRIORITY = 'X25519MLKEM768:X25519:prime256v1:secp384r1';
let cachedPqCapabilities = null;
export function detectPostQuantumCapabilities({ forceRefresh = false } = {}) {
  if (cachedPqCapabilities && !forceRefresh) return cachedPqCapabilities;
  const opensslVer = String(process.versions.openssl || '') || null;
  let pqTlsSupported = false, sha3Supported = false;
  try { tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' }); pqTlsSupported = true; tls.DEFAULT_ECDH_CURVE = PQ_ECDH_CURVE_PRIORITY; } catch {}
  try { sha3Supported = crypto.createHash('sha3-512').update('vool').digest('hex').length === 128; } catch {}
  cachedPqCapabilities = Object.freeze({
    pq_tls_supported: pqTlsSupported,
    hybrid_kex_algorithm: pqTlsSupported ? 'X25519MLKEM768' : null,
    fips_standard: pqTlsSupported ? 'NIST FIPS 203 (ML-KEM-768 + X25519)' : null,
    tls_protocol: 'TLSv1.3',
    ecdh_curve_priority: tls.DEFAULT_ECDH_CURVE,
    openssl_version: opensslVer,
    node_version: process.version,
    sha3_512_supported: sha3Supported,
    artifact_hash_algorithms: sha3Supported ? ['SHA-256', 'SHA3-512'] : ['SHA-256'],
    artifact_fips_standard: sha3Supported ? 'NIST FIPS 180-4 + FIPS 202 (Keccak-512)' : 'NIST FIPS 180-4',
  });
  return cachedPqCapabilities;
}
detectPostQuantumCapabilities();

function round2(n) {
  return Math.round(n * 100) / 100;
}

function bytesToGib(b) {
  if (typeof b !== 'number' || !Number.isFinite(b)) return null;
  return round2(b / 1024 ** 3);
}

function safeExec(bin, args, timeout = 2000) {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
    });
  } catch {
    return null;
  }
}

/**
 * Pure parser for macOS `vm_stat`, `memory_pressure -Q`, and `sysctl` outputs.
 * Exported directly for deterministic unit tests.
 */
export function parseMacOsMemoryStats({
  totalBytes,
  vmStatText,
  memoryPressureText = null,
  pressureLevelRaw = null,
  swapUsageText = null,
}) {
  if (!vmStatText || typeof vmStatText !== 'string') return null;

  const pageSizeMatch = vmStatText.match(/page size of\s+(\d+)\s+bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const pageCount = (label) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = vmStatText.match(new RegExp(`^"?${escaped}"?:\\s+(\\d+)\\.?`, 'mi'));
    return m ? Number(m[1]) : null;
  };

  const freePages = pageCount('Pages free');
  const activePages = pageCount('Pages active');
  const inactivePages = pageCount('Pages inactive');
  const speculativePages = pageCount('Pages speculative');
  const wiredPages = pageCount('Pages wired down');
  const purgeablePages = pageCount('Pages purgeable');
  const fileBackedPages = pageCount('File-backed pages');
  const anonymousPages = pageCount('Anonymous pages');
  const compressedPages = pageCount('Pages occupied by compressor');

  if (freePages === null || wiredPages === null) return null;

  const freeBytes = freePages * pageSize;
  const activeBytes = activePages !== null ? activePages * pageSize : null;
  const inactiveBytes = inactivePages !== null ? inactivePages * pageSize : null;
  const speculativeBytes = speculativePages !== null ? speculativePages * pageSize : null;
  const wiredBytes = wiredPages * pageSize;
  const purgeableBytes = purgeablePages !== null ? purgeablePages * pageSize : null;
  const fileBackedBytes = fileBackedPages !== null ? fileBackedPages * pageSize : null;
  const compressedBytes = compressedPages !== null ? compressedPages * pageSize : 0;

  // Apple Activity Monitor formulas:
  //   App Memory = (Anonymous pages - Pages purgeable) * pageSize
  //   Memory Used = App Memory + Wired + Compressed
  //   Cached Files = (File-backed pages + Pages purgeable) * pageSize
  const appMemoryBytes =
    anonymousPages !== null && purgeablePages !== null
      ? Math.max(0, anonymousPages - purgeablePages) * pageSize
      : activeBytes;

  const usedBytesEstimate =
    appMemoryBytes !== null ? appMemoryBytes + wiredBytes + compressedBytes : null;

  const cachedFilesBytes =
    fileBackedBytes !== null && purgeableBytes !== null
      ? fileBackedBytes + purgeableBytes
      : null;

  const reclaimablePagesBytesEstimate =
    inactiveBytes !== null
      ? inactiveBytes + (speculativeBytes || 0)
      : null;

  const estimatedAvailableBytes =
    usedBytesEstimate !== null && typeof totalBytes === 'number'
      ? Math.max(0, totalBytes - usedBytesEstimate)
      : reclaimablePagesBytesEstimate !== null
        ? freeBytes + reclaimablePagesBytesEstimate
        : null;

  let systemFreePercentage = null;
  if (typeof memoryPressureText === 'string') {
    const pctMatch = memoryPressureText.match(/System-wide memory free percentage:\s*(\d+)%/i);
    if (pctMatch) systemFreePercentage = Number(pctMatch[1]);
  }

  let pressureLevel = 'unavailable';
  const rawLevel =
    pressureLevelRaw !== null && pressureLevelRaw !== undefined
      ? Number(String(pressureLevelRaw).trim())
      : NaN;
  if (rawLevel === 1) pressureLevel = 'normal';
  else if (rawLevel === 2) pressureLevel = 'warn';
  else if (rawLevel === 4) pressureLevel = 'critical';

  let swap = null;
  if (typeof swapUsageText === 'string') {
    const mTotal = swapUsageText.match(/total\s*=\s*([\d.]+)([MGT])/i);
    const mUsed = swapUsageText.match(/used\s*=\s*([\d.]+)([MGT])/i);
    const mFree = swapUsageText.match(/free\s*=\s*([\d.]+)([MGT])/i);
    const toMib = (m) => {
      if (!m) return null;
      const v = Number(m[1]);
      const u = m[2].toUpperCase();
      if (u === 'G') return round2(v * 1024);
      if (u === 'T') return round2(v * 1024 * 1024);
      return round2(v);
    };
    if (mTotal || mUsed) {
      swap = {
        total_mib: toMib(mTotal),
        used_mib: toMib(mUsed),
        free_mib: toMib(mFree),
      };
    }
  }

  const totalGib = bytesToGib(totalBytes);
  const usedGib = bytesToGib(usedBytesEstimate);
  const availGib = bytesToGib(estimatedAvailableBytes);
  const cachedGib = bytesToGib(cachedFilesBytes);
  const freeGib = bytesToGib(freeBytes);

  const summaryParts = [
    `${totalGib} GiB total`,
    usedGib !== null ? `~${usedGib} GiB used (Activity Monitor estimate: app+wired+compressed)` : null,
    availGib !== null ? `~${availGib} GiB estimated available/reclaimable` : null,
    cachedGib !== null ? `~${cachedGib} GiB cached/purgeable files` : null,
    `${freeGib} GiB strictly free pages (unused)`,
    pressureLevel !== 'unavailable'
      ? `macOS memory pressure: ${pressureLevel}${systemFreePercentage !== null ? ` (${systemFreePercentage}% system-wide free)` : ''}`
      : systemFreePercentage !== null
        ? `system-wide free: ${systemFreePercentage}%`
        : null,
    swap && swap.total_mib !== null ? `swap: ${swap.used_mib}/${swap.total_mib} MiB used` : null,
  ].filter(Boolean);

  return {
    source: 'macos_vm_stat_and_memory_pressure',
    page_size_bytes: pageSize,
    total_bytes: totalBytes,
    total_gib: totalGib,
    free_bytes: freeBytes,
    free_gib: freeGib,
    app_memory_bytes_estimate: appMemoryBytes,
    app_memory_gib_estimate: bytesToGib(appMemoryBytes),
    wired_bytes: wiredBytes,
    wired_gib: bytesToGib(wiredBytes),
    compressed_bytes: compressedBytes,
    compressed_gib: bytesToGib(compressedBytes),
    used_bytes_estimate: usedBytesEstimate,
    used_gib_estimate: usedGib,
    cached_files_bytes: cachedFilesBytes,
    cached_files_gib: cachedGib,
    reclaimable_pages_bytes_estimate: reclaimablePagesBytesEstimate,
    reclaimable_pages_gib_estimate: bytesToGib(reclaimablePagesBytesEstimate),
    estimated_available_bytes: estimatedAvailableBytes,
    estimated_available_gib: availGib,
    estimate_note:
      'On macOS, strictly free pages are kept tiny by design because macOS uses RAM for file cache and reclaimable pages. Used (app+wired+compressed) and estimated available (total - used) are Activity-Monitor-aligned estimates; memory pressure is kernel-reported.',
    memory_pressure: {
      level: pressureLevel,
      system_free_percentage: systemFreePercentage,
    },
    swap,
    summary: summaryParts.join('; '),
  };
}

let cachedMemoryModules = null;

export function collectMemoryModulesInfo() {
  if (cachedMemoryModules) return cachedMemoryModules;
  if (process.platform === 'darwin') {
    const raw = safeExec('/usr/sbin/system_profiler', ['SPMemoryDataType', '-json'], 2500);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        const arr = Array.isArray(parsed?.SPMemoryDataType) ? parsed.SPMemoryDataType : [];
        const modules = [];
        for (const item of arr) {
          if (Array.isArray(item?._items)) {
            for (const slot of item._items) {
              modules.push({
                slot: slot._name || null,
                size: slot.dimm_size || null,
                type: slot.dimm_type || null,
                speed: slot.dimm_speed || null,
                manufacturer: slot.dimm_manufacturer || null,
                status: slot.dimm_status || null,
              });
            }
          } else if (item && typeof item === 'object') {
            modules.push({
              architecture: 'unified_memory',
              size: item.SPMemoryDataType || null,
              type: item.dimm_type || null,
              manufacturer: item.dimm_manufacturer || null,
            });
          }
        }
        if (modules.length > 0) {
          cachedMemoryModules = modules;
          return modules;
        }
      } catch {
        // ignore parse errors
      }
    }
  }
  return [];
}

function collectLiveLoadInfo(cpuCores = 1) {
  const [l1, l5, l15] = os.loadavg();
  const topProcs = [];
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const psOut = safeExec(
      '/bin/ps',
      process.platform === 'darwin'
        ? ['-eo', 'pid,pcpu,pmem,comm', '-r']
        : ['-eo', 'pid,pcpu,pmem,comm', '--sort=-pcpu'],
      1500,
    );
    if (psOut) {
      for (const line of psOut.split(/\r?\n/).slice(1, 7)) {
        const m = line.trim().match(/^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/);
        if (m) {
          topProcs.push({
            pid: Number(m[1]),
            cpu_pct: Number(m[2]),
            mem_pct: Number(m[3]),
            command: path.basename(m[4].trim()),
          });
        }
      }
    }
  }
  return {
    load_1m: round2(l1),
    load_5m: round2(l5),
    load_15m: round2(l15),
    cpu_cores: cpuCores || 1,
    ...(topProcs.length > 0 ? { top_cpu_processes: topProcs } : {}),
  };
}

export function collectHostMemoryInfo() {
  const totalBytes = os.totalmem();
  const nodeFreeBytes = os.freemem();

  if (process.platform === 'darwin') {
    const vmStatText = safeExec('/usr/bin/vm_stat', []);
    const memoryPressureText = safeExec('/usr/bin/memory_pressure', ['-Q']);
    const pressureLevelRaw = safeExec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']);
    const swapUsageText = safeExec('/usr/sbin/sysctl', ['-n', 'vm.swapusage']);
    const parsed = parseMacOsMemoryStats({
      totalBytes,
      vmStatText,
      memoryPressureText,
      pressureLevelRaw,
      swapUsageText,
    });
    if (parsed) return parsed;
  }

  if (process.platform === 'win32') {
    const usedEst = Math.max(0, totalBytes - nodeFreeBytes);
    return {
      source: 'windows_global_memory_status',
      total_bytes: totalBytes,
      total_gib: bytesToGib(totalBytes),
      free_bytes: nodeFreeBytes,
      free_gib: bytesToGib(nodeFreeBytes),
      used_bytes_estimate: usedEst,
      used_gib_estimate: bytesToGib(usedEst),
      estimated_available_bytes: nodeFreeBytes,
      estimated_available_gib: bytesToGib(nodeFreeBytes),
      estimate_note:
        'Windows GlobalMemoryStatusEx reports currently available physical memory (ullAvailPhys, including zeroed, free, and standby pages).',
      memory_pressure: { level: 'unavailable', system_free_percentage: null },
      swap: null,
      summary: `${bytesToGib(totalBytes)} GiB total; ~${bytesToGib(usedEst)} GiB used; ~${bytesToGib(nodeFreeBytes)} GiB available physical memory (Windows GlobalMemoryStatusEx)`,
    };
  }

  if (process.platform === 'linux') {
    let availBytes = nodeFreeBytes;
    try {
      const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s*(\d+)\s*kB/mi);
      if (m) availBytes = Math.min(totalBytes, Number(m[1]) * 1024);
    } catch {}
    const usedEst = Math.max(0, totalBytes - availBytes);
    return {
      source: 'linux_proc_meminfo', total_bytes: totalBytes, total_gib: bytesToGib(totalBytes),
      free_bytes: nodeFreeBytes, free_gib: bytesToGib(nodeFreeBytes),
      used_bytes_estimate: usedEst, used_gib_estimate: bytesToGib(usedEst),
      estimated_available_bytes: availBytes, estimated_available_gib: bytesToGib(availBytes),
      estimate_note: 'Linux /proc/meminfo MemAvailable reports reclaimable-aware available RAM without swapping.',
      memory_pressure: { level: 'unavailable', system_free_percentage: null }, swap: null,
      summary: `${bytesToGib(totalBytes)} GiB total; ~${bytesToGib(usedEst)} GiB used; ~${bytesToGib(availBytes)} GiB available (Linux /proc/meminfo)`,
    };
  }

  return {
    source: 'os_fallback',
    total_bytes: totalBytes,
    total_gib: bytesToGib(totalBytes),
    free_bytes: nodeFreeBytes,
    free_gib: bytesToGib(nodeFreeBytes),
    used_bytes_estimate: Math.max(0, totalBytes - nodeFreeBytes),
    used_gib_estimate: bytesToGib(Math.max(0, totalBytes - nodeFreeBytes)),
    estimated_available_bytes: null,
    estimated_available_gib: null,
    estimate_note: 'Detailed reclaimable/pressure telemetry unavailable on this platform.',
    memory_pressure: { level: 'unavailable', system_free_percentage: null },
    swap: null,
    summary: `${bytesToGib(totalBytes)} GiB total; ${bytesToGib(nodeFreeBytes)} GiB free (OS fallback; reclaimable memory unavailable)`,
  };
}

export function parseWindowsOsInfo({ osVersion = '', osRelease = '' } = {}) {
  const cleanVer = String(osVersion || '').trim();
  const cleanRel = String(osRelease || '').trim();
  const prod = cleanVer || 'Windows';
  const buildMatch = cleanRel.match(/^\d+\.\d+\.(\d+)/);
  const build = buildMatch ? buildMatch[1] : null;
  return {
    platform: 'win32',
    darwin_kernel_release: null,
    windows_nt_release: cleanRel || null,
    product_name: prod,
    product_version: cleanRel || null,
    build_version: build,
    label: cleanRel
      ? `${prod} · NT ${cleanRel}${build ? ` (build ${build})` : ''}`
      : prod,
  };
}

export function collectOsProductInfo() {
  const base = {
    platform: process.platform,
    darwin_kernel_release: process.platform === 'darwin' ? os.release() : null,
    product_name: null,
    product_version: null,
    build_version: null,
    label: `${process.platform} (${os.release()})`,
  };
  if (process.platform === 'darwin') {
    const prod = safeExec('/usr/bin/sw_vers', ['-productName'])?.trim() || 'macOS';
    const ver = safeExec('/usr/bin/sw_vers', ['-productVersion'])?.trim() || null;
    const bld = safeExec('/usr/bin/sw_vers', ['-buildVersion'])?.trim() || null;
    return {
      ...base,
      product_name: prod,
      product_version: ver,
      build_version: bld,
      label: ver
        ? `${prod} ${ver}${bld ? ` (${bld})` : ''} · Darwin kernel ${os.release()}`
        : `${prod} · Darwin kernel ${os.release()}`,
    };
  }
  if (process.platform === 'win32') {
    return parseWindowsOsInfo({
      osVersion: typeof os.version === 'function' ? os.version() : 'Windows',
      osRelease: os.release(),
    });
  }
  return base;
}

/**
 * Pure parser for macOS `df -kP` + optional `diskutil list -plist` (converted to JSON).
 * Returns generic structured mounted-volume metadata ONLY (zero arbitrary file content access),
 * separating internal boot/APFS data mounts from external `/Volumes/*` mounts and explicitly
 * disclosing APFS shared capacity and non-exhaustiveness of mounted vs attached/unmounted disks.
 */
export function parseMacOsStorageVolumes({ dfText = '', diskutilData = null, diskutilListText = '' } = {}) {
  if (!dfText || typeof dfText !== 'string') {
    return {
      ok: false,
      mounted_volumes: [],
      unmounted_volumes: [],
      unmounted_count: 0,
      external_mounted_count: 0,
      internal_mounted_count: 0,
      non_exhaustive_note: 'Mounted volume inventory unavailable.',
    };
  }

  // Detect `(disk image)` backing disks from human `diskutil list` headers when available
  const diskImageWholeIds = new Set();
  if (typeof diskutilListText === 'string' && diskutilListText) {
    for (const m of diskutilListText.matchAll(/^\/dev\/(disk\d+)\s*\([^)\r\n]*disk\s*image[^)\r\n]*\):/gim)) {
      diskImageWholeIds.add(m[1]);
    }
  }

  // Index diskutil metadata by device identifier (e.g. disk3s5 -> { osInternal, volumeName, container })
  const devMeta = new Map();
  const candidateUnmounted = [];
  const SYSTEM_INTERNAL_VOL_RE = /^(?:iSCPreboot|Preboot|Recovery|Update|VM|xART|Hardware|EFI|Apple_APFS_ISC|Apple_APFS_Recovery)$/i;
  const allDisks = Array.isArray(diskutilData?.AllDisksAndPartitions) ? diskutilData.AllDisksAndPartitions : [];
  for (const disk of allDisks) {
    const parentId = String(disk?.DeviceIdentifier || '');
    const parentOsInternal = disk?.OSInternal === true;
    const isApfsContainer = String(disk?.Content || '').includes('APFS_Container');
    const storesFromDiskImage = Array.isArray(disk?.APFSPhysicalStores) && disk.APFSPhysicalStores.some((s) => {
      const storeWhole = String(s?.DeviceIdentifier || '').match(/^(disk\d+)/)?.[1] || '';
      return storeWhole && diskImageWholeIds.has(storeWhole);
    });
    const isDiskImage =
      /disk\s*image/i.test(String(disk?.Content || '')) ||
      diskImageWholeIds.has(parentId) ||
      storesFromDiskImage;
    if (parentId) {
      devMeta.set(parentId, { osInternal: parentOsInternal, isApfsContainer, isDiskImage, containerId: isApfsContainer ? parentId : null });
    }
    for (const part of disk?.Partitions || []) {
      const pid = String(part?.DeviceIdentifier || '');
      if (pid) {
        const partInternal = part?.OSInternal === true || parentOsInternal;
        devMeta.set(pid, {
          osInternal: partInternal,
          volumeName: part?.VolumeName || null,
          content: part?.Content || null,
          isDiskImage,
          containerId: null,
        });
        if (part?.VolumeName && !part?.MountPoint && !isDiskImage && !partInternal && !SYSTEM_INTERNAL_VOL_RE.test(String(part.VolumeName))) {
          candidateUnmounted.push({
            name: String(part.VolumeName),
            device: `/dev/${pid}`,
            device_id: pid,
            location: 'external_unmounted',
            total_gib: Number(part?.Size) > 0 ? bytesToGib(Number(part.Size)) : null,
            content: part?.Content || null,
          });
        }
      }
    }
    for (const vol of disk?.APFSVolumes || []) {
      const vid = String(vol?.DeviceIdentifier || '');
      if (vid) {
        const volInternal = vol?.OSInternal === true || parentOsInternal;
        devMeta.set(vid, {
          osInternal: volInternal,
          volumeName: vol?.VolumeName || null,
          content: 'APFS',
          isDiskImage,
          containerId: parentId || null,
        });
        const hasMountedSnap = Array.isArray(vol?.MountedSnapshots) && vol.MountedSnapshots.length > 0;
        if (vol?.VolumeName && !vol?.MountPoint && !hasMountedSnap && !isDiskImage && !volInternal && !SYSTEM_INTERNAL_VOL_RE.test(String(vol.VolumeName))) {
          candidateUnmounted.push({
            name: String(vol.VolumeName),
            device: `/dev/${vid}`,
            device_id: vid,
            location: 'external_unmounted',
            total_gib: Number(vol?.Size) > 0 ? bytesToGib(Number(vol.Size)) : null,
            content: 'APFS',
          });
        }
      }
    }
  }

  const lines = dfText.split(/\r?\n/).slice(1);
  const rawEntries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // POSIX `df -kP`: Filesystem 1024-blocks Used Available Capacity Mounted on
    const m = trimmed.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%)\s+(.+)$/);
    if (!m) continue;
    const device = m[1];
    const totalKb = Number(m[2]);
    const usedKb = Number(m[3]);
    const availKb = Number(m[4]);
    const capacityPct = Number(m[5].replace('%', ''));
    const mountPoint = m[6].trim();

    // Filter pseudo/kernel/simulator system mounts while keeping internal boot/data and ALL /Volumes/* mounts
    if (
      device === 'devfs' ||
      device.startsWith('map ') ||
      mountPoint === '/dev' ||
      mountPoint.startsWith('/System/Volumes/VM') ||
      mountPoint.startsWith('/System/Volumes/Preboot') ||
      mountPoint.startsWith('/System/Volumes/Update') ||
      mountPoint.startsWith('/System/Volumes/xarts') ||
      mountPoint.startsWith('/System/Volumes/iSCPreboot') ||
      mountPoint.startsWith('/System/Volumes/Hardware') ||
      mountPoint.startsWith('/System/Volumes/Data/home') ||
      mountPoint.startsWith('/Library/Developer/CoreSimulator/') ||
      mountPoint.startsWith('/private/var/')
    ) {
      continue;
    }

    const devShort = device.replace(/^\/dev\//, '');
    // Base container/disk prefix (e.g. disk3s1s1 -> disk3)
    const containerPrefix = devShort.match(/^(disk\d+)/)?.[1] || null;
    const meta = devMeta.get(devShort) || devMeta.get(devShort.replace(/s\d+$/, '')) || (containerPrefix ? devMeta.get(containerPrefix) : null) || null;

    let location = 'unknown';
    if (mountPoint === '/' || mountPoint === '/System/Volumes/Data') {
      location = 'internal';
    } else if (meta?.isDiskImage) {
      location = 'virtual';
    } else if (mountPoint.startsWith('/Volumes/')) {
      location = meta?.osInternal === true ? 'internal' : 'external';
    } else if (meta?.osInternal === true) {
      location = 'internal';
    }

    const volName =
      meta?.volumeName ||
      (mountPoint === '/' ? 'Macintosh HD (System)' : mountPoint === '/System/Volumes/Data' ? 'Macintosh HD (Data)' : mountPoint.split('/').filter(Boolean).pop() || mountPoint);

    rawEntries.push({
      name: volName,
      mount_point: mountPoint,
      device,
      device_id: devShort,
      container_id: meta?.containerId || containerPrefix,
      location,
      total_gib: bytesToGib(totalKb * 1024),
      used_gib: bytesToGib(usedKb * 1024),
      available_gib: bytesToGib(availKb * 1024),
      capacity_pct: Number.isFinite(capacityPct) ? capacityPct : null,
      apfs_container_shared: false,
    });
  }

  // Merge macOS root `/` + `/System/Volumes/Data` cleanly if both present on the same APFS container:
  // keep `/System/Volumes/Data` as the authoritative user-space used/total/available view (or mark shared container).
  const hasRoot = rawEntries.some((e) => e.mount_point === '/');
  const hasData = rawEntries.some((e) => e.mount_point === '/System/Volumes/Data');
  const filtered = hasRoot && hasData ? rawEntries.filter((e) => e.mount_point !== '/') : rawEntries;

  // Detect shared APFS containers across remaining volumes
  const containerCounts = new Map();
  for (const e of filtered) {
    if (e.container_id) {
      containerCounts.set(e.container_id, (containerCounts.get(e.container_id) || 0) + 1);
    }
  }
  const mountedVolumes = filtered.map((e) => {
    const isMacData = e.mount_point === '/System/Volumes/Data';
    const shared = isMacData || (e.container_id && (containerCounts.get(e.container_id) || 0) > 1);
    return {
      name: isMacData ? 'Macintosh HD (Internal)' : e.name,
      mount_point: e.mount_point,
      device: e.device,
      location: e.location,
      total_gib: e.total_gib,
      used_gib: e.used_gib,
      available_gib: e.available_gib,
      capacity_pct: e.capacity_pct,
      apfs_container_shared: Boolean(shared),
    };
  });

  const mountedDevIds = new Set(rawEntries.map((e) => e.device_id));
  const unmountedVolumes = candidateUnmounted
    .filter((u) => !mountedDevIds.has(u.device_id))
    .map(({ device_id: _id, ...rest }) => rest);

  const externalCount = mountedVolumes.filter((v) => v.location === 'external').length;
  const internalCount = mountedVolumes.filter((v) => v.location === 'internal').length;

  return {
    ok: true,
    mounted_volumes: mountedVolumes,
    unmounted_volumes: unmountedVolumes,
    unmounted_count: unmountedVolumes.length,
    internal_mounted_count: internalCount,
    external_mounted_count: externalCount,
    non_exhaustive_note:
      'Enumerates mounted filesystems via df/diskutil plus attached unmounted named partitions/APFS volumes from diskutil (mounted .dmg images are labeled location="virtual"). APFS volumes inside a shared container share free capacity.',
  };
}

export function parseWindowsStorageVolumes({ psJsonText = '' } = {}) {
  if (!psJsonText || typeof psJsonText !== 'string' || !psJsonText.trim()) {
    return {
      ok: false,
      mounted_volumes: [],
      internal_mounted_count: 0,
      external_mounted_count: 0,
      non_exhaustive_note: 'Windows logical disk inventory unavailable.',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(psJsonText.trim());
  } catch {
    return {
      ok: false,
      mounted_volumes: [],
      internal_mounted_count: 0,
      external_mounted_count: 0,
      non_exhaustive_note: 'Failed to parse Windows logical disk JSON.',
    };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const mountedVolumes = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const devId = String(item.DeviceID || '').trim();
    const totalBytes = Number(item.Size);
    const freeBytes = Number(item.FreeSpace);
    const driveType = Number(item.DriveType);
    // DriveType 3 = Local Fixed Disk, 2 = Removable Disk
    if (!devId || !Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) continue;
    if (driveType !== 2 && driveType !== 3) continue;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const volName = String(item.VolumeName || '').trim();
    const location = driveType === 2 ? 'external' : 'internal';
    mountedVolumes.push({
      name: volName ? `${volName} (${devId})` : `Local Disk (${devId})`,
      mount_point: `${devId}\\`,
      device: devId,
      location,
      total_gib: bytesToGib(totalBytes),
      used_gib: bytesToGib(usedBytes),
      available_gib: bytesToGib(freeBytes),
      capacity_pct: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))),
      apfs_container_shared: false,
    });
  }
  const externalCount = mountedVolumes.filter((v) => v.location === 'external').length;
  const internalCount = mountedVolumes.filter((v) => v.location === 'internal').length;
  return {
    ok: mountedVolumes.length > 0,
    mounted_volumes: mountedVolumes,
    internal_mounted_count: internalCount,
    external_mounted_count: externalCount,
    non_exhaustive_note:
      'Enumerates mounted Windows fixed/removable logical drives via Win32_LogicalDisk. Unmounted partitions or network shares are excluded.',
  };
}

export function collectMountedStorageInfo() {
  if (process.platform === 'darwin') {
    const dfText = safeExec('/bin/df', ['-kP'], 2500);
    const diskutilListText = safeExec('/usr/sbin/diskutil', ['list'], 2500) || '';
    let diskutilData = null;
    try {
      const plistRaw = safeExec('/usr/sbin/diskutil', ['list', '-plist'], 2500);
      if (plistRaw) {
        const jsonText = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
          input: plistRaw,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 2500,
        });
        diskutilData = JSON.parse(jsonText);
      }
    } catch {
      diskutilData = null;
    }
    if (dfText) {
      return parseMacOsStorageVolumes({ dfText, diskutilData, diskutilListText });
    }
  }
  if (process.platform === 'win32') {
    const psRaw = safeExec(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3 -and $_.Size -gt 0 } | Select-Object DeviceID,DriveType,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress',
      ],
      3000,
    );
    if (psRaw) {
      const parsed = parseWindowsStorageVolumes({ psJsonText: psRaw });
      if (parsed.ok) return parsed;
    }
    if (typeof fs.statfsSync === 'function') {
      try {
        const sysDrive = (process.env.SystemDrive || 'C:').replace(/\\+$/, '');
        const rootMount = `${sysDrive}\\`;
        const st = fs.statfsSync(rootMount);
        const totalBytes = Number(st.bsize) * Number(st.blocks);
        const availBytes = Number(st.bsize) * Number(st.bavail);
        const usedBytes = Math.max(0, totalBytes - availBytes);
        if (Number.isFinite(totalBytes) && totalBytes > 0) {
          return {
            ok: true,
            mounted_volumes: [
              {
                name: `System Drive (${sysDrive})`,
                mount_point: rootMount,
                device: sysDrive,
                location: 'internal',
                total_gib: bytesToGib(totalBytes),
                used_gib: bytesToGib(usedBytes),
                available_gib: bytesToGib(availBytes),
                capacity_pct: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))),
                apfs_container_shared: false,
              },
            ],
            internal_mounted_count: 1,
            external_mounted_count: 0,
            unmounted_volumes: [],
            unmounted_count: 0,
            non_exhaustive_note: 'System drive capacity reported via Node statfsSync fallback.',
          };
        }
      } catch {
        // fall through
      }
    }
  }
  return {
    ok: false,
    mounted_volumes: [],
    unmounted_volumes: [],
    unmounted_count: 0,
    internal_mounted_count: 0,
    external_mounted_count: 0,
    non_exhaustive_note: 'Mounted volume inventory unavailable on this platform.',
  };
}

const IMPERIAL_REGIONS = new Set(['US', 'LR', 'MM']);
const FAHRENHEIT_REGIONS = new Set(['US', 'BS', 'KY', 'LR', 'PW', 'FM', 'MH']);
export const SUPPORTED_UI_LANGUAGES = Object.freeze(['en', 'es', 'zh', 'pt', 'de', 'fr', 'ja', 'ko']);
const SUPPORTED_UI_LANG_SET = new Set(SUPPORTED_UI_LANGUAGES);
let cachedOsLocalePrefs = null;

export function normalizeSuggestedUiLanguage(rawLang) {
  const cleaned = String(rawLang || '')
    .trim()
    .replace(/^["'()\s,]+|["'()\s,]+$/g, '')
    .toLowerCase();
  if (!cleaned || cleaned === 'c' || cleaned === 'posix') return 'en';
  const primary = cleaned.split(/[-_.@]/)[0];
  return SUPPORTED_UI_LANG_SET.has(primary) ? primary : 'en';
}

export function parseAppleLanguagesOutput(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return '';
  // macOS `defaults read -g AppleLanguages` outputs plist array syntax: (\n "es-ES",\n "en-US"\n)
  const body = s.startsWith('(') && s.endsWith(')') ? s.slice(1, -1) : s;
  for (const part of body.split(/[\r\n,]+/)) {
    const token = part.trim().replace(/^["']+|["']+$/g, '').trim();
    if (token) return token;
  }
  return '';
}

function readMacDefault(key) {
  try {
    return execFileSync('/usr/bin/defaults', ['read', '-g', key], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

export function detectOsLocalePreferences({
  forceRefresh = false,
  appleLanguagesRawOverride = undefined,
  envPreferredLangOverride = undefined,
} = {}) {
  const hasTestOverride =
    appleLanguagesRawOverride !== undefined ||
    envPreferredLangOverride !== undefined ||
    Boolean(process.env.GOBLIN_OS_PREFERRED_LANG);
  if (cachedOsLocalePrefs && !forceRefresh && !hasTestOverride) return cachedOsLocalePrefs;
  const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let rawLocale = '', clockFormat = null, measurementSystem = null, temperatureUnit = null, source = 'intl_fallback';
  let preferredLanguageRaw = '';
  if (process.platform === 'darwin') {
    const appleLangsRaw =
      appleLanguagesRawOverride !== undefined ? String(appleLanguagesRawOverride || '') : readMacDefault('AppleLanguages');
    const primaryAppleLang = parseAppleLanguagesOutput(appleLangsRaw);
    if (primaryAppleLang) preferredLanguageRaw = primaryAppleLang.replace(/_/g, '-');
    const macLoc = readMacDefault('AppleLocale');
    if (macLoc) { rawLocale = macLoc.split('@')[0].replace(/_/g, '-'); source = 'macos_defaults'; }
    const f24 = readMacDefault('AppleICUForce24HourTime').toLowerCase();
    if (f24 === '1' || f24 === 'true') clockFormat = '24h'; else if (f24 === '0' || f24 === 'false') clockFormat = '12h';
    const met = readMacDefault('AppleMetricUnits').toLowerCase(), meas = readMacDefault('AppleMeasurementUnits').toLowerCase();
    if (met === '1' || met === 'true' || meas === 'centimeters') measurementSystem = 'metric';
    else if (met === '0' || met === 'false' || meas === 'inches') measurementSystem = 'imperial';
    const temp = readMacDefault('AppleTemperatureUnit').toLowerCase();
    if (temp === 'celsius' || temp === 'fahrenheit') temperatureUnit = temp;
  } else {
    const envLoc = String(process.env.LC_ALL || process.env.LC_TIME || process.env.LANG || '').trim();
    if (envLoc && envLoc !== 'C' && envLoc !== 'POSIX') { rawLocale = envLoc.split('.')[0].split('@')[0].replace(/_/g, '-'); source = 'posix_env'; }
    const envLang = String(process.env.LANGUAGE || process.env.LC_ALL || process.env.LANG || '').split(':')[0].trim();
    if (envLang && envLang !== 'C' && envLang !== 'POSIX') {
      preferredLanguageRaw = envLang.split('.')[0].split('@')[0].replace(/_/g, '-');
    }
  }
  if (appleLanguagesRawOverride !== undefined && process.platform !== 'darwin') {
    const parsedOverride = parseAppleLanguagesOutput(appleLanguagesRawOverride);
    if (parsedOverride) preferredLanguageRaw = parsedOverride.replace(/_/g, '-');
  }
  const explicitOverride =
    envPreferredLangOverride !== undefined
      ? String(envPreferredLangOverride || '').trim()
      : String(process.env.GOBLIN_OS_PREFERRED_LANG || '').trim();
  if (explicitOverride) {
    preferredLanguageRaw = explicitOverride.replace(/_/g, '-');
  }
  const locale = rawLocale || Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
  if (!preferredLanguageRaw) preferredLanguageRaw = locale;
  const suggestedUiLanguage = normalizeSuggestedUiLanguage(preferredLanguageRaw);
  const region = (locale.match(/[-_]([A-Za-z]{2})(?:$|[-_@])/) || [])[1]?.toUpperCase() || 'US';
  if (!clockFormat) {
    try { clockFormat = new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hour12 === false ? '24h' : '12h'; }
    catch { clockFormat = region === 'US' ? '12h' : '24h'; }
  }
  if (!measurementSystem) {
    const mRegion = (String(process.env.LC_MEASUREMENT || '').match(/[-_]([A-Za-z]{2})(?:$|[._@-])/) || [])[1]?.toUpperCase() || region;
    measurementSystem = IMPERIAL_REGIONS.has(mRegion) ? 'imperial' : 'metric';
  }
  if (!temperatureUnit) temperatureUnit = FAHRENHEIT_REGIONS.has(region) ? 'fahrenheit' : 'celsius';
  const result = Object.freeze({
    locale,
    region,
    timezone: tzName,
    clock_format: clockFormat,
    temperature_unit: temperatureUnit,
    measurement_system: measurementSystem,
    preferred_language_raw: preferredLanguageRaw,
    suggested_ui_language: suggestedUiLanguage,
    source,
  });
  if (!hasTestOverride) {
    cachedOsLocalePrefs = result;
  }
  return result;
}

export function formatLocalIsoWithOffset(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const tzMin = -date.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function buildSelfAwarenessSnapshot({ config, selfContext = null }) {
  const provenance = computeBuildProvenance(config.repoRoot);
  const ctx = selfContext && typeof selfContext === 'object' ? selfContext : {};
  const settings = ctx.settings || {};
  const chat = ctx.chat || null;
  const modelInfo = ctx.modelInfo || null;
  const labFlags = ctx.labFlags || { continuity: false, selfAwareness: true, evidenceLedger: false };
  const activeSchemas = Array.isArray(ctx.activeSchemas) ? ctx.activeSchemas : [];
  const continuitySummary = ctx.continuitySummary || null;

  return {
    authoritative_source: 'live_runtime_introspection',
    app: {
      name: 'VOOL GOBLIN',
      version: provenance.version,
      architecture: 'single_model_deterministic_runtime',
      hidden_secondary_inference: false,
      background_polling_agents: false,
    },
    provenance: {
      version: provenance.version,
      git_sha: provenance.git_commit ?? provenance.git_sha ?? null,
      git_commit: provenance.git_commit ?? null,
      git_branch: provenance.git_branch ?? null,
      dirty: provenance.git_dirty ?? provenance.dirty ?? null,
      git_dirty: provenance.git_dirty ?? null,
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    active_chat: chat
      ? {
          chat_id: chat.id,
          provider: chat.provider || settings.default_provider || 'ollama',
          selected_model: chat.selected_model || null,
          model_capabilities: modelInfo
            ? (() => {
                const effCtx = resolveEffectiveContext({
                  modelInfo,
                  userCtxOverride: settings.context_cap_override,
                });
                return {
                  supports_tools: modelInfo.supports_tools !== false,
                  supports_thinking: Boolean(modelInfo.supports_thinking),
                  supports_vision: Boolean(modelInfo.supports_vision),
                  context_length: modelInfo.context_length || null,
                  native_context_tokens: effCtx.native_context_length,
                  effective_context_tokens: effCtx.effective_context,
                  context_cap_source: effCtx.source,
                };
              })()
            : null,
          tools_enabled: Boolean(chat.tools_enabled),
          web_enabled: Boolean(chat.web_enabled && settings.web_access_enabled !== false),
          workspace_root: chat.workspace_root || null,
          workspace_grant_active: Boolean(ctx.workspaceGrant),
        }
      : null,
    permissions: {
      workspace_confinement: true,
      workspace_writes_default_policy: 'approval_required_by_default_unless_active_chat_workspace_grant',
      explicit_approval_overrides_workspace_grant: true,
      file_delete_requires_approval: true,
      file_restore_requires_approval: 'covered_by_workspace_grant_when_non_overwriting',
      shell_run_requires_approval: true,
      scratchpad_sandbox_auto_allowed: true,
      mcp_stdio_confinement: process.platform === 'darwin' ? 'macos_seatbelt' : 'process_env_stripped',
      remote_git_push_disabled: true,
      silent_cloud_fallback_disabled: true,
    },
    locale_preferences: detectOsLocalePreferences(),
    post_quantum: detectPostQuantumCapabilities(),
    presentation_and_authoring_guide: {
      human_summary_guidance:
        'When answering a user about what VOOL can do, speak in clear everyday terms (coding & running tests in isolated folders, live web & JS page research, explicit personal memory, connecting to any external REST/RPC API such as Helius, Alchemy, Kalshi, or Amadeus via 1-click network: true skills + OS Keychain required_secrets, and accessing local OS apps when enabled skills like personal-assistant are active) — do NOT dump raw internal function names like fs_mkdir or null config fields unless the user asks for technical internals.',
      skill_authoring_contract: {
        tool: 'ext_skill_save',
        kind: '"skill" | "mcp_stdio"',
        files: '{ "scripts/helper.mjs": "<utf8 source>" } map (or [{ path, content }] array)',
        network: 'Set network: true if bundled scripts make outbound HTTP calls inside Seatbelt',
        write_entrypoints: 'Array of relative script paths that mutate state (e.g. ["scripts/save.mjs"])',
        pin_entrypoints: 'Optional high-risk script paths requiring 4-6 digit Action PIN on every run',
        persistent_storage: '$VOOL_SKILL_DATA_DIR persists cross-chat skill data across updates',
        required_secrets: 'Declare ["MY_API_KEY"] to store keys in OS Keychain and inject at runtime',
      },
    },
    storage: {
      local_sqlite_persistence: true,
      persists: [
        'chat_transcripts',
        'tool_call_receipts',
        'approval_and_lifecycle_events',
        'settings',
        'personal_memory',
        'recovery_vault_deletions',
      ],
      encryption_at_rest: false,
      remote_telemetry: false,
    },
    policies: (() => {
      const configuredCloud = settings.cloud_memory_policy || 'exclude_all';
      const exp = settings.cloud_memory_consent_expires_at || null;
      const expMs = exp ? Date.parse(exp) : NaN;
      const expired = Boolean(configuredCloud === 'ordinary_only' && exp && Number.isFinite(expMs) && expMs <= Date.now());
      return {
        memory_policy: settings.memory_policy || 'explicit_only',
        followup_policy: settings.followup_policy || 'ask_first',
        cloud_memory_policy: expired ? 'exclude_all' : configuredCloud,
        cloud_memory_consent_expires_at: exp,
        cloud_memory_consent_expired: expired,
        think_mode: settings.think_mode || 'auto',
        show_thinking: settings.show_thinking !== false,
        web_access_enabled: settings.web_access_enabled !== false,
      };
    })(),
    appearance: {
      theme: settings.theme || 'system',
      accent: settings.appearance_accent || 'amber',
      density: settings.appearance_density || 'comfortable',
      font_scale: Number(settings.appearance_font_scale || 100),
      safety_chrome_modifiable: false,
    },
    capabilities: {
      lab_flags: labFlags,
      tools_offered_count: activeSchemas.length,
      tool_names: activeSchemas.map((s) => s?.function?.name).filter(Boolean),
      o1_continuity: continuitySummary,
      secret_store_commands: buildOsSecretStoreCatalog({ platform: process.platform }),
      ...(ctx.extensionsSummary || Array.isArray(ctx.registeredExtensions) ? {
        extensions: {
          ...(ctx.extensionsSummary || {}),
          enabled_skills: (Array.isArray(ctx.registeredExtensions) ? ctx.registeredExtensions : [])
            .filter((e) => e && e.kind === 'skill' && e.enabled && e.discovery_status === 'discovered')
            .map((e) => ({
              id: e.id, name: e.display_name || e.id, version: e.version || '1.0.0', description: e.description || '',
              network: Boolean(e.capabilities?.network), runnable_entrypoints: e.capabilities?.runnable_entrypoints || [],
              write_entrypoints: e.capabilities?.write_entrypoints || [], pin_entrypoints: e.capabilities?.pin_entrypoints || [],
              required_secrets: e.capabilities?.required_secrets || [],
            })),
        },
      } : {}),
    },
    known_limitations: [
      'Single-model architecture: reasoning and coding quality depend on the selected local or cloud model.',
      'No autonomous background daemon, ambient OS surveillance, or unsolicited cross-app tracking.',
      'Chat transcripts, tool call receipts, approval/lifecycle events, personal memory, and deleted-file vault records are persisted locally in unencrypted SQLite/vault files; forgetting removes active memory entries but does not erase separate chat transcripts or prior exports.',
      'Local Ollama chats with web access disabled stay on-device; enabling web search/fetch contacts public websites, and explicitly selecting a cloud provider sends that chat to the configured cloud endpoint (cloud_memory_policy defaults to exclude_all).',
      'Workspace file writes require per-action approval by default unless the user grants an active per-chat Allow workspace grant (explicit approval still overrides standing grants). Offline Seatbelt-sandboxed commands in VOOL\'s per-chat scratchpad auto-run with sensitive host files and loopback control port blocked; user folders, network commands, and host_unconfined commands remain approval-gated.',
      'Appearance settings are strictly cosmetic (accent, density, font scale) and never alter approval dialogs, permission controls, or cloud-egress indicators.',
      'User-configured local stdio MCP extensions run inside macOS Seatbelt confinement (or stripped non-secret env on non-macOS hosts) with explicit opt-in configuration, zero auto-enablement, digest pinning, and default per-call Approve/Deny cards.',
    ],
  };
}

export async function collectSystemInfo({
  scope = 'basic',
  config,
  ollama,
  workspaceRoot = null,
  chatWorkspaceRoot = null,
  openRouter = null,
  selfContext = null,
}) {
  const effectiveWorkspaceRoot = chatWorkspaceRoot ?? workspaceRoot ?? null;
  const s = String(scope || 'basic').toLowerCase();
  const isBasic = s === 'basic';
  const want = (k) => s === 'all' || s === k || (isBasic && (k === 'time' || k === 'hardware'));
  const out = { ok: true, scope: s };

  if (s === 'self') {
    out.self = buildSelfAwarenessSnapshot({ config, selfContext });
    return out;
  }

  if (s === 'storage') {
    out.storage = collectMountedStorageInfo();
    return out;
  }

  if (want('time')) {
    const now = new Date();
    const uptimeS = Math.floor(os.uptime());
    const days = Math.floor(uptimeS / 86400);
    const hours = Math.floor((uptimeS % 86400) / 3600);
    const mins = Math.floor((uptimeS % 3600) / 60);
    const secs = uptimeS % 60;
    const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unavailable';
    const tzShort =
      new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
        .formatToParts(now)
        .find((p) => p.type === 'timeZoneName')?.value || 'unavailable';
    out.time = {
      local_iso: formatLocalIsoWithOffset(now),
      utc_iso: now.toISOString(),
      timezone: tzName,
      timezone_short: tzShort,
      locale_preferences: detectOsLocalePreferences(),
      uptime_seconds: uptimeS,
      uptime_human: `${days}d ${hours}h ${mins}m ${secs}s`,
      boot_time_utc: new Date(Date.now() - uptimeS * 1000).toISOString(),
    };
    out.locale_preferences = out.time.locale_preferences;
    if (s === 'time') {
      out.scope_note =
        'Only time was returned. Call system_info with scope="basic" or scope="hardware" for verified RAM, memory pressure, and disk.';
    }
  }

  if (want('hardware')) {
    const cpus = os.cpus() || [];
    const memory = collectHostMemoryInfo();
    const memoryModules = collectMemoryModulesInfo();
    const liveLoad = collectLiveLoadInfo(cpus.length || 1);
    const osProduct = collectOsProductInfo();
    const storage = collectMountedStorageInfo();
    let disk = { available: false, note: 'unavailable' };
    try {
      const targetForFs = fs.existsSync(config.profileDir) ? config.profileDir : config.repoRoot;
      const st = fs.statfsSync(targetForFs);
      const totalDisk = Number(st.blocks) * Number(st.bsize);
      const freeDisk = Number(st.bfree) * Number(st.bsize);
      const availDisk = Number(st.bavail) * Number(st.bsize);
      disk = isBasic
        ? {
            total_gib: bytesToGib(totalDisk),
            available_gib: bytesToGib(availDisk),
          }
        : {
            mount_probe_path: targetForFs,
            total_bytes: totalDisk,
            total_gib: bytesToGib(totalDisk),
            free_bytes: freeDisk,
            available_bytes: availDisk,
            available_gib: bytesToGib(availDisk),
          };
    } catch {
      disk = { available: false, note: 'unavailable' };
    }
    out.hardware = isBasic
      ? {
          platform: process.platform,
          os_product: osProduct.label,
          macos_version: osProduct.product_version,
          macos_build: osProduct.build_version,
          darwin_kernel_release: osProduct.darwin_kernel_release,
          os_release: os.release(),
          arch: process.arch,
          cpu_model: cpus[0]?.model || 'unavailable',
          cpu_cores: cpus.length || null,
          live_load: liveLoad,
          ...(memoryModules.length > 0 ? { memory_modules: memoryModules } : {}),
          total_ram_gib: memory.total_gib,
          used_ram_gib_estimate: memory.used_gib_estimate,
          estimated_available_ram_gib: memory.estimated_available_gib,
          cached_files_gib: memory.cached_files_gib ?? null,
          free_ram_gib: memory.free_gib,
          memory_pressure: memory.memory_pressure,
          swap: memory.swap,
          memory_summary: memory.summary,
          estimate_note: memory.estimate_note,
          disk,
          storage: storage.ok
            ? {
                mounted_volumes: storage.mounted_volumes.map((v) => ({
                  name: v.name,
                  location: v.location,
                  total_gib: v.total_gib,
                  available_gib: v.available_gib,
                  ...(v.apfs_container_shared ? { apfs_container_shared: true } : {}),
                })),
                unmounted_volumes: storage.unmounted_volumes || [],
                unmounted_count: storage.unmounted_count || 0,
                external_mounted_count: storage.external_mounted_count,
                non_exhaustive_note: storage.non_exhaustive_note,
              }
            : storage,
        }
      : {
          platform: process.platform,
          os_product: osProduct.label,
          macos_version: osProduct.product_version,
          macos_build: osProduct.build_version,
          darwin_kernel_release: osProduct.darwin_kernel_release,
          os_release: os.release(),
          arch: process.arch,
          cpu_model: cpus[0]?.model || 'unavailable',
          cpu_cores: cpus.length || null,
          live_load: liveLoad,
          ...(memoryModules.length > 0 ? { memory_modules: memoryModules } : {}),
          total_ram_bytes: memory.total_bytes,
          total_ram_gib: memory.total_gib,
          free_ram_bytes: memory.free_bytes,
          free_ram_gib: memory.free_gib,
          used_ram_gib_estimate: memory.used_gib_estimate,
          estimated_available_ram_gib: memory.estimated_available_gib,
          memory_pressure: memory.memory_pressure,
          memory,
          disk,
          storage,
        };
    if (isBasic && effectiveWorkspaceRoot) {
      out.chat_workspace_root = effectiveWorkspaceRoot;
    }
    if (isBasic && ollama) {
      try {
        const running = await ollama.listRunning(1500);
        out.loaded_models = running.map((r) => ({
          name: r.name,
          vram_gib: r.size_vram ? bytesToGib(r.size_vram) : null,
        }));
      } catch {
        out.loaded_models = 'unavailable';
      }
    }
    if (s === 'hardware') {
      out.scope_note =
        'Only hardware was returned (no clock/date included). Call system_info with scope="basic" or scope="time" for verified current local date, time, and timezone.';
    }
  }

  if (want('models')) {
    try {
      const [version, models, running] = await Promise.all([
        ollama.getVersion(2500),
        ollama.listModels({ refresh: false }),
        ollama.listRunning(2500).catch(() => []),
      ]);
      const detailedModels = s === 'models';
      const userCtxOverride = selfContext?.settings?.context_cap_override ?? null;
      const activeModelCtx = selfContext?.modelInfo
        ? resolveEffectiveContext({
            modelInfo: selfContext.modelInfo,
            userCtxOverride,
          })
        : null;
      out.models = {
        ollama_reachable: true,
        ollama_url: config.ollamaUrl,
        ollama_version: version || 'unavailable',
        count: models.length,
        ...(activeModelCtx
          ? {
              active_model_context: {
                model: selfContext?.chat?.selected_model || selfContext?.modelInfo?.name || null,
                effective_context_tokens: activeModelCtx.effective_context,
                native_context_tokens: activeModelCtx.native_context_length,
                context_cap_source: activeModelCtx.source,
                capacity_verified: activeModelCtx.capacity_verified,
              },
            }
          : {}),
        installed: models.map((m) => {
          const mCtx = resolveEffectiveContext({ modelInfo: m, userCtxOverride });
          return detailedModels
            ? {
                name: m.name,
                digest: m.digest,
                size_bytes: m.size_bytes,
                size_gib: m.size_bytes ? bytesToGib(m.size_bytes) : null,
                parameter_size: m.details?.parameter_size || null,
                quantization: m.details?.quantization_level || null,
                runner: m.details?.runner || null,
                context_length: m.context_length,
                native_context_tokens: mCtx.native_context_length,
                effective_context_tokens: mCtx.effective_context,
                context_cap_source: mCtx.source,
                context_length_verified: m.context_length_verified,
                capabilities: m.capabilities,
              }
            : {
                name: m.name,
                size_gib: m.size_bytes ? bytesToGib(m.size_bytes) : null,
                params: m.details?.parameter_size || null,
                ctx: m.context_length,
                native_context_tokens: mCtx.native_context_length,
                effective_context_tokens: mCtx.effective_context,
              };
        }),
        running: running.map((r) => ({ name: r.name, size_vram_gib: r.size_vram ? bytesToGib(r.size_vram) : null })),
        cloud_provider: openRouter
          ? {
              provider: 'openrouter',
              configured: openRouter.isConfigured(),
              base_url: openRouter.baseUrl,
            }
          : null,
      };
    } catch (err) {
      out.models = {
        ollama_reachable: false,
        ollama_url: config.ollamaUrl,
        ollama_version: 'unavailable',
        error: err?.message || 'Ollama unavailable',
        installed: 'unavailable',
        running: 'unavailable',
      };
    }
  }

  if (want('runtime')) {
    const skillsDir = config.profileDir ? path.join(config.profileDir, 'skills') : null;
    const regExts = Array.isArray(selfContext?.registeredExtensions) ? selfContext.registeredExtensions : [];
    const localPort = Number(selfContext?.serverPort || config.port || 0) || null;
    out.runtime = {
      build: computeBuildProvenance(config.repoRoot),
      paths: {
        repo_root: config.repoRoot,
        profile_dir: config.profileDir,
        skills_dir: skillsDir,
        db_path: config.dbPath,
        vault_dir: config.vaultDir,
        attachments_dir: config.attachmentsDir,
        workspace_base: config.workspaceBase,
        chat_workspace_root: effectiveWorkspaceRoot,
      },
      skills_hub: {
        skills_dir: skillsDir,
        preferred_tool:
          'Call ext_skill_save({ id, display_name, version, description, instructions, files, domain, replaces, enable: true, disable_conflicting: true }) to create or update a skill AND its bundled helper scripts directly in profile/skills/<id>/ with 1 approval card — do NOT use shell curl/cp/grep.',
        ui_location: 'Click the Skills & Plugins icon (puzzle) on the left rail -> Create a New Skill or Open Folder.',
        local_api_base: localPort ? `http://127.0.0.1:${localPort}` : null,
        create_and_enable_endpoint: localPort
          ? `POST http://127.0.0.1:${localPort}/api/extensions/skills-create (JSON: { id, display_name, version, description, instructions, files, overwrite: true, enable: true, disable_conflicting: true })`
          : 'POST /api/extensions/skills-create',
        registered_skills: regExts
          .filter((e) => e.kind === 'skill')
          .map((e) => ({
            id: e.id,
            display_name: e.display_name || e.id,
            version: e.version || '1.0.0',
            enabled: Boolean(e.enabled),
            discovery_status: e.discovery_status || 'undiscovered',
            description: e.description || '',
            skill_dir: e.capabilities?.canonical_dir || null,
            bundled_files: Array.isArray(e.capabilities?.bundled_files)
              ? e.capabilities.bundled_files.map((f) => f.relative_path)
              : [],
            overlapping_skills: Array.isArray(e.overlapping_skills)
              ? e.overlapping_skills.map((c) => ({ id: c.id, is_older: c.is_older, reason: c.reason }))
              : [],
          })),
      },
    };
  }

  if (out.time) out.time.uptime_seconds = Math.floor(os.uptime());
  return out;
}
