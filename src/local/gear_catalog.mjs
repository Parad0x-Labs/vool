/**
 * VOOL Goblin — 3-Gear Local Champion Catalog (`Low` · `Average` · `Big`) & Legacy Tier Compatibility
 *
 * Pure deterministic catalog (`0` OS/fs imports, `<= 400` LOC):
 *   1. `resolveLocalGear(envelope)` -> 1 Crown-Jewel Default Champion per Machine Gear (`qwen3.5:4b` [`qwen3.5:2b` `< 3.6 GiB`],
 *      `qwen3.5:9b`, `qwen3.8:27b`) + 1 collapsed Advanced Alternative (`gemma4:26b`, `qwen4:35b-a3b`, `gpt-oss:20b`, `qwen3.5:2b`).
 *   2. `buildLegacyTierCompat(envelope)` -> 100% backward-compatible top-level `tier_id`, `recommendations`, `pull_choices`,
 *      `best_pull_tag`, and `swap_warning` so locked `V1.0-3`, `V1.0-10`, `V1.0-18`, `V1.1-WIN-CUDA-1`, and `rc11` suites stay green.
 */

function fmtQuantHint(prefix, { isAppleSilicon = false, isCpuOnly = true, backend = '' } = {}, dual = false) {
  if (isAppleSilicon) return `${prefix} (${dual ? 'MLX 4-bit / GGUF Q4_K_M' : 'MLX 4-bit'})`;
  if (!isCpuOnly && (backend === 'cuda' || backend === 'cuda_unified')) return `${prefix} (GGUF Q4_K_M · CUDA)`;
  return `${prefix} (GGUF Q4_K_M)`;
}

export function resolveLocalGear(envelope) {
  const {
    gearId = 'low',
    isAppleSilicon = false,
    isCpuOnly = true,
    usableAcceleratorGib = 0,
    gpuVramGib = null,
    totalRamGbRounded = 8,
    gpuVramGbRounded = null,
    gpuProbe = {},
    asymmetricHostRamTight = false,
  } = envelope || {};
  const qOpts = { isAppleSilicon, isCpuOnly, backend: gpuProbe?.backend || '' };

  const hwDesc = isAppleSilicon
    ? `${totalRamGbRounded} GB Unified Memory`
    : !isCpuOnly && gpuVramGbRounded
      ? `${gpuVramGbRounded} GB ${gpuProbe?.gpuModel || 'Discrete GPU'} (${totalRamGbRounded} GB RAM)`
      : `${totalRamGbRounded} GB System RAM (CPU / iGPU)`;

  if (gearId === 'big') {
    const safeCtx = 32768;
    const champion = {
      tag: 'qwen3.8:27b',
      label: 'Qwen 3.8 27B (Big Gear Champion)',
      approx_size_gb: 16.5,
      safe_num_ctx: safeCtx,
      hybrid_escalate_tokens: Math.min(24576, Math.floor(safeCtx * 0.75)),
      mlx_hint: fmtQuantHint('Qwen3.8-27B', qOpts, true),
      note: `100% GPU-resident (~16.5 GB inside ${hwDesc}) with 32K context, native vision, thinking & 19-tool coding reliability.`,
    };
    const advanced =
      usableAcceleratorGib >= 38.0
        ? {
            tag: 'qwen4:35b-a3b',
            label: 'Qwen 4 35B-A3B (Ultra-Fast 3B-Active MoE)',
            approx_size_gb: 34.4,
            note: 'Frontier-class 35B MoE (~34.4 GB) activating only 3B params per token for blistering workstation speed.',
          }
        : {
            tag: 'gemma4:26b',
            label: 'Gemma 4 26B (Fast 3.8B-Active Speed MoE)',
            approx_size_gb: 17.4,
            note: 'High-throughput 26B MoE (~17.4 GB, 3.8B active/token) for 55–80 tok/s local coding & synthesis.',
          };
    return {
      gear_id: 'big',
      gear_label: 'Big Gear',
      gear_badge: `Big Gear · ${hwDesc}`,
      usable_accelerator_gib: usableAcceleratorGib,
      champion,
      advanced_alternative: advanced,
      expectation_note:
        'Big Gear runs 27B–35B coding, vision & 32K multi-file tool loops 100% locally ($0). Enable VOOL Hybrid anytime to escalate >24K repo-wide refactors to VOOL Mind.',
    };
  }

  if (gearId === 'average') {
    const safeCtx = usableAcceleratorGib >= 9.0 ? 16384 : 8192;
    const escalateTokens = Math.min(12288, Math.floor(safeCtx * 0.75));
    const champion = {
      tag: 'qwen3.5:9b',
      label: 'Qwen 3.5 9B (Average Gear Champion)',
      approx_size_gb: 6.1,
      safe_num_ctx: safeCtx,
      hybrid_escalate_tokens: escalateTokens,
      mlx_hint: fmtQuantHint('Qwen3.5-9B', qOpts, true),
      note: `100% GPU-resident (~6.1 GB inside ${hwDesc}) with ${Math.round(safeCtx / 1024)}K zero-spill context, vision, thinking & crisp tool calling.`,
    };
    const advanced =
      usableAcceleratorGib >= 18.5
        ? {
            tag: 'gemma4:26b',
            label: 'Gemma 4 26B (3.8B-Active MoE)',
            approx_size_gb: 17.4,
            note: 'Heavier 26B MoE (~17.4 GB) — close heavy apps first when running on 24 GB Unified / 20 GB GPUs.',
          }
        : usableAcceleratorGib >= 14.5
          ? {
              tag: 'gpt-oss:20b',
              label: 'gpt-oss 20B (Extra Local Depth)',
              approx_size_gb: 12.9,
              note: 'Optional 20B coding model (~12.9 GB) when you want deeper single-turn local reasoning.',
            }
          : {
              tag: 'qwen3.5:4b',
              label: 'Qwen 3.5 4B (Ultra-Light Multitasking)',
              approx_size_gb: 3.1,
              note: 'Ultra-light ~3.1 GB sibling when heavy games, browsers, or video editors are open.',
            };
    return {
      gear_id: 'average',
      gear_label: 'Average Gear',
      gear_badge: `Average Gear · ${hwDesc}`,
      usable_accelerator_gib: usableAcceleratorGib,
      champion,
      advanced_alternative: advanced,
      expectation_note:
        'Average Gear handles everyday coding, files, web research & single-image vision 100% locally ($0). Pair with VOOL Hybrid for >12K context or multi-file architecture.',
    };
  }

  const tinyDgpu = !isAppleSilicon && !isCpuOnly && usableAcceleratorGib > 0 && usableAcceleratorGib < 3.6;
  const lowSafeCtx = !isCpuOnly && !isAppleSilicon && Number(gpuVramGib || 0) >= 7.5 ? 12288 : 8192;
  const champion = tinyDgpu
    ? {
        tag: 'qwen3.5:2b',
        label: 'Qwen 3.5 2B (Compact Low-VRAM Champion)',
        approx_size_gb: 2.5,
        safe_num_ctx: 8192,
        hybrid_escalate_tokens: Math.min(6144, Math.floor(8192 * 0.75)),
        mlx_hint: fmtQuantHint('Qwen3.5-2B', qOpts, false),
        note: `Sized strictly for <= 4 GB VRAM (${hwDesc}) — ~2.5 GB weights stay 100% on GPU with zero PCIe lag.`,
      }
    : {
        tag: 'qwen3.5:4b',
        label: 'Qwen 3.5 4B (Low Gear Champion)',
        approx_size_gb: 3.1,
        safe_num_ctx: lowSafeCtx,
        hybrid_escalate_tokens: Math.min(6144, Math.floor(lowSafeCtx * 0.75)),
        mlx_hint: fmtQuantHint('Qwen3.5-4B', qOpts, true),
        note: isCpuOnly
          ? `Smooth CPU / integrated-GPU fit (~3.1 GB inside ${hwDesc}) — responsive everyday chat, vision & tools without machine swap.`
          : asymmetricHostRamTight
            ? `100% GPU-resident (~3.1 GB inside ${hwDesc}) — sized safely below Windows commit limit for zero desktop freeze.`
            : `100% GPU-resident (~3.1 GB inside ${hwDesc}) — fast everyday chat, vision & tool use with zero swap.`,
      };
  const advanced = tinyDgpu
    ? {
        tag: 'qwen3.5:4b',
        label: 'Qwen 3.5 4B (Standard 4B)',
        approx_size_gb: 3.1,
        note: 'Optional 4B (~3.1 GB) — may spill slightly onto system RAM on 4 GB GPUs.',
      }
    : usableAcceleratorGib >= 6.4
      ? {
          tag: 'qwen3.5:9b',
          label: 'Qwen 3.5 9B (Heavier 9B)',
          approx_size_gb: 6.1,
          note: 'Optional 9B (~6.1 GB) — close heavy apps first to avoid swap or commit pressure.',
        }
      : {
          tag: 'qwen3.5:2b',
          label: 'Qwen 3.5 2B (Ultra-Fast Featherweight)',
          approx_size_gb: 2.5,
          note: 'Featherweight ~2.5 GB sibling for maximum battery life and instant replies.',
        };

  return {
    gear_id: 'low',
    gear_label: 'Low Gear',
    gear_badge: `Low Gear · ${hwDesc}`,
    usable_accelerator_gib: usableAcceleratorGib,
    champion,
    advanced_alternative: advanced,
    expectation_note:
      'Low Gear runs fast private chat, notes, file edits & quick scripts at $0 locally. Use VOOL Hybrid ($5 VOOL Spark) whenever you want frontier coding & deep multi-file power.',
  };
}

export function buildLegacyTierCompat(envelope) {
  const {
    platform, isAppleSilicon, isCpuOnly, totalRamGib, totalRamGbRounded,
    gpuProbe, gpuVramGib, gpuVramGbRounded,
  } = envelope;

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
    const qOpts = { isAppleSilicon, isCpuOnly, backend: gpuProbe?.backend || '' };
    const budgetGib = isAppleSilicon ? totalRamGib : gpuVramGib;
    const wddmTight8Gb =
      platform === 'win32' && !isAppleSilicon && (budgetGib < 9.5 || (typeof gpuProbe.vramFreeBytes === 'number' && gpuProbe.vramFreeBytes / 1024 ** 3 < 7.3 && budgetGib < 9.5));
    const memDesc = isAppleSilicon ? `${totalRamGbRounded} GB Unified Memory` : `${gpuVramGbRounded} GB ${gpuProbe.backend === 'cuda' ? 'CUDA' : 'GPU'} VRAM (${totalRamGbRounded} GB RAM)`;
    if (budgetGib < (isAppleSilicon ? 12 : 7.5) || (!isAppleSilicon && totalRamGib < 11.5 && budgetGib < 11.5) || wddmTight8Gb) {
      tierId = 'under_12gb';
      tierLabel = `< 12 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:4b', alternate_tag: 'gemma4:e2b', lmstudio_hint: fmtQuantHint('Qwen3.5-4B', qOpts, true), approx_size_gb: 3.1, label: 'Fast Everyday', note: 'Responsive everyday chat & tool use (~3.1 GB)' };
      deepCoding = { tag: 'qwen3.5:9b', alternate_tag: null, lmstudio_hint: fmtQuantHint('Qwen3.5-9B', qOpts, true), approx_size_gb: 6.1, label: 'Deep / Coding (slower)', note: 'Tight VRAM/RAM fit (~6.1 GB) — close heavy apps while running' };
      swapWarning = 'Tight memory tier: stick to <= 4.5 GB quantized weights to avoid swap or PCIe spillover slowdowns.';
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Smooth & Zero-Lag Fit', tag: 'qwen3.5:4b', alternate_tag: 'gemma4:e2b', alternate_size_gb: 4.3, mlx_hint: fmtQuantHint('Qwen3.5-4B', qOpts, false), approx_size_gb: 3.1, primary: true, optional_heavy: false, note: '100% GPU-resident (~3.1 GB) — crisp Qwen 3.5 tool-calling & chat with zero swap or machine lag' },
        { id: 'optional_heavy', badge: 'Optional Heavy · May Spill or Lag', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: fmtQuantHint('Qwen3.5-9B', qOpts, false), approx_size_gb: 6.1, primary: false, optional_heavy: true, note: 'Optional heavier model (~6.1 GB) — close heavy apps first; could spill/swap and slow multitasking' },
      ];
    } else if (budgetGib < (isAppleSilicon ? 20 : 11.5)) {
      tierId = '12_to_20gb';
      tierLabel = `12–20 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:9b', alternate_tag: null, lmstudio_hint: fmtQuantHint('Qwen3.5-9B', qOpts, true), approx_size_gb: 6.1, label: 'Fast Everyday', note: 'Fast everyday reasoning & agentic tools (~6.1 GB)' };
      deepCoding = { tag: 'gemma4:12b', alternate_tag: 'devstral-small-2:24b', lmstudio_hint: fmtQuantHint('Gemma4-12B', qOpts, true), approx_size_gb: 7.5, label: 'Deep / Coding', note: 'Gemma 4 12B coding, tools & vision (~7.5 GB)' };
      swapWarning = isAppleSilicon
        ? 'Keep local weights <= 10 GB on 16 GB Unified Memory so OS + KV context stay out of swap.'
        : `Sized to stay 100% inside your ${gpuVramGbRounded} GB GPU VRAM without spilling onto slower system RAM.`;
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: fmtQuantHint('Qwen3.5-9B', qOpts, false), approx_size_gb: 6.1, primary: true, optional_heavy: false, note: `100% GPU-resident (~6.1 GB weights) — fast daily reasoning, coding & multi-tool use inside ${memDesc}` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Gemma 4 12B Coding & Vision', tag: 'gemma4:12b', alternate_tag: null, mlx_hint: fmtQuantHint('Gemma4-12B', qOpts, false), approx_size_gb: 7.5, primary: false, optional_heavy: true, note: 'Optional heavier 12B model (~7.5 GB) — tighter VRAM margin when heavy apps are open; test & use on demand' },
      ];
    } else if (budgetGib < (isAppleSilicon ? 30 : 19.5)) {
      tierId = '20_to_30gb';
      tierLabel = `20–30 GB Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.5:9b', alternate_tag: 'gemma4:12b', lmstudio_hint: fmtQuantHint('Qwen3.5-9B', qOpts, true), approx_size_gb: 6.1, label: 'Fast Everyday', note: 'Instantaneous everyday chat & multi-tool execution (~6.1 GB)' };
      deepCoding = { tag: 'gpt-oss:20b', alternate_tag: 'devstral-small-2:24b', lmstudio_hint: 'gpt-oss-20b (~12.9 GB) or Devstral-Small-2 24B (~14.1 GB)', approx_size_gb: 12.9, label: 'Deep / Coding', note: 'gpt-oss:20b (~12.9 GB) or devstral-small-2:24b (~14.1 GB)' };
      swapWarning = 'Avoid >= 20 GB model weights on 24 GB Unified / 16 GB VRAM — OS + KV cache require headroom to prevent swap/PCIe stalls.';
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: null, mlx_hint: fmtQuantHint('Qwen3.5-9B', qOpts, false), approx_size_gb: 6.1, primary: true, optional_heavy: false, note: `100% GPU-resident (~7.4 GB VRAM) — <1.5s prefill, crisp reasoning & agentic tools, leaves ${isAppleSilicon ? `${Math.max(12, totalRamGbRounded - 8)}+ GB` : 'ample VRAM'} free so your ${isAppleSilicon ? 'Mac' : 'GPU'} never lags` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Extra Depth (May Slow Multitasking)', tag: 'gpt-oss:20b', alternate_tag: 'gemma4:12b', alternate_size_gb: 7.5, mlx_hint: fmtQuantHint('gpt-oss-20b / Gemma4-12B', qOpts, false), approx_size_gb: 12.9, primary: false, optional_heavy: true, note: 'Optional heavier models (~7.5–13 GB) — could feel slower or cause system lag when browsers/IDEs are open; test & use only when you need extra depth' },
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
            { id: 'recommended', badge: '★ Recommended · Qwen 3.8 27B (100% GPU VRAM)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', alternate_size_gb: 6.1, mlx_hint: fmtQuantHint('Qwen3.8-27B', qOpts, false), approx_size_gb: 16.5, primary: true, optional_heavy: false, note: `100% GPU-resident inside ${memDesc} (~16.5 GB weights) — deep coding & multi-tool accuracy at full discrete GPU speed` },
            { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 3.5 35B (Tighter VRAM Fit)', tag: 'qwen3.5:35b', alternate_tag: 'devstral-small-2:24b', alternate_size_gb: 14.1, mlx_hint: fmtQuantHint('Qwen3.5-35B', qOpts, false), approx_size_gb: 20.6, primary: false, optional_heavy: true, note: 'Optional 35B weights (~20.6 GB) — uses nearly all 24 GB VRAM; switch on demand for heavy synthesis' },
          ]
        : [
            { id: 'recommended', badge: '★ Recommended · Fast & Balanced Reasoning (Zero Lag)', tag: 'qwen3.5:9b', alternate_tag: 'gemma4:12b', alternate_size_gb: 7.5, mlx_hint: fmtQuantHint('Qwen3.5-9B', qOpts, false), approx_size_gb: 6.1, primary: true, optional_heavy: false, note: '100% GPU-resident (~7.4 GB VRAM) — instant prefill, strong daily reasoning & coding tools, zero machine lag' },
            { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 3.8 27B Coding & Agentic (On Demand)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:35b', alternate_size_gb: 20.6, mlx_hint: fmtQuantHint('Qwen3.8-27B', qOpts, false), approx_size_gb: 16.5, primary: false, optional_heavy: true, note: 'Optional heavier 27B–35B models (~16.5–20.6 GB) — can use ~20 GB VRAM while IDEs/browsers are open; switch on demand' },
          ];
    } else {
      tierId = '60gb_plus';
      tierLabel = `64 GB+ Workstation Tier (${memDesc})`;
      fastEveryday = { tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', lmstudio_hint: fmtQuantHint('Qwen3.8-27B', qOpts, true), approx_size_gb: 16.5, label: 'Fast Everyday Flagship', note: 'Qwen 3.8 27B (~16.5 GB) — zero lag with 40+ GB headroom remaining' };
      deepCoding = { tag: 'qwen4:35b-a3b', alternate_tag: 'qwen3.5:35b', lmstudio_hint: fmtQuantHint('Qwen4-35B-A3B MoE', qOpts, true), approx_size_gb: 34.4, label: 'Deep / Coding MoE Flagship', note: 'Qwen 4 35B-A3B fast 3B-active MoE (~34.4 GB)' };
      pullChoices = [
        { id: 'recommended', badge: '★ Recommended · Qwen 3.8 27B Flagship (Zero Lag)', tag: 'qwen3.8:27b', alternate_tag: 'qwen3.5:9b', alternate_size_gb: 6.1, mlx_hint: fmtQuantHint('Qwen3.8-27B', qOpts, false), approx_size_gb: 16.5, primary: true, optional_heavy: false, note: `100% GPU-resident (~16.5 GB inside ${memDesc}) — flagship local coding & multi-step tool reliability with zero machine lag` },
        { id: 'optional_heavy', badge: 'Optional Heavy · Qwen 4 35B-A3B MoE (Max Local Brain)', tag: 'qwen4:35b-a3b', alternate_tag: 'qwen3.5:35b', alternate_size_gb: 20.6, mlx_hint: fmtQuantHint('Qwen4-35B-A3B', qOpts, false), approx_size_gb: 34.4, primary: false, optional_heavy: true, note: 'Optional Qwen 4 35B-A3B MoE (~34.4 GB) — frontier-class local MoE coding & reasoning for 64–128 GB+ rigs' },
      ];
    }
  }
  return { tierId, tierLabel, fastEveryday, deepCoding, swapWarning, pullChoices };
}
