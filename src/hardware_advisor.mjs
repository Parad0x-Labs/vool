import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION, isLoopbackOpenAiUrl } from './config.mjs';
import {
  DEFAULT_SERVICE_NAME,
  LEGACY_FALLBACK_SERVICE_NAMES,
  buildOsSecretStoreCatalog,
  buildOsSecretStoreCommand,
  detectLinuxSecretToolPath,
} from './secrets.mjs';

export const VALID_OLLAMA_PULL_TAG_RE = /^[a-zA-Z0-9._:/-]+$/;

export function isValidOllamaPullTag(tag) {
  const s = typeof tag === 'string' ? tag.trim() : '';
  if (!s || s.length > 128) return false;
  if (s.startsWith('-') || s.startsWith('/') || s.includes('..')) return false;
  return VALID_OLLAMA_PULL_TAG_RE.test(s);
}

function readFreeDiskBytesSafe(targetPath = os.homedir()) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(targetPath);
      const bavail = Number(st.bavail);
      const bsize = Number(st.bsize);
      if (Number.isFinite(bavail) && Number.isFinite(bsize) && bavail >= 0 && bsize > 0) {
        return bavail * bsize;
      }
    }
  } catch {
    // non-fatal
  }
  return null;
}

const MIN_DISCRETE_VRAM_BYTES = 2 * 1024 ** 3;
let _cachedHostGpuProbe = undefined;

export function getCachedLocalMemoryBudgetBytes({ totalRamBytes = os.totalmem(), gpuVramBytes = undefined, platform = process.platform, arch = process.arch } = {}) {
  const ram = Number.isFinite(Number(totalRamBytes)) && Number(totalRamBytes) > 0 ? Number(totalRamBytes) : os.totalmem();
  if (platform === 'darwin' && arch === 'arm64') return ram;
  let vram = typeof gpuVramBytes === 'number' && Number.isFinite(gpuVramBytes) ? gpuVramBytes : null;
  if (vram === null && platform === process.platform) {
    if (_cachedHostGpuProbe === undefined) _cachedHostGpuProbe = probeDiscreteGpuVram({ platform, arch, probeSystemGpu: true });
    vram = typeof _cachedHostGpuProbe?.vramBytes === 'number' ? _cachedHostGpuProbe.vramBytes : 0;
  }
  if (typeof vram === 'number' && vram >= MIN_DISCRETE_VRAM_BYTES) {
    return ram < 12 * 1024 ** 3 ? Math.min(vram, ram) : vram;
  }
  return ram;
}

export function probeDiscreteGpuVram({
  platform = process.platform,
  arch = process.arch,
  sysfsDrmDir = undefined,
  nvidiaSmiOutput = undefined,
  probeSystemGpu = true,
} = {}) {
  if (platform === 'darwin' && arch === 'arm64') {
    return { vramBytes: null, gpuModel: null, backend: 'apple_metal_unified' };
  }
  const parseNvidiaCsv = (csv) => {
    let totalMib = 0;
    const names = [];
    for (const line of String(csv || '').split(/\r?\n/)) {
      const idx = line.lastIndexOf(',');
      if (idx <= 0) continue;
      const name = line.slice(0, idx).trim();
      const mib = Number(line.slice(idx + 1).trim());
      if (Number.isFinite(mib) && mib >= 2048) {
        totalMib += mib;
        if (name && !names.includes(name)) names.push(name);
      }
    }
    return totalMib > 0
      ? { vramBytes: Math.round(totalMib * 1024 * 1024), gpuModel: names.join(' + ') || 'NVIDIA CUDA GPU', backend: 'cuda' }
      : null;
  };
  if (typeof nvidiaSmiOutput === 'string') {
    return parseNvidiaCsv(nvidiaSmiOutput) || { vramBytes: 0, gpuModel: null, backend: 'cpu_or_igpu' };
  }
  if (platform === 'darwin') return { vramBytes: 0, gpuModel: null, backend: 'cpu_or_igpu' };
  if (platform === 'linux') {
    const drmRoot = sysfsDrmDir || (probeSystemGpu ? '/sys/class/drm' : null);
    if (drmRoot) {
      try {
        let drmBytes = 0;
        const drmNames = [];
        for (const ent of fs.readdirSync(drmRoot)) {
          if (!/^card\d+$/.test(ent)) continue;
          const vramFile = path.join(drmRoot, ent, 'device', 'mem_info_vram_total');
          if (!fs.existsSync(vramFile)) continue;
          const bytes = Number(fs.readFileSync(vramFile, 'utf8').trim());
          if (Number.isFinite(bytes) && bytes >= MIN_DISCRETE_VRAM_BYTES) {
            drmBytes += bytes;
            const nameFile = path.join(drmRoot, ent, 'device', 'product_name');
            const label = fs.existsSync(nameFile) ? fs.readFileSync(nameFile, 'utf8').trim() : '';
            if (label && !drmNames.includes(label)) drmNames.push(label);
          }
        }
        if (drmBytes >= MIN_DISCRETE_VRAM_BYTES) {
          return { vramBytes: drmBytes, gpuModel: drmNames.join(' + ') || 'AMD ROCm / Linux Discrete GPU', backend: 'rocm_drm' };
        }
      } catch {
        // non-fatal
      }
    }
  }
  if (probeSystemGpu && (platform === 'linux' || platform === 'win32')) {
    const bins = platform === 'win32'
      ? ['nvidia-smi.exe', 'C:\\Windows\\System32\\nvidia-smi.exe', 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe']
      : ['nvidia-smi'];
    for (const bin of bins) {
      try {
        const out = execFileSync(bin, ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 450, windowsHide: true });
        const parsed = parseNvidiaCsv(out);
        if (parsed) return parsed;
      } catch {}
    }
  }
  return { vramBytes: 0, gpuModel: null, backend: 'cpu_or_igpu' };
}

/**
 * Deterministic Hardware-to-Model Setup Advisor (< 5 ms cached, 0 LLM calls, 0 external deps).
 */
export function buildHardwareSetupAdvice({
  totalRamBytes = os.totalmem(),
  arch = process.arch,
  cpuModel = os.cpus()?.[0]?.model || '',
  platform = process.platform,
  freeDiskBytes = undefined,
  gpuVramBytes = undefined,
  gpuModel = undefined,
  nvidiaSmiOutput = undefined,
  sysfsDrmDir = undefined,
} = {}) {
  const ramBytes = Number.isFinite(Number(totalRamBytes)) && Number(totalRamBytes) > 0 ? Number(totalRamBytes) : os.totalmem();
  const diskBytes = freeDiskBytes === undefined ? readFreeDiskBytesSafe() : freeDiskBytes;
  const totalRamGib = Number((ramBytes / 1024 ** 3).toFixed(1));
  const totalRamGbRounded = Math.max(1, Math.round(ramBytes / 1024 ** 3));
  const freeDiskGib = typeof diskBytes === 'number' && Number.isFinite(diskBytes) && diskBytes >= 0 ? Number((diskBytes / 1024 ** 3).toFixed(1)) : null;

  const cleanCpu = String(cpuModel || '').replace(/\s+/g, ' ').trim() || `${platform}-${arch}`;
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';
  const platformLabel =
    platform === 'darwin' ? (isAppleSilicon ? 'macOS (Apple Silicon)' : 'macOS (Intel)')
      : platform === 'linux' ? `Linux (${arch})`
      : platform === 'win32' ? `Windows (${arch})` : `${platform} (${arch})`;

  let gpuProbe = { vramBytes: isAppleSilicon ? null : 0, gpuModel: null, backend: isAppleSilicon ? 'apple_metal_unified' : 'cpu_or_igpu' };
  if (!isAppleSilicon) {
    if (typeof gpuVramBytes === 'number' && Number.isFinite(gpuVramBytes)) {
      gpuProbe = { vramBytes: Math.max(0, gpuVramBytes), gpuModel: gpuModel || (gpuVramBytes >= MIN_DISCRETE_VRAM_BYTES ? 'Discrete GPU' : null), backend: gpuVramBytes >= MIN_DISCRETE_VRAM_BYTES ? 'discrete_gpu' : 'cpu_or_igpu' };
    } else if (nvidiaSmiOutput !== undefined || sysfsDrmDir !== undefined) {
      gpuProbe = probeDiscreteGpuVram({ platform, arch, sysfsDrmDir, nvidiaSmiOutput, probeSystemGpu: false });
    } else if (platform === process.platform) {
      if (_cachedHostGpuProbe === undefined) _cachedHostGpuProbe = probeDiscreteGpuVram({ platform, arch, probeSystemGpu: true });
      gpuProbe = _cachedHostGpuProbe;
    }
  }
  const hasDiscreteGpu = !isAppleSilicon && typeof gpuProbe.vramBytes === 'number' && gpuProbe.vramBytes >= MIN_DISCRETE_VRAM_BYTES;
  const gpuVramGib = hasDiscreteGpu ? Number((gpuProbe.vramBytes / 1024 ** 3).toFixed(1)) : null;
  const gpuVramGbRounded = hasDiscreteGpu ? Math.max(2, Math.round(gpuProbe.vramBytes / 1024 ** 3)) : null;
  const isCpuOnly = !isAppleSilicon && !hasDiscreteGpu;

  // Map hardware into capability tier using Unified Memory (Apple Silicon), Discrete CUDA/ROCm VRAM (Linux/Windows), or CPU-only fallback
  let tierId, tierLabel, fastEveryday, deepCoding, swapWarning = null, pullChoices;
  if (isCpuOnly) {
    const tightCpu = totalRamGib < 14;
    tierId = tightCpu ? 'under_12gb' : '12_to_20gb';
    tierLabel = `${totalRamGbRounded} GB System RAM (CPU / Integrated GPU)`;
    fastEveryday = tightCpu
      ? { tag: 'qwen3.5:4b', alternate_tag: 'gemma4:e2b', lmstudio_hint: 'Qwen3.5-4B (GGUF Q4_K_M)', approx_size_gb: 3.1, label: 'Fast Everyday', note: 'Smooth CPU / iGPU chat & tool use (~3.1 GB RAM)' }
      : { tag: 'qwen3.5:9b', alternate_tag: 'qwen3.5:4b', lmstudio_hint: 'Qwen3.5-9B (GGUF Q4_K_M)', approx_size_gb: 6.1, label: 'Fast Everyday', note: 'Balanced CPU / iGPU reasoning & agentic tools (~6.1 GB RAM)' };
    deepCoding = tightCpu
      ? { tag: 'qwen3.5:9b', alternate_tag: null, lmstudio_hint: 'Qwen3.5-9B (GGUF Q4_K_M)', approx_size_gb: 6.1, label: 'Deep / Coding (slower on CPU)', note: 'Heavier on CPU (~6.1 GB) — or connect OpenRouter Cloud' }
      : { tag: 'gemma4:12b', alternate_tag: 'qwen3.5:4b', lmstudio_hint: 'Gemma4-12B (GGUF Q4_K_M)', approx_size_gb: 7.5, label: 'Deep / Coding (slower on CPU)', note: 'Deeper coding & vision (~7.5 GB on CPU)' };
    swapWarning = 'No discrete CUDA/ROCm GPU detected — keep local models <= 6–8 GB on CPU, or connect OpenRouter Cloud for instant speed.';
    pullChoices = [
      { id: 'recommended', badge: '★ Recommended · Smooth CPU / Integrated-GPU Fit', tag: fastEveryday.tag, alternate_tag: fastEveryday.alternate_tag, alternate_size_gb: tightCpu ? 4.3 : 3.1, mlx_hint: fastEveryday.lmstudio_hint, approx_size_gb: fastEveryday.approx_size_gb, primary: true, optional_heavy: false, note: `CPU / integrated-GPU inference (~${fastEveryday.approx_size_gb} GB RAM) — no discrete CUDA/ROCm GPU detected; connect OpenRouter Cloud anytime for instant frontier speed` },
      { id: 'optional_heavy', badge: 'Optional Heavy · Slower Without Discrete GPU', tag: deepCoding.tag, alternate_tag: null, mlx_hint: deepCoding.lmstudio_hint, approx_size_gb: deepCoding.approx_size_gb, primary: false, optional_heavy: true, note: `Optional heavier model (~${deepCoding.approx_size_gb} GB) — runs slower on CPU-only machines; test & use only when needed` },
    ];
  } else {
    const budgetGib = isAppleSilicon ? totalRamGib : gpuVramGib;
    const memDesc = isAppleSilicon ? `${totalRamGbRounded} GB Unified Memory` : `${gpuVramGbRounded} GB ${gpuProbe.backend === 'cuda' ? 'CUDA' : 'GPU'} VRAM (${totalRamGbRounded} GB RAM)`;
    if (budgetGib < (isAppleSilicon ? 12 : 7.5) || (!isAppleSilicon && totalRamGib < 11.5 && budgetGib < 11.5)) {
      tierId = 'under_12gb';
      tierLabel = `< 12 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:4b', alternate_tag: 'gemma4:e2b', lmstudio_hint: 'Qwen3.5-4B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 3.1, label: 'Fast Everyday', note: 'Responsive everyday chat & tool use (~3.1 GB)' };
      deepCoding = { tag: 'qwen3.5:9b', alternate_tag: null, lmstudio_hint: 'Qwen3.5-9B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 6.1, label: 'Deep / Coding (slower)', note: 'Tight VRAM/RAM fit (~6.1 GB) — close heavy apps while running' };
      swapWarning = 'Tight memory tier: stick to <= 4.5 GB quantized weights to avoid swap or PCIe spillover slowdowns.';
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Smooth & Zero-Lag Fit', tag: 'qwen3.5:4b', alternate_tag: 'gemma4:e2b', alternate_size_gb: 4.3, mlx_hint: 'Qwen3.5-4B (MLX 4-bit)', approx_size_gb: 3.1, primary: true, optional_heavy: false, note: '100% GPU-resident (~3.1 GB) — crisp Qwen 3.5 tool-calling & chat with zero swap or machine lag' },
        { id: 'optional_heavy', badge: 'Optional Heavy · May Spill or Lag', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: 'Qwen3.5-9B (MLX 4-bit)', approx_size_gb: 6.1, primary: false, optional_heavy: true, note: 'Optional heavier model (~6.1 GB) — close heavy apps first; could spill/swap and slow multitasking' },
      ];
    } else if (budgetGib < (isAppleSilicon ? 20 : 11.5)) {
      tierId = '12_to_20gb';
      tierLabel = `12–20 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:9b', alternate_tag: null, lmstudio_hint: 'Qwen3.5-9B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 6.1, label: 'Fast Everyday', note: 'Fast everyday reasoning & agentic tools (~6.1 GB)' };
      deepCoding = { tag: 'gemma4:12b', alternate_tag: 'devstral-small-2:24b', lmstudio_hint: 'Gemma4-12B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 7.5, label: 'Deep / Coding', note: 'Gemma 4 12B coding, tools & vision (~7.5 GB)' };
      swapWarning = isAppleSilicon
        ? 'Keep local weights <= 10 GB on 16 GB Unified Memory so OS + KV context stay out of swap.'
        : `Sized to stay 100% inside your ${gpuVramGbRounded} GB GPU VRAM without spilling onto slower system RAM.`;
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: 'Qwen3.5-9B (MLX 4-bit)', approx_size_gb: 6.1, primary: true, optional_heavy: false, note: `100% GPU-resident (~6.1 GB weights) — fast daily reasoning, coding & multi-tool use inside ${memDesc}` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Gemma 4 12B Coding & Vision', tag: 'gemma4:12b', alternate_tag: null, mlx_hint: 'Gemma4-12B (MLX 4-bit)', approx_size_gb: 7.5, primary: false, optional_heavy: true, note: 'Optional heavier 12B model (~7.5 GB) — tighter VRAM margin when heavy apps are open; test & use on demand' },
      ];
    } else if (budgetGib < (isAppleSilicon ? 30 : 19.5)) {
      tierId = '20_to_30gb';
      tierLabel = `20–30 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:9b', alternate_tag: 'gemma4:12b', lmstudio_hint: 'Qwen3.5-9B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 6.1, label: 'Fast Everyday', note: 'Instantaneous everyday chat & multi-tool execution (~6.1 GB)' };
      deepCoding = { tag: 'gpt-oss:20b', alternate_tag: 'devstral-small-2:24b', lmstudio_hint: 'gpt-oss-20b (~12.9 GB) or Devstral-Small-2 24B (~14.1 GB)', approx_size_gb: 12.9, label: 'Deep / Coding', note: 'gpt-oss:20b (~12.9 GB) or devstral-small-2:24b (~14.1 GB)' };
      swapWarning = 'Avoid >= 20 GB model weights on 24 GB Unified / 16 GB VRAM — OS + KV cache require headroom to prevent swap/PCIe stalls.';
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: 'Qwen3.5-9B (MLX 4-bit)', approx_size_gb: 6.1, primary: true, optional_heavy: false, note: `100% GPU-resident (~7.4 GB VRAM) — <1.5s prefill, crisp reasoning & agentic tools, leaves ${isAppleSilicon ? `${Math.max(12, totalRamGbRounded - 8)}+ GB` : 'ample VRAM'} free so your ${isAppleSilicon ? 'Mac' : 'GPU'} never lags` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Extra Depth (May Slow Multitasking)', tag: 'gpt-oss:20b', alternate_tag: 'gemma4:12b', alternate_size_gb: 7.5, mlx_hint: 'gpt-oss-20b / Gemma4-12B (MLX 4-bit)', approx_size_gb: 12.9, primary: false, optional_heavy: true, note: 'Optional heavier models (~7.5–13 GB) — could feel slower or cause system lag when browsers/IDEs are open; test & use only when you need extra depth' },
      ];
    } else if (budgetGib < (isAppleSilicon ? 56 : 42)) {
      tierId = '30gb_plus';
      tierLabel = `30–56 GB Tier (${memDesc})`;
      const discrete24 = !isAppleSilicon && budgetGib >= 19.5;
      fastEveryday = discrete24
        ? { tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', lmstudio_hint: 'Qwen3.8-27B (~16.5 GB) or Qwen3.5-9B (~6.1 GB)', approx_size_gb: 16.5, label: 'Fast Everyday (100% GPU VRAM)', note: 'Qwen 3.8 27B (~16.5 GB) fits 100% inside 24+ GB discrete GPU VRAM' }
        : { tag: 'qwen3.5:9b', alternate_tag: 'gemma4:12b', lmstudio_hint: 'Qwen3.5-9B (~6.1 GB) or Gemma4-12B (~7.5 GB)', approx_size_gb: 6.1, label: 'Fast Everyday', note: 'qwen3.5:9b (~6.1 GB) or gemma4:12b (~7.5 GB) for instant zero-lag work' };
      deepCoding = { tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:35b', lmstudio_hint: 'Qwen3.8-27B (~16.5 GB) or Qwen3.5-35B (~20.6 GB)', approx_size_gb: 16.5, label: 'Deep / Coding', note: 'Qwen 3.8 27B (~16.5 GB) or Qwen 3.5 35B (~20.6 GB)' };
      pullChoices = discrete24
        ? [
            { id: 'recommended', badge: '★ Recommended · Qwen 3.8 27B (100% GPU VRAM)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', alternate_size_gb: 6.1, mlx_hint: 'Qwen3.8-27B (GGUF Q4_K_M)', approx_size_gb: 16.5, primary: true, optional_heavy: false, note: `100% GPU-resident inside ${memDesc} (~16.5 GB weights) — deep coding & multi-tool accuracy at full discrete GPU speed` },
            { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 3.5 35B (Tighter VRAM Fit)', tag: 'qwen3.5:35b', alternate_tag: 'devstral-small-2:24b', alternate_size_gb: 14.1, mlx_hint: 'Qwen3.5-35B (GGUF Q4_K_M)', approx_size_gb: 20.6, primary: false, optional_heavy: true, note: 'Optional 35B weights (~20.6 GB) — uses nearly all 24 GB VRAM; switch on demand for heavy synthesis' },
          ]
        : [
            { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: 'gemma4:12b', alternate_size_gb: 7.5, mlx_hint: 'Qwen3.5-9B (MLX 4-bit)', approx_size_gb: 6.1, primary: true, optional_heavy: false, note: '100% GPU-resident (~7.4 GB VRAM) — instant prefill, strong daily reasoning & coding tools, zero machine lag' },
            { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 3.8 27B Coding & Agentic (On Demand)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:35b', alternate_size_gb: 20.6, mlx_hint: 'Qwen3.8-27B (MLX 4-bit)', approx_size_gb: 16.5, primary: false, optional_heavy: true, note: 'Optional heavier 27B–35B models (~16.5–20.6 GB) — can use ~20 GB VRAM while IDEs/browsers are open; switch on demand' },
          ];
    } else {
      tierId = '60gb_plus';
      tierLabel = `64 GB+ Workstation Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', lmstudio_hint: 'Qwen3.8-27B (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 16.5, label: 'Fast Everyday Flagship', note: 'Qwen 3.8 27B (~16.5 GB) — zero lag with 40+ GB headroom remaining' };
      deepCoding = { tag: 'qwen4:35b-a3b', alternate_tag: 'qwen3.5:35b', lmstudio_hint: 'Qwen4-35B-A3B MoE (MLX 4-bit / GGUF Q4_K_M)', approx_size_gb: 34.4, label: 'Deep / Coding MoE Flagship', note: 'Qwen 4 35B-A3B fast 3B-active MoE (~34.4 GB)' };
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Qwen 3.8 27B Flagship (Zero Lag)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', alternate_size_gb: 6.1, mlx_hint: 'Qwen3.8-27B (MLX 4-bit)', approx_size_gb: 16.5, primary: true, optional_heavy: false, note: `100% GPU-resident (~16.5 GB inside ${memDesc}) — flagship local coding & multi-step tool reliability with zero machine lag` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 4 35B-A3B MoE (Max Local Brain)', tag: 'qwen4:35b-a3b', alternate_tag: 'qwen3.5:35b', alternate_size_gb: 20.6, mlx_hint: 'Qwen4-35B-A3B (MLX 4-bit)', approx_size_gb: 34.4, primary: false, optional_heavy: true, note: 'Optional Qwen 4 35B-A3B MoE (~34.4 GB) — frontier-class local MoE coding & reasoning for 64–128 GB+ rigs' },
      ];
    }
  }

  const lowDiskWarning = freeDiskGib !== null && freeDiskGib < fastEveryday.approx_size_gb + 2
    ? `Low free disk space (${freeDiskGib} GiB available) — free space or use an OpenRouter cloud key.`
    : null;

  const bestChoice = pullChoices[0];
  const osKeychainCmd = buildOsSecretStoreCommand({ platform, secretKey: 'openrouter_api_key' });
  const ollamaDirectLink = platform === 'darwin' ? 'https://ollama.com/download/Ollama-darwin.zip' : platform === 'win32' ? 'https://ollama.com/download/OllamaSetup.exe' : 'https://ollama.com/download';
  const gpuSummaryBit = hasDiscreteGpu ? ` · ${gpuProbe.gpuModel || 'Discrete GPU'} (${gpuVramGbRounded} GB VRAM)` : '';

  return {
    ok: true,
    zero_llm: true,
    hardware: {
      platform,
      platform_label: platformLabel,
      arch,
      cpu_model: cleanCpu,
      is_apple_silicon: isAppleSilicon,
      gpu_backend: gpuProbe.backend,
      gpu_model: gpuProbe.gpuModel,
      gpu_vram_bytes: gpuProbe.vramBytes,
      gpu_vram_gib: gpuVramGib,
      total_ram_bytes: ramBytes,
      total_ram_gib: totalRamGib,
      total_ram_gb: totalRamGbRounded,
      free_disk_bytes: diskBytes,
      free_disk_gib: freeDiskGib,
      summary: `${cleanCpu} · ${totalRamGbRounded} GB RAM${gpuSummaryBit}${freeDiskGib !== null ? ` · ${Math.round(freeDiskGib)} GB free disk` : ''}`,
    },
    tier_id: tierId,
    tier_label: tierLabel,
    recommendations: { fast_everyday: fastEveryday, deep_coding: deepCoding },
    pull_choices: pullChoices,
    best_pull_tag: bestChoice.tag,
    recommended_pull_tag: fastEveryday.tag,
    recommended_coding_pull_tag: deepCoding.tag,
    swap_warning: swapWarning,
    low_disk_warning: lowDiskWarning,
    engine_notes: isAppleSilicon
      ? 'Ollama enables 1-click in-app model downloads below. Want ~35% faster Apple Silicon speed? Run native Apple MLX 4-bit models via LM Studio (:1234/v1) — or connect OpenRouter Cloud instantaneously.'
      : hasDiscreteGpu
        ? `Ollama & LM Studio (:1234 / :8080) automatically run ${gpuProbe.backend === 'cuda' ? 'NVIDIA CUDA' : 'AMD ROCm / Vulkan'} GPU acceleration on your ${gpuProbe.gpuModel || 'GPU'} — or connect OpenRouter Cloud instantaneously.`
        : 'Ollama enables 1-click in-app model downloads below, LM Studio / llama-server (:1234 / :8080) runs local GGUF models, or connect OpenRouter for instant Cloud models.',
    links: {
      lmstudio: 'https://lmstudio.ai/download',
      lmstudio_direct: 'https://lmstudio.ai/download',
      lmstudio_binary:
        platform === 'darwin' && arch === 'arm64' ? 'https://lmstudio.ai/download/latest/darwin/arm64'
          : platform === 'linux' && arch === 'arm64' ? 'https://lmstudio.ai/download/latest/linux/arm64'
          : platform === 'linux' ? 'https://lmstudio.ai/download/latest/linux/x64'
          : platform === 'win32' ? 'https://lmstudio.ai/download/latest/win32/x64'
          : 'https://github.com/ggml-org/llama.cpp/releases/latest',
      llama_cpp_cmd: platform === 'darwin' ? 'brew install llama.cpp && llama-server --port 8080' : 'llama-server --port 8080',
      ollama: 'https://ollama.com/download',
      ollama_direct: ollamaDirectLink,
      ollama_headless_tgz: 'https://ollama.com/download/ollama-darwin.tgz',
      openrouter: 'https://openrouter.ai/keys',
    },
    os_keychain_command: osKeychainCmd,
    os_secret_commands: buildOsSecretStoreCatalog({ platform }),
    actions: [
      { id: 'pull_best_model', label: `Download & Start ${bestChoice.tag}`, model: bestChoice.tag, approx_size_gb: bestChoice.approx_size_gb, endpoint: '/api/ollama/pull' },
      { id: 'pull_fast_model', label: `Download & Start ${fastEveryday.tag}`, model: fastEveryday.tag, approx_size_gb: fastEveryday.approx_size_gb, endpoint: '/api/ollama/pull' },
      { id: 'scan_local', label: 'I installed it — Scan & Connect', endpoint: '/api/setup/scan-local' },
    ],
  };
}

function isEmbeddingModelId(id = '') {
  return /(?:^|\/|[-_:])(?:embed|embedding|bge-|nomic-embed|mxbai-embed|snowflake-arctic-embed)/i.test(
    String(id || ''),
  );
}

async function probeOpenAiLoopbackModels(baseUrl, timeoutMs = 1400) {
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!isLoopbackOpenAiUrl(cleanUrl)) {
    return { reachable: false, url: cleanUrl, models: [], error: 'non_loopback_blocked' };
  }
  try {
    const res = await fetch(`${cleanUrl}/models`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { reachable: false, url: cleanUrl, models: [], error: `HTTP ${res.status}` };
    }
    const payload = await res.json().catch(() => ({}));
    const rawList = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
    const models = rawList
      .map((m) => String(m?.id || m?.name || '').trim())
      .filter((id) => id.length > 0 && !isEmbeddingModelId(id));
    return { reachable: true, url: cleanUrl, models, error: null };
  } catch (err) {
    return { reachable: false, url: cleanUrl, models: [], error: err?.message || 'unreachable' };
  }
}

function expandWinEnvVars(rawPath, env = process.env) {
  return String(rawPath || '').replace(/%([^%]+)%/g, (full, name) => {
    const hit = Object.keys(env || {}).find((k) => k.toLowerCase() === String(name).toLowerCase());
    return hit && env[hit] ? String(env[hit]) : full;
  });
}

let _winRegCache = { at: 0, uOuts: [], eOuts: [], whereOut: '' };

function readWinRegKeySafe(regKey, extraArgs = []) {
  try {
    return execFileSync('reg.exe', ['query', regKey, ...extraArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500, windowsHide: true });
  } catch { return ''; }
}

function getCachedWindowsRegistrySnapshot() {
  const now = Date.now();
  if (_winRegCache.at > 0 && now - _winRegCache.at < 30_000) return _winRegCache;
  const uninstallGuid = '{44E83376-CE68-45EB-8FC1-393500EB558C}_is1';
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  let uOuts = roots.map((r) => readWinRegKeySafe(`${r}\\${uninstallGuid}`)).filter(Boolean);
  if (uOuts.length === 0) {
    const foundKeys = [];
    for (const r of roots) {
      for (const ln of readWinRegKeySafe(r, ['/s', '/f', 'Ollama', '/k']).split(/\r?\n/)) {
        if (/^HKEY_/i.test(ln.trim()) && foundKeys.length < 4) foundKeys.push(ln.trim());
      }
    }
    uOuts = foundKeys.map((k) => readWinRegKeySafe(k)).filter(Boolean);
  }
  const eOuts = [readWinRegKeySafe('HKCU\\Environment'), readWinRegKeySafe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')].filter(Boolean);
  let whereOut = '';
  try { whereOut = execFileSync('where.exe', ['ollama'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true }); } catch {}
  _winRegCache = { at: now, uOuts, eOuts, whereOut };
  return _winRegCache;
}

export function parseWindowsOllamaRegistryValues({ uninstallOutputs = [], envOutputs = [] } = {}) {
  const dirs = [];
  let ollamaHost = '', ollamaModels = '';
  const pushDir = (raw) => {
    let clean = String(raw || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    if (/\.exe(?:\s|$)/i.test(clean)) {
      const exeMatch = clean.match(/^([A-Za-z]:\\[^"]*?\.exe)/i);
      clean = path.win32.dirname(exeMatch ? exeMatch[1] : clean);
    }
    clean = clean.replace(/[\\/]+$/, '');
    if (clean && !dirs.some((d) => d.toLowerCase() === clean.toLowerCase())) dirs.push(clean);
  };
  for (const out of uninstallOutputs) {
    for (const line of String(out || '').split(/\r?\n/)) {
      const m = line.match(/^\s*(InstallLocation|Inno Setup: App Path|UninstallString|DisplayIcon)\s+REG_[A-Z0-9_]+\s+(.+)$/i);
      if (m) pushDir(m[2]);
    }
  }
  for (const out of envOutputs) {
    for (const line of String(out || '').split(/\r?\n/)) {
      const m = line.match(/^\s*(Path|OLLAMA_HOST|OLLAMA_MODELS)\s+REG_[A-Z0-9_]+\s+(.+)$/i);
      if (!m) continue;
      const key = m[1].toLowerCase(), val = m[2].trim();
      if (key === 'path') { for (const seg of val.split(';')) if (/ollama/i.test(seg)) pushDir(seg); }
      else if (key === 'ollama_host' && !ollamaHost) ollamaHost = val;
      else if (key === 'ollama_models' && !ollamaModels) ollamaModels = val;
    }
  }
  return { dirs, ollamaHost, ollamaModels };
}

export function discoverWindowsOllamaCandidates({ env = process.env, uninstallOutputs = null, envOutputs = null, mountedDrives = null, whereOutput = null, existsSync = null } = {}) {
  const candidates = [];
  const addBin = (p) => {
    const clean = expandWinEnvVars(p, env).trim().replace(/^"+|"+$/g, '');
    if (clean && !candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) candidates.push(clean);
  };
  const addDirBins = (dir) => {
    if (!dir) return;
    addBin(path.win32.join(dir, 'ollama.exe'));
    addBin(path.win32.join(dir, 'app', 'ollama.exe'));
  };
  if (env.LOCALAPPDATA) addDirBins(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Ollama'));
  if (env.ProgramFiles) addDirBins(path.win32.join(env.ProgramFiles, 'Ollama'));
  if (env['ProgramFiles(x86)']) addDirBins(path.win32.join(env['ProgramFiles(x86)'], 'Ollama'));
  for (const seg of String(env.PATH || env.Path || '').split(';')) {
    const trimmed = seg.trim().replace(/^"+|"+$/g, '');
    if (trimmed && /ollama/i.test(trimmed)) addDirBins(trimmed);
  }
  const drives = Array.isArray(mountedDrives) ? mountedDrives : process.platform === 'win32'
    ? Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:`).filter((d) => { try { return fs.existsSync(`${d}\\`); } catch { return false; } })
    : [];
  for (const d of drives) {
    const root = `${String(d).replace(/[\\/:]+$/, '')}:\\`;
    for (const sub of ['Ollama', 'ollama', 'VOOL-Engines\\ollama', 'Programs\\Ollama', 'Program Files\\Ollama']) addDirBins(path.win32.join(root, sub));
  }
  const hasExplicitOverrides = Array.isArray(uninstallOutputs) || Array.isArray(envOutputs) || typeof whereOutput === 'string';
  const checkFn = existsSync || (process.platform === 'win32' ? fs.existsSync : null);
  if (!hasExplicitOverrides && checkFn && candidates.some((c) => { try { return checkFn(c); } catch { return false; } })) {
    return { candidates, ollamaHost: env.OLLAMA_HOST || '', ollamaModels: env.OLLAMA_MODELS || '' };
  }
  const snap = !hasExplicitOverrides && process.platform === 'win32' ? getCachedWindowsRegistrySnapshot() : { uOuts: [], eOuts: [], whereOut: '' };
  const regParsed = parseWindowsOllamaRegistryValues({
    uninstallOutputs: Array.isArray(uninstallOutputs) ? uninstallOutputs : snap.uOuts,
    envOutputs: Array.isArray(envOutputs) ? envOutputs : snap.eOuts,
  });
  const regFront = [];
  for (const dir of regParsed.dirs) {
    regFront.push(path.win32.join(dir, 'ollama.exe'), path.win32.join(dir, 'app', 'ollama.exe'));
  }
  const rawWhere = typeof whereOutput === 'string' ? whereOutput : snap.whereOut;
  for (const ln of rawWhere.split(/\r?\n/)) if (/ollama\.exe$/i.test(ln.trim())) regFront.push(ln.trim());
  for (let i = regFront.length - 1; i >= 0; i--) {
    const clean = expandWinEnvVars(regFront[i], env).trim().replace(/^"+|"+$/g, '');
    if (clean && !candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) candidates.unshift(clean);
  }
  return { candidates, ollamaHost: regParsed.ollamaHost, ollamaModels: regParsed.ollamaModels };
}

function normalizeLoopbackOllamaCandidateUrl(rawHost) {
  let s = String(rawHost || '').trim().replace(/^"+|"+$/g, '');
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s), h = u.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port = u.port || '11434';
    if (h === '0.0.0.0' || h === '::') return `http://127.0.0.1:${port}`;
    const clean = `${u.protocol}//${u.host}`;
    return isLoopbackOpenAiUrl(`${clean}/v1`) ? clean : null;
  } catch { return null; }
}

async function probeOllamaStatus(ollama, ollamaUrl, timeoutMs = 1400) {
  const basePrimary = String(ollamaUrl || ollama?.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const urlsToTry = [basePrimary];
  let port = '11434';
  try {
    const u = new URL(basePrimary);
    port = u.port || '11434';
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') urlsToTry.push(`http://[::1]:${port}`);
    if (port === '11434' && process.env.OLLAMA_HOST) {
      const normEnv = normalizeLoopbackOllamaCandidateUrl(process.env.OLLAMA_HOST);
      if (normEnv && !urlsToTry.includes(normEnv)) urlsToTry.push(normEnv);
    }
  } catch {}
  let lastErr = null;
  const prevBase = ollama.baseUrl;
  const tryUrl = async (candidateUrl, ms) => {
    ollama.baseUrl = candidateUrl;
    const version = await ollama.getVersion(ms);
    const list = await ollama.listModels({ refresh: true, timeoutMs: ms });
    const chatModels = (Array.isArray(list) ? list : []).filter((m) => !m.is_embedding).map((m) => String(m.name || '').trim()).filter(Boolean);
    return { reachable: true, url: candidateUrl, version: version || null, models: chatModels, error: null };
  };
  for (let i = 0; i < urlsToTry.length; i++) {
    try { return await tryUrl(urlsToTry[i], i === 0 ? timeoutMs : Math.min(timeoutMs, 750)); }
    catch (err) { lastErr = err; ollama.baseUrl = prevBase; }
  }
  if (port === '11434' && process.platform === 'win32' && !process.env.OLLAMA_HOST) {
    const regHost = parseWindowsOllamaRegistryValues({ envOutputs: getCachedWindowsRegistrySnapshot().eOuts }).ollamaHost;
    const normReg = normalizeLoopbackOllamaCandidateUrl(regHost);
    if (normReg && !urlsToTry.includes(normReg)) {
      try { return await tryUrl(normReg, Math.min(timeoutMs, 750)); }
      catch (err) { lastErr = err; ollama.baseUrl = prevBase; }
    }
  }
  return { reachable: false, url: basePrimary, version: null, models: [], error: lastErr?.message || 'unreachable' };
}

export function detectInstalledLocalApps({ platform = process.platform, fsRootsOverride = null, profileDir = null, winDiscoveryOverride = null } = {}) {
  const found = [], home = os.homedir();
  if (!fsRootsOverride?.applicationsDirs && profileDir) {
    let locMeta = null;
    try {
      const locFile = path.join(profileDir, 'engines', 'ollama-location.json');
      if (fs.existsSync(locFile)) locMeta = JSON.parse(fs.readFileSync(locFile, 'utf8'));
    } catch {}
    const managed = platform === 'win32'
      ? [...(locMeta?.engine_dir ? [path.join(locMeta.engine_dir, 'ollama.exe')] : []), path.join(profileDir, 'engines', 'ollama', 'ollama.exe')]
      : [path.join(profileDir, 'engines', 'ollama', 'ollama'), path.join(profileDir, 'engines', 'ollama', 'bin', 'ollama')];
    for (const mBin of managed) {
      try {
        if (fs.existsSync(mBin)) {
          found.push({ engine: 'ollama', name: 'VOOL Local Engine (Ollama)', path: mBin, cli_bin: mBin, managed: true, ...(locMeta?.models_dir ? { ollama_models_dir: locMeta.models_dir } : {}) });
          break;
        }
      } catch {}
    }
  }
  const appDirs = Array.isArray(fsRootsOverride?.applicationsDirs) ? fsRootsOverride.applicationsDirs : platform === 'darwin' ? ['/Applications', path.join(home, 'Applications')] : [];
  for (const dir of appDirs) {
    try {
      const lmApp = path.join(dir, 'LM Studio.app');
      if (fs.existsSync(lmApp) && !found.some((a) => a.engine === 'lmstudio')) found.push({ engine: 'lmstudio', name: 'LM Studio', path: lmApp });
      const olApp = path.join(dir, 'Ollama.app');
      if (fs.existsSync(olApp) && !found.some((a) => a.engine === 'ollama')) {
        const innerCli = path.join(olApp, 'Contents', 'Resources', 'ollama');
        const hasInner = (() => { try { return fs.existsSync(innerCli); } catch { return false; } })();
        found.push({ engine: 'ollama', name: 'Ollama', path: olApp, ...(hasInner ? { cli_bin: innerCli } : {}) });
      }
    } catch {}
  }
  if (!fsRootsOverride?.applicationsDirs && !found.some((a) => a.engine === 'ollama')) {
    const checkExists = winDiscoveryOverride?.existsSync || fs.existsSync;
    const winDisc = platform === 'win32' ? discoverWindowsOllamaCandidates({ ...(winDiscoveryOverride || {}), existsSync: checkExists }) : null;
    const binCandidates = platform === 'win32' ? winDisc.candidates : ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', '/usr/bin/ollama', path.join(home, '.local', 'bin', 'ollama')];
    for (const bin of binCandidates) {
      try {
        if (bin && checkExists(bin)) {
          found.push({ engine: 'ollama', name: 'Ollama CLI', path: bin, cli_bin: bin, ...(winDisc?.ollamaModels ? { ollama_models_dir: winDisc.ollamaModels } : {}) });
          break;
        }
      } catch {}
    }
  }
  if (!fsRootsOverride?.applicationsDirs) {
    const lmsCli = path.join(home, '.lmstudio', 'bin', platform === 'win32' ? 'lms.exe' : 'lms');
    try {
      if (fs.existsSync(lmsCli)) {
        const existingLm = found.find((a) => a.engine === 'lmstudio');
        if (existingLm) existingLm.lms_cli = lmsCli;
        else found.push({ engine: 'lmstudio', name: 'LM Studio CLI', path: lmsCli, lms_cli: lmsCli });
      }
    } catch {}
  }
  return found;
}

export function startInstalledLocalEngine({ engine = '', installedApps = [], platform = process.platform, dryRun = false, extraEnv = null } = {}) {
  const cleanEngine = String(engine || '').trim().toLowerCase();
  const app = Array.isArray(installedApps) ? installedApps.find((a) => !cleanEngine || a.engine === cleanEngine) : null;
  if (!app) return { started: false, error: 'No matching installed local engine found on disk.' };
  let bin = null, args = [], spawnCwd = undefined;
  if (app.engine === 'ollama') {
    if (!dryRun && app.cli_bin) { bin = app.cli_bin; args = ['serve']; spawnCwd = path.dirname(app.cli_bin); }
    else if (platform === 'darwin' && app.path.endsWith('.app')) { bin = '/usr/bin/open'; args = ['-gj', '-a', app.path]; }
    else { bin = app.path; args = ['serve']; spawnCwd = path.dirname(app.path); }
  } else if (app.engine === 'lmstudio') {
    if (app.lms_cli) { bin = app.lms_cli; args = ['server', 'start']; }
    else if (platform === 'darwin' && app.path.endsWith('.app')) { bin = '/usr/bin/open'; args = ['-a', app.path]; }
  }
  if (!bin) return { started: false, error: `Cannot auto-start ${app.name} on ${platform}.` };
  if (!dryRun) {
    const childEnv = { ...process.env, ...(app.ollama_models_dir && !process.env.OLLAMA_MODELS ? { OLLAMA_MODELS: app.ollama_models_dir } : {}), ...(extraEnv || {}) };
    // On Windows, detached:false + windowsHide:true makes libuv pass CREATE_NO_WINDOW (0x08000000) instead of DETACHED_PROCESS so child GPU probes never flash console windows!
    const child = spawn(bin, args, { shell: false, detached: platform !== 'win32', stdio: 'ignore', windowsHide: true, ...(spawnCwd && fs.existsSync(spawnCwd) ? { cwd: spawnCwd } : {}), env: childEnv });
    child.on('error', () => {});
    child.unref();
  }
  return { started: true, engine: app.engine, name: app.name, command: bin, dry_run: Boolean(dryRun) };
}

const _engineBootstrapByProfile = new Map();

async function streamDownloadToFile({ url, destPath, label, fetchImpl = globalThis.fetch, allowInsecureTestUrl = false, signal, onProgress }) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && !(allowInsecureTestUrl && isLoopbackOpenAiUrl(`${parsed.origin}/v1`))) {
    throw new Error(`Refusing non-HTTPS engine download URL: ${parsed.protocol}`);
  }
  const res = await fetchImpl(url, { headers: { 'User-Agent': `VOOL/${APP_VERSION} (+https://vool.dev)` }, redirect: 'follow', signal });
  if (!res.ok || !res.body) throw new Error(`Engine download returned HTTP ${res.status}`);
  const total = Number(res.headers?.get?.('content-length')) || null;
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const out = fs.createWriteStream(destPath, { mode: 0o700 }), reader = res.body.getReader(), hasher = crypto.createHash('sha256');
  let completed = 0, lastEmitMs = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw new Error('Download cancelled.');
      const buf = Buffer.from(value);
      completed += buf.length;
      hasher.update(buf);
      if (!out.write(buf)) await new Promise((r) => out.once('drain', r));
      const now = Date.now();
      if (onProgress && (now - lastEmitMs >= 120 || (total && completed >= total))) {
        lastEmitMs = now;
        onProgress({ status: label, completed, total, percent: total ? Math.min(96, Math.max(1, Math.round((completed / total) * 96))) : null });
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    return { sha256: hasher.digest('hex'), sizeBytes: completed };
  } catch (err) {
    try { out.destroy(); } catch {}
    try { fs.rmSync(destPath, { force: true }); } catch {}
    throw err;
  }
}

export function pickBestWindowsStorageDrive({ systemDrive = process.env.SystemDrive || 'C:', minSystemFreeBytes = 16 * 1024 ** 3, minAltFreeBytes = 20 * 1024 ** 3, listDrives = null, readFreeBytes = readFreeDiskBytesSafe } = {}) {
  const sysLetter = `${String(systemDrive || 'C:').replace(/[\\/:]+$/, '').toUpperCase()}:`;
  const sysFree = readFreeBytes(`${sysLetter}\\`);
  if (sysFree === null || sysFree >= minSystemFreeBytes) return { useAltDrive: false, drive: sysLetter, freeBytes: sysFree, installDir: null, modelsDir: null };
  const drives = Array.isArray(listDrives) ? listDrives : Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:`).filter((d) => { try { return fs.existsSync(`${d}\\`); } catch { return false; } });
  let bestDrive = null, bestFree = -1;
  for (const rawD of drives) {
    const d = `${String(rawD).replace(/[\\/:]+$/, '').toUpperCase()}:`;
    if (d === sysLetter) continue;
    const free = readFreeBytes(`${d}\\`);
    if (typeof free === 'number' && free >= minAltFreeBytes && free > bestFree) { bestDrive = d; bestFree = free; }
  }
  if (!bestDrive) return { useAltDrive: false, drive: sysLetter, freeBytes: sysFree, installDir: null, modelsDir: null };
  return { useAltDrive: true, drive: bestDrive, freeBytes: bestFree, installDir: path.win32.join(`${bestDrive}\\`, 'Ollama'), modelsDir: path.win32.join(`${bestDrive}\\`, 'Ollama', 'models') };
}

export async function ensureLocalOllamaRunning({ ollama, config = {}, platform = process.platform, arch = process.arch, fsRootsOverride = null, onProgress = null, signal = null, fetchImpl = globalThis.fetch, downloadUrlsOverride = null, skipSignatureVerify = false } = {}) {
  const initialProbe = await probeOllamaStatus(ollama, config.ollamaUrl, 1000);
  if (initialProbe.reachable) {
    if (config.ollamaUrl !== initialProbe.url) config.ollamaUrl = initialProbe.url;
    return { ok: true, url: initialProbe.url, action: 'already_running' };
  }
  const pollUntilReachable = async (maxWaitMs = 9000) => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Cancelled while starting local engine.');
      await new Promise((r) => setTimeout(r, 280));
      const p = await probeOllamaStatus(ollama, config.ollamaUrl, 900);
      if (p.reachable) { config.ollamaUrl = p.url; return p; }
    }
    return null;
  };
  const profileDir = config.profileDir || path.join(os.tmpdir(), 'vool-engines');
  const installed = detectInstalledLocalApps({ platform, profileDir, fsRootsOverride });
  if (installed.some((a) => a.engine === 'ollama')) {
    onProgress?.({ status: 'Step 1/2 · Starting local GPU engine…', completed: null, total: null, percent: 3 });
    startInstalledLocalEngine({ engine: 'ollama', installedApps: installed, platform });
    const started = await pollUntilReachable(9000);
    if (started) return { ok: true, url: started.url, action: 'started_installed' };
  }
  const lockKey = `${platform}:${profileDir}`;
  if (_engineBootstrapByProfile.has(lockKey)) return _engineBootstrapByProfile.get(lockKey);

  const runBootstrap = (async () => {
    const enginesRoot = path.join(profileDir, 'engines'), engineDir = path.join(enginesRoot, 'ollama');
    fs.mkdirSync(engineDir, { recursive: true, mode: 0o700 });
    const allowLoopback = Boolean(downloadUrlsOverride);
    if (platform === 'darwin') {
      const tgzUrl = downloadUrlsOverride?.darwin || 'https://ollama.com/download/ollama-darwin.tgz';
      const partFile = path.join(enginesRoot, `.ollama-darwin-${process.pid}.tgz.part`);
      await streamDownloadToFile({ url: tgzUrl, destPath: partFile, label: 'Step 1/2 · Downloading local Metal GPU engine', fetchImpl, allowInsecureTestUrl: allowLoopback, signal, onProgress });
      onProgress?.({ status: 'Step 1/2 · Unpacking & verifying local Metal engine…', completed: null, total: null, percent: 97 });
      try { execFileSync('/usr/bin/tar', ['-xzf', partFile, '-C', engineDir], { stdio: 'ignore', timeout: 120_000 }); }
      finally { try { fs.rmSync(partFile, { force: true }); } catch {} }
      const binPath = path.join(engineDir, 'ollama');
      if (!fs.existsSync(binPath)) throw new Error('Extracted local engine archive did not contain ollama binary.');
      fs.chmodSync(binPath, 0o755);
      if (!skipSignatureVerify) {
        try { execFileSync('/usr/bin/codesign', ['-v', binPath], { stdio: 'ignore', timeout: 15_000 }); }
        catch { fs.rmSync(engineDir, { recursive: true, force: true }); throw new Error('macOS code-signature verification failed on downloaded Ollama binary.'); }
      }
      startInstalledLocalEngine({ engine: 'ollama', installedApps: [{ engine: 'ollama', name: 'VOOL Local Engine (Ollama)', path: binPath, cli_bin: binPath }], platform: 'darwin' });
    } else if (platform === 'win32') {
      const winSlug = arch === 'arm64' ? 'arm64' : 'amd64';
      const zipName = `ollama-windows-${winSlug}.zip`;
      const zipUrl = downloadUrlsOverride?.win32 || `https://ollama.com/download/${zipName}`;
      const drivePlan = pickBestWindowsStorageDrive();
      const targetDir = drivePlan.useAltDrive ? path.win32.join(`${drivePlan.drive}\\`, 'VOOL-Engines', 'ollama') : engineDir;
      const modelsDir = drivePlan.useAltDrive ? path.win32.join(`${drivePlan.drive}\\`, 'VOOL-Engines', 'models') : null;
      fs.mkdirSync(targetDir, { recursive: true });
      const partZip = path.join(targetDir, `.ollama-win-${process.pid}.zip.part`);
      const dlRes = await streamDownloadToFile({ url: zipUrl, destPath: partZip, label: 'Step 1/2 · Downloading local GPU engine', fetchImpl, allowInsecureTestUrl: allowLoopback, signal, onProgress });
      let shaVerified = false;
      if (!skipSignatureVerify) {
        onProgress?.({ status: 'Step 1/2 · Verifying engine cryptographic checksum…', completed: null, total: null, percent: 97 });
        try {
          const sumsUrl = downloadUrlsOverride?.win32Sha256Url || 'https://github.com/ollama/ollama/releases/latest/download/sha256sum.txt';
          const sumsRes = await fetchImpl(sumsUrl, { headers: { 'User-Agent': `VOOL/${APP_VERSION}` }, redirect: 'follow', signal: AbortSignal.timeout(12_000) });
          if (sumsRes.ok) {
            const sumsTxt = await sumsRes.text();
            const hit = sumsTxt.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p.length >= 2 && /^[a-f0-9]{64}$/i.test(p[0]) && p[1].replace(/^(?:\.\/|\*)/, '').toLowerCase() === zipName.toLowerCase());
            if (hit) {
              if (dlRes.sha256.toLowerCase() !== hit[0].toLowerCase()) {
                try { fs.rmSync(partZip, { force: true }); } catch {}
                throw new Error('SHA-256 mismatch on downloaded Windows GPU engine archive.');
              }
              shaVerified = true;
            }
          }
        } catch (e) { if (/SHA-256 mismatch/.test(e?.message || '')) throw e; }
      }
      onProgress?.({ status: 'Step 1/2 · Unpacking local GPU engine silently…', completed: null, total: null, percent: 98 });
      const sysTar = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      try {
        try {
          execFileSync(fs.existsSync(sysTar) ? sysTar : 'tar', ['-xf', partZip, '-C', targetDir], { stdio: 'ignore', timeout: 240_000, windowsHide: true });
        } catch {
          const psUnzip = 'Expand-Archive -LiteralPath $env:VOOL_ZIP -DestinationPath $env:VOOL_DEST -Force';
          execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psUnzip, 'utf16le').toString('base64')], { stdio: 'ignore', timeout: 300_000, windowsHide: true, env: { ...process.env, VOOL_ZIP: partZip, VOOL_DEST: targetDir } });
        }
      } finally { try { fs.rmSync(partZip, { force: true }); } catch {} }
      const binPath = fs.existsSync(path.join(targetDir, 'ollama.exe')) ? path.join(targetDir, 'ollama.exe') : path.join(targetDir, 'app', 'ollama.exe');
      if (!fs.existsSync(binPath)) throw new Error('Extracted Windows GPU engine archive did not contain ollama.exe.');
      if (!skipSignatureVerify && !shaVerified) {
        const psVerify = "$s = Get-AuthenticodeSignature -LiteralPath $env:VOOL_BIN_EXE; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '(^|,\\s*)O=(\"?Ollama Inc\\.\"?)(,|$)') { exit 1 }";
        try {
          execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psVerify, 'utf16le').toString('base64')], { stdio: 'ignore', timeout: 90_000, windowsHide: true, env: { ...process.env, VOOL_BIN_EXE: binPath } });
        } catch {
          try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
          throw new Error('Windows Authenticode signature verification failed on extracted ollama.exe.');
        }
      }
      if (targetDir !== engineDir || modelsDir) {
        fs.writeFileSync(path.join(enginesRoot, 'ollama-location.json'), JSON.stringify({ engine_dir: path.dirname(binPath), models_dir: modelsDir }));
      }
      startInstalledLocalEngine({
        engine: 'ollama',
        installedApps: [{ engine: 'ollama', name: 'VOOL Local Engine (Ollama)', path: binPath, cli_bin: binPath, ...(modelsDir ? { ollama_models_dir: modelsDir } : {}) }],
        platform: 'win32',
      });
    } else if (platform === 'linux') {
      const archSlug = arch === 'arm64' ? 'arm64' : 'amd64';
      const zstUrl = downloadUrlsOverride?.linux || `https://ollama.com/download/ollama-linux-${archSlug}.tar.zst`;
      const isTgz = /\.tgz$|\.tar\.gz$/i.test(zstUrl);
      const partFile = path.join(enginesRoot, `.ollama-linux-${process.pid}${isTgz ? '.tgz' : '.tar.zst'}`);
      await streamDownloadToFile({ url: zstUrl, destPath: partFile, label: 'Step 1/2 · Downloading local Linux GPU engine', fetchImpl, allowInsecureTestUrl: allowLoopback, signal, onProgress });
      onProgress?.({ status: 'Step 1/2 · Unpacking local Linux GPU engine…', completed: null, total: null, percent: 98 });
      try { execFileSync('tar', [isTgz ? '-xzf' : '-xf', partFile, '-C', engineDir], { stdio: 'ignore', timeout: 180_000 }); }
      catch { throw new Error('Could not unpack Linux .tar.zst archive (install zstd: sudo apt install zstd, or run curl -fsSL https://ollama.com/install.sh | sh).'); }
      finally { try { fs.rmSync(partFile, { force: true }); } catch {} }
      const binPath = fs.existsSync(path.join(engineDir, 'bin', 'ollama')) ? path.join(engineDir, 'bin', 'ollama') : path.join(engineDir, 'ollama');
      if (!fs.existsSync(binPath)) throw new Error('Extracted Linux engine archive did not contain ollama binary.');
      fs.chmodSync(binPath, 0o755);
      startInstalledLocalEngine({ engine: 'ollama', installedApps: [{ engine: 'ollama', name: 'VOOL Local Engine (Ollama)', path: binPath, cli_bin: binPath }], platform: 'linux' });
    } else {
      throw new Error(`Automatic local engine bootstrap is not supported on ${platform}.`);
    }
    onProgress?.({ status: 'Step 1/2 · Starting local GPU engine…', completed: null, total: null, percent: 99 });
    const readyProbe = await pollUntilReachable(12_000);
    if (!readyProbe) throw new Error('Local Ollama engine installed, but :11434 did not respond within 12s — click Scan & Connect Local Engine.');
    return { ok: true, url: readyProbe.url, action: 'bootstrapped' };
  })();

  _engineBootstrapByProfile.set(lockKey, runBootstrap);
  try { return await runBootstrap; }
  finally { _engineBootstrapByProfile.delete(lockKey); }
}

function scanInstallerAndGgufFiles({ fsRootsOverride = null } = {}) {
  const home = os.homedir();
  const dirs = Array.isArray(fsRootsOverride?.downloadsDirs)
    ? fsRootsOverride.downloadsDirs
    : [{ label: '~/Downloads', dir: path.join(home, 'Downloads') }, { label: '~/Desktop', dir: path.join(home, 'Desktop') }];
  const installers = [], ggufFiles = [];
  const installerRe = /^(?:ollama|lm[-_\s.]?studio)[^/\\]*\.(?:dmg|pkg|zip|appimage|deb|rpm|exe|msi)$/i;
  for (const item of dirs) {
    const dirPath = typeof item === 'string' ? item : item.dir;
    const labelPrefix = typeof item === 'string' ? path.basename(item) : item.label || path.basename(item.dir);
    try {
      if (!dirPath || !fs.existsSync(dirPath)) continue;
      for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const name = ent.name;
        if (!name || name.startsWith('.')) continue;
        if (installerRe.test(name) && installers.length < 8) installers.push({ filename: name, display_path: `${labelPrefix}/${name}` });
        else if (ent.isFile() && /\.gguf$/i.test(name) && ggufFiles.length < 8) ggufFiles.push({ filename: name, display_path: `${labelPrefix}/${name}` });
      }
    } catch {}
  }
  return { installers, ggufFiles };
}

function pickPreferredReadyModel(models = [], advice = null) {
  if (!Array.isArray(models) || models.length === 0) return null;
  if (advice?.recommendations) {
    const { fast_everyday: f, deep_coding: d } = advice.recommendations;
    for (const pref of [f?.tag, d?.tag, d?.alternate_tag].filter(Boolean)) {
      const exact = models.find((m) => m.toLowerCase() === pref.toLowerCase());
      if (exact) return exact;
    }
  }
  return models[0];
}

/**
 * Deterministic multi-engine local scanner (`0` LLM calls).
 * Only touches `~/Downloads` / `~/Desktop` when `includeDownloads === true`.
 */
export async function scanLocalSetup({ ollama, config = {}, settings = {}, includeDownloads = false, hardwareOverride = null, fsRootsOverride = null, timeoutMs = 1400 } = {}) {
  const startedAtMs = Date.now(), hardTimeoutMs = Math.max(400, Math.min(2500, Number(timeoutMs) || 1400));
  const advice = buildHardwareSetupAdvice(hardwareOverride || {});
  const ollamaUrl = config.ollamaUrl || 'http://127.0.0.1:11434';
  const lmStudioUrl = String((config.localOpenAiBaseUrlOverride ? config.localOpenAiBaseUrl : settings?.local_openai_base_url || config.localOpenAiBaseUrl) || 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
  const llamaCppUrl = String(config.llamaCppBaseUrl || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');

  const [ollamaProbe, lmStudioProbe, llamaCppProbe] = await Promise.all([
    probeOllamaStatus(ollama, ollamaUrl, hardTimeoutMs),
    probeOpenAiLoopbackModels(lmStudioUrl, hardTimeoutMs),
    llamaCppUrl.toLowerCase() !== lmStudioUrl.toLowerCase()
      ? probeOpenAiLoopbackModels(llamaCppUrl, hardTimeoutMs)
      : Promise.resolve({ reachable: false, url: llamaCppUrl, models: [], error: 'same_as_primary' }),
  ]);
  const installedApps = detectInstalledLocalApps({ platform: advice.hardware.platform, fsRootsOverride, profileDir: config.profileDir || null });
  const downloadsResult = includeDownloads ? scanInstallerAndGgufFiles({ fsRootsOverride }) : { installers: [], ggufFiles: [] };

  let readyProvider = null, readyModel = null, readyBaseUrl = null, readyEngineLabel = null;
  if (ollamaProbe.reachable && ollamaProbe.models.length > 0) {
    readyProvider = 'ollama'; readyModel = pickPreferredReadyModel(ollamaProbe.models, advice); readyBaseUrl = ollamaProbe.url; readyEngineLabel = 'Local Ollama';
  } else if (lmStudioProbe.reachable && lmStudioProbe.models.length > 0) {
    readyProvider = 'local_openai'; readyModel = pickPreferredReadyModel(lmStudioProbe.models, advice); readyBaseUrl = lmStudioProbe.url;
    readyEngineLabel = lmStudioProbe.url.includes(':1234') ? 'LM Studio Local Server' : 'Local OpenAI Server';
  } else if (llamaCppProbe.reachable && llamaCppProbe.models.length > 0) {
    readyProvider = 'local_openai'; readyModel = pickPreferredReadyModel(llamaCppProbe.models, advice); readyBaseUrl = llamaCppProbe.url; readyEngineLabel = 'llama.cpp Local Server';
  }

  const fastTag = advice.recommendations.fast_everyday.tag;
  const bestChoice = advice.pull_choices?.[0] || advice.recommendations.fast_everyday;
  const bestTag = bestChoice.tag, bestSize = bestChoice.approx_size_gb;
  let statusKind = 'no_engine_detected', summaryMessage = '';

  if (readyProvider && readyModel) {
    statusKind = 'connected_ready';
    summaryMessage = `Connected to \`${readyModel}\` on ${readyEngineLabel} — ready to chat! Send your message now.`;
  } else if (ollamaProbe.reachable && ollamaProbe.models.length === 0) {
    statusKind = 'ollama_running_empty';
    const heavyChoice = advice.pull_choices?.[1];
    const heavyBit = heavyChoice && heavyChoice.tag !== bestTag ? ` (optional heavier model \`${heavyChoice.tag}\` ~${heavyChoice.approx_size_gb} GB is also available on demand)` : '';
    summaryMessage = `Local Ollama daemon (\`${ollamaProbe.url}\`) is active with 0 models downloaded yet. Click **Download & Start ${bestTag}** (~${bestSize} GB — balanced, fast & zero-lag for your ${advice.hardware.total_ram_gb} GB RAM)${heavyBit} on the card below to download and connect automatically.`;
  } else if (lmStudioProbe.reachable || llamaCppProbe.reachable) {
    const activeUrl = lmStudioProbe.reachable ? lmStudioProbe.url : llamaCppProbe.url;
    statusKind = 'local_openai_running_empty';
    summaryMessage = `Local server (\`${activeUrl}\`) is running, with 0 models loaded yet. Load **${bestChoice.mlx_hint || advice.recommendations.fast_everyday.lmstudio_hint}** in LM Studio / llama-server and click **Scan & Connect** below.`;
  } else if (installedApps.length > 0) {
    statusKind = 'app_installed_not_running';
    const appDesc = installedApps.map((a) => `${a.name} (\`${a.path}\`)`).join(' and ');
    summaryMessage = `Found ${appDesc} installed on ${process.platform === 'darwin' ? 'this Mac' : 'this machine'} (daemon not running yet) — click **Start Local Engine & Connect** on the card below!`;
  } else if (downloadsResult.installers.length > 0 || downloadsResult.ggufFiles.length > 0) {
    statusKind = 'installer_or_gguf_found_in_downloads';
    const parts = [];
    if (downloadsResult.installers.length > 0) parts.push(`installer ${downloadsResult.installers.map((i) => `\`${i.display_path}\``).join(', ')}`);
    if (downloadsResult.ggufFiles.length > 0) parts.push(`GGUF model ${downloadsResult.ggufFiles.map((g) => `\`${g.display_path}\``).join(', ')}`);
    summaryMessage = `Found ${parts.join(' and ')} — open the installer to finish setup, then click **I installed it — Scan & Connect** below!`;
  } else {
    statusKind = 'no_engine_detected';
    summaryMessage = `0 local models are active yet on your ${advice.hardware.summary}. Click **Download & Start ${bestTag}** (~${bestSize} GB) above for 1-click in-chat engine + model setup, or paste an OpenRouter Cloud key.`;
  }

  const elapsedMs = Math.max(1, Date.now() - startedAtMs);
  const probeBits = [
    ollamaProbe.reachable ? `Ollama :11434 ready (${ollamaProbe.models.length} model${ollamaProbe.models.length === 1 ? '' : 's'}${ollamaProbe.models[0] ? `: ${ollamaProbe.models.slice(0, 2).join(', ')}` : ''})` : 'Ollama :11434 offline',
    lmStudioProbe.reachable ? `:1234 ready (${lmStudioProbe.models.length} model${lmStudioProbe.models.length === 1 ? '' : 's'})` : ':1234 offline',
    llamaCppProbe.error !== 'same_as_primary' ? (llamaCppProbe.reachable ? `:8080 ready (${llamaCppProbe.models.length} model${llamaCppProbe.models.length === 1 ? '' : 's'})` : ':8080 offline') : null,
  ].filter(Boolean);

  return {
    ok: true, zero_llm: true, elapsed_ms: elapsedMs, checked_at: new Date().toISOString(),
    probe_summary: probeBits.join(' · '), status_kind: statusKind, ready: Boolean(readyProvider && readyModel),
    ready_provider: readyProvider, ready_model: readyModel, ready_base_url: readyBaseUrl, ready_engine_label: readyEngineLabel,
    can_pull_ollama: Boolean(ollamaProbe.reachable), recommended_pull_tag: fastTag,
    engines: { ollama: ollamaProbe, lmstudio: lmStudioProbe, llama_cpp: llamaCppProbe },
    installed_apps: installedApps, downloads_scanned: Boolean(includeDownloads),
    found_installers: downloadsResult.installers, found_gguf: downloadsResult.ggufFiles,
    advice, summary_message: summaryMessage,
  };
}

export function maskDiscoveredSecret(raw) {
  const s = String(raw || '').trim();
  if (s.length <= 12) return `${s.slice(0, 3)}••••${s.slice(-2)}`;
  const prefixLen = s.startsWith('sk-or-v1-') ? 13 : s.startsWith('tvly-') ? 9 : 7;
  return `${s.slice(0, Math.min(prefixLen, s.length - 4))}••••${s.slice(-4)}`;
}

function isLikelyPlaceholderKey(val) {
  const s = String(val || '').trim();
  if (s.length < 16 || s.length > 256 || /\s/.test(s)) return true;
  if (
    /^(?:your[-_]|replace[-_]|insert[-_]|example|placeholder|test[-_]?key|xxx+|sk-or-(?:v1-)?(?:\.+|test\b|test[-_]|mock[-_]|fake[-_]|dummy[-_]))/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/^sk-or-(?:v1-)?[a-z0-9_-]*0000$/i.test(s) && /(?:test|mock|fake|dummy|rc\d|ux\d|f01\d)/i.test(s)) {
    return true;
  }
  if (s.includes('...') || s.includes('<') || s.includes('>')) return true;
  return false;
}

const SERVICE_BENEFIT_NOTES = Object.freeze({
  openrouter_api_key:
    'Unlocks 300+ frontier Cloud models over Post-Quantum TLS with ~85% KV prompt-cache savings.',
  exa_api_key:
    'Upgrades Local & Cloud Web Search with Exa neural + keyword hybrid search & clean token-saving highlights.',
  brave_search_api_key:
    'Upgrades Local & Cloud Web Search (web_search) to fast, zero-CAPTCHA Brave Search API — huge boost for $0 local models.',
  tavily_api_key:
    'Upgrades Local & Cloud Web Search with AI-extracted research context & clean source citations.',
  phone_telegram_bot_token:
    'Enables Direct-to-Phone Telegram push alerts when long builds finish, reminders fire, or approvals wait.',
  'ext:helius-rpc:HELIUS_API_KEY':
    'Powers Solana Mainnet/Devnet RPC queries & on-chain skills inside VOOL Blind Skill Keychain.',
  'ext:fal-media:FAL_KEY':
    'Powers Fal.ai image, audio & video generation skills inside VOOL Blind Skill Keychain.',
  'ext:kimi-api:KIMI_MODEL_API_KEY':
    'Available in VOOL Blind Skill Keychain for custom Moonshot Kimi long-context skills.',
  'ext:zai-api:ZAI_API_KEY':
    'Available in VOOL Blind Skill Keychain for custom Z.ai GLM coding & research skills.',
  'ext:openai-api:OPENAI_API_KEY':
    'Available in VOOL Blind Skill Keychain for Whisper voice transcription, embeddings & custom OpenAI skills.',
  'ext:anthropic-api:ANTHROPIC_API_KEY':
    'Available in VOOL Blind Skill Keychain for custom Anthropic Claude API skills.',
  'ext:gemini-api:GEMINI_API_KEY':
    'Available in VOOL Blind Skill Keychain for multimodal audio/video & custom Gemini API skills.',
  'ext:deepseek-api:DEEPSEEK_API_KEY':
    'Available in VOOL Blind Skill Keychain for custom DeepSeek API skills.',
  'ext:groq-api:GROQ_API_KEY':
    'Available in VOOL Blind Skill Keychain for ultra-fast Whisper audio & custom Groq skills.',
  'ext:xai-api:XAI_API_KEY':
    'Available in VOOL Blind Skill Keychain for live X/Grok search & custom xAI skills.',
  'ext:github-api:GITHUB_TOKEN':
    'Available in VOOL Blind Skill Keychain for GitHub PR, issue & repository automation skills.',
});

const ENV_DISCOVERY_SPECS = Object.freeze([
  ['OPENROUTER_API_KEY', 'openrouter_api_key', 'OpenRouter Cloud', 'core'],
  ['EXA_API_KEY', 'exa_api_key', 'Exa AI Search', 'core'],
  ['BRAVE_API_KEY', 'brave_search_api_key', 'Brave Web Search', 'core'],
  ['BRAVE_SEARCH_API_KEY', 'brave_search_api_key', 'Brave Web Search', 'core'],
  ['TAVILY_API_KEY', 'tavily_api_key', 'Tavily AI Search', 'core'],
  ['TELEGRAM_BOT_TOKEN', 'phone_telegram_bot_token', 'Telegram Phone Push', 'core'],
  ['HELIUS_API_KEY', 'ext:helius-rpc:HELIUS_API_KEY', 'Helius Solana RPC', 'skill'],
  ['FAL_KEY', 'ext:fal-media:FAL_KEY', 'Fal.ai Media API', 'skill'],
  ['VOOL_FAL_KEY', 'ext:fal-media:FAL_KEY', 'Fal.ai Media API', 'skill'],
  ['KIMI_MODEL_API_KEY', 'ext:kimi-api:KIMI_MODEL_API_KEY', 'Moonshot Kimi API', 'skill'],
  ['MOONSHOT_API_KEY', 'ext:kimi-api:KIMI_MODEL_API_KEY', 'Moonshot Kimi API', 'skill'],
  ['ZAI_API_KEY', 'ext:zai-api:ZAI_API_KEY', 'Z.ai GLM API', 'skill'],
  ['OPENAI_API_KEY', 'ext:openai-api:OPENAI_API_KEY', 'OpenAI API (Skill Vault)', 'skill'],
  ['ANTHROPIC_API_KEY', 'ext:anthropic-api:ANTHROPIC_API_KEY', 'Anthropic API (Skill Vault)', 'skill'],
  ['GEMINI_API_KEY', 'ext:gemini-api:GEMINI_API_KEY', 'Google Gemini API (Skill Vault)', 'skill'],
  ['GOOGLE_API_KEY', 'ext:gemini-api:GEMINI_API_KEY', 'Google Gemini API (Skill Vault)', 'skill'],
  ['DEEPSEEK_API_KEY', 'ext:deepseek-api:DEEPSEEK_API_KEY', 'DeepSeek API (Skill Vault)', 'skill'],
  ['GROQ_API_KEY', 'ext:groq-api:GROQ_API_KEY', 'Groq API (Skill Vault)', 'skill'],
  ['XAI_API_KEY', 'ext:xai-api:XAI_API_KEY', 'xAI Grok API (Skill Vault)', 'skill'],
  ['GITHUB_TOKEN', 'ext:github-api:GITHUB_TOKEN', 'GitHub Token (Skill Vault)', 'skill'],
]);

function decodeKeychainBlobAttr(block, attrName) {
  const strRe = new RegExp(`"${attrName}"<blob>="([^"\\r\\n]*)"`);
  const mStr = block.match(strRe);
  if (mStr) return mStr[1];
  const hexRe = new RegExp(`"${attrName}"<blob>=0x([0-9A-Fa-f]+)`);
  const mHex = block.match(hexRe);
  if (mHex) {
    try {
      return Buffer.from(mHex[1], 'hex').toString('utf8').replace(/\0+$/g, '');
    } catch {
      return '';
    }
  }
  return '';
}

export function classifyKeychainMetadataEntry(service = '', account = '') {
  const svc = String(service || '').trim();
  const acc = String(account || '').trim();
  if (!svc) return null;
  const combined = `${svc} ${acc}`;
  // Never touch Safe Storage browser/Electron master keys, wallet backups, Apple OS items, or Locker
  if (
    /safe storage|wallet backup|locker|^com\.apple\.|safari|chrome|icloud|airport|handoff|bluetooth|time machine|loginwindow|oauth|refresh[_-]?token|session|cookie/i.test(
      combined,
    )
  ) {
    return null;
  }
  if (svc === DEFAULT_SERVICE_NAME) return null;
  if (/action_pin/i.test(combined)) return null;

  if (/openrouter/i.test(combined)) {
    return { secret_key: 'openrouter_api_key', provider_label: 'OpenRouter Cloud', category: 'core' };
  }
  if (/(?:^|[-_\s.])exa(?:[-_\s.]|$)|exa\.ai/i.test(combined)) {
    return { secret_key: 'exa_api_key', provider_label: 'Exa AI Search', category: 'core' };
  }
  if (/brave/i.test(combined)) {
    return { secret_key: 'brave_search_api_key', provider_label: 'Brave Web Search', category: 'core' };
  }
  if (/tavily/i.test(combined)) {
    return { secret_key: 'tavily_api_key', provider_label: 'Tavily AI Search', category: 'core' };
  }
  if (/helius/i.test(combined)) {
    return { secret_key: 'ext:helius-rpc:HELIUS_API_KEY', provider_label: 'Helius Solana RPC', category: 'skill' };
  }
  if (/(?:^|[-_\s])fal(?:[-_\s]|$)/i.test(combined) && !/admin/i.test(combined)) {
    return { secret_key: 'ext:fal-media:FAL_KEY', provider_label: 'Fal.ai Media API', category: 'skill' };
  }
  if (/kimi|moonshot/i.test(combined)) {
    return { secret_key: 'ext:kimi-api:KIMI_MODEL_API_KEY', provider_label: 'Moonshot Kimi API', category: 'skill' };
  }
  if (/(?:^|[-_\s])zai(?:[-_\s]|$)/i.test(combined)) {
    return { secret_key: 'ext:zai-api:ZAI_API_KEY', provider_label: 'Z.ai GLM API', category: 'skill' };
  }
  if (/deepseek/i.test(combined)) {
    return { secret_key: 'ext:deepseek-api:DEEPSEEK_API_KEY', provider_label: 'DeepSeek API (Skill Vault)', category: 'skill' };
  }
  if (/groq/i.test(combined)) {
    return { secret_key: 'ext:groq-api:GROQ_API_KEY', provider_label: 'Groq API (Skill Vault)', category: 'skill' };
  }
  if (/(?:^|[-_\s])xai(?:[-_\s]|$)|grok/i.test(combined)) {
    return { secret_key: 'ext:xai-api:XAI_API_KEY', provider_label: 'xAI Grok API (Skill Vault)', category: 'skill' };
  }
  if (/openai/i.test(combined)) {
    return { secret_key: 'ext:openai-api:OPENAI_API_KEY', provider_label: 'OpenAI API (Skill Vault)', category: 'skill' };
  }
  return null;
}

/**
 * Explicit user-initiated Key & Service Upgrade Discovery (`0` boot calls; ONLY runs when user clicks "Find Existing Keys").
 * - Enumerates macOS Keychain PUBLIC labels (`security dump-keychain` without `-g`, so 0 unsolicited OS popups during scan;
 *   native macOS Touch ID / Keychain permission prompt triggers ONLY when the user clicks "Unlock & Test" on a chosen entry!).
 * - Also checks process.env, shell dotfiles (`~/.zshrc`, `~/.bashrc`, `~/.env`), local AI configs, and Linux `secret-tool`.
 */
export function discoverExistingApiKeys({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  scanKeychain = true,
  keychainDumpOverride = undefined,
  extraFiles = [],
  secretToolBin = undefined,
} = {}) {
  const found = [];
  const seenValues = new Set();
  const seenKeychainRefs = new Set();

  const addValueCandidate = (secretKey, providerLabel, rawVal, sourceLabel, category = 'core') => {
    const clean = String(rawVal || '').trim().replace(/^['"]|['"]$/g, '').trim();
    if (!clean || isLikelyPlaceholderKey(clean)) return;
    if (secretKey === 'openrouter_api_key' && !/^sk-or-(?:v1-)?[A-Za-z0-9_-]{16,}$/.test(clean)) return;
    if (secretKey === 'tavily_api_key' && !/^tvly-[A-Za-z0-9_-]{12,}$/.test(clean)) return;
    if ((secretKey === 'brave_search_api_key' || secretKey === 'exa_api_key') && !/^[A-Za-z0-9_-]{16,128}$/.test(clean)) return;
    const dedupeKey = `${secretKey}::${clean}`;
    if (seenValues.has(dedupeKey)) return;
    seenValues.add(dedupeKey);
    found.push({
      secret_key: secretKey,
      provider_label: providerLabel,
      category,
      benefit_note: SERVICE_BENEFIT_NOTES[secretKey] || 'Locks into VOOL OS Keychain for secure local tool use.',
      raw_value: clean,
      masked_preview: maskDiscoveredSecret(clean),
      source_label: sourceLabel,
      requires_os_unlock: false,
      keychain_service: null,
      keychain_account: null,
    });
  };

  const addLockedKeychainCandidate = ({ secretKey, providerLabel, category, service, account }) => {
    const refKey = `${service}::${account}::${secretKey}`;
    if (seenKeychainRefs.has(refKey)) return;
    seenKeychainRefs.add(refKey);
    found.push({
      secret_key: secretKey,
      provider_label: providerLabel,
      category: category || 'core',
      benefit_note: SERVICE_BENEFIT_NOTES[secretKey] || 'Locks into VOOL OS Keychain for secure local tool use.',
      raw_value: null,
      masked_preview: '🔒 Locked in macOS Keychain',
      source_label: `macOS Keychain (${service}${account ? ` / ${account}` : ''})`,
      requires_os_unlock: true,
      keychain_service: service,
      keychain_account: account,
    });
  };

  // 1. Inherited environment variables
  for (const [envName, secretKey, providerLabel, category] of ENV_DISCOVERY_SPECS) {
    if (env && typeof env[envName] === 'string' && env[envName].trim()) {
      addValueCandidate(secretKey, providerLabel, env[envName], `Environment ($${envName})`, category);
    }
  }

  // 2. Shell profiles & local AI config files in user home directory (read-only, <= 128 KB, regular files only)
  const relCandidates = [
    '.zshrc',
    '.zprofile',
    '.zshenv',
    '.bashrc',
    '.bash_profile',
    '.profile',
    '.env',
    path.join('.config', 'openrouter', 'config.json'),
    path.join('.config', 'openrouter', '.env'),
    path.join('.hermes', '.env'),
    path.join('.openclaw', '.env'),
  ];
  const fileList = [
    ...relCandidates.map((rel) => ({ path: path.join(homeDir, rel), label: `~/${rel.replace(/\\/g, '/')}` })),
    ...(Array.isArray(extraFiles) ? extraFiles : []),
  ];

  const envLinePatterns = ENV_DISCOVERY_SPECS.map(([envName, secretKey, providerLabel, category]) => [
    new RegExp(`^\\s*(?:export\\s+)?${envName}\\s*=\\s*([^\\r\\n#]+)`, 'gm'),
    secretKey,
    providerLabel,
    category,
  ]);

  for (const item of fileList) {
    try {
      if (!item?.path || !fs.existsSync(item.path)) continue;
      const st = fs.lstatSync(item.path);
      if (!st.isFile() || st.size <= 0 || st.size > 131072) continue;
      const txt = fs.readFileSync(item.path, 'utf8');
      for (const [re, secretKey, providerLabel, category] of envLinePatterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(txt)) !== null) {
          addValueCandidate(secretKey, providerLabel, m[1], item.label, category);
        }
      }
      if (item.path.endsWith('.json')) {
        const orJsonMatch = txt.match(/\bsk-or-v1-[A-Za-z0-9_-]{24,}\b/);
        if (orJsonMatch) addValueCandidate('openrouter_api_key', 'OpenRouter Cloud', orJsonMatch[0], item.label, 'core');
        const tvJsonMatch = txt.match(/\btvly-[A-Za-z0-9_-]{16,}\b/);
        if (tvJsonMatch) addValueCandidate('tavily_api_key', 'Tavily AI Search', tvJsonMatch[0], item.label, 'core');
      }
    } catch {
      // ignore unreadable files
    }
  }

  // 3. macOS Keychain Public Metadata (`security dump-keychain` without `-g` -> 0 popups until user clicks Unlock & Test!)
  //    and Linux Freedesktop Keyring (`secret-tool`)
  if (scanKeychain) {
    if (platform === 'darwin') {
      try {
        const dumpTxt =
          typeof keychainDumpOverride === 'string'
            ? keychainDumpOverride
            : execFileSync('/usr/bin/security', ['dump-keychain'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 4500,
                maxBuffer: 16 * 1024 * 1024,
              });
        for (const block of dumpTxt.split('keychain: ')) {
          const svc = decodeKeychainBlobAttr(block, 'svce');
          if (!svc) continue;
          const acc = decodeKeychainBlobAttr(block, 'acct');
          const match = classifyKeychainMetadataEntry(svc, acc);
          if (!match) continue;
          // VOOL's own legacy services (vool-goblin-foundation-*) belong to VOOL ACL -> read silently with 0 prompt if possible
          if (LEGACY_FALLBACK_SERVICE_NAMES.includes(svc) || /^vool-goblin-foundation-/i.test(svc)) {
            try {
              const args = ['find-generic-password', '-s', svc, ...(acc ? ['-a', acc] : []), '-w'];
              const val = execFileSync('/usr/bin/security', args, {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 2000,
              }).trim();
              if (val) {
                addValueCandidate(match.secret_key, match.provider_label, val, `macOS Keychain (${svc})`, match.category);
                continue;
              }
            } catch {
              // Fall back to explicit user-clicked OS Keychain unlock below
            }
          }
          addLockedKeychainCandidate({
            secretKey: match.secret_key,
            providerLabel: match.provider_label,
            category: match.category,
            service: svc,
            account: acc,
          });
        }
      } catch {
        // ignore unavailable keychain
      }
    } else if (platform === 'linux') {
      const stBin = secretToolBin !== undefined ? secretToolBin : detectLinuxSecretToolPath();
      if (stBin) {
        const voolServices = [DEFAULT_SERVICE_NAME, ...LEGACY_FALLBACK_SERVICE_NAMES, 'openrouter', 'exa', 'brave', 'tavily'];
        const keyDefs = [
          ['openrouter_api_key', 'OpenRouter Cloud'],
          ['api-key', 'OpenRouter Cloud'],
          ['exa_api_key', 'Exa AI Search'],
          ['brave_search_api_key', 'Brave Web Search'],
          ['tavily_api_key', 'Tavily AI Search'],
        ];
        for (const svc of voolServices) {
          for (const [accName, fallbackLabel] of keyDefs) {
            try {
              const val = execFileSync(stBin, ['lookup', 'service', svc, 'account', accName], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 1500,
              }).trim();
              if (val) {
                const match = classifyKeychainMetadataEntry(svc, accName) || {
                  secret_key: accName === 'api-key' ? 'openrouter_api_key' : accName,
                  provider_label: fallbackLabel,
                  category: 'core',
                };
                addValueCandidate(match.secret_key, match.provider_label, val, `Linux OS Keyring (${svc})`, match.category);
              }
            } catch {
              // absent
            }
          }
        }
      }
    }
  }

  // Sort core VOOL upgrades (OpenRouter, Brave, Tavily) first, then Skill Vault enhancements
  found.sort((a, b) => (a.category === b.category ? 0 : a.category === 'core' ? -1 : 1));
  return found;
}
