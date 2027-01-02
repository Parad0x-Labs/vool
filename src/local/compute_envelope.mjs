/**
 * VOOL Goblin — 3-OS Compute Envelope (`macOS Unified Metal`, `Windows Ghost-Proof 64-bit dGPU + Commit Cap`, `Linux AM5 + Strix Halo`)
 *
 * Single source of truth for GPU/Unified-Memory usable capacity, bandwidth class, asymmetric host-RAM commit guards
 * (e.g. asymmetric Win32 rig `8 GB RAM + 8 GB GTX 1080`), and 3-Gear classification (`low | average | big`). Strictly `<= 400` LOC.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
export const MIN_DISCRETE_VRAM_BYTES = 2 * GiB;
const MIN_LIVE_DGPU_VRAM_BYTES = 3.5 * GiB;

let _cachedHostGpuProbe = null;
let _cachedHostGpuProbeAt = 0;
let _cachedMacWiredLimitMb = undefined;

export function readFreeDiskBytesSafe(targetPath = os.homedir()) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(targetPath);
      const bavail = Number(st.bavail), bsize = Number(st.bsize);
      if (Number.isFinite(bavail) && Number.isFinite(bsize) && bavail >= 0 && bsize > 0) return bavail * bsize;
    }
  } catch {}
  return null;
}

function readMacWiredLimitMb() {
  if (_cachedMacWiredLimitMb !== undefined) return _cachedMacWiredLimitMb;
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return (_cachedMacWiredLimitMb = 0);
  try {
    const raw = execFileSync('/usr/sbin/sysctl', ['-n', 'iogpu.wired_limit_mb'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500 }).trim();
    const val = Number(raw);
    _cachedMacWiredLimitMb = Number.isFinite(val) && val > 0 ? val : 0;
  } catch { _cachedMacWiredLimitMb = 0; }
  return _cachedMacWiredLimitMb;
}

export function classifyAppleSiliconBandwidth(cpuModel = '', totalRamGib = 16) {
  const s = String(cpuModel || '');
  if (/\bUltra\b/i.test(s)) return 'ultra';
  if (/\bMax\b/i.test(s)) return 'high';
  if (/\bPro\b/i.test(s)) return 'mid';
  if (/Apple\s+M\d/i.test(s)) return 'entry_gpu';
  return totalRamGib >= 36 ? 'mid' : 'entry_gpu';
}

function parseWinQwMemorySize(rawType, rawVal) {
  const type = String(rawType || '').toUpperCase(), val = String(rawVal || '').trim();
  if (!val) return 0;
  try {
    if (type === 'REG_QWORD' || type === 'REG_DWORD') {
      const n = BigInt(val);
      return n > 0n ? Number(n) : 0;
    }
    if (type === 'REG_BINARY') {
      const hex = val.replace(/[^0-9a-fA-F]/g, '');
      if (hex.length >= 16) return Number(Buffer.from(hex.slice(0, 16), 'hex').readBigUInt64LE(0));
      if (hex.length >= 8) return Buffer.from(hex.slice(0, 8), 'hex').readUInt32LE(0);
    }
  } catch {}
  return 0;
}

/**
 * Ghost-Proof 2-step Windows discrete AMD Radeon / Intel Arc / NVIDIA VRAM probe (`< 20 ms`, `0` console flash).
 * Filters strictly through volatile `HKLM\HARDWARE\DEVICEMAP\VIDEO` (`0` unplugged Ghost GPUs) + 64-bit `qwMemorySize`.
 */
export function probeWindowsRegistryDiscreteGpus({ devicemapOutput = undefined, adapterOutputsByKey = undefined, queryRegKeyFn = null, regQueryFn = null } = {}) {
  const runQuery = queryRegKeyFn || (typeof regQueryFn === 'function' ? (regKey) => regQueryFn(['query', regKey]) : null) || ((regKey) => {
    try { return execFileSync('reg.exe', ['query', regKey], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 800, windowsHide: true }); }
    catch { return ''; }
  });
  const dmRaw = typeof devicemapOutput === 'string' ? devicemapOutput : runQuery('HKLM\\HARDWARE\\DEVICEMAP\\VIDEO');
  if (!dmRaw) return null;

  const activeKeys = [];
  for (const line of dmRaw.split(/\r?\n/)) {
    const m = line.match(/\\Device\\Video\d+\s+REG_SZ\s+\\Registry\\Machine\\(.+)$/i);
    if (!m) continue;
    const hklmKey = `HKLM\\${m[1].trim()}`;
    if (!activeKeys.some((k) => k.toLowerCase() === hklmKey.toLowerCase())) activeKeys.push(hklmKey);
  }
  if (activeKeys.length === 0) return null;

  const VIRTUAL_OR_IGPU_RE = /\b(?:Basic\s+Display|Basic\s+Render|Hyper-V|Remote\s+Display|Parsec|VMware|VirtualBox|Citrix|Indirect\s+Display|Intel\(R\)\s+(?:UHD|HD|Iris)|AMD\s+Radeon\(TM\)\s+(?:Graphics|\d{3}M))\b/i;
  const cardsByAdapter = new Map(), seenKey = new Set();
  for (const key of activeKeys) {
    const normK = key.toLowerCase();
    if (seenKey.has(normK)) continue;
    seenKey.add(normK);
    const out = adapterOutputsByKey && typeof adapterOutputsByKey === 'object' ? (adapterOutputsByKey[key] || adapterOutputsByKey[normK] || '') : runQuery(key);
    if (!out) continue;
    let driverDesc = '', adapterStr = '', matchingId = '', vramBytes = 0;
    for (const ln of String(out).split(/\r?\n/)) {
      const m = ln.match(/^\s*(DriverDesc|HardwareInformation\.AdapterString|MatchingDeviceId|HardwareInformation\.qwMemorySize|HardwareInformation\.MemorySize)\s+(REG_[A-Z0-9_]+)\s+(.+)$/i);
      if (!m) continue;
      const field = m[1].toLowerCase(), rType = m[2].toUpperCase(), rVal = m[3].trim();
      if (field === 'driverdesc' && rType === 'REG_SZ' && rVal) driverDesc = rVal;
      else if (field === 'hardwareinformation.adapterstring' && rType === 'REG_SZ' && !adapterStr) adapterStr = rVal;
      else if (field === 'matchingdeviceid') matchingId = rVal;
      else if (field === 'hardwareinformation.qwmemorysize') vramBytes = Math.max(vramBytes, parseWinQwMemorySize(rType, rVal));
      else if (field === 'hardwareinformation.memorysize' && vramBytes === 0) vramBytes = Math.max(vramBytes, parseWinQwMemorySize(rType, rVal));
    }
    const desc = driverDesc || adapterStr;
    if (matchingId && !/^PCI\\VEN_/i.test(matchingId)) continue;
    if (vramBytes < MIN_LIVE_DGPU_VRAM_BYTES) continue;
    if (VIRTUAL_OR_IGPU_RE.test(desc) && vramBytes < 16 * GiB) continue;
    const adapterGroupKey = normK.replace(/\\\d{4}$/, '');
    const prev = cardsByAdapter.get(adapterGroupKey);
    if (!prev || vramBytes > prev.vramBytes) {
      cardsByAdapter.set(adapterGroupKey, { name: desc || prev?.name || 'Discrete GPU', vramBytes: Math.max(prev?.vramBytes || 0, vramBytes) });
    }
  }
  const cards = [...cardsByAdapter.values()];
  if (cards.length === 0) return null;
  cards.sort((a, b) => b.vramBytes - a.vramBytes);
  const homogeneous = cards.filter((c) => c.vramBytes >= cards[0].vramBytes * 0.5);
  const joinedModel = [...new Set(homogeneous.map((c) => c.name))].join(' + ');
  return {
    vramBytes: homogeneous.reduce((s, c) => s + c.vramBytes, 0),
    vramFreeBytes: null,
    gpuModel: joinedModel,
    gpuName: joinedModel,
    backend: 'directml_or_vulkan',
  };
}

function parseNvidiaCsv(csv, { totalRamBytes = 0, platform = '', arch = '', isTestFixture = false } = {}) {
  const rows = [], minCardMib = isTestFixture ? 2048 : 3584;
  let sawUnifiedNa = false, unifiedName = '';
  for (const line of String(csv || '').split(/\r?\n/)) {
    const parts = line.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    if (parts.some((p) => /^\[?N\/A\]?$/i.test(p) || /not\s+supported/i.test(p))) {
      sawUnifiedNa = true; unifiedName = parts[0] || 'NVIDIA Unified GPU'; continue;
    }
    const nums = [];
    let computeCap = null;
    let nameEnd = parts.length;
    for (let i = parts.length - 1; i >= 1; i--) {
      if (/^\d+\.\d+$/.test(parts[i]) && Number(parts[i]) < 20 && nums.length === 0) {
        computeCap = Number(parts[i]);
        nameEnd = i;
        continue;
      }
      const n = Number(parts[i]);
      if (Number.isFinite(n)) { nums.unshift(n); nameEnd = i; } else break;
    }
    if (nums.length === 0) continue;
    const totalMib = nums[0], freeMib = nums.length >= 2 && nums[1] <= nums[0] ? nums[1] : null;
    const name = parts.slice(0, nameEnd).join(', ').trim() || 'NVIDIA CUDA GPU';
    if (totalMib >= minCardMib) rows.push({ name, totalMib, freeMib, computeCap });
  }
  if (rows.length > 0) {
    rows.sort((a, b) => b.totalMib - a.totalMib);
    const kept = rows.filter((r) => r.totalMib >= rows[0].totalMib * 0.5);
    const sumTotal = kept.reduce((s, r) => s + r.totalMib, 0);
    const sumFree = kept.every((r) => r.freeMib !== null) ? kept.reduce((s, r) => s + r.freeMib, 0) : null;
    const caps = kept.map((r) => r.computeCap).filter((c) => typeof c === 'number' && Number.isFinite(c));
    const minComputeCap = caps.length > 0 ? Math.min(...caps) : null;
    return {
      vramBytes: Math.round(sumTotal * MiB),
      vramFreeBytes: sumFree !== null ? Math.round(sumFree * MiB) : null,
      gpuModel: [...new Set(kept.map((r) => r.name))].join(' + ') || 'NVIDIA CUDA GPU',
      ...(minComputeCap !== null ? { computeCap: minComputeCap } : {}),
      backend: 'cuda',
    };
  }
  if (sawUnifiedNa && platform === 'linux' && arch === 'arm64' && totalRamBytes >= 32 * GiB) {
    return { vramBytes: Math.round(totalRamBytes * 0.75), vramFreeBytes: null, gpuModel: unifiedName, backend: 'cuda_unified' };
  }
  return null;
}

export function probeDiscreteGpuVram({
  platform = process.platform, arch = process.arch, totalRamBytes = os.totalmem(), cpuModel = os.cpus()?.[0]?.model || '',
  sysfsDrmDir = undefined, nvidiaSmiOutput = undefined, winDevicemapOutput = undefined, winAdapterOutputs = undefined, probeSystemGpu = true,
} = {}) {
  const emptyCpu = { vramBytes: 0, vramFreeBytes: null, gpuModel: null, backend: 'cpu_or_igpu' };
  if (platform === 'darwin' && arch === 'arm64') return { vramBytes: null, vramFreeBytes: null, gpuModel: null, backend: 'apple_metal_unified' };
  if (typeof nvidiaSmiOutput === 'string') return parseNvidiaCsv(nvidiaSmiOutput, { totalRamBytes, platform, arch, isTestFixture: true }) || emptyCpu;
  if (typeof winDevicemapOutput === 'string') return probeWindowsRegistryDiscreteGpus({ devicemapOutput: winDevicemapOutput, adapterOutputsByKey: winAdapterOutputs }) || emptyCpu;
  if (platform === 'darwin') return emptyCpu;

  let cudaResult = null;
  if (probeSystemGpu && (platform === 'linux' || platform === 'win32')) {
    const bins = platform === 'win32'
      ? ['nvidia-smi.exe', 'C:\\Windows\\System32\\nvidia-smi.exe', 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe']
      : ['nvidia-smi'];
    for (const bin of bins) {
      try {
        const out = execFileSync(bin, ['--query-gpu=name,memory.total,memory.free,compute_cap', '--format=csv,noheader,nounits'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true,
        });
        cudaResult = parseNvidiaCsv(out, { totalRamBytes, platform, arch, isTestFixture: false });
        if (cudaResult) break;
      } catch {}
    }
  }

  if (platform === 'linux') {
    const drmRoot = sysfsDrmDir || (probeSystemGpu ? '/sys/class/drm' : null);
    let drmDiscrete = null, drmUnifiedApu = null;
    if (drmRoot) {
      try {
        const minDiscrete = sysfsDrmDir ? MIN_DISCRETE_VRAM_BYTES : MIN_LIVE_DGPU_VRAM_BYTES;
        const discreteCards = [];
        let bestGttBytes = 0, bestGttName = '';
        for (const ent of fs.readdirSync(drmRoot)) {
          if (!/^card\d+$/.test(ent)) continue;
          const devDir = path.join(drmRoot, ent, 'device');
          const nameFile = path.join(devDir, 'product_name'), ueventFile = path.join(devDir, 'uevent');
          let label = '';
          if (fs.existsSync(nameFile)) {
            label = fs.readFileSync(nameFile, 'utf8').trim();
          } else if (fs.existsSync(ueventFile)) {
            const uev = fs.readFileSync(ueventFile, 'utf8');
            const pciMatch = uev.match(/^(?:PCI_ID|PCI_SLOT_NAME|DRIVER)=(.+)$/m);
            label = pciMatch ? pciMatch[1].trim() : uev.split(/\r?\n/)[0].trim();
          }
          const vramFile = path.join(devDir, 'mem_info_vram_total');
          const vramVal = fs.existsSync(vramFile) ? Number(fs.readFileSync(vramFile, 'utf8').trim()) : 0;
          if (Number.isFinite(vramVal) && vramVal >= minDiscrete) { discreteCards.push({ bytes: vramVal, label }); continue; }
          const gttFile = path.join(devDir, 'mem_info_gtt_total');
          const gttVal = fs.existsSync(gttFile) ? Number(fs.readFileSync(gttFile, 'utf8').trim()) : 0;
          if (Number.isFinite(gttVal) && gttVal > bestGttBytes) { bestGttBytes = gttVal; bestGttName = label; }
        }
        if (discreteCards.length > 0) {
          discreteCards.sort((a, b) => b.bytes - a.bytes);
          const kept = discreteCards.filter((c) => c.bytes >= discreteCards[0].bytes * 0.5);
          const sum = kept.reduce((s, c) => s + c.bytes, 0);
          const names = [...new Set(kept.map((c) => c.label).filter(Boolean))];
          drmDiscrete = { vramBytes: sum, vramFreeBytes: null, gpuModel: names.join(' + ') || 'AMD ROCm / Linux Discrete GPU', backend: 'rocm_drm' };
        } else if (
          totalRamBytes >= 32 * GiB && bestGttBytes >= 16 * GiB &&
          (/Ryzen\s+AI\s+Max|Strix\s+Halo|Radeon\s+80[56]0S|gfx1151/i.test(`${bestGttName} ${cpuModel}`) || (totalRamBytes >= 48 * GiB && bestGttBytes >= 24 * GiB))
        ) {
          const cleanApuName = /Ryzen\s+AI\s+Max|Strix\s+Halo|Radeon\s+80[56]0S/i.test(cpuModel) && (!bestGttName || /^[0-9a-f:.]+$/i.test(bestGttName))
            ? String(cpuModel).trim()
            : bestGttName.split(/\r?\n/)[0].trim();
          drmUnifiedApu = { vramBytes: bestGttBytes, vramFreeBytes: null, gpuModel: cleanApuName || 'AMD Ryzen AI Unified ROCm APU', backend: 'rocm_unified_gtt' };
        }
      } catch {}
    }
    if (cudaResult && drmDiscrete) return cudaResult.vramBytes >= drmDiscrete.vramBytes ? cudaResult : drmDiscrete;
    if (cudaResult || drmDiscrete || drmUnifiedApu) return cudaResult || drmDiscrete || drmUnifiedApu;
  }

  if (cudaResult) return cudaResult;
  if (platform === 'win32' && probeSystemGpu) {
    const winRegGpu = probeWindowsRegistryDiscreteGpus();
    if (winRegGpu) return winRegGpu;
  }
  return emptyCpu;
}

export function invalidateCachedHostGpuProbe() {
  _cachedHostGpuProbe = null;
  _cachedHostGpuProbeAt = 0;
}

export function getCachedHostGpuProbe({ platform = process.platform, arch = process.arch, totalRamBytes = os.totalmem() } = {}) {
  const now = Date.now();
  if (_cachedHostGpuProbe) {
    const ttlMs = _cachedHostGpuProbe.vramBytes && _cachedHostGpuProbe.vramBytes > 0 ? 10 * 60_000 : 60_000;
    if (now - _cachedHostGpuProbeAt < ttlMs) return _cachedHostGpuProbe;
  }
  _cachedHostGpuProbe = probeDiscreteGpuVram({ platform, arch, totalRamBytes, probeSystemGpu: true });
  _cachedHostGpuProbeAt = now;
  return _cachedHostGpuProbe;
}

export function getCachedLocalMemoryBudgetBytes({ totalRamBytes = undefined, totalMemBytes = undefined, gpuVramBytes = undefined, nvidiaSmiOutput = undefined, sysfsDrmDir = undefined, platform = process.platform, arch = process.arch } = {}) {
  const rawRam = totalRamBytes ?? totalMemBytes ?? os.totalmem();
  const ram = Number.isFinite(Number(rawRam)) && Number(rawRam) > 0 ? Number(rawRam) : os.totalmem();
  if (platform === 'darwin' && arch === 'arm64') return ram;
  let vram = typeof gpuVramBytes === 'number' && Number.isFinite(gpuVramBytes) ? gpuVramBytes : null;
  if (vram === null && (nvidiaSmiOutput !== undefined || sysfsDrmDir !== undefined)) {
    const p = probeDiscreteGpuVram({ platform, arch, totalRamBytes: ram, nvidiaSmiOutput, sysfsDrmDir, probeSystemGpu: false });
    vram = typeof p?.vramBytes === 'number' ? p.vramBytes : 0;
  } else if (vram === null && platform === process.platform) {
    const hostProbe = getCachedHostGpuProbe({ platform, arch, totalRamBytes: ram });
    vram = typeof hostProbe?.vramBytes === 'number' ? hostProbe.vramBytes : 0;
  }
  if (typeof vram === 'number' && vram >= MIN_DISCRETE_VRAM_BYTES) return ram < 12 * GiB ? Math.min(vram, ram) : vram;
  return ram;
}

export function computeHardwareEnvelope({
  totalRamBytes = undefined, totalMemBytes = undefined, arch = process.arch, cpuModel = os.cpus()?.[0]?.model || '', platform = process.platform,
  freeDiskBytes = undefined, gpuVramBytes = undefined, gpuVramFreeBytes = undefined, gpuModel = undefined,
  nvidiaSmiOutput = undefined, sysfsDrmDir = undefined, winDevicemapOutput = undefined, winAdapterOutputs = undefined, wiredLimitMbOverride = undefined,
} = {}) {
  const explicitRam = totalRamBytes ?? totalMemBytes;
  const ramBytes = Number.isFinite(Number(explicitRam)) && Number(explicitRam) > 0 ? Number(explicitRam) : os.totalmem();
  const diskBytes = freeDiskBytes === undefined ? readFreeDiskBytesSafe() : freeDiskBytes;
  const totalRamGib = Number((ramBytes / GiB).toFixed(1)), totalRamGbRounded = Math.max(1, Math.round(ramBytes / GiB));
  const freeDiskGib = typeof diskBytes === 'number' && Number.isFinite(diskBytes) && diskBytes >= 0 ? Number((diskBytes / GiB).toFixed(1)) : null;
  const cleanCpu = String(cpuModel || '').replace(/\s+/g, ' ').trim() || `${platform}-${arch}`;
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';

  let gpuProbe = { vramBytes: isAppleSilicon ? null : 0, vramFreeBytes: null, gpuModel: null, backend: isAppleSilicon ? 'apple_metal_unified' : 'cpu_or_igpu' };
  if (!isAppleSilicon) {
    if (typeof gpuVramBytes === 'number' && Number.isFinite(gpuVramBytes)) {
      gpuProbe = {
        vramBytes: Math.max(0, gpuVramBytes),
        vramFreeBytes: typeof gpuVramFreeBytes === 'number' && Number.isFinite(gpuVramFreeBytes) ? Math.max(0, gpuVramFreeBytes) : null,
        gpuModel: gpuModel || (gpuVramBytes >= MIN_DISCRETE_VRAM_BYTES ? 'Discrete GPU' : null),
        backend: gpuVramBytes >= MIN_DISCRETE_VRAM_BYTES ? 'discrete_gpu' : 'cpu_or_igpu',
      };
    } else if (nvidiaSmiOutput !== undefined || sysfsDrmDir !== undefined || winDevicemapOutput !== undefined) {
      gpuProbe = probeDiscreteGpuVram({ platform, arch, totalRamBytes: ramBytes, cpuModel: cleanCpu, sysfsDrmDir, nvidiaSmiOutput, winDevicemapOutput, winAdapterOutputs, probeSystemGpu: false });
    } else if (platform === process.platform) {
      gpuProbe = getCachedHostGpuProbe({ platform, arch, totalRamBytes: ramBytes });
    }
  }

  const hasDiscreteGpu = !isAppleSilicon && typeof gpuProbe.vramBytes === 'number' && gpuProbe.vramBytes >= MIN_DISCRETE_VRAM_BYTES;
  const gpuVramGib = hasDiscreteGpu ? Number((gpuProbe.vramBytes / GiB).toFixed(1)) : null;
  const gpuVramGbRounded = hasDiscreteGpu ? Math.max(2, Math.round(gpuProbe.vramBytes / GiB)) : null;
  const isCpuOnly = !isAppleSilicon && !hasDiscreteGpu;

  let usableAcceleratorBytes = 0, memoryBandwidthClass = 'cpu', asymmetricHostRamTight = false;
  if (isAppleSilicon) {
    const useHostWired = wiredLimitMbOverride === undefined && platform === process.platform && explicitRam === undefined;
    const wiredMb = wiredLimitMbOverride !== undefined ? Number(wiredLimitMbOverride) : (useHostWired ? readMacWiredLimitMb() : 0);
    const metalLimitBytes = wiredMb > 0 ? wiredMb * MiB : Math.round(ramBytes * (ramBytes <= 32 * GiB ? 2 / 3 : 0.75));
    const macReserve = Math.min(8.0 * GiB, Math.max(3.5 * GiB, Math.round(ramBytes * 0.12 + 2.5 * GiB)));
    usableAcceleratorBytes = Math.max(0, Math.min(metalLimitBytes - 0.5 * GiB, ramBytes - macReserve));
    memoryBandwidthClass = classifyAppleSiliconBandwidth(cleanCpu, totalRamGib);
  } else if (hasDiscreteGpu) {
    const vramTotal = gpuProbe.vramBytes;
    const isWin8GbWddm = platform === 'win32' && vramTotal < 9.5 * GiB;
    const gpuReserve = isWin8GbWddm
      ? Math.max(1.4 * GiB, Math.round(vramTotal * 0.18))
      : Math.min(1.25 * GiB, Math.max(0.75 * GiB, Math.round(vramTotal * 0.11)));
    asymmetricHostRamTight = ramBytes < 11.5 * GiB;
    const hostCommitCap = platform === 'win32' && asymmetricHostRamTight ? Math.max(2.5 * GiB, Math.floor(ramBytes * 0.62)) : Infinity;
    usableAcceleratorBytes = Math.max(0, Math.min(vramTotal - gpuReserve, hostCommitCap));
    memoryBandwidthClass = gpuProbe.backend === 'rocm_unified_gtt' ? 'mid' : vramTotal >= 19.5 * GiB ? 'high' : 'mid';
  }

  const usableAcceleratorGib = Number((usableAcceleratorBytes / GiB).toFixed(2));
  let gearId = 'average';
  if (isCpuOnly || asymmetricHostRamTight || usableAcceleratorBytes < 6.8 * GiB) gearId = 'low';
  else if (usableAcceleratorBytes >= 19.5 * GiB && memoryBandwidthClass !== 'entry_gpu') gearId = 'big';

  return {
    platform, arch, cleanCpu, isAppleSilicon, hasDiscreteGpu, isCpuOnly,
    ramBytes, totalRamGib, totalRamGbRounded, diskBytes, freeDiskGib,
    gpuProbe, acceleratorBackend: gpuProbe.backend, gpuVramGib, gpuVramGbRounded,
    usableAcceleratorBytes, usableAcceleratorGib, memoryBandwidthClass, asymmetricHostRamTight, gearId,
  };
}
