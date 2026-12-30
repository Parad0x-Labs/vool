/**
 * VOOL Goblin — 3-OS Mounted Storage Volume Inventory (`macOS df/diskutil`, `Windows Win32_LogicalDisk`, `statfsSync`)
 *
 * Extracted from `src/system_info.mjs` under the `< 100,000` LOC Anti-Monolith Architecture (`<= 400` LOC).
 * Returns structured mounted-volume metadata ONLY (zero arbitrary file content access).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

function round2(n) {
  return Math.round(n * 100) / 100;
}

function bytesToGib(b) {
  if (typeof b !== 'number' || !Number.isFinite(b)) return null;
  return round2(b / 1024 ** 3);
}

function safeExec(bin, args, timeout = 2000) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, windowsHide: true });
  } catch {
    return null;
  }
}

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

  const diskImageWholeIds = new Set();
  if (typeof diskutilListText === 'string' && diskutilListText) {
    for (const m of diskutilListText.matchAll(/^\/dev\/(disk\d+)\s*\([^)\r\n]*disk\s*image[^)\r\n]*\):/gim)) {
      diskImageWholeIds.add(m[1]);
    }
  }

  const devMeta = new Map();
  const candidateUnmounted = [];
  const SYSTEM_INTERNAL_VOL_RE = /^(?:iSCPreboot|Preboot|Recovery|Update|VM|xART|Hardware|EFI|Apple_APFS_ISC|Apple_APFS_Recovery)$/i;
  const allDisks = Array.isArray(diskutilData?.AllDisksAndPartitions) ? diskutilData.AllDisksAndPartitions : [];
  for (const disk of allDisks) {
    const parentId = String(disk?.DeviceIdentifier || '');
    const parentOsInternal = disk?.OSInternal === true;
    const isApfsContainer = String(disk?.Content || '').includes('APFS_Container');
    const storesFromDiskImage =
      Array.isArray(disk?.APFSPhysicalStores) &&
      disk.APFSPhysicalStores.some((s) => {
        const storeWhole = String(s?.DeviceIdentifier || '').match(/^(disk\d+)/)?.[1] || '';
        return storeWhole && diskImageWholeIds.has(storeWhole);
      });
    const isDiskImage = /disk\s*image/i.test(String(disk?.Content || '')) || diskImageWholeIds.has(parentId) || storesFromDiskImage;
    if (parentId) {
      devMeta.set(parentId, { osInternal: parentOsInternal, isApfsContainer, isDiskImage, containerId: isApfsContainer ? parentId : null });
    }
    for (const part of disk?.Partitions || []) {
      const pid = String(part?.DeviceIdentifier || '');
      if (pid) {
        const partInternal = part?.OSInternal === true || parentOsInternal;
        devMeta.set(pid, { osInternal: partInternal, volumeName: part?.VolumeName || null, content: part?.Content || null, isDiskImage, containerId: null });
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
        devMeta.set(vid, { osInternal: volInternal, volumeName: vol?.VolumeName || null, content: 'APFS', isDiskImage, containerId: parentId || null });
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
    const m = trimmed.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%)\s+(.+)$/);
    if (!m) continue;
    const device = m[1], totalKb = Number(m[2]), usedKb = Number(m[3]), availKb = Number(m[4]);
    const capacityPct = Number(m[5].replace('%', '')), mountPoint = m[6].trim();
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
    const containerPrefix = devShort.match(/^(disk\d+)/)?.[1] || null;
    const meta = devMeta.get(devShort) || devMeta.get(devShort.replace(/s\d+$/, '')) || (containerPrefix ? devMeta.get(containerPrefix) : null) || null;
    let location = 'unknown';
    if (mountPoint === '/' || mountPoint === '/System/Volumes/Data') location = 'internal';
    else if (meta?.isDiskImage) location = 'virtual';
    else if (mountPoint.startsWith('/Volumes/')) location = meta?.osInternal === true ? 'internal' : 'external';
    else if (meta?.osInternal === true) location = 'internal';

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

  const hasRoot = rawEntries.some((e) => e.mount_point === '/');
  const hasData = rawEntries.some((e) => e.mount_point === '/System/Volumes/Data');
  const filtered = hasRoot && hasData ? rawEntries.filter((e) => e.mount_point !== '/') : rawEntries;
  const containerCounts = new Map();
  for (const e of filtered) {
    if (e.container_id) containerCounts.set(e.container_id, (containerCounts.get(e.container_id) || 0) + 1);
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
  const unmountedVolumes = candidateUnmounted.filter((u) => !mountedDevIds.has(u.device_id)).map(({ device_id: _id, ...rest }) => rest);

  return {
    ok: true,
    mounted_volumes: mountedVolumes,
    unmounted_volumes: unmountedVolumes,
    unmounted_count: unmountedVolumes.length,
    internal_mounted_count: mountedVolumes.filter((v) => v.location === 'internal').length,
    external_mounted_count: mountedVolumes.filter((v) => v.location === 'external').length,
    non_exhaustive_note:
      'Enumerates mounted filesystems via df/diskutil plus attached unmounted named partitions/APFS volumes from diskutil (mounted .dmg images are labeled location="virtual"). APFS volumes inside a shared container share free capacity.',
  };
}

export function parseWindowsStorageVolumes({ psJsonText = '' } = {}) {
  if (!psJsonText || typeof psJsonText !== 'string' || !psJsonText.trim()) {
    return { ok: false, mounted_volumes: [], internal_mounted_count: 0, external_mounted_count: 0, non_exhaustive_note: 'Windows logical disk inventory unavailable.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(psJsonText.trim());
  } catch {
    return { ok: false, mounted_volumes: [], internal_mounted_count: 0, external_mounted_count: 0, non_exhaustive_note: 'Failed to parse Windows logical disk JSON.' };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const mountedVolumes = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const devId = String(item.DeviceID || '').trim();
    const totalBytes = Number(item.Size), freeBytes = Number(item.FreeSpace), driveType = Number(item.DriveType);
    if (!devId || !Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) continue;
    if (driveType !== 2 && driveType !== 3) continue;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const volName = String(item.VolumeName || '').trim();
    mountedVolumes.push({
      name: volName ? `${volName} (${devId})` : `Local Disk (${devId})`,
      mount_point: `${devId}\\`,
      device: devId,
      location: driveType === 2 ? 'external' : 'internal',
      total_gib: bytesToGib(totalBytes),
      used_gib: bytesToGib(usedBytes),
      available_gib: bytesToGib(freeBytes),
      capacity_pct: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))),
      apfs_container_shared: false,
    });
  }
  return {
    ok: mountedVolumes.length > 0,
    mounted_volumes: mountedVolumes,
    internal_mounted_count: mountedVolumes.filter((v) => v.location === 'internal').length,
    external_mounted_count: mountedVolumes.filter((v) => v.location === 'external').length,
    non_exhaustive_note: 'Enumerates mounted Windows fixed/removable logical drives via Win32_LogicalDisk. Unmounted partitions or network shares are excluded.',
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
        const jsonText = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plistRaw, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 2500 });
        diskutilData = JSON.parse(jsonText);
      }
    } catch { diskutilData = null; }
    if (dfText) return parseMacOsStorageVolumes({ dfText, diskutilData, diskutilListText });
  }
  if (process.platform === 'win32') {
    const psRaw = safeExec(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3 -and $_.Size -gt 0 } | Select-Object DeviceID,DriveType,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress'],
      3000,
    );
    if (psRaw) {
      const parsed = parseWindowsStorageVolumes({ psJsonText: psRaw });
      if (parsed.ok) return parsed;
    }
    if (typeof fs.statfsSync === 'function') {
      try {
        const sysDrive = (process.env.SystemDrive || 'C:').replace(/\\+$/, ''), rootMount = `${sysDrive}\\`;
        const st = fs.statfsSync(rootMount);
        const totalBytes = Number(st.bsize) * Number(st.blocks), availBytes = Number(st.bsize) * Number(st.bavail), usedBytes = Math.max(0, totalBytes - availBytes);
        if (Number.isFinite(totalBytes) && totalBytes > 0) {
          return {
            ok: true,
            mounted_volumes: [{ name: `System Drive (${sysDrive})`, mount_point: rootMount, device: sysDrive, location: 'internal', total_gib: bytesToGib(totalBytes), used_gib: bytesToGib(usedBytes), available_gib: bytesToGib(availBytes), capacity_pct: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))), apfs_container_shared: false }],
            internal_mounted_count: 1, external_mounted_count: 0, unmounted_volumes: [], unmounted_count: 0, non_exhaustive_note: 'System drive capacity reported via Node statfsSync fallback.',
          };
        }
      } catch {}
    }
  }
  return { ok: false, mounted_volumes: [], unmounted_volumes: [], unmounted_count: 0, internal_mounted_count: 0, external_mounted_count: 0, non_exhaustive_note: 'Mounted volume inventory unavailable on this platform.' };
}
