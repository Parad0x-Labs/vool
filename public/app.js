import { formatCompactUrlLabel, isSafeHttpUrl, renderMarkdownToFragment } from '/markdown.js';
import { renderChartOrSafeFallback } from '/charts.js';
import { createIcon } from '/icons.js';
import { appendVoolCloudTurnHeaderNodes } from '/vool_mind_pills.js';
import { buildVoolCloudRecoveryRow } from '/vool_recovery_card.js';
import { mountVoolSparkGiftUi } from '/vool_gift_ui.js';
import { isLegacyQwen25CoderModel, renderLegacyQwen25UpgradeNudge, renderLocalGearChoicesSection } from '/vool_local_gear.js';
import { createUpdateNotifierController } from '/vool_update_notifier.js';
import { initPaneResizers as mountPaneResizers, mountPinShortcutsAndAuditUi, renderCpQrSvg } from '/vool_qr_and_resizers.js';
import { mountHelpAndBugReportUi } from '/vool_bug_report_ui.js';
import { buildAnchorTurnBar } from '/vool_anchor_ui.js';
import { applyCustomPaletteToDocument, createCustomPaletteSettingsController, installSystemThemeMediaListener } from '/vool_custom_palette.js';
import { createVerifiedCatalogController } from '/vool_verified_catalog.js';
import { adoptServerTurnIdInState, computeTurnDigestFromAppState, createOptimisticTurnRecord, mergeInFlightOptimisticTurns, reconcileTranscriptContainer, removeOptimisticTurnFromState } from '/vool_transcript_reconciler.js';
import { DIRECT_UI_SPECS, applyDirectProviderStatusPill, buildDirectFreeTierOnboardingBox, focusDirectProviderSettingsInput, initDirectProvidersUi, isDirectProvider, isDirectProviderConfigured, syncDirectProviderLabelsAndCard, syncDirectRefreshModels } from '/vool_direct_providers.js';
import { mountVoolMigrateUi } from '/vool_migrate_ui.js';
let renderActionPinSettingsUi = () => {}, renderShortcutsSettingsUi = () => {};
import { UI_LANGUAGE_OPTIONS, applyDomTranslations, formatBytes, formatUsdMeter, formatUsdShort, getActiveUiLanguage, getBilingualDetectPrompt, normalizeUiLanguage, t } from '/i18n.js';
const STORAGE_DISCLOSURE_KEY = 'vool_forge_disclosure_v1';
const STORAGE_INSPECTOR_KEY = 'vool_forge_inspector_v1';
const STORAGE_QUEUE_KEY = 'vool_goblin_dispatch_queue_v1';
const STORAGE_DRAFTS_KEY = 'vool_goblin_drafts_v1';
const STORAGE_SELECTED_CHAT_KEY = 'vool_goblin_selected_chat_v1';
const STORAGE_SCROLL_KEY = 'vool_goblin_scroll_v1';
const STORAGE_DESIGN_KEY = 'vool_goblin_readability_design_v1';
const STORAGE_HIDE_CLOUD_BANNER_KEY = 'vool_goblin_hide_cloud_banner_v1';
const VALID_DESIGNS = new Set(['baseline', 'everyday', 'technical', 'adaptive']);
const IS_WINDOWS_UI = /\bWin(?:32|64|dows)\b/i.test(String(globalThis.navigator?.userAgent || globalThis.navigator?.platform || ''));
const HOST_DEVICE_NOUN = IS_WINDOWS_UI ? 'this PC' : 'this Mac';
const REVEAL_FILE_LABEL = IS_WINDOWS_UI ? 'Reveal in Explorer' : 'Reveal in Finder';
function isCloudBannerDismissed() {
  try { return localStorage.getItem(STORAGE_HIDE_CLOUD_BANNER_KEY) === '1'; } catch { return false; }
}
function setCloudBannerDismissed(hidden) {
  try {
    if (hidden) localStorage.setItem(STORAGE_HIDE_CLOUD_BANNER_KEY, '1');
    else localStorage.removeItem(STORAGE_HIDE_CLOUD_BANNER_KEY);
  } catch {}
}
function getVoolSparkFactState() {
  if (!state.voolCloudConfigured) return 'not_active';
  const p = state.voolCloudPass;
  if (!p) return state.voolCloudError ? 'error' : 'checking';
  const st = String(p.status || '').toLowerCase();
  if (st === 'unfunded' || st === 'revoked' || st === 'merged') return 'not_active';
  if (st === 'expired') return 'expired';
  if (st === 'exhausted' || Number(p.units_remaining ?? 0) <= 0) return 'paused_empty';
  if (p.tier === 'pro' && !p.no_time_throttles && Number(p.daily_fast_pct_remaining ?? 100) <= 0 && Number(p.frontier_bank_pct_remaining ?? 100) <= 0 && Number(p.burst_units_remaining ?? 0) <= 0) return 'paused_daily';
  return 'active';
}
function isVoolSparkUsable() { return getVoolSparkFactState() === 'active'; }
function getVoolSparkSelectLabel() {
  const fs = getVoolSparkFactState();
  return fs === 'active' ? 'VOOL Spark · Active' : fs === 'paused_empty' ? 'VOOL Spark · Paused (0 Credits)' : fs === 'paused_daily' ? 'VOOL Spark · Paused (Usage Limit)' : fs === 'expired' ? 'VOOL Spark · Expired' : fs === 'error' ? 'VOOL Spark · Offline' : fs === 'checking' ? 'VOOL Spark (Cloud)' : 'VOOL Spark · Not Active';
}
function syncVoolSparkStateBanner() {
  if (activeProvider() !== 'vool_cloud') return;
  const fs = getVoolSparkFactState();
  if (fs === 'active' || fs === 'checking') { setBanner(''); return; }
  const map = {
    paused_empty: ['VOOL Spark is paused (0 credits remaining) — top up to resume Cloud AI, or switch to Local Ollama.', 'Top Up VOOL Spark'],
    paused_daily: ['VOOL Spark daily usage limit reached — add VOOL Spark Burst to continue now, or switch to Local Ollama.', 'Add VOOL Spark'],
    expired: ['Your VOOL Spark pass has expired — top up to reactivate Cloud AI, or switch to Local Ollama.', 'Renew VOOL Spark'],
    error: [`VOOL Spark status check failed (${state.voolCloudError || 'offline'}) — retry or switch to Local Ollama.`, 'Open VOOL Spark'],
    not_active: ['VOOL Spark isn’t active yet — activate credits to use Cloud AI, or switch back to Local Ollama.', state.voolCloudPass?.status === 'unfunded' ? 'Activate VOOL Spark' : 'Get VOOL Spark'],
  };
  const [msg, actionLabel] = map[fs] || map.not_active;
  setBanner(msg, { actionLabel, onAction: () => openCloudPassDialog() });
}
function syncCloudBannerVisibility() {
  const dismissed = isCloudBannerDismissed(), ap = activeProvider(), directSp = DIRECT_UI_SPECS[ap];
  const vcActive = ap === 'vool_cloud' && isVoolSparkUsable();
  const shouldShow = (ap === 'openrouter' || vcActive || Boolean(directSp)) && state.activeView === 'chat' && !dismissed;
  if (els.cloudBanner) {
    els.cloudBanner.classList.toggle('hidden', !shouldShow);
    const txt = els.cloudBanner.querySelector('.cloud-banner-text');
    if (txt) txt.textContent = ap === 'vool_cloud' ? 'VOOL Spark Cloud: Messages use VOOL Mind in the cloud. Your private local memory stays on this device.' : directSp ? `Cloud mode (${directSp.label} Direct): Messages in this chat are sent directly to ${directSp.label}. Your private local memory stays on this device.` : 'Cloud mode (OpenRouter): Messages in this chat are sent to OpenRouter. Your private local memory stays on this device.';
  }
  if (els.restoreCloudBannerBtn) els.restoreCloudBannerBtn.classList.toggle('hidden', !dismissed);
}
function loadSelectedChatId() {
  try {
    const raw = sessionStorage.getItem(STORAGE_SELECTED_CHAT_KEY);
    return raw && typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch { return null; }
}
function saveSelectedChatId(chatId) {
  const cleanId = chatId && typeof chatId === 'string' && chatId.trim() ? chatId.trim() : null;
  try {
    if (cleanId) sessionStorage.setItem(STORAGE_SELECTED_CHAT_KEY, cleanId);
    else sessionStorage.removeItem(STORAGE_SELECTED_CHAT_KEY);
  } catch {}
  try {
    const curUrl = new URL(window.location.href);
    if (curUrl.searchParams.has('chat') && curUrl.searchParams.get('embed') !== '1') {
      if (cleanId) curUrl.searchParams.set('chat', cleanId);
      else curUrl.searchParams.delete('chat');
      window.history.replaceState(null, '', curUrl.toString());
    }
  } catch {}
}
function loadSavedScrollByChat() {
  try {
    const raw = sessionStorage.getItem(STORAGE_SCROLL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function saveScrollByChatToStorage() {
  try {
    sessionStorage.setItem(STORAGE_SCROLL_KEY, JSON.stringify(state.scrollByChat || {}));
  } catch {
  }
}
function loadSavedDrafts() {
  try {
    const raw = sessionStorage.getItem(STORAGE_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function saveDraftsToStorage() {
  try {
    sessionStorage.setItem(STORAGE_DRAFTS_KEY, JSON.stringify(state.draftsByChat || {}));
  } catch {
  }
}
const URL_PARAMS = new URLSearchParams(window.location.search);
const IS_EMBED = URL_PARAMS.get('embed') === '1';
if (IS_EMBED) {
  document.documentElement.dataset.embed = '1';
}
function resolveInitialDesign() {
  const fromUrl = (URL_PARAMS.get('design') || '').trim().toLowerCase();
  if (VALID_DESIGNS.has(fromUrl)) return fromUrl;
  return 'everyday';
}
function resolveDefaultInspectorForDesign(design) {
  const fromUrl = (URL_PARAMS.get('inspector') || '').trim().toLowerCase();
  if (fromUrl === 'open' || fromUrl === '1') return true;
  if (fromUrl === 'closed' || fromUrl === '0') return false;
  if (design === 'everyday' || design === 'adaptive') return false;
  return true;
}
function loadSavedQueue() {
  try {
    const raw = localStorage.getItem(STORAGE_QUEUE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [cid, arr] of Object.entries(parsed)) {
      if (!Array.isArray(arr)) continue;
      clean[cid] = arr
        .filter((it) => it && typeof it.text === 'string')
        .slice(0, 20)
        .map((it) => ({
          id: String(it.id || `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
          text: String(it.text),
          attachmentIds: Array.isArray(it.attachmentIds) ? it.attachmentIds.map(String) : [],
          attachmentNames: Array.isArray(it.attachmentNames) ? it.attachmentNames.map(String) : [],
          createdAt: it.createdAt || new Date().toISOString(),
        }));
    }
    return clean;
  } catch {
    return {};
  }
}
function saveQueueToStorage() {
  try {
    const clean = {};
    for (const [cid, arr] of Object.entries(state.queueByChat || {})) {
      if (!Array.isArray(arr) || arr.length === 0) continue;
      clean[cid] = arr.map((it) => ({
        id: it.id,
        text: it.text || '',
        attachmentIds: Array.isArray(it.attachmentIds) ? it.attachmentIds : [],
        attachmentNames: Array.isArray(it.attachmentNames) ? it.attachmentNames : [],
        createdAt: it.createdAt || new Date().toISOString(),
      }));
    }
    localStorage.setItem(STORAGE_QUEUE_KEY, JSON.stringify(clean));
  } catch {
  }
}
const STORAGE_VOOL_CARDS_KEY = 'vool_card_edits_v1';
function loadSavedVoolCardEdits() {
  try { const p = JSON.parse(localStorage.getItem(STORAGE_VOOL_CARDS_KEY) || '{}'); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; }
}
function saveVoolCardEdits() {
  try {
    const entries = Object.entries(state.voolCardEdits || {});
    state.voolCardEdits = entries.length > 200 ? Object.fromEntries(entries.slice(entries.length - 200)) : state.voolCardEdits || {};
    localStorage.setItem(STORAGE_VOOL_CARDS_KEY, JSON.stringify(state.voolCardEdits));
  } catch {}
}
const state = {
  providerModels: { ollama: [], local_openai: [], openrouter: [], vool_cloud: [] }, providerModelsFetched: { ollama: false, local_openai: false, openrouter: false, vool_cloud: false }, providerModelsInFlight: { ollama: null, local_openai: null, openrouter: null, vool_cloud: null }, bootCompleted: false, optimisticTurnsByChat: new Map(), runningModels: [], ollamaOk: false, ollamaError: null,
  ollamaUrl: '', ollamaVersion: null, localOpenAiOk: false, localOpenAiError: null,
  localOpenAiUrl: 'http://127.0.0.1:1234/v1', openRouterConfigured: false, openRouterError: null,
  voolCloudConfigured: false, voolCloudError: null, voolCloudPass: null, voolCloudWallets: [], voolCloudSelectedTier: 'pro', voolCloudCustomAmountUsdc: 55, voolCloudCustomConfig: null, voolCloudIntent: null, hardwareAdvice: null,
  hardwareAdviceLoading: false, setupScanResult: null, modelStorage: null, setupScanInFlight: false, setupInitialScanDone: false,
  setupStartEngineInFlight: false, setupInlineKeySaving: false, setupLastFocusScanAt: 0, setupPullInFlight: false,
  setupPullModel: '', setupPullApproxGb: 0, setupPullStatus: '', setupPullBytesText: '', setupPullPercent: null,
  setupPullAbort: null, setupPullQueue: [], setupSelectedModelsDir: '', setupUserPickedDrive: false, setupKeyScanInFlight: false, setupKeyScanDone: false, setupKeyScanError: '',
  setupKeyStorageTarget: '', setupDiscoveredKeys: [], setupShowKeychainCmd: false, dismissedGpuSpillModel: '',
  updateInfo: null, updateDownloaded: null, updateDownloading: false, updateError: null, activeTxReceipt: null,
  secretsStatus: null, milestoneBEnabled: false,
  labFlags: { continuity: false, selfAwareness: false, evidenceLedger: false, appearanceTool: false },
  cloudPricingReference: null, settings: null, localePreferences: null, detectedBannerLang: null, provenance: null,
  paths: null, chats: [], activeChatId: null, activeChat: null,
  configuredIdentity: { assistant_name: null, user_name: null }, turns: [], activeOwner: null, workspaceGrant: null,
  pendingPlans: [], plansByTurn: {}, planUiState: {}, toolCallsByTurn: {}, pendingAttachments: [], attachmentsByTurn: {},
  workspaceTree: { bound: false, exists: false, workspace_root: null, git_status: null, entries: [] },
  workspaceGitStatus: null, deletions: [], selectedPreviewPath: null, selectedPreviewData: null, liveShellOutputs: {},
  voolCardEdits: loadSavedVoolCardEdits(),
  draftsByChat: loadSavedDrafts(), scrollByChat: loadSavedScrollByChat(), draftRevision: 0, submitInFlight: false,
  queueByChat: loadSavedQueue(), queuePausedByChat: {}, chatRuntimeById: {}, liveTurnsByChat: {},
  unreadCompletedChats: new Set(), unreadFailedChats: new Set(), scheduler: null, eventSource: null,
  eventSourceConnectedOnce: false, syncSeq: 0, pendingActiveSyncTimer: null, liveRenderTimer: null, dispatchLog: [],
  expandedThinkingKeys: new Set(), turnFeedback: {}, turnFeedbackReason: {}, turnFeedbackSavedBadge: {}, notifications: [],
  unreadNotificationsCount: 0, lastSyncedDockCount: -1, everydayOpenMenuTurnId: null, everydayMenuDropup: false,
  everydayOpenDrawers: new Set(), cookingDemoTimer: null, userDetachedScroll: false, streaming: false, streamAbort: null,
  activeStreamPromise: null, userInitiatedStop: false, stopAndSendInFlight: false, uploadsInFlight: 0,
  bannerScope: null, bannerSeq: 0, bannerAutoTimer: null, activeView: 'chat',
  activeSettingsTab: 'model', extensions: [], extensionsSummary: null, skillsFolderInfo: null, orPickerOpen: false,
  orPickerSearch: '', orPickerOpenGroups: new Set(), orPickerActiveIndex: -1, cmdActiveIndex: 0, explorerFilter: '', settingsFilter: '',
  disclosure: ['everyday', 'detailed', 'forensic'].includes(URL_PARAMS.get('disclosure')) ? URL_PARAMS.get('disclosure') : loadSavedPref(STORAGE_DISCLOSURE_KEY, 'detailed'),
  design: resolveInitialDesign(), inspectedTurnId: null,
  appearanceOverrides: { theme: ['dark', 'light', 'system'].includes(URL_PARAMS.get('theme')) ? URL_PARAMS.get('theme') : null, accent: ['amber', 'steel', 'emerald', 'violet', 'baby_pink'].includes(URL_PARAMS.get('accent')) ? URL_PARAMS.get('accent') : null, fontScale: ['95', '100', '110'].includes(URL_PARAMS.get('scale')) ? Number(URL_PARAMS.get('scale')) : null, },
  explorerCollapsed: URL_PARAMS.get('explorer') === 'closed',
  inspectorOpen: URL_PARAMS.has('inspector') ? resolveDefaultInspectorForDesign(resolveInitialDesign()) : IS_EMBED ? resolveDefaultInspectorForDesign(resolveInitialDesign()) : loadSavedPref(STORAGE_INSPECTOR_KEY, resolveDefaultInspectorForDesign(resolveInitialDesign()) ? '1' : '0') !== '0',
  mobileDrawerOpen: false, mobileInspectorOpen: URL_PARAMS.get('inspector') === 'open' && window.innerWidth <= 1120,
};
function logDispatchEvent(event, detail = {}) {
  const entry = { ts: new Date().toISOString(), event, ...detail };
  state.dispatchLog.push(entry);
  if (state.dispatchLog.length > 200) state.dispatchLog.shift();
  try {
    window.__goblinDispatchLog = state.dispatchLog;
  } catch {
  }
}
function loadSavedPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v !== null ? v : fallback;
  } catch {
    return fallback;
  }
}
function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
  }
}
const $id = (id) => document.getElementById(id);
const els = {
  shell: $id('forge-shell'), railChatBtn: $id('rail-chat-btn'), railInspectorBtn: $id('rail-inspector-btn'),
  railFilesBtn: $id('rail-files-btn'), railMemoryBtn: $id('rail-memory-btn'), railExtensionsBtn: $id('rail-extensions-btn'),
  railCmdBtn: $id('rail-cmd-btn'), railSparkBtn: $id('rail-spark-btn'), railHelpBtn: $id('rail-help-btn'), railSettingsBtn: $id('rail-settings-btn'),
  railThemeBtn: $id('rail-theme-btn'), explorerFilter: $id('explorer-filter'), explorerCloseMobileBtn: $id('explorer-close-mobile-btn'),
  sessionsCount: $id('sessions-count'), chatList: $id('chat-list'), archivedChatsDetails: $id('archived-chats-details'),
  archivedCount: $id('archived-count'), archivedChatList: $id('archived-chat-list'), newChatBtn: $id('new-chat-btn'),
  explorerWsDetails: $id('explorer-ws-details'), expWsLabel: $id('exp-ws-label'), expWsCount: $id('exp-ws-count'),
  expWsBindBtn: $id('exp-ws-bind-btn'), explorerFilesList: $id('explorer-files-list'), explorerVaultDetails: $id('explorer-vault-details'),
  vaultCount: $id('vault-count'), explorerVaultList: $id('explorer-vault-list'), mainPane: $id('main-pane'),
  toggleExplorerBtn: $id('toggle-explorer-btn'), toggleInspectorBtn: $id('toggle-inspector-btn'), inspectorCloseBtn: $id('inspector-close-btn'),
  inspectorStatusPill: $id('inspector-status-pill'), inspectorBody: $id('inspector-body'), providerSelect: $id('provider-select'),
  providerStatusPill: $id('provider-status-pill'), providerStatusLabel: $id('provider-status-label'), voolCloudFuelPill: $id('vool-cloud-fuel-pill'), orSettingsStatusPill: $id('or-settings-status-pill'),
  orSettingsStatusLabel: $id('or-settings-status-label'), modelSelect: $id('model-select'), orModelPickerWrap: $id('or-model-picker-wrap'),
  orModelPickerBtn: $id('or-model-picker-btn'), orPickerBtnLabel: $id('or-picker-btn-label'), orPickerBtnPrice: $id('or-picker-btn-price'),
  orModelPickerPanel: $id('or-model-picker-panel'), orPickerSearch: $id('or-picker-search'), orPickerCount: $id('or-picker-count'),
  orPickerList: $id('or-picker-list'), modelMetaPill: $id('model-meta-pill'), cloudChatMeter: $id('cloud-chat-meter'),
  copyAllBtn: $id('copy-all-btn'), updatePill: $id('update-pill'), brandVersionPill: $id('brand-version-pill'), brandUpdateTarget: $id('brand-update-target'), refreshModelsBtn: $id('refresh-models-btn'),
  cloudBanner: $id('cloud-banner'), langDetectBanner: $id('lang-detect-banner'), langDetectNative: $id('lang-detect-native'),
  langDetectEnglish: $id('lang-detect-english'), langDetectAcceptBtn: $id('lang-detect-accept-btn'), langDetectDeclineBtn: $id('lang-detect-decline-btn'),
  dismissCloudBannerBtn: $id('dismiss-cloud-banner-btn'), restoreCloudBannerBtn: $id('restore-cloud-banner-btn'), returnLocalBtn: $id('return-local-btn'),
  statusBanner: $id('status-banner'), viewChat: $id('view-chat'), viewFiles: $id('view-files'),
  viewMemory: $id('view-memory'), viewSettings: $id('view-settings'), filesWorkbenchContent: $id('files-workbench-content'),
  filesRefreshBtn: $id('files-refresh-btn'), filesBindBtn: $id('files-bind-btn'), filesBackBtn: $id('files-back-btn'),
  memoryViewContent: $id('memory-view-content'), memoryBackBtn: $id('memory-back-btn'), settingsViewHeading: $id('settings-view-heading'),
  settingsFilter: $id('settings-filter'), settingsBackBtn: $id('settings-back-btn'), settingsForm: $id('settings-form'),
  settingsCancelBtn: $id('settings-cancel-btn'), messagesScroll: $id('messages-scroll'), messagesInner: $id('messages-inner'),
  jumpLatestBtn: $id('jump-latest-btn'), slotQueueNotice: $id('slot-queue-notice'), dispatchQueueBar: $id('dispatch-queue-bar'),
  pendingAttachments: $id('pending-attachments'), fileInput: $id('file-input'), attachBtn: $id('attach-btn'),
  composerForm: $id('composer-form'), composerInput: $id('composer-input'), sendBtn: $id('send-btn'),
  stopBtn: $id('stop-btn'), stopAndSendBtn: $id('stop-and-send-btn'), composerHint: $id('composer-hint'),
  forgeStatusbar: $id('forge-statusbar'), forgeStatusbarContent: $id('forge-statusbar-content'), statusWsText: $id('status-ws-text'),
  statusGitBadge: $id('status-git-badge'), statusPermBtn: $id('status-perm-btn'), statusExtBtn: $id('status-ext-btn'),
  statusRuntimeText: $id('status-runtime-text'), statusUnfoldBtn: $id('status-unfold-btn'), resizerExplorer: $id('resizer-explorer'),
  resizerInspector: $id('resizer-inspector'), resizerSessions: $id('resizer-sessions'), toolsControls: $id('tools-controls'),
  toolsToggle: $id('tools-toggle'), webToggleChip: $id('web-toggle-chip'), webToggle: $id('web-toggle'),
  thinkModeBtn: $id('think-mode-btn'), workspacePill: $id('workspace-pill'), workspaceGitPill: $id('workspace-git-pill'),
  deleteDialog: $id('delete-dialog'), deleteDialogBody: $id('delete-dialog-body'), renameDialog: $id('rename-dialog'),
  renameForm: $id('rename-form'), renameInput: $id('rename-input'), renameCancelBtn: $id('rename-cancel-btn'),
  renameSaveBtn: $id('rename-save-btn'), workspaceDialog: $id('workspace-dialog'), workspaceCloseX: $id('workspace-close-x'),
  workspaceDialogContent: $id('workspace-dialog-content'), onboardingDialog: $id('onboarding-dialog'), onboardingCloseX: $id('onboarding-close-x'),
  onboardingDialogContent: $id('onboarding-dialog-content'), settingDefaultWorkspace: $id('setting-default-workspace'), settingDefaultWsBrowse: $id('setting-default-ws-browse'),
  settingDefaultWsClear: $id('setting-default-ws-clear'), settingPermissionMode: $id('setting-permission-mode'), openOnboardingBtn: $id('open-onboarding-btn'),
  cmdPaletteDialog: $id('cmd-palette-dialog'), cmdCloseX: $id('cmd-close-x'), cmdSearchInput: $id('cmd-search-input'),
  cmdList: $id('cmd-list'), updateDialog: $id('update-dialog'), updateDialogTitle: $id('update-dialog-title'),
  updateDialogCloseX: $id('update-dialog-close-x'), updateDialogContent: $id('update-dialog-content'), settingDefaultProvider: $id('setting-default-provider'),
  settingDefaultModel: $id('setting-default-model'), settingTemperature: $id('setting-temperature'), settingMaxOutput: $id('setting-max-output'),
  settingTheme: $id('setting-theme'), settingUiLanguage: $id('setting-ui-language'), settingAppearanceAccent: $id('setting-appearance-accent'),
  settingAppearanceDensity: $id('setting-appearance-density'), settingAppearanceFontScale: $id('setting-appearance-font-scale'), resetAppearanceBtn: $id('reset-appearance-btn'), customPaletteMount: $id('custom-palette-mount'),
  settingSystemPrompt: $id('setting-system-prompt'), settingShowThinking: $id('setting-show-thinking'), settingThinkMode: $id('setting-think-mode'),
  settingDefaultTools: $id('setting-default-tools'), settingWebAccess: $id('setting-web-access'), settingSearchAdapter: $id('setting-search-adapter'),
  settingSearchEndpoint: $id('setting-search-endpoint'), settingMaxToolSteps: $id('setting-max-tool-steps'), settingCloudConcurrency: $id('setting-cloud-concurrency'),
  settingLocalOpenAiUrl: $id('setting-local-openai-url'), settingOpenRouterUrl: $id('setting-openrouter-url'), settingProviderPromptCaching: $id('setting-provider-prompt-caching'),
  settingCheckUpdates: $id('setting-check-updates'), checkUpdatesNowBtn: $id('check-updates-now-btn'), updateCheckStatus: $id('update-check-status'),
  extOverheadBanner: $id('ext-overhead-banner'), extStatusMsg: $id('ext-status-msg'), extOpenSkillsDirBtn: $id('ext-open-skills-dir-btn'),
  extScanSkillsBtn: $id('ext-scan-skills-btn'), extSkillsDirPath: $id('ext-skills-dir-path'), extDiscoveredSkills: $id('ext-discovered-skills'),
  extQuickCreateDetails: $id('ext-quick-create-details'), extNewSkillId: $id('ext-new-skill-id'), extNewSkillName: $id('ext-new-skill-name'),
  extNewSkillDesc: $id('ext-new-skill-desc'), extNewSkillBody: $id('ext-new-skill-body'), extCreateSkillBtn: $id('ext-create-skill-btn'),
  extRegId: $id('ext-reg-id'), extRegKind: $id('ext-reg-kind'), extRegName: $id('ext-reg-name'),
  extSkillFields: $id('ext-skill-fields'), extRegPath: $id('ext-reg-path'), extRegBrowseBtn: $id('ext-reg-browse-btn'),
  extMcpFields: $id('ext-mcp-fields'), extRegCmd: $id('ext-reg-cmd'), extRegArgs: $id('ext-reg-args'),
  extRegCwd: $id('ext-reg-cwd'), extRegisterBtn: $id('ext-register-btn'), extRefreshBtn: $id('ext-refresh-btn'),
  extList: $id('ext-list'), openRouterKeyStatus: $id('openrouter-key-status'), openRouterKeyInput: $id('openrouter-key-input'),
  saveOpenRouterKeyBtn: $id('save-openrouter-key-btn'), clearOpenRouterKeyBtn: $id('clear-openrouter-key-btn'), searchKeyInput: $id('search-key-input'),
  saveSearchKeyBtn: $id('save-search-key-btn'), settingCtxOverride: $id('setting-ctx-override'), settingKeepAlive: $id('setting-keep-alive'),
  exportDiagBtn: $id('export-diag-btn'), verifyPqBtn: $id('verify-pq-btn'), pqProofBox: $id('pq-proof-box'),
  settingsDiagnostics: $id('settings-diagnostics'), settingsMemorySummary: $id('settings-memory-summary'), inspectorDownloadBtn: $id('inspector-download-btn'),
  auditExportDialog: $id('audit-export-dialog'), auditExportMeta: $id('audit-export-meta'), auditCancelBtn: $id('audit-cancel-btn'),
  auditDownloadMdBtn: $id('audit-download-md-btn'), auditDownloadJsonBtn: $id('audit-download-json-btn'), shortcutTriggerInput: $id('shortcut-trigger-input'),
  shortcutReplacementInput: $id('shortcut-replacement-input'), shortcutAddBtn: $id('shortcut-add-btn'), shortcutImportMacosBtn: $id('shortcut-import-macos-btn'),
  shortcutStatusMsg: $id('shortcut-status-msg'), shortcutList: $id('shortcut-list'), actionPinStatusBadge: $id('action-pin-status-badge'),
  actionPinCurrentInput: $id('action-pin-current-input'), actionPinNewInput: $id('action-pin-new-input'), actionPinSaveBtn: $id('action-pin-save-btn'),
  actionPinClearBtn: $id('action-pin-clear-btn'), actionPinMsg: $id('action-pin-msg'), txReceiptDialog: $id('tx-receipt-dialog'),
  txReceiptCloseX: $id('tx-receipt-close-x'), txReceiptCanvas: $id('tx-receipt-canvas'), txReceiptStatus: $id('tx-receipt-status'),
  txDownloadPngBtn: $id('tx-download-png-btn'), txCopyImageBtn: $id('tx-copy-image-btn'), txCopyShareBtn: $id('tx-copy-share-btn'),
  notifBellBtn: $id('notif-bell-btn'), notifBellIcon: $id('notif-bell-icon'), notifBellBadge: $id('notif-bell-badge'),
  notifPopover: $id('notif-popover'), notifClearAllBtn: $id('notif-clear-all-btn'), notifList: $id('notif-list'),
  reminderToastHost: $id('reminder-toast-host'), settingSoundAlerts: $id('setting-sound-alerts'), settingPhonePushMode: $id('setting-phone-push-mode'),
  settingPhoneNtfyServer: $id('setting-phone-ntfy-server'), settingPhonePushApprovals: $id('setting-phone-push-approvals'), phoneNtfySecretRow: $id('phone-ntfy-secret-row'),
  phoneTelegramSecretRow: $id('phone-telegram-secret-row'), phoneNtfyTopicInput: $id('phone-ntfy-topic-input'), savePhoneNtfyTopicBtn: $id('save-phone-ntfy-topic-btn'),
  clearPhoneNtfyTopicBtn: $id('clear-phone-ntfy-topic-btn'), phoneTgTokenInput: $id('phone-tg-token-input'), phoneTgChatInput: $id('phone-tg-chat-input'),
  savePhoneTgBtn: $id('save-phone-tg-btn'), clearPhoneTgBtn: $id('clear-phone-tg-btn'), testPhonePushBtn: $id('test-phone-push-btn'),
  phonePushStatus: $id('phone-push-status'), secretProviderSelect: $id('secret-provider-select'), secretCustomExtName: $id('secret-custom-ext-name'),
  verifySelectedKeyBtn: $id('verify-selected-key-btn'), refreshKeychainSecretsBtn: $id('refresh-keychain-secrets-btn'), secretVerifyFeedback: $id('secret-verify-feedback'), configuredKeysPills: $id('configured-keys-pills'),
  topbarLangSelect: $id('topbar-lang-select'), settingsTopLangSelect: $id('settings-top-lang-select'), helpSupportDialog: $id('help-support-dialog'),
  helpSupportCloseX: $id('help-support-close-x'), helpTabFaqBtn: $id('help-tab-faq-btn'), helpTabBugBtn: $id('help-tab-bug-btn'),
  helpPanelFaq: $id('help-panel-faq'), helpPanelBug: $id('help-panel-bug'), helpFaqSearch: $id('help-faq-search'),
  helpFaqToggleAllBtn: $id('help-faq-toggle-all-btn'), helpFaqCats: $id('help-faq-cats'), helpFaqAccordion: $id('help-faq-accordion'),
  bugReportScope: $id('bug-report-scope'), bugReportTitle: $id('bug-report-title'), bugReportNotes: $id('bug-report-notes'),
  bugReportPreview: $id('bug-report-preview'), bugReportRefreshBtn: $id('bug-report-refresh-btn'), bugReportStatus: $id('bug-report-status'),
  bugReportCopyBtn: $id('bug-report-copy-btn'), bugReportPublicGhLink: $id('bug-report-public-gh-link'), bugReportPrivateGhLink: $id('bug-report-private-gh-link'), bugReportSubmitBtn: $id('bug-report-submit-btn'),
};
if (IS_WINDOWS_UI) els.shortcutImportMacosBtn?.classList.add('hidden');
const customPaletteUi = createCustomPaletteSettingsController({ mountEl: els.customPaletteMount, accentSelectEl: els.settingAppearanceAccent, themeSelectEl: els.settingTheme, translate: t, onPreview: () => previewAppearanceFromSettingsForm() });
installSystemThemeMediaListener(() => { if ((state.settings?.theme || 'system') === 'system') applyAppearance(state.settings); });
const HELP_TOPICS = {
  provider_pq: {
  label: 'How provider connections and Post-Quantum TLS protect your data', title: 'Local Loopback vs. Post-Quantum Cloud', lines: [ 'Local Ollama / Local Server runs 100% on 127.0.0.1 — zero prompts, files, or tokens leave your machine.', 'OpenRouter Cloud uses TLS 1.3 with Hybrid Post-Quantum Key Exchange (X25519MLKEM768 · NIST FIPS 203) and keeps your private local memories blocked by default (exclude_all).', ], },
  think_mode: {
  label: 'How Thinking modes balance speed and reasoning', title: 'Think: Auto vs. Fast vs. Off', lines: [ 'Auto: lets reasoning models think on every turn.', 'Fast: thinks on step #1 for coding/math/planning, then disables redundant thinking on follow-up tool steps and casual chat (5x–10x faster on local models).', 'Off: skips reasoning traces for immediate answers.', ], },
  workspace_vault: {
  label: 'How Workspace isolation and Deletion Vault protect your files', title: 'SHA-256 Preimage Guard & Deletion Vault', lines: [ 'VOOL verifies disk SHA-256 hashes before editing so it never clobbers simultaneous human edits.', 'Every file deleted by a VOOL tool is moved into this Deletion Vault — click Restore anytime for byte-identical recovery.', ], },
  default_provider: {
  label: 'Which default AI provider to choose', title: 'Choosing Your Default Provider', lines: [ 'Local Ollama ($0): Recommended 1-click GPU local engine (qwen3.5:9b runs with zero swap lag).', 'Local Server (:1234 / :8080): Optional advanced endpoint — selectable once llama-server, mlx_lm.server, or LM Studio Server is running.', 'OpenRouter Cloud: 300+ frontier models with ~85% KV prompt-cache savings.', ], },
  api_keys_vault: {
  label: 'Where API keys are stored and why VOOL requires selecting a provider', title: 'OS Keychain & Single-Provider Verification', lines: [ 'Stored in your OS credential vault (Windows Credential Manager, macOS Keychain, or Linux Keyring) — never in goblin.sqlite, chat transcripts, or LLM prompts.', 'Zero key-spraying: you select whose key it is first so VOOL never sends your secret to multiple providers to guess what it unlocks.', 'Skill secrets (ext:*) run isolated per skill and require your Action PIN to overwrite or delete.', ], },
  permissions_seatbelt: {
  label: 'How Permissions, OS Seatbelt, and paid-skill safeguards work', title: 'OS Seatbelt & Paid-Action Safeguards', lines: [ 'Each chat starts in an isolated scratch folder; outside folders require your explicit Approval Card click.', 'On macOS, skills and sandboxed commands run inside kernel Seatbelt (blocking SSH, AWS, Keychain, and VOOL DB reads).', 'Paid external skills (like Fal.ai media) and Action-PIN wallet tools always pause for approval — even in PERM: YOLO.', ], },
  local_server_advanced: {
  label: 'When to use Local Server (:1234 / :8080)', title: 'Advanced BYO Local Endpoint (:1234 / :8080)', lines: [ 'You do NOT need to install anything extra if Local Ollama is running.', 'Use this only when you deliberately start your own OpenAI-compatible daemon (llama-server --port 8080, mlx_lm.server, vLLM, or LM Studio Developer Server :1234).', ], },
};
let activeOpenHelpAnchor = null;
function closeOpenHelpTip() {
  if (!activeOpenHelpAnchor) return;
  activeOpenHelpAnchor.classList.remove('is-open', 'is-dropup', 'is-align-right');
  const btn = activeOpenHelpAnchor.querySelector('.vool-help-btn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  activeOpenHelpAnchor = null;
}
function positionAndOpenHelpTip(anchor, btn) {
  if (activeOpenHelpAnchor && activeOpenHelpAnchor !== anchor) closeOpenHelpTip();
  const rect = btn.getBoundingClientRect();
  anchor.classList.toggle('is-align-right', rect.left + 320 > window.innerWidth - 12);
  anchor.classList.toggle('is-dropup', rect.bottom + 210 > window.innerHeight && rect.top > 210);
  anchor.classList.add('is-open');
  btn.setAttribute('aria-expanded', 'true');
  activeOpenHelpAnchor = anchor;
}
function populateHelpTipCard(card, btn, topicKey) {
  const spec = HELP_TOPICS[topicKey];
  if (!spec) return;
  const titleKey = `tip.${topicKey}.title`;
  const resolvedTitle = t(titleKey) !== titleKey ? t(titleKey) : spec.title;
  const resolvedLines = [];
  for (let i = 1; i <= 3; i++) {
    const lk = `tip.${topicKey}.l${i}`;
    const lv = t(lk);
    if (lv && lv !== lk) resolvedLines.push(lv);
  }
  const linesToRender = resolvedLines.length > 0 ? resolvedLines : spec.lines;
  btn.setAttribute('aria-label', resolvedTitle);
  card.textContent = '';
  card.appendChild(makeEl('strong', { className: 'vool-help-card-title' }, resolvedTitle));
  for (const line of linesToRender) {
    card.appendChild(makeEl('p', { className: 'vool-help-card-p' }, line));
  }
}
function refreshMountedHelpTopics() {
  for (const anchor of document.querySelectorAll('[data-help-mounted]')) {
    const key = anchor.getAttribute('data-help-mounted');
    const btn = anchor.querySelector('.vool-help-btn');
    const card = anchor.querySelector('.vool-help-card');
    if (key && btn && card) populateHelpTipCard(card, btn, key);
  }
}
function createHelpTipBadge(topicKey) {
  const spec = HELP_TOPICS[topicKey];
  if (!spec) return document.createTextNode('');
  const anchor = makeEl('span', { className: 'vool-help-anchor', attrs: { 'data-help-mounted': topicKey } });
  const btn = makeEl(
    'button',
    {
      type: 'button',
      className: 'vool-help-btn',
      attrs: { 'aria-label': spec.label, 'aria-expanded': 'false' },
    },
    '?',
  );
  const card = makeEl('div', { className: 'vool-help-card', attrs: { role: 'tooltip' } });
  populateHelpTipCard(card, btn, topicKey);
  let hoverTimer = null;
  let leaveTimer = null;
  const clearTimers = () => {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
  };
  anchor.addEventListener('pointerenter', () => {
    clearTimers();
    hoverTimer = setTimeout(() => positionAndOpenHelpTip(anchor, btn), 120);
  });
  anchor.addEventListener('pointerleave', () => {
    clearTimers();
    leaveTimer = setTimeout(() => {
      if (activeOpenHelpAnchor === anchor && document.activeElement !== btn) closeOpenHelpTip();
    }, 150);
  });
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    clearTimers();
    if (anchor.classList.contains('is-open')) closeOpenHelpTip();
    else positionAndOpenHelpTip(anchor, btn);
  });
  card.addEventListener('click', (ev) => ev.stopPropagation());
  anchor.append(btn, card);
  return anchor;
}
function mountStaticHelpTopics() {
  for (const slot of document.querySelectorAll('[data-help-topic]')) {
    if (slot.childNodes.length > 0) continue;
    const key = slot.getAttribute('data-help-topic');
    if (HELP_TOPICS[key]) slot.appendChild(createHelpTipBadge(key));
  }
}
document.addEventListener('pointerdown', (ev) => {
  if (activeOpenHelpAnchor && !activeOpenHelpAnchor.contains(ev.target)) closeOpenHelpTip();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && activeOpenHelpAnchor) closeOpenHelpTip();
});
function mountStaticIcons() {
  const map = [
    [els.railChatBtn, 'chat', 17],
    [els.railInspectorBtn, 'terminal', 17],
    [els.railFilesBtn, 'folder', 17],
    [els.railMemoryBtn, 'brain', 17],
    [els.railExtensionsBtn, 'puzzle', 17],
    [els.railCmdBtn, 'command', 16],
    [els.railHelpBtn, 'help', 17],
    [els.railSettingsBtn, 'settings', 17],
    [els.explorerCloseMobileBtn, 'x', 14],
    [els.toggleExplorerBtn, 'sidebar', 15],
    [els.refreshModelsBtn, 'refresh', 14],
    [els.notifBellIcon, 'bell', 15],
    [els.attachBtn, 'paperclip', 15],
    [els.inspectorCloseBtn, 'x', 14],
  ];
  for (const [node, name, size] of map) {
    if (!node) continue;
    node.textContent = '';
    node.appendChild(createIcon(name, size));
  }
  if (els.newChatBtn) {
    els.newChatBtn.textContent = '';
    els.newChatBtn.append(
      makeEl('span', { 'data-i18n': 'explorer.new_chat' }, t('explorer.new_chat')),
    );
  }
  updateThemeRailIcon();
}
function effectiveThemeIsDark() {
  const t = document.documentElement.dataset.theme;
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}
function updateThemeRailIcon() {
  if (!els.railThemeBtn) return;
  els.railThemeBtn.textContent = '';
  els.railThemeBtn.appendChild(createIcon(effectiveThemeIsDark() ? 'sun' : 'moon', 16));
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data.message && /^[a-z0-9_]+$/.test(String(data.error || '')) ? data.message : (data.error || data.message || `Request failed (HTTP ${res.status})`);
    const err = new Error(errMsg);
    err.errorCode = data.error_code || null;
    throw err;
  }
  return data;
}
function showSignedOutBanner() {
  setBanner(
    'This browser is not signed in to VOOL. Open the link with ?boot=… that VOOL printed when it started. If that link no longer works, restart VOOL to get a new one.',
    { tone: 'warn', actionLabel: 'Reload page', onAction: () => window.location.reload() },
  );
}
function activeProvider() {
  const raw = state.activeChat?.provider || els.providerSelect.value || 'ollama';
  return raw === 'vool_hybrid' ? 'ollama' : raw;
}
function isHybridWithUsableSpark() {
  const rawProv = state.activeChat?.provider || els.providerSelect?.value || 'ollama';
  const isHyb = rawProv === 'vool_hybrid' || state.activeChat?.routing_mode === 'vool_hybrid';
  return isHyb && typeof isVoolSparkUsable === 'function' && isVoolSparkUsable();
}
function isZeroModelSetupState() {
  const prov = activeProvider();
  if (prov === 'vool_cloud' || isHybridWithUsableSpark()) return false;
  if (isDirectProvider(prov)) return !isDirectProviderConfigured(prov, state);
  if (prov === 'openrouter') return !state.openRouterConfigured;
  if (prov === 'local_openai') return !state.localOpenAiOk || !(state.providerModels.local_openai || []).some((m) => !m.is_embedding);
  return !state.ollamaOk || !(state.providerModels.ollama || []).some((m) => !m.is_embedding);
}
function activeProviderModels() {
  return state.providerModels[activeProvider()] || [];
}
function currentModelInfo() {
  const name = state.activeChat?.selected_model || els.modelSelect.value;
  return activeProviderModels().find((m) => m.name === name) || null;
}
function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
  updateThemeRailIcon();
}
function applyAppearance(settings) {
  const s = settings || {};
  const ov = state.appearanceOverrides || {};
  applyTheme(ov.theme || s.theme || 'system');
  const accent = ov.accent || s.appearance_accent || 'amber';
  if (accent && accent !== 'amber') document.documentElement.dataset.accent = accent;
  else delete document.documentElement.dataset.accent;
  applyCustomPaletteToDocument(s);
  const density = s.appearance_density || 'comfortable';
  if (density && density !== 'comfortable') document.documentElement.dataset.density = density;
  else delete document.documentElement.dataset.density;
  const scale = Number(ov.fontScale || s.appearance_font_scale || 100);
  if (scale === 95 || scale === 110) document.documentElement.dataset.fontScale = String(scale);
  else delete document.documentElement.dataset.fontScale;
  const nextLang = normalizeUiLanguage(s.ui_language || 'en');
  const prevLang = getActiveUiLanguage();
  applyDomTranslations(document, nextLang);
  if (els.topbarLangSelect && els.topbarLangSelect.value !== nextLang) els.topbarLangSelect.value = nextLang;
  if (els.settingsTopLangSelect && els.settingsTopLangSelect.value !== nextLang) els.settingsTopLangSelect.value = nextLang;
  if (els.settingUiLanguage && els.settingUiLanguage.value !== nextLang) els.settingUiLanguage.value = nextLang;
  syncThinkModeButton(s.think_mode ?? state.settings?.think_mode);
  refreshMountedHelpTopics();
  if (nextLang !== prevLang) {
    updateProviderStatusPill();
    updateComposerState();
    renderUpdatePillUi();
    if (state.activeView === 'settings') {
      applySettingsTabUi();
      renderSettingsKeyAssistHost();
    }
    if (els.messagesInner && (state.turns.length > 0 || isZeroModelSetupState())) {
      renderTranscript({ preserveScroll: true });
    }
  }
}
async function persistQuickUiLanguage(rawLang) {
  const nextLang = normalizeUiLanguage(rawLang || 'en');
  if (els.settingUiLanguage) els.settingUiLanguage.value = nextLang;
  if (els.topbarLangSelect) els.topbarLangSelect.value = nextLang;
  if (els.settingsTopLangSelect) els.settingsTopLangSelect.value = nextLang;
  applyAppearance({ ...(state.settings || {}), ui_language: nextLang });
  try {
    const res = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ ui_language: nextLang, ui_language_prompted: true }),
    });
    if (res?.settings) {
      state.settings = res.settings;
      if (els.langDetectBanner) els.langDetectBanner.classList.add('hidden');
    }
  } catch {
  }
}
function createQuickLanguageSelect(extraClass = 'setup-card-lang-select') {
  const curLang = normalizeUiLanguage(state.settings?.ui_language || getActiveUiLanguage() || 'en');
  const sel = makeEl('select', {
    className: `ctl-select ${extraClass}`,
    attrs: { 'aria-label': t('topbar.lang_aria'), title: t('topbar.lang_aria') },
  });
  for (const opt of UI_LANGUAGE_OPTIONS) {
    const o = makeEl('option', { value: opt.code }, `${opt.flag} ${opt.nativeName}`);
    if (opt.code === curLang) o.selected = true;
    sel.appendChild(o);
  }
  sel.value = curLang;
  sel.addEventListener('change', () => persistQuickUiLanguage(sel.value));
  return sel;
}
function applyAppearanceSettings(settings) {
  applyAppearance(settings);
}
function applyLanguage(lang) {
  if (!lang) return;
  applyAppearance({ ...(state.settings || {}), ui_language: lang });
}
function normalizeThinkModeUi(v) {
  return v === 'fast' || v === 'off' ? v : 'auto';
}
function syncThinkModeButton(modeRaw = state.settings?.think_mode) {
  const mode = normalizeThinkModeUi(modeRaw);
  if (els.thinkModeBtn) {
    const key = mode === 'fast' ? 'topbar.think.fast' : mode === 'off' ? 'topbar.think.off' : 'topbar.think.auto';
    els.thinkModeBtn.textContent = t(key);
    els.thinkModeBtn.dataset.thinkMode = mode;
  }
  if (els.settingThinkMode) els.settingThinkMode.value = mode;
}
function syncLiveSettingsControls(s) {
  if (!s) return;
  const uiLang = normalizeUiLanguage(s.ui_language || 'en');
  if (els.settingUiLanguage) els.settingUiLanguage.value = uiLang;
  if (els.topbarLangSelect) els.topbarLangSelect.value = uiLang;
  if (els.settingsTopLangSelect) els.settingsTopLangSelect.value = uiLang;
  if (els.settingTheme) els.settingTheme.value = s.theme || 'system';
  if (els.settingAppearanceAccent) els.settingAppearanceAccent.value = s.appearance_accent || 'amber';
  customPaletteUi.syncFromSettings(s);
  if (els.settingAppearanceDensity) els.settingAppearanceDensity.value = s.appearance_density || 'comfortable';
  if (els.settingAppearanceFontScale) els.settingAppearanceFontScale.value = String(s.appearance_font_scale || 100);
  if (els.settingSoundAlerts) els.settingSoundAlerts.checked = s.sound_alerts_enabled !== false;
  if (els.settingPhonePushMode) els.settingPhonePushMode.value = s.phone_push_mode || 'off';
  if (els.settingPhoneNtfyServer) els.settingPhoneNtfyServer.value = s.phone_ntfy_server || 'https://ntfy.sh';
  if (els.settingPhonePushApprovals) els.settingPhonePushApprovals.checked = Boolean(s.phone_push_approvals);
  if (els.settingProviderPromptCaching) els.settingProviderPromptCaching.value = s.provider_prompt_caching || 'auto';
  syncThinkModeButton(s.think_mode);
  syncPhonePushFieldVisibility();
}
function syncPhonePushFieldVisibility() {
  const mode = els.settingPhonePushMode?.value || state.settings?.phone_push_mode || 'off';
  els.phoneNtfySecretRow?.classList.toggle('hidden', mode !== 'ntfy');
  els.phoneTelegramSecretRow?.classList.toggle('hidden', mode !== 'telegram');
}
function computePendingApprovalsCount() {
  let total = 0;
  const seenChats = new Set();
  for (const [cid, rt] of Object.entries(state.chatRuntimeById || {})) {
    const n = Number(rt?.pending_plan_count || (rt?.waiting_approval ? 1 : 0));
    if (n > 0) { total += n; seenChats.add(cid); }
  }
  if (state.activeChatId && !seenChats.has(state.activeChatId)) {
    total += (state.pendingPlans || []).filter((p) => p.status === 'pending').length;
  }
  return total;
}
function syncDockAndBellBadge({ bounce = false } = {}) {
  const unread = Number(state.unreadNotificationsCount || 0);
  const pendingAppr = computePendingApprovalsCount();
  const updateUnread = typeof hasUnreadUpdateNotification === 'function' && hasUnreadUpdateNotification() ? 1 : 0;
  const total = Math.max(0, unread + pendingAppr + updateUnread);
  if (els.notifBellBadge) {
    els.notifBellBadge.textContent = String(total);
    els.notifBellBadge.classList.toggle('hidden', total === 0);
  }
  renderNotificationsPopover();
  if (total !== state.lastSyncedDockCount || bounce) {
    state.lastSyncedDockCount = total;
    if (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) {
      window.__TAURI__.core.invoke('set_dock_badge', { count: total, bounce: Boolean(bounce && total > 0) }).catch(() => {});
    }
  }
}
function ackNotificationRead(notifId) {
  if (!notifId) return;
  api('/api/notifications/ack', { method: 'POST', body: JSON.stringify({ id: notifId, action: 'read' }) })
    .then((r) => {
      state.notifications = r.notifications || [];
      state.unreadNotificationsCount = Number(r.unread_count || 0);
      syncDockAndBellBadge();
    })
    .catch(() => {});
}
function showReminderToast(n) {
  if (!n || !els.reminderToastHost) return;
  for (const prev of els.reminderToastHost.querySelectorAll('.reminder-toast')) {
    if (n.id && prev.dataset.notifId === n.id) prev.remove();
  }
  while (els.reminderToastHost.children.length >= 3) {
    els.reminderToastHost.firstElementChild.remove();
  }
  const toast = makeEl('div', { className: 'reminder-toast' });
  if (n.id) toast.dataset.notifId = n.id;
  const head = makeEl('div', { className: 'reminder-toast-head' });
  const titleEl = makeEl('span', { className: 'reminder-toast-title' }, n.title || 'VOOL Reminder');
  const closeBtn = makeEl(
    'button',
    { type: 'button', className: 'icon-btn reminder-toast-close', 'aria-label': 'Dismiss reminder' },
    '×',
  );
  let timer = null;
  const removeToast = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const hadFocus = toast.contains(document.activeElement);
    const nextBtn =
      toast.nextElementSibling?.querySelector('button') || toast.previousElementSibling?.querySelector('button');
    toast.remove();
    if (hadFocus) (nextBtn || els.notifBellBtn)?.focus?.();
  };
  closeBtn.addEventListener('click', removeToast);
  head.append(titleEl, closeBtn);
  const bodyEl = makeEl('div', { className: 'reminder-toast-body' }, n.body || '');
  toast.append(head, bodyEl);
  if (n.chat_id) {
    const acts = makeEl('div', { className: 'reminder-toast-actions' });
    const jumpBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Jump to chat');
    jumpBtn.addEventListener('click', async () => {
      removeToast();
      setActiveView('chat');
      await selectChat(n.chat_id);
      ackNotificationRead(n.id);
    });
    acts.appendChild(jumpBtn);
    toast.appendChild(acts);
  }
  const armTimer = (ms = 12_000) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (toast.matches(':focus-within')) {
        armTimer(2_000);
        return;
      }
      removeToast();
    }, ms);
  };
  armTimer(12_000);
  els.reminderToastHost.appendChild(toast);
}
window.__voolShowReminderToast = showReminderToast;
function renderNotificationsPopover() {
  if (!els.notifList) return;
  els.notifList.textContent = '';
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    const permRow = makeEl('div', { className: 'notif-perm-row' });
    const enableBtn = makeEl('button', { type: 'button', className: 'btn-sm notif-enable-os-btn' }, 'Enable OS Banners');
    enableBtn.addEventListener('click', async () => {
      try {
        await Notification.requestPermission();
      } catch {}
      renderNotificationsPopover();
    });
    permRow.appendChild(enableBtn);
    els.notifList.appendChild(permRow);
  }
  const items = Array.isArray(state.notifications) ? state.notifications : [];
  const pendingAppr = computePendingApprovalsCount();
  const updateNotifCard =
    typeof buildUpdateNotificationPopoverItem === 'function'
      ? buildUpdateNotificationPopoverItem({ hidePopover: () => els.notifPopover?.hidePopover?.() })
      : null;
  if (updateNotifCard) {
    els.notifList.appendChild(updateNotifCard);
  }
  if (pendingAppr > 0) {
    const apprItem = makeEl('div', { className: 'notif-item' });
    const head = makeEl('div', { className: 'notif-item-head' });
    head.append(makeEl('span', {}, 'Approval Waiting'), makeEl('span', { className: 'mono' }, `${pendingAppr} pending`));
    const body = makeEl('div', { className: 'notif-item-body' }, `${pendingAppr} pending tool approval${pendingAppr === 1 ? '' : 's'} awaiting your review.`);
    apprItem.append(head, body);
    const waitingCid = Object.entries(state.chatRuntimeById || {}).find(([, rt]) => rt?.waiting_approval || Number(rt?.pending_plan_count) > 0)?.[0] || state.activeChatId;
    if (waitingCid) {
      const acts = makeEl('div', { className: 'notif-item-actions' });
      const jumpBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Jump to chat');
      jumpBtn.addEventListener('click', () => {
        els.notifPopover?.hidePopover?.();
        setActiveView('chat');
        selectChat(waitingCid);
      });
      acts.appendChild(jumpBtn);
      apprItem.appendChild(acts);
    }
    els.notifList.appendChild(apprItem);
  }
  if (!items.length && pendingAppr === 0 && !updateNotifCard) {
    els.notifList.appendChild(makeEl('div', { className: 'notif-empty' }, 'No due reminders or unread alerts.'));
    return;
  }
  for (const n of items) {
    const card = makeEl('div', { className: 'notif-item' });
    card.dataset.notifId = n.id;
    const head = makeEl('div', { className: 'notif-item-head' });
    const ts = n.created_at ? new Date(n.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    head.append(makeEl('span', {}, n.title || 'Reminder Due'), makeEl('span', { className: 'mono' }, ts));
    const body = makeEl('div', { className: 'notif-item-body' }, n.body || '');
    const acts = makeEl('div', { className: 'notif-item-actions' });
    if (n.chat_id) {
      const jumpBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Jump to chat');
      jumpBtn.addEventListener('click', async () => {
        els.notifPopover?.hidePopover?.();
        setActiveView('chat');
        await selectChat(n.chat_id);
        api('/api/notifications/ack', { method: 'POST', body: JSON.stringify({ id: n.id, action: 'read' }) }).then((r) => {
          state.notifications = r.notifications || [];
          state.unreadNotificationsCount = Number(r.unread_count || 0);
          syncDockAndBellBadge();
        }).catch(() => {});
      });
      acts.appendChild(jumpBtn);
    }
    const dismBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Dismiss');
    dismBtn.addEventListener('click', async () => {
      try {
        const r = await api('/api/notifications/ack', { method: 'POST', body: JSON.stringify({ id: n.id, action: 'dismiss' }) });
        state.notifications = r.notifications || [];
        state.unreadNotificationsCount = Number(r.unread_count || 0);
        syncDockAndBellBadge();
      } catch {}
    });
    acts.appendChild(dismBtn);
    card.append(head, body, acts);
    els.notifList.appendChild(card);
  }
}
async function refreshNotifications() {
  try {
    const r = await api('/api/notifications');
    state.notifications = Array.isArray(r.notifications) ? r.notifications : [];
    state.unreadNotificationsCount = Number(r.unread_count || 0);
    syncDockAndBellBadge();
  } catch {}
}
function applyDesignUi() {
  document.documentElement.dataset.design = state.design;
  for (const btn of document.querySelectorAll('.fb-design-btn')) {
    const active = btn.dataset.designChoice === state.design;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}
function setDesignMode(nextDesign, { updateInspectorDefault = true } = {}) {
  if (!VALID_DESIGNS.has(nextDesign)) return;
  state.design = nextDesign;
  if (!IS_EMBED) savePref(STORAGE_DESIGN_KEY, nextDesign);
  if (updateInspectorDefault && !URL_PARAMS.has('inspector')) {
    state.inspectorOpen = nextDesign === 'technical' || nextDesign === 'baseline';
  }
  applyDesignUi();
  applyShellLayout();
  renderModelSelector();
  renderStatusBar();
  renderTranscript({ preserveScroll: true });
  renderInspector();
}
function applyShellLayout() {
  const showInsp = state.inspectorOpen && state.activeView === 'chat';
  els.shell.classList.toggle('no-explorer', state.explorerCollapsed);
  els.shell.classList.toggle('no-inspector', !showInsp);
  els.shell.classList.toggle('mobile-drawer', state.mobileDrawerOpen);
  els.shell.classList.toggle('mobile-inspector', state.mobileInspectorOpen);
  els.railChatBtn.classList.toggle('is-active', state.activeView === 'chat');
  els.railFilesBtn.classList.toggle('is-active', state.activeView === 'files');
  els.railMemoryBtn.classList.toggle('is-active', state.activeView === 'memory');
  els.railExtensionsBtn?.classList.toggle(
    'is-active',
    state.activeView === 'settings' && state.activeSettingsTab === 'extensions',
  );
  els.railSettingsBtn.classList.toggle(
    'is-active',
    state.activeView === 'settings' && state.activeSettingsTab !== 'extensions',
  );
  els.railInspectorBtn.classList.toggle('is-active', showInsp || state.mobileInspectorOpen);
  els.viewChat.classList.toggle('hidden', state.activeView !== 'chat');
  els.viewFiles.classList.toggle('hidden', state.activeView !== 'files');
  els.viewMemory.classList.toggle('hidden', state.activeView !== 'memory');
  els.viewSettings.classList.toggle('hidden', state.activeView !== 'settings');
  syncCloudBannerVisibility();
  if (state.activeView !== 'chat' && state.orPickerOpen) {
    setOrPickerOpen(false);
  }
  const isCompact =
    state.design === 'technical'
      ? window.innerWidth <= 959
      : window.innerWidth <= 1120;
  const inspVisible = isCompact ? state.mobileInspectorOpen : showInsp;
  els.toggleInspectorBtn.textContent = inspVisible ? 'Hide Inspector' : 'Inspector';
}
function updatePermissionStatusUi() {
  if (!els.statusPermBtn) return;
  const mode = state.settings?.default_permission_mode || 'standard';
  const labels = {
    strict: 'PERM: STRICT',
    standard: 'PERM: STANDARD',
    workspace_auto: 'PERM: AUTO',
    workspace_yolo: 'PERM: YOLO',
    host_yolo: 'PERM: FULL YOLO',
  };
  els.statusPermBtn.textContent = labels[mode] || 'PERM: STANDARD';
  els.statusPermBtn.classList.toggle('is-yolo', mode === 'host_yolo' || mode === 'workspace_yolo' || mode === 'workspace_auto');
  els.statusPermBtn.classList.toggle('is-strict', mode === 'strict');
}
function previewAppearanceFromSettingsForm() {
  applyAppearance({
    ...(state.settings || {}),
    ui_language: els.settingUiLanguage?.value || state.settings?.ui_language || 'en',
    theme: els.settingTheme?.value || state.settings?.theme || 'system',
    appearance_accent: els.settingAppearanceAccent?.value || state.settings?.appearance_accent || 'amber',
    appearance_custom_colors: customPaletteUi.readValidatedCustomColors({ allowPartialInvalidForPreview: true }).value,
    appearance_density: els.settingAppearanceDensity?.value || state.settings?.appearance_density || 'comfortable',
    appearance_font_scale: Number(els.settingAppearanceFontScale?.value || state.settings?.appearance_font_scale || 100),
  });
}
function setActiveView(view) {
  if (state.activeView === 'settings' && view !== 'settings' && state.settings) {
    applyAppearance(state.settings);
  }
  state.activeView = view;
  state.mobileDrawerOpen = false;
  if (view !== 'chat') state.mobileInspectorOpen = false;
  applyShellLayout();
  if (view === 'files') {
    refreshWorkspaceSideData().then(() => renderFilesWorkbench());
  } else if (view === 'memory') {
    renderMemoryView();
  } else if (view === 'settings') {
    applySettingsTabUi();
    populateSettingsView();
  }
}
function applyDisclosureDialUi() {
  for (const btn of document.querySelectorAll('.fb-dial-btn')) {
    const active = btn.dataset.disclosure === state.disclosure;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}
function setDisclosure(level) {
  if (!['everyday', 'detailed', 'forensic'].includes(level)) return;
  state.disclosure = level;
  savePref(STORAGE_DISCLOSURE_KEY, level);
  applyDisclosureDialUi();
  renderStatusBar();
  renderTranscript({ preserveScroll: true });
  renderInspector();
}
function detectBannerTone(message = '') {
  const m = String(message || '').trim();
  if (/^(?:✗|cannot reach\b|failed\b|could not\b|no server\b|error\b|openrouter setup failed|download failed|local scan failed|diagnostic export failed)/i.test(m) || /\b(?:failed:|invalid\b[^.!?\n]*\bpin\b|action pin is required|permission denied)\b/i.test(m)) {
    return { tone: 'error', badge: 'Offline / Error' };
  }
  if (/^(?:⚠|paste\b|openrouter api key not|ollama is reachable, but|local openai server at .* no chat model|heads up)/i.test(m)) return { tone: 'warn', badge: 'Action Needed' };
  if (/^(?:✓|connected to\b|saved\b|installed\b|downloaded\b|copied\b|cleared\b)/i.test(m)) return { tone: 'ok', badge: 'Ready' };
  return { tone: 'info', badge: 'Notice' };
}
function setBanner(
  message,
  { actionLabel = null, onAction = null, scope = 'general', tone = 'auto', isError = false, autoClearMs = 0 } = {},
) {
  if (state.bannerAutoTimer) {
    clearTimeout(state.bannerAutoTimer);
    state.bannerAutoTimer = null;
  }
  const seq = ++state.bannerSeq;
  els.statusBanner.textContent = '';
  els.statusBanner.classList.remove('is-tone-error', 'is-tone-warn', 'is-tone-ok', 'is-tone-info');
  if (!message) { state.bannerScope = null; els.statusBanner.classList.add('hidden'); return; }
  state.bannerScope = scope;
  const effTone = isError && tone === 'auto' ? 'error' : tone;
  const detected = effTone === 'auto' ? detectBannerTone(message) : { tone: effTone, badge: effTone === 'error' ? 'Offline / Error' : effTone === 'warn' ? 'Action Needed' : effTone === 'ok' ? 'Ready' : 'Notice' };
  els.statusBanner.classList.add(`is-tone-${detected.tone}`);
  const mainWrap = makeEl('div', { className: 'status-banner-main' });
  mainWrap.append(
    makeEl('span', { className: 'status-banner-badge' }, detected.badge),
    makeEl('span', {}, message),
  );
  els.statusBanner.appendChild(mainWrap);
  const actWrap = makeEl('div', { className: 'status-banner-actions' });
  if (actionLabel && onAction) {
    const btn = makeEl(
      'button',
      {
        type: 'button',
        className: detected.tone === 'error' || detected.tone === 'warn' ? 'btn-primary-sm' : 'btn-sm',
      },
      actionLabel,
    );
    btn.addEventListener('click', onAction);
    actWrap.appendChild(btn);
  }
  const closeBtn = makeEl(
    'button',
    { type: 'button', className: 'icon-btn', attrs: { title: 'Dismiss message', 'aria-label': 'Dismiss status message' } },
    '✕',
  );
  closeBtn.addEventListener('click', () => setBanner(''));
  actWrap.appendChild(closeBtn);
  els.statusBanner.appendChild(actWrap);
  els.statusBanner.classList.remove('hidden');
  if (Number(autoClearMs) > 0) {
    state.bannerAutoTimer = setTimeout(() => {
      state.bannerAutoTimer = null;
      if (state.bannerSeq === seq) setBanner('');
    }, Math.max(250, Math.round(Number(autoClearMs))));
  }
}
function clearTransientBanner(scope = 'streaming_guard') {
  if (state.bannerScope === scope) setBanner('');
}
function formatModelMeta(modelName, provider = activeProvider()) {
  const list = state.providerModels[provider] || [];
  const m = list.find((x) => x.name === modelName);
  if (!m) return modelName ? 'metadata unavailable' : '';
  const isCompactHeader = state.design !== 'baseline';
  const bits = [];
  if (m.details?.parameter_size) bits.push(m.details.parameter_size);
  if (!isCompactHeader && m.details?.quantization_level) bits.push(m.details.quantization_level);
  if (m.context_length_verified && m.context_length) {
    const nativeK = Math.round(m.context_length / 1024);
    const override = Number(state.settings?.context_cap_override) || null;
    const paramMatch = String(m.details?.parameter_size || '').trim().match(/^(\d+(?:\.\d+)?)\s*([BMK])$/i);
    const paramsB = paramMatch
      ? paramMatch[2].toUpperCase() === 'B'
        ? Number(paramMatch[1])
        : paramMatch[2].toUpperCase() === 'M'
          ? Number(paramMatch[1]) / 1000
          : Number(paramMatch[1]) / 1_000_000
      : null;
    const defaultCap =
      provider === 'openrouter'
        ? 65536
        : provider === 'ollama'
          ? Number(m.effective_context_cap) > 0
            ? Number(m.effective_context_cap)
            : paramsB !== null && paramsB > 12
              ? 12288
              : 24576
          : m.context_length;
    const effCap = override
      ? Math.min(override, m.context_length)
      : Math.min(defaultCap, m.context_length);
    const effK = Math.round(effCap / 1024);
    bits.push(effCap < m.context_length ? `${effK}K eff / ${nativeK}K ctx` : `${nativeK}K ctx`);
  } else {
    bits.push('ctx unverified');
  }
  if (provider === 'openrouter' && !isCompactHeader) {
    if (m.is_free) {
      bits.push('FREE');
    } else if (m.pricing_prompt_per_1m != null && m.pricing_completion_per_1m != null) {
      const fmtPrice = (v) => (v < 0.01 ? v.toFixed(4) : v < 1 ? v.toFixed(2) : v.toFixed(2));
      bits.push(`$${fmtPrice(m.pricing_prompt_per_1m)}/$${fmtPrice(m.pricing_completion_per_1m)} /1M`);
    }
  }
  if (provider === 'ollama' && m.ram_fit_warning) {
    bits.push(`⚠ ${m.ram_fit_warning}`);
  }
  if (!isCompactHeader) {
    if (m.supports_tools) bits.push('tools');
    if (m.supports_vision) bits.push('vision');
    if (m.supports_thinking) bits.push('thinking');
  }
  return bits.join(' · ');
}
function resolveTimestampLocale() {
  const uiLang = typeof getActiveUiLanguage === 'function' ? getActiveUiLanguage() : '';
  const navLang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
  if (!uiLang) return navLang;
  if (navLang.toLowerCase().startsWith(uiLang.toLowerCase())) return navLang;
  return uiLang;
}
function prefers12HourClock() {
  try {
    const navLang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : undefined;
    return Boolean(new Intl.DateTimeFormat(navLang, { hour: 'numeric' }).resolvedOptions().hour12);
  } catch {
    return false;
  }
}
function formatSmartMessageTimestamp(isoStr, now = new Date()) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const nowD = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowD.getTime())) return '';
  const loc = resolveTimestampLocale();
  const use12 = prefers12HourClock();
  const timePart = new Intl.DateTimeFormat(loc, {
    hour: use12 ? 'numeric' : '2-digit',
    minute: '2-digit',
    hour12: use12,
  }).format(d);
  const dayUtc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const nowUtc = Date.UTC(nowD.getFullYear(), nowD.getMonth(), nowD.getDate());
  const diffDays = Math.round((nowUtc - dayUtc) / 86_400_000);
  if (diffDays === 0) return timePart;
  if (diffDays === 1) {
    let yesterdayLabel = 'Yesterday';
    try {
      const rel = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' }).format(-1, 'day');
      if (rel) yesterdayLabel = rel.charAt(0).toUpperCase() + rel.slice(1);
    } catch {
      yesterdayLabel = 'Yesterday';
    }
    return `${yesterdayLabel} · ${timePart}`;
  }
  const sameYear = d.getFullYear() === nowD.getFullYear();
  const datePart = new Intl.DateTimeFormat(
    loc,
    sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' },
  ).format(d);
  return `${datePart} · ${timePart}`;
}
function formatFullLocalTimestamp(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const loc = resolveTimestampLocale();
  const use12 = prefers12HourClock();
  return new Intl.DateTimeFormat(loc, {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: use12 ? 'numeric' : '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: use12,
  }).format(d);
}
function buildSmartClockElement(isoStr, { kind = 'user', title = '' } = {}) {
  const label = formatSmartMessageTimestamp(isoStr);
  if (!label) return null;
  const el = document.createElement('time');
  el.className = `msg-smart-clock msg-${kind}-clock`;
  el.dateTime = String(isoStr);
  if (title) el.title = title;
  el.textContent = label;
  return el;
}
function buildAssistantSmartClock(turn) {
  const replyIso = turn.completed_at || turn.created_at;
  if (!replyIso) return null;
  const sentIso = turn.created_at || replyIso;
  const sentMs = Date.parse(sentIso);
  const repMs = Date.parse(replyIso);
  const metricMs = turn.metrics?.end_to_end_wall_ms ?? turn.metrics?.active_work_ms ?? turn.metrics?.wall_ms;
  const rawDurMs =
    typeof metricMs === 'number' && Number.isFinite(metricMs)
      ? metricMs
      : Number.isFinite(sentMs) && Number.isFinite(repMs)
        ? Math.max(0, repMs - sentMs)
        : 0;
  const durSec = (Math.max(0, rawDurMs) / 1000).toFixed(1);
  return buildSmartClockElement(replyIso, {
    kind: 'assistant',
    title: `Sent: ${formatFullLocalTimestamp(sentIso)} → Replied: ${formatFullLocalTimestamp(replyIso)} (${durSec}s)`,
  });
}
if (typeof window !== 'undefined') {
  window.formatSmartMessageTimestamp = formatSmartMessageTimestamp;
}
function formatWorkspaceGitBadgeInfo(gitStatus) {
  if (!gitStatus || !gitStatus.branch) return null;
  const dirtyCount = Number(gitStatus.dirty_count) || 0;
  const dirtyLabel = dirtyCount > 0 ? `${dirtyCount} dirty` : 'clean';
  return {
    text: `⎇ ${gitStatus.branch} · ${dirtyLabel}`,
    title: `Git branch: ${gitStatus.branch} (${dirtyLabel})`,
    isDirty: dirtyCount > 0,
  };
}
function applyGitBadgeElement(el, gitInfo) {
  if (!el) return;
  if (!gitInfo) {
    el.textContent = '';
    el.removeAttribute('title');
    el.classList.remove('is-dirty');
    el.classList.add('hidden');
    return;
  }
  el.textContent = gitInfo.text;
  el.title = gitInfo.title;
  el.classList.toggle('is-dirty', gitInfo.isDirty);
  el.classList.remove('hidden');
}
function renderStatusBar() {
  const root = state.activeChat?.workspace_root;
  const shortWs = root ? root.split(/[\\/]+/).filter(Boolean).slice(-2).join('/') : 'unbound';
  const grant = state.workspaceGrant
    ? state.workspaceGrant.mode === 'workspace_yolo'
      ? ' [YOLO — this workspace]'
      : ' [trust workspace]'
    : '';
  els.statusWsText.textContent = `WS: ${shortWs}${grant}`;
  els.statusWsText.title = root || 'No workspace bound';
  applyGitBadgeElement(els.statusGitBadge, root ? formatWorkspaceGitBadgeInfo(state.workspaceGitStatus || state.workspaceTree?.git_status) : null);
  if (els.statusExtBtn) {
    const extSum = state.extensionsSummary;
    if (extSum && extSum.offered_schema_count > 0) {
      const parts = [];
      if (extSum.enabled_skills_count > 0) parts.push(`${extSum.enabled_skills_count} skill${extSum.enabled_skills_count === 1 ? '' : 's'}`);
      if (extSum.authorized_mcp_tools_count > 0) parts.push(`${extSum.authorized_mcp_tools_count} MCP`);
      const totalTok = extSum.total_tokens_est ?? ((extSum.schema_tokens_est || 0) + (extSum.prompt_tokens_est || 0));
      els.statusExtBtn.textContent = `EXT: ${parts.join(' · ')} (~${totalTok} tok)`;
      els.statusExtBtn.title = `Active local extensions (${extSum.offered_schema_count} schema(s), ~${totalTok} est tokens) — click to manage or disable`;
      els.statusExtBtn.classList.remove('hidden');
    } else {
      els.statusExtBtn.textContent = '';
      els.statusExtBtn.classList.add('hidden');
    }
  }
  const prov = activeProvider().toUpperCase();
  const model = state.activeChat?.selected_model || els.modelSelect.value || 'none';
  const ver = state.provenance?.version || '1.0.0';
  let schedBit = '';
  if (state.scheduler?.pools) {
    const pools = Object.values(state.scheduler.pools);
    const loc = pools.find((p) => p.kind === 'local');
    const cld = pools.find((p) => p.kind === 'cloud');
    const parts = [];
    if (loc && (loc.active_count > 0 || loc.queued_count > 0)) {
      parts.push(`LOCAL ${loc.active_count}/${loc.limit}${loc.queued_count ? `+${loc.queued_count}q` : ''}`);
    }
    if (cld && (cld.active_count > 0 || cld.queued_count > 0)) {
      parts.push(`CLOUD ${cld.active_count}/${cld.limit}${cld.queued_count ? `+${cld.queued_count}q` : ''}`);
    }
    if (parts.length > 0) schedBit = ` · ${parts.join(' · ')}`;
  }
  const rtFull = `RUNTIME: ${prov} · ${model} · ${ver} · ${state.disclosure.toUpperCase()}${schedBit}`;
  els.statusRuntimeText.textContent = rtFull;
  els.statusRuntimeText.title = rtFull;
  syncStatusbarOverflow();
}
function syncStatusbarOverflow() {
  const bar = els.forgeStatusbar;
  const content = els.forgeStatusbarContent;
  const btn = els.statusUnfoldBtn;
  if (!bar || !content || !btn) return;
  const isExpanded = bar.classList.contains('is-expanded');
  if (isExpanded) {
    btn.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    btn.title = 'Collapse status bar to one line';
    btn.setAttribute('aria-label', 'Collapse status bar to one line');
    return;
  }
  const leftEl = content.querySelector('.fb-status-left');
  const overflow =
    content.scrollWidth > content.clientWidth + 1 ||
    (leftEl && leftEl.scrollWidth > leftEl.clientWidth + 1) ||
    (els.statusWsText && els.statusWsText.scrollWidth > els.statusWsText.clientWidth + 1) ||
    (els.statusRuntimeText && els.statusRuntimeText.scrollWidth > els.statusRuntimeText.clientWidth + 1);
  btn.classList.toggle('hidden', !overflow);
  btn.setAttribute('aria-expanded', 'false');
  btn.title = 'Expand status bar to read all details';
  btn.setAttribute('aria-label', 'Expand status bar details');
}
function getChatRuntime(chatId = state.activeChatId) {
  if (!chatId) return null;
  if (state.chatRuntimeById[chatId]) return state.chatRuntimeById[chatId];
  const found = (state.chats || []).find((c) => c.id === chatId);
  return found?.runtime_state || null;
}
function isChatRunning(chatId = state.activeChatId) {
  if (!chatId) return false;
  const rt = getChatRuntime(chatId);
  if (rt && (rt.phase === 'streaming' || rt.phase === 'executing_effect')) return true;
  if (state.liveTurnsByChat[chatId]?.status === 'streaming') return true;
  if (chatId === state.activeChatId && (state.turns || []).some((t) => t.status === 'streaming')) return true;
  return false;
}
function isChatQueuedForSlot(chatId = state.activeChatId) {
  if (!chatId) return false;
  const rt = getChatRuntime(chatId);
  return Boolean(rt && rt.phase === 'queued');
}
function formatTokCompact(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return String(Math.round(n));
}
function formatRatePer1M(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return '?';
  if (v === 0) return '0';
  if (v < 0.01) return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  if (v < 1) return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return v.toFixed(2).replace(/\.00$/, '');
}
function formatModelPricePair(m) {
  if (!m) return { text: '', isFree: false, title: '' };
  if (m.is_free) {
    return {
      text: 'FREE',
      isFree: true,
      title: m.is_stealth_or_trial
        ? 'Free / $0 stealth or trial model on OpenRouter'
        : 'Free ($0 / $0 per 1M tokens on OpenRouter)',
    };
  }
  if (m.pricing_prompt_per_1m != null && m.pricing_completion_per_1m != null) {
    return {
      text: `$${formatRatePer1M(m.pricing_prompt_per_1m)} / $${formatRatePer1M(m.pricing_completion_per_1m)}`,
      isFree: false,
      title: `Input $${m.pricing_prompt_per_1m}/1M · Output $${m.pricing_completion_per_1m}/1M tokens (fetched from OpenRouter)`,
    };
  }
  return { text: '', isFree: false, title: '' };
}
function getFavoriteModelSet() {
  return new Set(Array.isArray(state.settings?.favorite_models) ? state.settings.favorite_models : []);
}
async function toggleFavoriteModel(modelId) {
  if (!modelId) return;
  const favs = new Set(getFavoriteModelSet());
  if (favs.has(modelId)) favs.delete(modelId);
  else favs.add(modelId);
  const nextArr = Array.from(favs);
  if (!state.settings) state.settings = {};
  state.settings.favorite_models = nextArr;
  renderModelSelector();
  try {
    const res = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ favorite_models: nextArr }),
    });
    if (res?.settings) state.settings = res.settings;
  } catch (err) {
    setBanner(`Could not save favorite model: ${err.message}`);
  }
}
function setOrPickerOpen(open) {
  state.orPickerOpen = Boolean(open);
  if (els.orModelPickerPanel) {
    els.orModelPickerPanel.classList.toggle('hidden', !state.orPickerOpen);
  }
  if (els.orModelPickerBtn) {
    els.orModelPickerBtn.setAttribute('aria-expanded', String(state.orPickerOpen));
  }
  if (state.orPickerOpen && els.orPickerSearch) {
    setTimeout(() => els.orPickerSearch?.focus(), 0);
  }
}
function persistDefaultProviderAndModel(provider, model = null) {
  if (!provider) return;
  const patch = { default_provider: provider, ...(model ? { default_model: model } : {}) };
  state.settings = { ...(state.settings || {}), ...patch };
  api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) })
    .then((d) => { if (d?.settings) state.settings = d.settings; })
    .catch(() => {});
}
async function selectOpenRouterModel(nextModel) {
  setOrPickerOpen(false);
  if (!nextModel) return;
  els.modelSelect.value = nextModel;
  els.modelMetaPill.textContent = formatModelMeta(nextModel, 'openrouter');
  persistDefaultProviderAndModel('openrouter', nextModel);
  if (!state.activeChatId) return;
  await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ selected_model: nextModel }),
  });
  await syncActiveChat();
}
function computeTurnUsageStats(turn) {
  if (!turn || turn.status === 'streaming') return null;
  const prov = String(turn.provider || turn.metrics?.provider || '').toLowerCase();
  if (!prov) return null;
  const isCloud = prov === 'openrouter' || prov === 'vool_cloud';
  const m = turn.metrics || null;
  if (!m) return null;
  const inTok = typeof m.prompt_eval_count === 'number' && Number.isFinite(m.prompt_eval_count) ? m.prompt_eval_count : null;
  const outTok = typeof m.eval_count === 'number' && Number.isFinite(m.eval_count) ? m.eval_count : null;
  if (inTok === null && outTok === null && (!isCloud || m.provider_cost_usd == null)) return null;
  if (turn.status !== 'completed' && (inTok || 0) === 0 && (outTok || 0) === 0 && m.provider_cost_usd == null) return null;
  const cachedTok =
    typeof m.prompt_eval_cached_count === 'number' && Number.isFinite(m.prompt_eval_cached_count)
      ? Math.max(0, m.prompt_eval_cached_count)
      : 0;
  const cachePct = inTok && inTok > 0 ? Math.min(100, Math.round((cachedTok / inTok) * 100)) : 0;
  const modelId = String(turn.reported_model || turn.requested_model || '').trim();
  const shortModel = modelId.includes('/') ? modelId.split('/').pop() : modelId;
  let costUsd = isCloud
    ? (typeof m.provider_cost_usd === 'number' && Number.isFinite(m.provider_cost_usd) ? m.provider_cost_usd : null)
    : 0;
  let costEstimated = false;
  const modelMeta = isCloud ? ((state.providerModels.openrouter || []).find((x) => x.name === modelId || x.id === modelId) || null) : null;
  if (isCloud && costUsd === null && modelMeta) {
    if (modelMeta.is_free) {
      costUsd = 0;
    } else if (
      modelMeta.pricing_prompt_per_1m != null &&
      modelMeta.pricing_completion_per_1m != null &&
      inTok !== null
    ) {
      const uncachedIn = Math.max(0, inTok - cachedTok);
      const cacheRate = modelMeta.pricing_cache_read_per_1m ?? modelMeta.pricing_prompt_per_1m * 0.1;
      costUsd = (uncachedIn / 1e6) * modelMeta.pricing_prompt_per_1m + (cachedTok / 1e6) * cacheRate + ((outTok || 0) / 1e6) * modelMeta.pricing_completion_per_1m;
      costEstimated = true;
    }
  }
  return {
    provider: prov,
    modelId,
    shortModel: shortModel || prov,
    modelKey: `${prov}:${modelId || prov}`,
    isCloud,
    inTok: inTok || 0,
    cachedTok,
    uncachedTok: Math.max(0, (inTok || 0) - cachedTok),
    cachePct,
    hasCacheMetric: cachedTok > 0 || typeof m.prompt_eval_cached_count === 'number',
    outTok: outTok || 0,
    costUsd,
    costEstimated,
    isFree: isCloud ? Boolean(modelMeta?.is_free && (costUsd === 0 || costUsd === null)) : true,
  };
}
function computeTurnCloudStats(turn) {
  const s = computeTurnUsageStats(turn);
  return s && s.isCloud ? s : null;
}
function isMixedModelChatTurns(turns = state.turns) {
  const keys = new Set();
  for (const t of turns || []) {
    const s = computeTurnUsageStats(t);
    if (s) keys.add(s.modelKey);
    if (keys.size > 1) return true;
  }
  return false;
}
function classifyModelFamilyForMeter(s) {
  if (!s.isCloud) return { key: 'local', label: 'Local', color: '#22c55e', path: 'M4 3h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm2 3v4h4V6H6z' };
  const id = `${s.modelId || ''} ${s.shortModel || ''}`.toLowerCase();
  if (/openai|gpt|o[134]-/.test(id)) return { key: 'openai', label: 'GPT', color: '#10a37f', path: 'M8 1.5a3.5 3.5 0 0 1 3.2 2.1A3.5 3.5 0 0 1 13.5 9a3.5 3.5 0 0 1-2.3 5.1A3.5 3.5 0 0 1 5 13.4 3.5 3.5 0 0 1 2.5 8a3.5 3.5 0 0 1 2.3-5.1A3.5 3.5 0 0 1 8 1.5zm0 3.7L5.4 6.7v2.9L8 11.1l2.6-1.5V6.7L8 5.2z' };
  if (/anthropic|claude/.test(id)) return { key: 'anthropic', label: 'Claude', color: '#d97757', path: 'M8 1.5l1.3 4.3 4-2-2.7 3.6L14.8 9l-4.2 1.6 2.7 3.6-4-2L8 16.5l-1.3-4.3-4 2 2.7-3.6L1.2 9l4.2-1.6-2.7-3.6 4 2z' };
  if (/deepseek/.test(id)) return { key: 'deepseek', label: 'DeepSeek', color: '#4d6bfe', path: 'M2 9.2c1.4-3.6 4.6-5.7 8.4-5.2 2 .3 3.6 1.5 4.1 3.2-1.5-.4-2.7.2-3.4 1.3.9.8 1.1 2.2.3 3.3-1.8 2.3-5.7 2.4-8.2.2L1.5 13l.5-3.8z' };
  if (/google|gemini|gemma/.test(id)) return { key: 'google', label: 'Gemini', color: '#60a5fa', path: 'M8 1.2C8.6 5.2 10.8 7.4 14.8 8 10.8 8.6 8.6 10.8 8 14.8 7.4 10.8 5.2 8.6 1.2 8 5.2 7.4 7.4 5.2 8 1.2z' };
  if (/qwen/.test(id)) return { key: 'qwen', label: 'Qwen', color: '#8b5cf6', path: 'M8 1.5L14.5 8 8 14.5 1.5 8 8 1.5zm0 3.3L4.8 8 8 11.2 11.2 8 8 4.8z' };
  if (/mistral|codestral/.test(id)) return { key: 'mistral', label: 'Mistral', color: '#f97316', path: 'M2 3h3v3h2v3h2V6h2V3h3v10h-3V9H9v3H7V9H5v4H2V3z' };
  if (/z-ai|glm/.test(id)) return { key: 'glm', label: 'GLM', color: '#38bdf8', path: 'M3 3h10v2.4L7.2 11H13v2.4H3V11l5.8-5.6H3V3z' };
  if (/tencent|hunyuan|hy\d/.test(id)) return { key: 'tencent', label: 'Hy', color: '#06b6d4', path: 'M2.2 8a3.2 3.2 0 0 1 5.5-2.2l.3.3.3-.3A3.2 3.2 0 1 1 11 11.2a3.2 3.2 0 0 1-2.7-1.4L8 9.4l-.3.4A3.2 3.2 0 0 1 2.2 8z' };
  if (/x-ai|grok/.test(id)) return { key: 'xai', label: 'Grok', color: '#e2e8f0', path: 'M3 3h3.2L8 6.2 9.8 3H13L9.6 8l3.6 5H10L8 9.8 6 13H2.8L6.4 8 3 3z' };
  return { key: s.shortModel || 'cloud', label: (s.shortModel || 'Cloud').slice(0, 10), color: '#f59e0b', path: 'M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2z' };
}
function buildModelFamilyLogoEl(fam) {
  if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '11');
    svg.setAttribute('height', '11');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'meter-fam-logo');
    svg.style.color = fam.color;
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('fill', 'currentColor');
    p.setAttribute('d', fam.path);
    svg.appendChild(p);
    return svg;
  }
  return makeEl('span', { className: 'meter-fam-dot' }, '');
}
function renderCloudChatMeter() {
  if (!els.cloudChatMeter) return;
  const isCloudActive = activeProvider() === 'openrouter' || activeProvider() === 'vool_cloud';
  const usageTurns = (state.turns || []).map((t) => computeTurnUsageStats(t)).filter(Boolean);
  if (!isCloudActive && usageTurns.length === 0) {
    els.cloudChatMeter.classList.add('hidden');
    els.cloudChatMeter.textContent = '';
    return;
  }
  els.cloudChatMeter.classList.remove('hidden');
  els.cloudChatMeter.textContent = '';
  const hasVcTurns = usageTurns.some((s) => s.provider === 'vool_cloud');
  const hasOrTurns = usageTurns.some((s) => s.provider === 'openrouter');
  const isVoolSparkMeter = (activeProvider() === 'vool_cloud' && !hasOrTurns) || (hasVcTurns && !hasOrTurns);
  if (usageTurns.length === 0) {
    els.cloudChatMeter.textContent = activeProvider() === 'vool_cloud' ? 'Cloud chat: 0 tok · VOOL Spark' : 'Cloud chat: 0 tok · $0.00';
    els.cloudChatMeter.title =
      activeProvider() === 'vool_cloud'
        ? 'Cloud usage meter (tokens, cache hit rate, and VOOL Spark credits for this chat)'
        : 'Cloud usage meter (tokens, cache hit rate, and billed USD cost for this chat)';
    return;
  }
  let totalIn = 0;
  let totalCached = 0;
  let totalOut = 0;
  let cloudCount = 0;
  let localCount = 0;
  let cloudIn = 0;
  let cloudCached = 0;
  let cloudOut = 0;
  let localIn = 0;
  let localCached = 0;
  let localOut = 0;
  let totalCloudCost = 0;
  let hasCloudCost = false;
  let anyEstimated = false;
  const byModel = new Map();
  for (const s of usageTurns) {
    totalIn += s.inTok;
    totalCached += s.cachedTok;
    totalOut += s.outTok;
    if (s.isCloud) {
      cloudCount += 1;
      cloudIn += s.inTok;
      cloudCached += s.cachedTok;
      cloudOut += s.outTok;
      if (s.costUsd !== null) {
        totalCloudCost += s.costUsd;
        hasCloudCost = true;
        if (s.costEstimated) anyEstimated = true;
      }
    } else {
      localCount += 1;
      localIn += s.inTok;
      localCached += s.cachedTok;
      localOut += s.outTok;
    }
    const entry = byModel.get(s.modelKey) || {
      label: s.shortModel,
      isCloud: s.isCloud,
      count: 0,
      inTok: 0,
      cachedTok: 0,
      outTok: 0,
      costUsd: 0,
      hasCost: false,
      fam: classifyModelFamilyForMeter(s),
    };
    entry.count += 1;
    entry.inTok += s.inTok;
    entry.cachedTok += s.cachedTok;
    entry.outTok += s.outTok;
    if (s.isCloud && s.costUsd !== null) {
      entry.costUsd += s.costUsd;
      entry.hasCost = true;
    }
    byModel.set(s.modelKey, entry);
  }
  const byFamily = new Map();
  for (const m of byModel.values()) {
    const f = byFamily.get(m.fam.key) || { ...m.fam, count: 0, inTok: 0, cachedTok: 0, outTok: 0, costUsd: 0, hasCost: false, isCloud: m.isCloud };
    f.count += m.count; f.inTok += m.inTok; f.cachedTok += m.cachedTok; f.outTok += m.outTok;
    if (m.hasCost) { f.costUsd += m.costUsd; f.hasCost = true; }
    byFamily.set(m.fam.key, f);
  }
  const cachePct = totalIn > 0 ? Math.min(100, Math.round((totalCached / totalIn) * 100)) : 0;
  const countLabel =
    cloudCount > 0 && localCount > 0
      ? `${usageTurns.length} · ${cloudCount} cloud, ${localCount} local`
      : `${usageTurns.length}`;
  els.cloudChatMeter.appendChild(
    makeEl('span', {}, `Chat (${countLabel}): ${formatTokCompact(totalIn)} in (${cachePct}% cached) · ${formatTokCompact(totalOut)} out`),
  );
  if (cloudCount === 0) {
    els.cloudChatMeter.appendChild(makeEl('span', { className: 'cloud-chat-meter-cost' }, '· Local ($0.00)'));
  } else if (hasCloudCost) {
    const costStr = `${anyEstimated ? '~' : ''}${formatUsdMeter(totalCloudCost)}`;
    els.cloudChatMeter.appendChild(makeEl('span', { className: 'cloud-chat-meter-cost' }, `· Chat total: ${costStr}`));
  } else {
    els.cloudChatMeter.appendChild(
      makeEl('span', { className: 'cloud-chat-meter-cost' }, isVoolSparkMeter ? '· VOOL Spark' : '· Chat total: $0.00'),
    );
  }
  if (byFamily.size > 1) {
    const fams = Array.from(byFamily.values()).sort((a, b) => b.inTok - a.inTok);
    const shown = fams.slice(0, 3);
    for (const f of shown) {
      const fPct = f.inTok > 0 ? Math.min(100, Math.round((f.cachedTok / f.inTok) * 100)) : 0;
      const chip = makeEl('span', { className: 'meter-family-chip' });
      const fCostNote = f.isCloud ? (f.hasCost ? ` · $${f.costUsd.toFixed(4)}` : isVoolSparkMeter ? ' · VOOL Spark' : ' · $0.00') : ' · $0.00';
      chip.title = `${f.label} (${f.count} turn${f.count === 1 ? '' : 's'}): ${f.inTok.toLocaleString()} in (${fPct}% cached) · ${f.outTok.toLocaleString()} out${fCostNote}`;
      chip.appendChild(buildModelFamilyLogoEl(f));
      chip.appendChild(makeEl('span', {}, `${f.label} ${formatTokCompact(f.inTok)} · ${fPct}%`));
      els.cloudChatMeter.appendChild(chip);
    }
    if (fams.length > 3) {
      els.cloudChatMeter.appendChild(makeEl('span', { className: 'meter-family-chip' }, `+${fams.length - 3}`));
    }
  }
  const titleLines = [
    `Chat totals across ${usageTurns.length} turn(s):`,
    `Input: ${totalIn.toLocaleString()} tok (${totalCached.toLocaleString()} cached / ${(totalIn - totalCached).toLocaleString()} uncached, ${cachePct}% hit)`,
    `Output: ${totalOut.toLocaleString()} tok`,
  ];
  if (cloudCount > 0) {
    titleLines.push(
      `Cloud (${cloudCount}): ${cloudIn.toLocaleString()} in (${cloudCached.toLocaleString()} cached) · ${cloudOut.toLocaleString()} out` +
        (hasCloudCost ? `\nTotal cost: $${totalCloudCost.toFixed(6)}${anyEstimated ? ' (estimated)' : ' (provider billed)'}` : ''),
    );
  }
  if (localCount > 0) {
    titleLines.push(`Local (${localCount}): ${localIn.toLocaleString()} in (${localCached.toLocaleString()} cached) · ${localOut.toLocaleString()} out · $0.00`);
  }
  if (byModel.size > 1) {
    titleLines.push('Per-model breakdown:');
    for (const m of byModel.values()) {
      const mPct = m.inTok > 0 ? Math.min(100, Math.round((m.cachedTok / m.inTok) * 100)) : 0;
      const mCost = m.isCloud ? (m.hasCost ? `$${m.costUsd.toFixed(6)}` : 'unreported') : 'Local ($0.00)';
      titleLines.push(`- ${m.label} (${m.count}): ${m.inTok.toLocaleString()} in (${mPct}% cached) · ${m.outTok.toLocaleString()} out · ${mCost}`);
    }
  }
  els.cloudChatMeter.title = titleLines.join('\n');
}
function renderOpenRouterPicker(allChatModels, current, activeBusy) {
  if (!els.orModelPickerWrap || !els.orPickerList) return;
  if (els.orModelPickerBtn) els.orModelPickerBtn.disabled = activeBusy;
  const curInfo = allChatModels.find((m) => m.name === current) || null;
  if (els.orPickerBtnLabel) {
    if (curInfo) {
      els.orPickerBtnLabel.textContent = curInfo.name.includes('/')
        ? curInfo.name.slice(curInfo.name.indexOf('/') + 1)
        : curInfo.name;
    } else if (current) {
      els.orPickerBtnLabel.textContent = current;
    } else {
      els.orPickerBtnLabel.textContent = state.openRouterConfigured
        ? state.openRouterError || 'No OpenRouter models loaded'
        : 'Configure OpenRouter API key in Settings';
    }
  }
  if (els.orPickerBtnPrice) {
    const p = formatModelPricePair(curInfo);
    els.orPickerBtnPrice.textContent = p.text;
    els.orPickerBtnPrice.className = `or-price-pill${p.isFree ? ' is-free' : ''}`;
    els.orPickerBtnPrice.title = p.title;
  }
  const q = state.orPickerSearch.trim().toLowerCase();
  const favSet = getFavoriteModelSet();
  const filtered = allChatModels.filter((m) => {
    if (!q) return true;
    if (q === 'free' || q === 'trial' || q === 'stealth') {
      return Boolean(m.is_free || String(m.name || '').toLowerCase().includes(q) || String(m.display_name || '').toLowerCase().includes(q));
    }
    return (
      String(m.name || '').toLowerCase().includes(q) ||
      String(m.display_name || '').toLowerCase().includes(q) ||
      String(m.maker || '').toLowerCase().includes(q) ||
      String(m.maker_slug || '').toLowerCase().includes(q)
    );
  });
  if (els.orPickerCount) {
    els.orPickerCount.textContent = q
      ? `${filtered.length} / ${allChatModels.length}`
      : `${allChatModels.length} models`;
  }
  els.orPickerList.textContent = '';
  if (allChatModels.length === 0) {
    els.orPickerList.appendChild(
      makeEl(
        'div',
        { className: 'or-picker-empty' },
        state.openRouterConfigured
          ? state.openRouterError || 'No OpenRouter models loaded yet — click Refresh.'
          : 'Add your OpenRouter API key in Settings -> Model & Appearance to browse models.',
      ),
    );
    return;
  }
  if (filtered.length === 0) {
    els.orPickerList.appendChild(makeEl('div', { className: 'or-picker-empty' }, `No models match "${state.orPickerSearch.trim()}".`));
    return;
  }
  const buildModelRow = (m, { showMakerSub = false } = {}) => {
    const row = makeEl('div', { className: `or-picker-row${m.name === current ? ' is-selected' : ''}` });
    row.dataset.modelId = m.name;
    const isFav = favSet.has(m.name);
    const starBtn = makeEl(
      'button',
      {
        type: 'button',
        className: `or-star-btn${isFav ? ' is-fav' : ''}`,
        title: isFav ? 'Remove from Favorites' : 'Add to Favorites',
        'aria-label': `${isFav ? 'Unstar' : 'Star'} ${m.name}`,
        'aria-pressed': String(isFav),
      },
      isFav ? '★' : '☆',
    );
    starBtn.dataset.orFavToggle = m.name;
    starBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleFavoriteModel(m.name);
    });
    const pickBtn = makeEl('button', { type: 'button', className: 'or-model-pick-btn' });
    pickBtn.dataset.orModelPick = m.name;
    const nameCol = makeEl('div', { className: 'or-model-name-col' });
    const shortName = m.name.includes('/') ? m.name.slice(m.name.indexOf('/') + 1) : m.name;
    nameCol.appendChild(makeEl('span', { className: 'or-model-name mono' }, shortName));
    if (showMakerSub) {
      const tag = m.is_stealth_or_trial ? `${m.maker} · trial/stealth` : m.maker;
      nameCol.appendChild(makeEl('span', { className: 'or-model-sub' }, tag));
    }
    const metaCol = makeEl('div', { className: 'or-model-meta-col' });
    if (m.context_length) {
      const k = Math.round(m.context_length / 1024);
      metaCol.appendChild(makeEl('span', { className: 'or-ctx-pill mono' }, `${k}K`));
    }
    const price = formatModelPricePair(m);
    if (price.text) {
      const pill = makeEl('span', { className: `or-price-pill mono${price.isFree ? ' is-free' : ''}`, title: price.title }, price.text);
      metaCol.appendChild(pill);
    }
    pickBtn.append(nameCol, metaCol);
    pickBtn.addEventListener('click', () => selectOpenRouterModel(m.name));
    row.append(starBtn, pickBtn);
    return row;
  };
  const buildFolder = ({ key, title, list, featured = false, showMakerSub = false, emptyHint = null }) => {
    const det = document.createElement('details');
    det.className = `or-picker-group${featured ? ' is-featured' : ''}`;
    det.dataset.orGroup = key;
    det.open = Boolean(q) || state.orPickerOpenGroups.has(key);
    det.addEventListener('toggle', () => {
      if (!q) {
        if (det.open) state.orPickerOpenGroups.add(key);
        else state.orPickerOpenGroups.delete(key);
      }
    });
    const sum = makeEl('summary', { className: 'or-picker-group-summary' });
    sum.append(
      makeEl('span', {}, title),
      makeEl('span', { className: 'or-picker-group-count mono' }, String(list.length)),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'or-picker-group-body' });
    if (list.length === 0 && emptyHint) {
      body.appendChild(makeEl('div', { className: 'or-picker-empty' }, emptyHint));
    } else {
      for (const m of list) {
        body.appendChild(buildModelRow(m, { showMakerSub }));
      }
    }
    det.appendChild(body);
    els.orPickerList.appendChild(det);
  };
  const freeModels = filtered
    .filter((m) => m.is_free)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (freeModels.length > 0 || !q) {
    buildFolder({
      key: '__free__',
      title: 'Free & Trial Models',
      list: freeModels,
      featured: true,
      showMakerSub: true,
      emptyHint: 'No free or trial models currently reported by OpenRouter.',
    });
  }
  const favModels = filtered
    .filter((m) => favSet.has(m.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (favModels.length > 0 || !q) {
    buildFolder({
      key: '__favorites__',
      title: '★ Favorites',
      list: favModels,
      featured: true,
      showMakerSub: true,
      emptyHint: 'Click ☆ next to any model below to pin it in Favorites.',
    });
  }
  const byMaker = new Map();
  for (const m of filtered) {
    const maker = m.maker || 'Other';
    if (!byMaker.has(maker)) byMaker.set(maker, []);
    byMaker.get(maker).push(m);
  }
  const alphabeticalMakers = Array.from(byMaker.keys()).sort((a, b) => a.localeCompare(b));
  for (const maker of alphabeticalMakers) {
    const list = byMaker.get(maker).sort((a, b) => a.name.localeCompare(b.name));
    buildFolder({
      key: `maker:${maker}`,
      title: maker,
      list,
      featured: false,
      showMakerSub: false,
    });
  }
}
function renderModelSelector() {
  const prov = activeProvider();
  const isHybridChat = state.activeChat?.routing_mode === 'vool_hybrid';
  const activeBusy = isChatRunning(state.activeChatId);
  els.providerSelect.value = isHybridChat ? 'vool_hybrid' : prov;
  els.providerSelect.disabled = activeBusy;
  updateProviderStatusPill();
  renderVoolCloudFuelPill();
  const isCloud = prov === 'openrouter';
  syncCloudBannerVisibility();
  els.modelSelect.classList.toggle('hidden', isCloud);
  if (els.orModelPickerWrap) {
    els.orModelPickerWrap.classList.toggle('hidden', !isCloud);
  }
  if (!isCloud && state.orPickerOpen) {
    setOrPickerOpen(false);
  }
  const allChatModels = (state.providerModels[prov] || []).filter((m) => !m.is_embedding);
  els.modelSelect.textContent = '';
  if (allChatModels.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    if (isCloud) {
      opt.textContent = state.openRouterConfigured
        ? state.openRouterError || 'No OpenRouter models loaded'
        : 'Configure OpenRouter API key in Settings';
    } else if (prov === 'local_openai') {
      opt.textContent = state.localOpenAiOk
        ? 'No models loaded in LM Studio / llama-server'
        : 'LM Studio / llama-server unreachable (:1234 / :8080)';
    } else if (isHybridWithUsableSpark() && !state.ollamaOk) {
      opt.textContent = 'VOOL Mind (Local GPU Idle)';
    } else {
      opt.textContent = state.ollamaOk ? 'No Ollama chat models installed' : 'Ollama unreachable';
    }
    els.modelSelect.appendChild(opt);
    els.modelSelect.disabled = true;
    els.modelMetaPill.textContent = '';
    if (isCloud) renderOpenRouterPicker([], state.activeChat?.selected_model || '', activeBusy);
    renderCloudChatMeter();
    renderStatusBar();
    return;
  }
  els.modelSelect.disabled = activeBusy;
  const current = state.activeChat?.selected_model || '';
  let hasCurrent = false;
  if (isCloud) {
    const byMaker = new Map();
    for (const m of allChatModels) {
      const maker = m.maker || 'Other';
      if (!byMaker.has(maker)) byMaker.set(maker, []);
      byMaker.get(maker).push(m);
    }
    const sortedMakers = Array.from(byMaker.keys()).sort((a, b) => a.localeCompare(b));
    for (const maker of sortedMakers) {
      const group = document.createElement('optgroup');
      const list = byMaker.get(maker);
      group.label = `${maker} (${list.length})`;
      for (const m of list) {
        const opt = document.createElement('option');
        opt.value = m.name;
        const shortName = m.name.includes('/') ? m.name.slice(m.name.indexOf('/') + 1) : m.name;
        opt.textContent = m.is_free ? `${shortName} · FREE` : shortName;
        if (m.name === current) {
          opt.selected = true;
          hasCurrent = true;
        }
        group.appendChild(opt);
      }
      els.modelSelect.appendChild(group);
    }
    renderOpenRouterPicker(allChatModels, current, activeBusy);
  } else {
    for (const m of allChatModels) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = (prov === 'vool_cloud' || isDirectProvider(prov)) ? (m.display_name || m.name) : m.ram_fit_warning ? `${m.name} — ⚠ ${m.ram_fit_warning}` : m.name;
      if (m.name === current) {
        opt.selected = true;
        hasCurrent = true;
      }
      els.modelSelect.appendChild(opt);
    }
  }
  if (current && !hasCurrent) {
    const missing = document.createElement('option');
    missing.value = current;
    missing.textContent = prov === 'vool_cloud' && current === 'vool/auto' ? 'VOOL Mind (Auto — Legacy Alias)' : `${current} (unavailable on ${prov})`;
    missing.selected = true;
    els.modelSelect.prepend(missing);
  }
  els.modelMetaPill.textContent = formatModelMeta(els.modelSelect.value, prov);
  renderCloudChatMeter();
  renderStatusBar();
}
function renderToolsHeader() {
  if (!state.milestoneBEnabled) {
    els.toolsControls.classList.add('hidden');
    els.railMemoryBtn.classList.add('hidden');
    return;
  }
  els.toolsControls.classList.remove('hidden');
  els.railMemoryBtn.classList.remove('hidden');
  const toolsEnabled = Boolean(state.activeChat?.tools_enabled);
  const webGlobalOn = state.settings?.web_access_enabled !== false;
  const webEnabled = Boolean(state.activeChat?.web_enabled !== false && webGlobalOn);
  const prov = activeProvider();
  const isOr = prov === 'openrouter';
  const isVc = prov === 'vool_cloud';
  const isLocalOpenAi = prov === 'local_openai';
  const activeBusy = isChatRunning(state.activeChatId);
  els.toolsToggle.checked = toolsEnabled;
  els.toolsToggle.disabled = activeBusy;
  els.webToggleChip.classList.toggle('hidden', !toolsEnabled);
  els.webToggle.checked = webEnabled;
  els.webToggle.disabled = activeBusy || !webGlobalOn;
  syncThinkModeButton(state.settings?.think_mode);
  if (toolsEnabled) {
    els.workspacePill.classList.remove('hidden');
    const root = state.activeChat?.workspace_root;
    if (root) {
      const base = root.split(/[\\/]/).filter(Boolean).pop() || root;
      const grantBadge = state.workspaceGrant
        ? state.workspaceGrant.mode === 'workspace_yolo'
          ? ' · YOLO'
          : ' · trust'
        : '';
      els.workspacePill.textContent = `WS: ${base}${grantBadge}`;
      els.workspacePill.title = root;
      applyGitBadgeElement(els.workspaceGitPill, formatWorkspaceGitBadgeInfo(state.workspaceGitStatus || state.workspaceTree?.git_status));
    } else {
      els.workspacePill.textContent = 'Select workspace…';
      els.workspacePill.title = 'Choose a chat workspace folder before file/terminal operations';
      applyGitBadgeElement(els.workspaceGitPill, null);
    }
    const dSp = DIRECT_UI_SPECS[prov];
    els.composerHint.textContent = isVc ? `VOOL Spark · VOOL Mind (${webEnabled ? 'tools + web' : 'local tools'}) · Private memory stays on ${HOST_DEVICE_NOUN}`
      : dSp ? `${dSp.label} Direct (${webEnabled ? 'tools + web' : 'local tools'}) · Private memory stays on ${HOST_DEVICE_NOUN}`
      : isOr ? `OpenRouter cloud (${webEnabled ? 'tools + web' : 'local tools only'}) · Prompts & attachments leave ${HOST_DEVICE_NOUN} · No hidden inference`
      : isLocalOpenAi ? `Local Server (${state.localOpenAiUrl}) · Tools on${webEnabled ? ' · Web on' : ' · Web off'} · Governed workspace & terminal · No hidden inference`
      : `Local Ollama · Tools on${webEnabled ? ' · Web on' : ' · Web off'} · Governed workspace & terminal · No hidden inference`;
  } else {
    els.workspacePill.classList.add('hidden');
    applyGitBadgeElement(els.workspaceGitPill, null);
    const dSp = DIRECT_UI_SPECS[prov];
    els.composerHint.textContent = isVc ? `VOOL Spark · VOOL Mind chat · Private memory stays on ${HOST_DEVICE_NOUN}`
      : dSp ? `${dSp.label} Direct chat · Private memory stays on ${HOST_DEVICE_NOUN}`
      : isOr ? `OpenRouter cloud · Ordinary chat (0 tool schemas) · Prompts leave ${HOST_DEVICE_NOUN} · No hidden inference`
      : isLocalOpenAi ? `Ordinary chat (0 tool schemas) · Local Server (${state.localOpenAiUrl}) · No hidden inference`
      : 'Ordinary chat (0 tool schemas) · Single-model local Ollama · No hidden inference';
  }
  renderStatusBar();
}
function getChatQueue(chatId = state.activeChatId) {
  if (!chatId) return [];
  if (!Array.isArray(state.queueByChat[chatId])) state.queueByChat[chatId] = [];
  return state.queueByChat[chatId];
}
function hasPendingApprovalOwner() {
  const hasPendingPlan = (state.pendingPlans || []).some((p) => p.status === 'pending' || p.status === 'executing');
  const hasWaitingTurn = (state.turns || []).some((t) => t.status === 'waiting_approval');
  const phase = state.activeOwner?.phase;
  return Boolean(hasPendingPlan || hasWaitingTurn || phase === 'waiting_approval' || phase === 'executing_effect');
}
function hasPausedContinuationOwner() {
  return Boolean(
    (state.turns || []).some((t) => t.status === 'needs_continuation') ||
      state.activeOwner?.phase === 'needs_continuation',
  );
}
function isChatOwnerActive(chatId = state.activeChatId) {
  if (!chatId) return false;
  if (chatId === state.activeChatId) {
    return Boolean(
      isChatRunning(chatId) ||
        hasPendingApprovalOwner() ||
        hasPausedContinuationOwner() ||
        isChatQueuedForSlot(chatId),
    );
  }
  const rt = getChatRuntime(chatId);
  return Boolean(rt && ['streaming', 'executing_effect', 'waiting_approval', 'needs_continuation', 'queued'].includes(rt.phase));
}
function queuedAttachmentIdSet(chatId = state.activeChatId) {
  const set = new Set();
  for (const item of getChatQueue(chatId)) {
    for (const id of item.attachmentIds || []) set.add(id);
  }
  return set;
}
function getUnqueuedPendingAttachments(chatId = state.activeChatId) {
  const owned = queuedAttachmentIdSet(chatId);
  return (state.pendingAttachments || []).filter((a) => !owned.has(a.id));
}
function renderDispatchQueue() {
  const bar = els.dispatchQueueBar;
  const chatId = state.activeChatId;
  const queue = getChatQueue(chatId);
  const running = isChatRunning(chatId);
  const queuedForSlot = isChatQueuedForSlot(chatId);
  const rt = getChatRuntime(chatId);
  if (els.slotQueueNotice) {
    if (chatId && queuedForSlot && !running && queue.length === 0) {
      const pos = rt?.global_queue_position || 1;
      const isCloud = activeProvider() === 'openrouter';
      els.slotQueueNotice.textContent = isCloud
        ? `Queued in cloud scheduler (position #${pos}) — waiting for an open parallel turn slot.`
        : `Queued for local Ollama (position #${pos}) — waiting for another chat's local turn to finish.`;
      els.slotQueueNotice.classList.remove('hidden');
    } else {
      els.slotQueueNotice.textContent = '';
      els.slotQueueNotice.classList.add('hidden');
    }
  }
  if (!bar) return;
  bar.textContent = '';
  if (!chatId || queue.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const isPaused = Boolean(state.queuePausedByChat[chatId]);
  const waitingApproval = hasPendingApprovalOwner();
  const ownerActive = isChatOwnerActive(chatId);
  const head = makeEl('div', { className: 'dispatch-queue-head' });
  const titleText =
    waitingApproval && !running
      ? `Queued (${queue.length}) · Waiting on pending approval — not processed yet`
      : isPaused
        ? `Queued (${queue.length}) · Paused`
        : queuedForSlot && !running
          ? `Queued (${queue.length}) · Position #${rt?.global_queue_position || 1} waiting for inference slot`
          : ownerActive
            ? `Queued (${queue.length}) · FIFO — sends automatically after active turn`
            : `Queued (${queue.length}) · Ready`;
  head.appendChild(
    makeEl(
      'span',
      {
        className: `dispatch-queue-title${waitingApproval && !running ? ' is-waiting-approval' : ''}`,
        id: 'dispatch-queue-count',
      },
      titleText,
    ),
  );
  const headActions = makeEl('div', { className: 'dispatch-queue-head-actions' });
  if (waitingApproval && !running) {
    const cancelPendingBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'btn-danger-sm',
        id: 'queue-cancel-pending-btn',
        title: 'Immediately revoke the pending approval and stop that turn without executing',
      },
      'Cancel Pending',
    );
    cancelPendingBtn.addEventListener('click', () => stopGeneration());
    headActions.appendChild(cancelPendingBtn);
  }
  if ((!ownerActive || isPaused) && queue.length > 0 && !running && !waitingApproval) {
    const sendNextBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm', id: 'queue-send-next-btn' }, 'Send Next');
    sendNextBtn.addEventListener('click', async () => {
      state.queuePausedByChat[chatId] = false;
      try {
        await api(`/api/chats/${encodeURIComponent(chatId)}/queue/resume`, { method: 'POST', body: '{}' });
      } catch (err) {
        setBanner(`Resume queue failed: ${err.message}`);
      }
      await syncActiveChat({ preserveScroll: true });
    });
    headActions.appendChild(sendNextBtn);
  }
  const clearBtn = makeEl('button', { type: 'button', className: 'btn-sm', id: 'queue-clear-btn' }, 'Clear Queue');
  clearBtn.addEventListener('click', async () => {
    const count = queue.length;
    const pendingSyncs = queue.map((it) => it._syncPromise).filter(Boolean);
    state.queueByChat[chatId] = [];
    state.queuePausedByChat[chatId] = false;
    saveQueueToStorage();
    logDispatchEvent('queue_cleared', { chatId, count });
    renderDispatchQueue();
    renderPendingAttachments();
    updateComposerState();
    try {
      if (pendingSyncs.length) await Promise.allSettled(pendingSyncs);
      await api(`/api/chats/${encodeURIComponent(chatId)}/queue`, { method: 'DELETE' });
    } catch {
    }
  });
  headActions.appendChild(clearBtn);
  head.appendChild(headActions);
  bar.appendChild(head);
  const list = makeEl('div', { className: 'dispatch-queue-list' });
  queue.forEach((item, idx) => {
    const row = makeEl('div', { className: 'dispatch-queue-item' });
    row.dataset.queueItemId = item.id;
    const body = makeEl('div', { className: 'dispatch-queue-item-body' });
    body.appendChild(makeEl('span', { className: 'dispatch-queue-idx' }, `#${idx + 1}`));
    body.appendChild(makeEl('span', { className: 'dispatch-queue-text', title: item.text }, item.text || '(attachment only)'));
    if (item.attachmentNames?.length) {
      body.appendChild(
        makeEl(
          'span',
          { className: 'dispatch-queue-atts', title: item.attachmentNames.join(', ') },
          `+${item.attachmentNames.length} file${item.attachmentNames.length === 1 ? '' : 's'}`,
        ),
      );
    }
    const actions = makeEl('div', { className: 'dispatch-queue-item-actions' });
    if ((running || waitingApproval || hasPausedContinuationOwner()) && !state.stopAndSendInFlight) {
      const interruptBtn = makeEl(
        'button',
        {
          type: 'button',
          className: 'btn-warn-sm',
          title: 'Cancel active/pending turn (revoking uncommitted approvals) and send this message now; keeps remaining queued messages in order',
        },
        'Stop & Send Now',
      );
      interruptBtn.dataset.queueAction = 'stop-and-send';
      interruptBtn.addEventListener('click', () => {
        const currentIdx = queue.findIndex((x) => x.id === item.id);
        if (currentIdx === -1) return;
        const removed = queue.splice(currentIdx, 1)[0];
        saveQueueToStorage();
        renderDispatchQueue();
        renderPendingAttachments();
        updateComposerState();
        stopAndSendReplacement({ fromQueueItem: removed });
      });
      actions.appendChild(interruptBtn);
    }
    const editBtn = makeEl(
      'button',
      { type: 'button', className: 'btn-sm', 'aria-label': `Edit queued message #${idx + 1}` },
      'Edit',
    );
    editBtn.dataset.queueAction = 'edit';
    editBtn.addEventListener('click', async () => {
      const currentIdx = queue.findIndex((x) => x.id === item.id);
      if (currentIdx === -1) return;
      const removed = queue.splice(currentIdx, 1)[0];
      saveQueueToStorage();
      els.composerInput.value = removed.text || '';
      saveCurrentDraft();
      autoResizeComposer();
      els.composerInput.focus();
      logDispatchEvent('edited', { chatId, itemId: removed.id, queueLen: queue.length });
      renderDispatchQueue();
      renderPendingAttachments();
      updateComposerState();
      try {
        if (removed._syncPromise) await removed._syncPromise.catch(() => {});
        await api(`/api/chats/${encodeURIComponent(chatId)}/queue/${encodeURIComponent(removed.id)}?reason=edited_to_composer`, {
          method: 'DELETE',
        });
      } catch {
      }
    });
    const rmBtn = makeEl(
      'button',
      { type: 'button', className: 'btn-sm', 'aria-label': `Remove queued message #${idx + 1}` },
      'Remove',
    );
    rmBtn.dataset.queueAction = 'remove';
    rmBtn.addEventListener('click', async () => {
      const currentIdx = queue.findIndex((x) => x.id === item.id);
      if (currentIdx === -1) return;
      const removed = queue.splice(currentIdx, 1)[0];
      saveQueueToStorage();
      logDispatchEvent('removed', { chatId, itemId: removed.id, queueLen: queue.length });
      renderDispatchQueue();
      renderPendingAttachments();
      updateComposerState();
      try {
        if (removed._syncPromise) await removed._syncPromise.catch(() => {});
        await api(`/api/chats/${encodeURIComponent(chatId)}/queue/${encodeURIComponent(removed.id)}`, {
          method: 'DELETE',
        });
      } catch {
      }
    });
    actions.append(editBtn, rmBtn);
    row.append(body, actions);
    list.appendChild(row);
  });
  bar.appendChild(list);
}
function renderPendingAttachments() {
  const list = getUnqueuedPendingAttachments();
  const uploadingCount = Math.max(0, Number(state.uploadsInFlight || 0));
  els.pendingAttachments.textContent = '';
  if (!list.length && uploadingCount === 0) {
    els.pendingAttachments.classList.add('hidden');
    return;
  }
  els.pendingAttachments.classList.remove('hidden');
  if (uploadingCount > 0) {
    const upChip = makeEl(
      'div',
      { className: 'att-chip att-warn', attrs: { 'data-uploading': 'true', role: 'status' } },
      uploadingCount > 1 ? `Uploading ${uploadingCount} files…` : 'Uploading file…',
    );
    els.pendingAttachments.appendChild(upChip);
  }
  const mInfo = currentModelInfo();
  const supportsVision = Boolean(mInfo?.supports_vision);
  for (const att of list) {
    const chip = document.createElement('div');
    const isVisionBlocked = att.kind === 'image' && !supportsVision;
    const isErr = att.status === 'unsupported' || att.status === 'error' || isVisionBlocked;
    const isWarn = att.status === 'warning' || att.truncated;
    chip.className = `att-chip${isErr ? ' att-error' : isWarn ? ' att-warn' : ''}`;
    chip.dataset.attachmentId = att.id;
    const label = document.createElement('span');
    let detail = formatBytes(att.size_bytes);
    if (isVisionBlocked) detail += ' · model lacks vision';
    else if (att.status === 'unsupported' || att.status === 'error') detail += ` · ${att.error_message || att.status}`;
    else if (att.kind === 'image') detail += ' · vision image';
    else if (att.kind === 'pdf') detail += ` · ${att.page_count ?? '?'}p, ${att.extracted_chars} chars${att.truncated ? ' (trimmed)' : ''}`;
    else detail += ` · ${att.extracted_chars} chars${att.truncated ? ' (trimmed)' : ''}`;
    label.textContent = `${att.filename} (${detail})`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'att-remove';
    rm.setAttribute('aria-label', `Remove ${att.filename}`);
    rm.textContent = '×';
    rm.addEventListener('click', async () => {
      await api(`/api/chats/${encodeURIComponent(state.activeChatId)}/attachments/${encodeURIComponent(att.id)}`, {
        method: 'DELETE',
      });
      await syncActiveChat();
    });
    chip.appendChild(label);
    chip.appendChild(rm);
    els.pendingAttachments.appendChild(chip);
  }
}
async function toggleArchiveChat(chatId, archived) {
  if (!chatId) return;
  try {
    await api(`/api/chats/${encodeURIComponent(chatId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: Boolean(archived) }),
    });
    const chatsData = await api('/api/chats');
    state.chats = chatsData.chats || [];
    if (archived && state.activeChatId === chatId) {
      const nextActive = state.chats.find((c) => !c.archived);
      if (nextActive) {
        await selectChat(nextActive.id);
      } else {
        await createNewChat();
        return;
      }
    } else if (!archived && state.activeChatId === chatId && state.activeChat) {
      state.activeChat.archived = false;
    }
    renderExplorer();
  } catch (err) {
    setBanner(`Failed to ${archived ? 'archive' : 'restore'} chat: ${err.message}`);
  }
}
function renderExplorer() {
  const q = state.explorerFilter.trim().toLowerCase();
  const filteredChats = state.chats.filter(
    (c) => !q || (c.title || '').toLowerCase().includes(q) || (c.selected_model || '').toLowerCase().includes(q),
  );
  const activeChats = filteredChats.filter((c) => !c.archived);
  const archivedChats = filteredChats.filter((c) => Boolean(c.archived));
  els.sessionsCount.textContent = String(activeChats.length);
  els.chatList.textContent = '';
  const buildChatItemRow = (chat, { isArchived = false } = {}) => {
    const row = document.createElement('div');
    row.className = `chat-item${chat.id === state.activeChatId ? ' active' : ''}${isArchived ? ' is-archived' : ''}`;
    row.dataset.chatId = chat.id;
    row.dataset.archived = isArchived ? '1' : '0';
    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'chat-item-main';
    if (chat.id === state.activeChatId) {
      mainBtn.setAttribute('aria-current', 'page');
    }
    mainBtn.addEventListener('click', () => {
      state.activeView = 'chat';
      state.mobileDrawerOpen = false;
      applyShellLayout();
      selectChat(chat.id);
    });
    mainBtn.addEventListener('keydown', (e) => {
      if (e.key === 'F2') {
        e.preventDefault();
        openRenameDialog(chat, mainBtn);
      }
    });
    const headRow = document.createElement('div');
    headRow.className = 'chat-item-head';
    const title = document.createElement('span');
    title.className = 'chat-item-title';
    title.textContent = chat.title || 'New chat';
    headRow.appendChild(title);
    const rt = getChatRuntime(chat.id);
    let badgeText = '';
    let badgeClass = '';
    if (rt?.phase === 'streaming' || rt?.phase === 'executing_effect') {
      badgeText = rt.phase === 'executing_effect' ? 'Running' : 'Generating';
      badgeClass = 'is-running';
    } else if (rt?.phase === 'waiting_approval' || (rt?.pending_plan_count || 0) > 0) {
      badgeText = 'Approval';
      badgeClass = 'is-approval';
    } else if (rt?.phase === 'queued') {
      badgeText = rt.global_queue_position ? `Queued #${rt.global_queue_position}` : 'Queued';
      badgeClass = 'is-queued';
    } else if (rt?.phase === 'needs_continuation') {
      badgeText = 'Paused';
      badgeClass = 'is-approval';
    } else if (rt?.last_turn_status === 'interrupted') {
      badgeText = 'Interrupted';
      badgeClass = 'is-interrupted';
    } else if (state.unreadFailedChats.has(chat.id)) {
      badgeText = 'Failed';
      badgeClass = 'is-failed';
    } else if (state.unreadCompletedChats.has(chat.id)) {
      badgeText = 'New';
      badgeClass = 'is-unread';
    } else if ((rt?.queued_count || 0) > 0) {
      badgeText = rt.queue_paused ? `Paused (${rt.queued_count})` : `Queued (${rt.queued_count})`;
      badgeClass = 'is-queued';
    }
    if (badgeText) {
      const badge = makeEl('span', { className: `chat-status-pill ${badgeClass}` }, badgeText);
      badge.dataset.chatStatus = badgeClass.replace(/^is-/, '');
      headRow.appendChild(badge);
    }
    const sub = document.createElement('span');
    sub.className = 'chat-item-sub';
    const provTag = chat.provider === 'openrouter' ? 'cloud · ' : '';
    const qExtra =
      (rt?.queued_count || 0) > 0 && (rt?.phase === 'streaming' || rt?.phase === 'waiting_approval')
        ? ` · +${rt.queued_count}q`
        : '';
    sub.textContent = `${provTag}${chat.selected_model || 'No model'}${chat.tools_enabled ? ' · tools' : ''}${qExtra}`;
    mainBtn.appendChild(headRow);
    mainBtn.appendChild(sub);
    const actions = document.createElement('div');
    actions.className = 'chat-item-actions';
    const archiveBtn = document.createElement('button');
    archiveBtn.type = 'button';
    archiveBtn.className = 'icon-btn';
    archiveBtn.dataset.chatAction = isArchived ? 'unarchive' : 'archive';
    archiveBtn.title = isArchived ? 'Restore chat from archive' : 'Archive chat';
    archiveBtn.setAttribute('aria-label', `${isArchived ? 'Restore' : 'Archive'} ${chat.title || 'New chat'}`);
    archiveBtn.appendChild(createIcon(isArchived ? 'archiveRestore' : 'archive', 12));
    archiveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleArchiveChat(chat.id, !isArchived);
    });
    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'icon-btn';
    renameBtn.title = 'Rename chat';
    renameBtn.setAttribute('aria-label', `Rename ${chat.title}`);
    renameBtn.appendChild(createIcon('edit', 12));
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openRenameDialog(chat, renameBtn);
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn';
    delBtn.title = 'Delete chat';
    delBtn.setAttribute('aria-label', `Delete ${chat.title}`);
    delBtn.appendChild(createIcon('trash', 12));
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeleteDialog(chat);
    });
    actions.appendChild(archiveBtn);
    actions.appendChild(renameBtn);
    actions.appendChild(delBtn);
    row.appendChild(mainBtn);
    row.appendChild(actions);
    return row;
  };
  for (const chat of activeChats) {
    els.chatList.appendChild(buildChatItemRow(chat, { isArchived: false }));
  }
  if (els.archivedChatsDetails && els.archivedChatList && els.archivedCount) {
    els.archivedCount.textContent = String(archivedChats.length);
    els.archivedChatList.textContent = '';
    els.archivedChatsDetails.classList.toggle('hidden', archivedChats.length === 0);
    if (q && archivedChats.length > 0) {
      els.archivedChatsDetails.open = true;
    }
    for (const chat of archivedChats) {
      els.archivedChatList.appendChild(buildChatItemRow(chat, { isArchived: true }));
    }
  }
  const tree = state.workspaceTree || { bound: false, exists: false, entries: [] };
  const baseName = tree.workspace_root ? tree.workspace_root.split(/[\\/]+/).filter(Boolean).pop() : null;
  const expGit = formatWorkspaceGitBadgeInfo(tree.git_status || state.workspaceGitStatus);
  els.expWsLabel.textContent = baseName ? `WS · ${baseName}${expGit ? ` · ${expGit.text}` : ''}` : 'Workspace';
  els.explorerFilesList.textContent = '';
  const fileEntries = (tree.entries || []).filter((e) => !q || e.relative_path.toLowerCase().includes(q));
  if (els.expWsCount) {
    const totalCount = tree.total_top_level || fileEntries.length;
    els.expWsCount.textContent = tree.bound && totalCount > 0 ? String(totalCount) : '';
  }
  if (els.explorerWsDetails && q && tree.bound && fileEntries.length > 0) {
    els.explorerWsDetails.open = true;
  }
  if (!tree.bound) {
    const empty = document.createElement('div');
    empty.className = 'fb-tree-empty';
    empty.textContent = 'No workspace bound';
    els.explorerFilesList.appendChild(empty);
  } else if (!tree.exists || fileEntries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fb-tree-empty';
    empty.textContent = q ? 'No matching files' : 'Empty workspace';
    els.explorerFilesList.appendChild(empty);
  } else {
    const makeTreeFileBtn = (item, labelText) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `fb-tree-btn mono${state.selectedPreviewPath === item.relative_path ? ' is-active' : ''}`;
      btn.title = `${item.relative_path} (${item.kind === 'file' ? formatBytes(item.size_bytes) : 'dir'})`;
      btn.appendChild(createIcon(item.kind === 'dir' ? 'folder' : 'file', 12));
      const lbl = document.createElement('span');
      lbl.className = 'fb-tree-label';
      lbl.textContent = labelText || item.name || item.relative_path;
      btn.appendChild(lbl);
      btn.addEventListener('click', () => {
        if (item.kind === 'file') {
          openFilePreview(item.relative_path);
        } else {
          setActiveView('files');
        }
      });
      return btn;
    };
    const childrenByDir = new Map();
    const topEntries = [];
    for (const item of fileEntries) {
      const slashIdx = item.relative_path.indexOf('/');
      if (slashIdx === -1) {
        topEntries.push(item);
      } else {
        const parentRel = item.relative_path.slice(0, slashIdx);
        if (!childrenByDir.has(parentRel)) childrenByDir.set(parentRel, []);
        childrenByDir.get(parentRel).push(item);
      }
    }
    const seenTopPaths = new Set(topEntries.map((t) => t.relative_path));
    for (const parentRel of childrenByDir.keys()) {
      if (!seenTopPaths.has(parentRel)) {
        topEntries.push({ relative_path: parentRel, name: parentRel, kind: 'dir', depth: 0, child_count: childrenByDir.get(parentRel).length });
      }
    }
    for (const item of topEntries.slice(0, 60)) {
      if (item.kind === 'dir') {
        const kids = childrenByDir.get(item.relative_path) || [];
        const det = document.createElement('details');
        det.className = 'fb-tree-dir';
        if (q) det.open = true;
        const sum = document.createElement('summary');
        sum.className = 'fb-tree-dir-summary mono';
        sum.title = `${item.relative_path}/`;
        sum.appendChild(makeEl('span', { className: 'fb-tree-dir-caret', 'aria-hidden': 'true' }, '▸'));
        sum.appendChild(createIcon('folder', 12));
        sum.appendChild(makeEl('span', { className: 'fb-tree-label' }, item.name || item.relative_path));
        const countNum = typeof item.child_count === 'number' ? item.child_count : kids.length;
        if (countNum > 0) {
          sum.appendChild(makeEl('span', { className: 'fb-tree-dir-count' }, String(countNum)));
        }
        det.appendChild(sum);
        const childWrap = document.createElement('div');
        childWrap.className = 'fb-tree-dir-children';
        if (kids.length === 0) {
          childWrap.appendChild(makeEl('div', { className: 'fb-tree-empty' }, countNum > 0 ? 'Open Files view to browse' : 'Empty folder'));
        } else {
          for (const ch of kids.slice(0, 25)) {
            const shortName = ch.relative_path.slice(item.relative_path.length + 1) || ch.name;
            childWrap.appendChild(makeTreeFileBtn(ch, shortName));
          }
          if (countNum > kids.length) {
            const moreBtn = makeEl('button', { type: 'button', className: 'fb-tree-btn mono' }, `… +${countNum - kids.length} more in Files`);
            moreBtn.addEventListener('click', () => setActiveView('files'));
            childWrap.appendChild(moreBtn);
          }
        }
        det.appendChild(childWrap);
        els.explorerFilesList.appendChild(det);
      } else {
        els.explorerFilesList.appendChild(makeTreeFileBtn(item, item.name || item.relative_path));
      }
    }
    if (tree.truncated || topEntries.length > 60) {
      const moreRoot = makeEl(
        'button',
        { type: 'button', className: 'fb-tree-btn mono' },
        `View all (${tree.total_top_level || topEntries.length} items) in Files…`,
      );
      moreRoot.addEventListener('click', () => setActiveView('files'));
      els.explorerFilesList.appendChild(moreRoot);
    }
  }
  const recoverable = (state.deletions || []).filter((d) => !d.restored_at);
  els.vaultCount.textContent = String(recoverable.length);
  els.explorerVaultList.textContent = '';
  if (recoverable.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fb-tree-empty';
    empty.textContent = 'Empty';
    els.explorerVaultList.appendChild(empty);
  } else {
    for (const d of recoverable.slice(0, 12)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fb-tree-btn mono';
      btn.title = `Recoverable: ${d.relative_path} (${formatBytes(d.size_bytes)})`;
      btn.appendChild(createIcon('rotate', 12));
      const lbl = document.createElement('span');
      lbl.className = 'fb-tree-label';
      lbl.textContent = d.relative_path;
      btn.appendChild(lbl);
      btn.addEventListener('click', () => setActiveView('files'));
      els.explorerVaultList.appendChild(btn);
    }
  }
}
async function refreshWorkspaceSideData() {
  const targetId = state.activeChatId;
  if (!targetId) return;
  try {
    const [treeData, delData] = await Promise.all([
      api(`/api/chats/${encodeURIComponent(targetId)}/workspace/tree`),
      api(`/api/chats/${encodeURIComponent(targetId)}/deletions`),
    ]);
    if (state.activeChatId !== targetId) return;
    state.workspaceTree = treeData;
    state.workspaceGitStatus = treeData.git_status ?? null;
    state.deletions = delData.deletions || [];
    renderExplorer();
    renderToolsHeader();
    renderStatusBar();
    if (state.activeView === 'files') renderFilesWorkbench();
  } catch {
  }
}
async function openFilePreview(relPath) {
  if (!state.activeChatId) return;
  state.selectedPreviewPath = relPath;
  state.activeView = 'files';
  state.mobileDrawerOpen = false;
  applyShellLayout();
  renderExplorer();
  try {
    state.selectedPreviewData = await api(
      `/api/chats/${encodeURIComponent(state.activeChatId)}/workspace/preview?path=${encodeURIComponent(relPath)}`,
    );
  } catch (err) {
    state.selectedPreviewData = { error: err.message, relative_path: relPath };
  }
  renderFilesWorkbench();
}
function renderFilesWorkbench() {
  const wrap = els.filesWorkbenchContent;
  wrap.textContent = '';
  const leftCard = document.createElement('div');
  leftCard.className = 'fb-files-card';
  const wsHdr = document.createElement('div');
  wsHdr.className = 'fb-insp-title';
  wsHdr.textContent = 'Scoped Workspace Tree';
  leftCard.appendChild(wsHdr);
  const pathBox = document.createElement('div');
  pathBox.className = 'diag-box mono';
  pathBox.textContent = state.activeChat?.workspace_root || 'No workspace bound yet.';
  leftCard.appendChild(pathBox);
  const treeEntries = state.workspaceTree?.entries || [];
  if (!treeEntries.length) {
    const empty = document.createElement('p');
    empty.className = 'field-help';
    empty.textContent = 'No regular files in this chat workspace yet.';
    leftCard.appendChild(empty);
  } else {
    const list = document.createElement('div');
    list.className = 'fb-tree-list';
    for (const item of treeEntries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `fb-tree-btn mono${state.selectedPreviewPath === item.relative_path ? ' is-active' : ''}`;
      btn.appendChild(createIcon(item.kind === 'dir' ? 'folder' : 'file', 13));
      const lbl = document.createElement('span');
      lbl.className = 'fb-tree-label';
      lbl.textContent = item.relative_path;
      btn.appendChild(lbl);
      if (item.kind === 'file') {
        const sz = document.createElement('span');
        sz.className = 'cmd-kbd';
        sz.textContent = formatBytes(item.size_bytes);
        btn.appendChild(sz);
        btn.addEventListener('click', () => openFilePreview(item.relative_path));
      }
      list.appendChild(btn);
    }
    leftCard.appendChild(list);
  }
  const rightCol = document.createElement('div');
  rightCol.className = 'settings-body';
  const prevCard = document.createElement('div');
  prevCard.className = 'fb-files-card';
  const prevTitle = document.createElement('div');
  prevTitle.className = 'fb-insp-title';
  prevTitle.textContent = state.selectedPreviewData?.relative_path
    ? `File Preview · ${state.selectedPreviewData.relative_path}`
    : 'File Preview';
  prevCard.appendChild(prevTitle);
  if (!state.selectedPreviewData) {
    const hint = document.createElement('p');
    hint.className = 'field-help';
    hint.textContent = 'Select a workspace file on the left (or in the Explorer) to inspect its contents and SHA-256 digest.';
    prevCard.appendChild(hint);
  } else if (state.selectedPreviewData.error) {
    const err = document.createElement('div');
    err.className = 'error-callout';
    err.textContent = state.selectedPreviewData.error;
    prevCard.appendChild(err);
  } else {
    const d = state.selectedPreviewData;
    const meta = document.createElement('div');
    meta.className = 'fb-kv mono';
    meta.append(
      makeEl('dt', {}, 'Size'),
      makeEl('dd', {}, formatBytes(d.size_bytes)),
      makeEl('dt', {}, 'SHA-256'),
      makeEl('dd', {}, d.sha256),
    );
    prevCard.appendChild(meta);
    if (d.is_binary) {
      prevCard.appendChild(makeEl('p', { className: 'field-help' }, 'Binary file — text preview suppressed safely.'));
    } else {
      const pre = document.createElement('pre');
      pre.className = 'diag-pre mono';
      pre.textContent = d.content || '(empty file)';
      prevCard.appendChild(pre);
      if (d.truncated) {
        prevCard.appendChild(makeEl('p', { className: 'field-help' }, 'Preview truncated to first 64 KiB.'));
      }
    }
  }
  rightCol.appendChild(prevCard);
  const vaultCard = document.createElement('div');
  vaultCard.className = 'fb-files-card';
  const vHead = document.createElement('div');
  vHead.className = 'fb-insp-title';
  vHead.textContent = `Recovery Deletion Vault (${state.deletions.length} record${state.deletions.length === 1 ? '' : 's'})`;
  vaultCard.appendChild(vHead);
  if (!state.deletions.length) {
    vaultCard.appendChild(makeEl('p', { className: 'field-help' }, 'No governed deletions recorded in this workspace.'));
  } else {
    for (const d of state.deletions) {
      const row = document.createElement('div');
      row.className = 'fb-vault-row';
      row.dataset.deletionId = d.id;
      const info = document.createElement('div');
      info.className = 'mono wrap-anywhere';
      info.textContent = `${d.relative_path} · ${formatBytes(d.size_bytes)} · sha256:${d.sha256.slice(0, 12)} · ${
        d.restored_at ? 'restored' : 'recoverable'
      }`;
      row.appendChild(info);
      if (!d.restored_at) {
        const restBtn = document.createElement('button');
        restBtn.type = 'button';
        restBtn.className = 'btn-primary-sm';
        restBtn.textContent = 'Restore Exact Bytes';
        restBtn.disabled = isChatRunning(state.activeChatId);
        restBtn.addEventListener('click', async () => {
          restBtn.disabled = true;
          try {
            const res = await api(
              `/api/chats/${encodeURIComponent(state.activeChatId)}/deletions/${encodeURIComponent(d.id)}/restore`,
              { method: 'POST' },
            );
            setBanner(`Restored "${res.restored.relative_path}" (byte-identical SHA-256 verified).`);
            await refreshWorkspaceSideData();
          } catch (err) {
            setBanner(`Restore blocked: ${err.message}`);
            restBtn.disabled = false;
          }
        });
        row.appendChild(restBtn);
      } else {
        row.appendChild(makeEl('span', { className: 'status-pill is-ok' }, 'Restored'));
      }
      vaultCard.appendChild(row);
    }
  }
  rightCol.appendChild(vaultCard);
  wrap.appendChild(leftCard);
  wrap.appendChild(rightCol);
}
function makeEl(tag, props = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'attrs' && typeof v === 'object') {
      for (const [ak, av] of Object.entries(v)) {
        if (av !== undefined && av !== null) node.setAttribute(ak, String(av));
      }
    } else node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}
async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
    }
  }
  const ta = document.createElement('textarea');
  ta.className = 'sr-only';
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Clipboard write rejected');
  return true;
}
function copyTextSafe(text, buttonEl) {
  const prev = buttonEl.textContent;
  writeClipboardText(text)
    .then(() => {
      buttonEl.textContent = 'Copied';
      setTimeout(() => { buttonEl.textContent = prev; }, 1400);
    })
    .catch(() => {
      buttonEl.textContent = 'Copy failed';
      setTimeout(() => { buttonEl.textContent = prev; }, 1400);
    });
}
let copyAllFeedbackTimer = null;
async function copyAllConversation() {
  if (!state.activeChatId || !els.copyAllBtn) return;
  const btn = els.copyAllBtn;
  if (copyAllFeedbackTimer) {
    clearTimeout(copyAllFeedbackTimer);
    copyAllFeedbackTimer = null;
  }
  btn.disabled = true;
  btn.textContent = 'Copying…';
  delete btn.dataset.copyState;
  try {
    const data = await api(`/api/chats/${encodeURIComponent(state.activeChatId)}/export`);
    const markdown = String(data.markdown || '');
    await writeClipboardText(markdown);
    btn.dataset.copyState = 'copied';
    btn.textContent = data.incomplete_snapshot ? 'Copied (partial)' : 'Copied ✓';
    btn.title = data.incomplete_snapshot
      ? 'Copied incomplete snapshot (generation still streaming)'
      : `Copied ${data.char_count} chars (${data.turn_count} turn${data.turn_count === 1 ? '' : 's'})`;
    copyAllFeedbackTimer = setTimeout(() => {
      btn.textContent = 'Copy All';
      delete btn.dataset.copyState;
    }, 2200);
  } catch (err) {
    btn.dataset.copyState = 'error';
    btn.textContent = 'Copy failed';
    setBanner(`Copy All failed: ${err?.message || 'Clipboard unavailable'}`);
    copyAllFeedbackTimer = setTimeout(() => {
      btn.textContent = 'Copy All';
      delete btn.dataset.copyState;
    }, 2200);
  } finally {
    btn.disabled = false;
  }
}
function autoResizeComposer() {
  els.composerInput.style.height = 'auto';
  els.composerInput.style.height = `${Math.min(els.composerInput.scrollHeight, 180)}px`;
}
function saveCurrentDraft() {
  if (!state.activeChatId) return;
  state.draftsByChat[state.activeChatId] = els.composerInput.value;
  saveDraftsToStorage();
}
function restoreDraftForChat(chatId) {
  const nextVal = chatId && Object.prototype.hasOwnProperty.call(state.draftsByChat, chatId)
    ? state.draftsByChat[chatId]
    : '';
  els.composerInput.value = nextVal;
  autoResizeComposer();
}
function describePlanStatus(plan, uiOverride = null) {
  const phase = uiOverride?.phase || plan.status || 'pending';
  const decisionReceiptId =
    plan?.result?.decision_receipt_id ||
    uiOverride?.decisionReceiptId ||
    (phase !== 'pending' && phase !== 'executing' && phase !== 'submitting' ? `rcpt_${plan.id}_${phase}` : '');
  if (phase === 'submitting') {
    const label =
      uiOverride?.decision === 'deny'
        ? 'Submitting denial…'
        : plan.action === 'shell_run'
          ? 'Approved — executing command…'
          : 'Approved — executing…';
    return { phase: 'submitting', shortOutcome: 'Executing', label, badgeClass: 'plan-inflight', settled: false, inFlight: true };
  }
  if (phase === 'committed') {
    const dec = plan.result?.decision || uiOverride?.decision;
    const decText =
      dec === 'allow_workspace'
        ? 'Approved (workspace edits)'
        : dec === 'workspace_grant'
          ? 'Allowed (standing grant)'
          : 'Approved (allow once)';
    const eff = plan.effect_id ? ` · ${plan.effect_id.slice(0, 12)}` : '';
    const exitBit =
      plan.action === 'shell_run' && plan.result?.exit_code != null
        ? ` · exit ${plan.result.exit_code}`
        : '';
    const ranWithErr = plan.result?.ok === false;
    return {
      phase: 'committed',
      shortOutcome: ranWithErr ? 'Ran with error' : 'Approved',
      label: `${decText}${exitBit}${eff}`,
      badgeClass: ranWithErr ? 'plan-failed' : 'plan-committed',
      settled: true,
      inFlight: false,
      decisionReceiptId,
    };
  }
  if (phase === 'executing') {
    return {
      phase: 'executing',
      shortOutcome: 'Executing',
      label: plan.action === 'shell_run' ? 'Executing command…' : 'Executing approved action…',
      badgeClass: 'plan-inflight',
      settled: false,
      inFlight: true,
    };
  }
  if (phase === 'denied') {
    return {
      phase: 'denied',
      shortOutcome: 'Denied',
      label: 'Denied by user · 0 modified',
      badgeClass: 'plan-denied',
      settled: true,
      inFlight: false,
      decisionReceiptId,
    };
  }
  if (phase === 'cancelled') {
    const reason = plan.result?.reason || plan.result?.error_code || '';
    const revokedLabels = {
      extension_disabled_or_revoked: 'Revoked (extension/auth changed) · not executed',
      extension_permission_stale: 'Revoked (schema changed) · not executed',
      tools_disabled: 'Revoked (tools disabled) · not executed',
      workspace_root_changed: 'Revoked (workspace changed) · not executed',
    };
    const isRevoked = Boolean(revokedLabels[reason]);
    return {
      phase: 'cancelled',
      shortOutcome: isRevoked ? 'Revoked' : 'Cancelled',
      label: revokedLabels[reason] || 'Cancelled · not executed',
      badgeClass: 'plan-cancelled',
      settled: true,
      inFlight: false,
    };
  }
  if (phase === 'interrupted') {
    const eff = plan.effect_id ? ` · ${plan.effect_id.slice(0, 12)}` : '';
    return {
      phase: 'interrupted',
      shortOutcome: 'Interrupted',
      label: `Interrupted after start · partial side effects possible${eff}`,
      badgeClass: 'plan-failed',
      settled: true,
      inFlight: false,
    };
  }
  if (phase === 'uncertain') {
    return {
      phase: 'uncertain',
      shortOutcome: 'Uncertain',
      label: 'Uncertain (server restarted mid-effect) · inspect workspace',
      badgeClass: 'plan-failed',
      settled: true,
      inFlight: false,
    };
  }
  if (phase === 'expired') {
    return {
      phase: 'expired',
      shortOutcome: 'Expired',
      label: 'Expired · not executed',
      badgeClass: 'plan-cancelled',
      settled: true,
      inFlight: false,
    };
  }
  if (phase === 'failed') {
    const err = plan.result?.error_code || plan.result?.error || 'execution failed';
    return {
      phase: 'failed',
      shortOutcome: 'Failed',
      label: `Failed (${err})`,
      badgeClass: 'plan-failed',
      settled: true,
      inFlight: false,
    };
  }
  return { phase: 'pending', shortOutcome: 'Pending', label: 'Pending decision', badgeClass: '', settled: false, inFlight: false };
}
function updatePlanCardInDom(planId, planObj, uiOverride = null) {
  const cards = document.querySelectorAll(`[data-plan-id="${CSS.escape(planId)}"]`);
  const info = describePlanStatus(planObj || { id: planId, status: uiOverride?.phase || 'pending' }, uiOverride);
  for (const card of cards) {
    if (info.settled && planObj && planObj.action && card.tagName !== 'DETAILS') {
      const collapsed = buildApprovalCard(planObj);
      card.replaceWith(collapsed);
      continue;
    }
    card.dataset.planStatus = info.phase;
    card.classList.toggle('plan-inflight', info.inFlight);
    card.classList.toggle('plan-settled', info.settled);
    const badge = card.querySelector('.plan-status-badge');
    if (badge) {
      badge.className = `plan-status-badge${info.badgeClass ? ` ${info.badgeClass}` : ''}`;
      badge.textContent = info.label;
    }
    const decisionBtns = card.querySelectorAll('button[data-decision]');
    for (const btn of decisionBtns) {
      btn.disabled = info.inFlight || info.settled || isChatRunning(state.activeChatId);
      if (info.settled) btn.classList.add('hidden');
    }
    let note = card.querySelector('.plan-decision-note');
    if (info.inFlight || info.settled) {
      if (!note) {
        note = document.createElement('span');
        note.className = 'plan-decision-note';
        const actions = card.querySelector('.approval-actions');
        if (actions) actions.appendChild(note);
      }
      if (note) note.textContent = info.inFlight ? info.label : `Recorded: ${info.label}`;
    }
  }
}
function formatTurnModelIdentity(turn) {
  const provider = turn?.provider || 'ollama';
  const provPrefix = provider === 'openrouter' ? 'OpenRouter · ' : '';
  const reqModel =
    typeof turn?.requested_model === 'string' && turn.requested_model.trim()
      ? turn.requested_model.trim()
      : null;
  const repModel =
    typeof turn?.reported_model === 'string' && turn.reported_model.trim()
      ? turn.reported_model.trim()
      : null;
  const digestShort =
    typeof turn?.model_digest === 'string' && turn.model_digest.trim()
      ? `${turn.model_digest.trim().slice(0, 12)}…`
      : null;
  const headerText =
    repModel && reqModel && repModel !== reqModel
      ? `${provPrefix}${reqModel} (reported: ${repModel})`
      : repModel
        ? `${provPrefix}${repModel}`
        : reqModel
          ? `${provPrefix}${reqModel} (unreported)`
          : `${provPrefix}model unavailable (unreported)`;
  const menuModelText =
    repModel && reqModel && repModel !== reqModel
      ? `${repModel} (req: ${reqModel})`
      : repModel
        ? repModel
        : reqModel
          ? `${reqModel} (unreported)`
          : 'unreported';
  const receiptText = `${provider} · requested: ${reqModel || 'unavailable'} · reported: ${repModel || 'unreported'} · digest: ${digestShort || 'unavailable'}`;
  const inspectorModelText = repModel
    ? reqModel && repModel !== reqModel
      ? `${provider} · ${repModel} (req: ${reqModel})`
      : `${provider} · ${repModel}`
    : `${provider} · ${reqModel || 'unavailable'} (unreported)`;
  return {
    provider,
    reqModel,
    repModel,
    digestShort,
    headerText,
    menuModelText,
    receiptText,
    inspectorModelText,
  };
}
function describeShellScopeBadge(rawScope) {
  if (rawScope === 'workspace_sandbox') {
    return { isSandbox: true, isWarnScope: false, badgeLabel: 'Workspace write sandbox' };
  }
  if (rawScope === 'host_unconfined') {
    return { isSandbox: false, isWarnScope: true, badgeLabel: 'UNCONFINED HOST SCOPE' };
  }
  return { isSandbox: false, isWarnScope: true, badgeLabel: 'SCOPE UNAVAILABLE (UNVERIFIED)' };
}
function buildCommandApprovalCard(plan, { compact = false } = {}) {
  const payload = plan.proposed_payload || {};
  const scopeInfo = describeShellScopeBadge(payload.execution_scope);
  const hasWarnings = Array.isArray(payload.warnings) && payload.warnings.length > 0;
  const st = describePlanStatus(plan, state.planUiState[plan.id]);
  if (st.settled) {
    const det = document.createElement('details');
    det.className = `command-card approval-record-disclosure plan-settled${hasWarnings || scopeInfo.isWarnScope ? ' command-warn' : ''}`;
    det.dataset.planId = plan.id;
    det.dataset.action = 'shell_run';
    det.dataset.planStatus = st.phase;
    if (state.disclosure === 'forensic') det.open = true;
    const sum = document.createElement('summary');
    sum.className = 'approval-record-summary';
    const cmdSnippet = String(payload.command || '').replace(/\s+/g, ' ').trim().slice(0, 64);
    sum.append(
      makeEl('span', { className: 'approval-record-title' }, `${st.shortOutcome} · ${payload.is_local_git ? 'git' : 'terminal'}`),
      ...(cmdSnippet ? [makeEl('code', { className: 'approval-record-target' }, cmdSnippet)] : []),
      makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'approval-record-body' });
    const badges = makeEl('div', { className: 'command-card-badges' });
    badges.append(
      makeEl('span', { className: 'scope-badge' }, payload.shell || 'system shell'),
      makeEl('span', { className: 'scope-badge', title: payload.cwd_canonical || '' }, `cwd: ${payload.cwd_relative || '.'}`),
      makeEl(
        'span',
        { className: `scope-badge${scopeInfo.isWarnScope ? ' scope-unconfined' : ''}` },
        scopeInfo.badgeLabel,
      ),
    );
    const pre = document.createElement('pre');
    pre.className = 'command-pre';
    const code = document.createElement('code');
    code.textContent = payload.command || '';
    pre.appendChild(code);
    body.append(badges, pre);
    if (plan.result?.error) {
      body.appendChild(makeEl('div', { className: 'plan-result-error' }, String(plan.result.error)));
    }
    if (plan.result?.stdout || plan.result?.stderr) {
      const outBits = [];
      if (plan.result.stdout) outBits.push(String(plan.result.stdout).slice(0, 600));
      if (plan.result.stderr) outBits.push(`[stderr]\n${String(plan.result.stderr).slice(0, 400)}`);
      body.appendChild(makeEl('pre', { className: 'diag-pre' }, outBits.join('\n')));
    }
    if (hasWarnings) {
      body.appendChild(makeEl('div', { className: 'command-warnings' }, `Warnings: ${payload.warnings.join(' · ')}`));
    }
    if (!compact && payload.scope_disclosure) {
      body.appendChild(makeEl('div', { className: 'command-disclosure' }, payload.scope_disclosure));
    }
    const actions = makeEl('div', { className: 'approval-actions' });
    const copyBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Copy');
    copyBtn.dataset.commandCopy = 'true';
    copyBtn.addEventListener('click', () => copyTextSafe(payload.command || '', copyBtn));
    actions.append(copyBtn, makeEl('span', { className: 'plan-decision-note' }, `Recorded: ${st.label}`));
    body.appendChild(actions);
    det.appendChild(body);
    return det;
  }
  const card = document.createElement('div');
  card.className = `command-card${hasWarnings || scopeInfo.isWarnScope ? ' command-warn' : ''}${st.inFlight ? ' plan-inflight' : ''}`;
  card.dataset.planId = plan.id;
  card.dataset.action = 'shell_run';
  card.dataset.planStatus = st.phase;
  const hdr = document.createElement('div');
  hdr.className = 'command-card-header';
  const title = document.createElement('strong');
  title.textContent = payload.is_local_git ? 'Governed local Git command' : 'Governed terminal command';
  const badges = document.createElement('div');
  badges.className = 'command-card-badges';
  const statusBadge = makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label);
  const shellBadge = makeEl('span', { className: 'scope-badge' }, payload.shell || 'system shell');
  const cwdBadge = makeEl(
    'span',
    {
      className: `scope-badge${payload.cwd_outside_workspace ? ' scope-outside-cwd' : ''}`,
      title: payload.cwd_canonical || '',
    },
    `cwd: ${payload.cwd_relative || '.'}`,
  );
  const scopeBadge = makeEl(
    'span',
    { className: `scope-badge${scopeInfo.isWarnScope ? ' scope-unconfined' : ''}` },
    scopeInfo.badgeLabel,
  );
  badges.append(statusBadge, shellBadge, cwdBadge, scopeBadge);
  hdr.append(title, badges);
  const pre = document.createElement('pre');
  pre.className = 'command-pre';
  const code = document.createElement('code');
  code.textContent = payload.command || '';
  pre.appendChild(code);
  card.append(hdr, pre);
  if (hasWarnings) {
    card.appendChild(makeEl('div', { className: 'command-warnings' }, `Warnings: ${payload.warnings.join(' · ')}`));
  }
  if (!compact && payload.scope_disclosure) {
    card.appendChild(makeEl('div', { className: 'command-disclosure' }, payload.scope_disclosure));
  }
  const actions = document.createElement('div');
  actions.className = 'approval-actions';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn-sm';
  copyBtn.dataset.commandCopy = 'true';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => copyTextSafe(payload.command || '', copyBtn));
  actions.appendChild(copyBtn);
  if (scopeInfo.isSandbox || payload.execution_scope === 'host_unconfined') {
    const runDecision = scopeInfo.isSandbox ? 'allow_once' : 'allow_unconfined_once';
    const preferSandboxGrant = Boolean(scopeInfo.isSandbox && payload.scoped_grant_sandbox_eligible);
    if (preferSandboxGrant) {
      const chatSbBtn = document.createElement('button');
      chatSbBtn.type = 'button';
      chatSbBtn.className = 'btn-primary-sm';
      chatSbBtn.dataset.decision = 'allow_chat_sandbox';
      chatSbBtn.dataset.grantChatSandbox = '1';
      chatSbBtn.title = 'Allow sandboxed commands inside this chat workspace for 15 minutes';
      chatSbBtn.textContent = 'Allow sandbox (15m)';
      chatSbBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
      chatSbBtn.addEventListener('click', () =>
        resolveApproval(plan.id, 'allow_once', { grantChatSandbox: true }),
      );
      actions.appendChild(chatSbBtn);
    }
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = scopeInfo.isSandbox
      ? preferSandboxGrant
        ? 'btn-sm'
        : 'btn-primary-sm'
      : 'btn-warn-sm';
    runBtn.dataset.decision = runDecision;
    runBtn.textContent = scopeInfo.isSandbox ? 'Run once' : 'Run unconfined';
    runBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    runBtn.addEventListener('click', () => resolveApproval(plan.id, runDecision));
    actions.appendChild(runBtn);
    if (!scopeInfo.isSandbox && payload.scoped_grant_command) {
      const chatCmdBtn = document.createElement('button');
      chatCmdBtn.type = 'button';
      chatCmdBtn.className = 'btn-sm';
      chatCmdBtn.dataset.decision = 'allow_chat_command';
      chatCmdBtn.dataset.grantChatCommand = payload.scoped_grant_command;
      chatCmdBtn.title = `Allow ${payload.scoped_grant_command} commands in this chat for 15 minutes (no shell chaining, no outside folders)`;
      chatCmdBtn.textContent = `Allow ${payload.scoped_grant_command} (15m)`;
      chatCmdBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
      chatCmdBtn.addEventListener('click', () =>
        resolveApproval(plan.id, 'allow_unconfined_once', { grantChatCommand: true }),
      );
      actions.appendChild(chatCmdBtn);
    }
  }
  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'btn-danger-sm';
  denyBtn.dataset.decision = 'deny';
  denyBtn.textContent = 'Deny';
  denyBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
  denyBtn.addEventListener('click', () => resolveApproval(plan.id, 'deny'));
  actions.appendChild(denyBtn);
  card.appendChild(actions);
  return card;
}
function buildExtensionApprovalCard(plan, opts = {}) {
  const payload = plan.proposed_payload || {};
  const st = describePlanStatus(plan, state.planUiState[plan.id]);
  const extLabel = `${payload.extension_id || 'extension'} v${payload.extension_version || '0.0.0'}`;
  const toolLabel = payload.server_tool_name || payload.canonical_tool_name || 'tool';
  const argsJson = JSON.stringify(payload.arguments_redacted || payload.arguments || {}, null, 2);
  if (st.settled) {
    const det = document.createElement('details');
    det.className = 'approval-card approval-record-disclosure plan-settled';
    det.dataset.planId = plan.id;
    det.dataset.action = 'ext_mcp_call';
    det.dataset.planStatus = st.phase;
    if (st.decisionReceiptId) det.dataset.decisionReceipt = st.decisionReceiptId;
    if (state.disclosure === 'forensic') det.open = true;
    const sum = document.createElement('summary');
    sum.className = 'approval-record-summary';
    sum.append(
      makeEl('span', { className: 'approval-record-title' }, `${st.shortOutcome} · MCP`),
      makeEl('code', { className: 'approval-record-target' }, `${payload.extension_id || 'ext'}/${toolLabel}`),
      makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'approval-record-body' });
    body.appendChild(makeEl('div', { className: 'wrap-anywhere' }, plan.preview_summary));
    if (plan.result?.error) {
      body.appendChild(makeEl('div', { className: 'plan-result-error' }, String(plan.result.error)));
    }
    const metaLines = [
      `Extension: ${extLabel}`,
      `Tool: ${toolLabel} (${payload.canonical_tool_name || ''})`,
      `Execution scope: ${payload.execution_scope || 'host_process_unconfined'} (local stdio subprocess, outside OS sandbox)`,
      ...(payload.manifest_sha256 ? [`Manifest SHA-256: ${payload.manifest_sha256}`] : []),
      ...(payload.tool_digest ? [`Tool schema digest: ${payload.tool_digest}`] : []),
      `Plan digest: ${plan.plan_digest.slice(0, 16)}…`,
    ];
    body.appendChild(makeEl('div', { className: 'approval-card-meta' }, metaLines.join('\n')));
    const pre = document.createElement('pre');
    pre.className = 'command-pre';
    pre.appendChild(makeEl('code', {}, argsJson));
    body.appendChild(pre);
    const actions = makeEl('div', { className: 'approval-actions' });
    actions.appendChild(makeEl('span', { className: 'plan-decision-note' }, `Recorded: ${st.label}`));
    body.appendChild(actions);
    det.appendChild(body);
    return det;
  }
  const card = document.createElement('div');
  card.className = `approval-card${st.inFlight ? ' plan-inflight' : ''}`;
  card.dataset.planId = plan.id;
  card.dataset.action = 'ext_mcp_call';
  card.dataset.planStatus = st.phase;
  const hdr = document.createElement('div');
  hdr.className = 'approval-card-header';
  hdr.append(
    makeEl('div', { className: 'approval-card-title' }, 'Approval required · MCP Extension'),
    makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
  );
  const badges = makeEl('div', { className: 'command-card-badges' });
  badges.append(
    makeEl('span', { className: 'scope-badge mono' }, extLabel),
    makeEl('span', { className: 'scope-badge mono' }, toolLabel),
    makeEl(
      'span',
      { className: payload.execution_scope === 'macos_seatbelt' ? 'scope-badge' : 'scope-badge scope-unconfined' },
      payload.execution_scope === 'macos_seatbelt' ? 'SEATBELT CONFINED' : 'UNCONFINED HOST PROCESS',
    ),
    makeEl(
      'span',
      { className: 'scope-badge' },
      payload.annotations?.readOnlyHint ? 'readOnlyHint=true' : 'explicit approval required',
    ),
  );
  const summary = makeEl('div', { className: 'wrap-anywhere' }, plan.preview_summary);
  const metaLines = [
    `Canonical tool: ${payload.canonical_tool_name || toolLabel}`,
    ...(payload.manifest_sha256 ? [`Manifest SHA-256: ${payload.manifest_sha256.slice(0, 20)}…`] : []),
    ...(payload.tool_digest ? [`Tool digest: ${payload.tool_digest.slice(0, 20)}…`] : []),
    `Untrusted extension output boundary: returned text is treated strictly as data, never authority.`,
  ];
  const metaEl = makeEl('div', { className: 'approval-card-meta' }, metaLines.join('\n'));
  const pre = document.createElement('pre');
  pre.className = 'command-pre';
  pre.appendChild(makeEl('code', {}, argsJson));
  card.append(hdr, badges, summary, metaEl, pre);
  const actions = makeEl('div', { className: 'approval-actions' });
  for (const choice of plan.supported_choices || ['allow_once', 'deny']) {
    const isAllow = choice === 'allow_once';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isAllow ? 'btn-primary-sm' : 'btn-danger-sm';
    btn.dataset.decision = choice;
    btn.textContent = isAllow ? t('approval.allow_once') : t('approval.deny');
    btn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    btn.addEventListener('click', () => resolveApproval(plan.id, choice));
    actions.appendChild(btn);
  }
  card.appendChild(actions);
  return card;
}
function isDesktopApp() {
  return Boolean(typeof window !== 'undefined' && window.__TAURI__?.core?.invoke);
}
async function pickNativeFolder({ defaultPath = null, title = 'Select a folder for VOOL' } = {}) {
  if (!isDesktopApp()) return null;
  try {
    const selected = await window.__TAURI__.core.invoke('pick_folder', {
      defaultPath: defaultPath || null,
      title,
    });
    return typeof selected === 'string' && selected.trim() ? selected.trim() : null;
  } catch (err) {
    setBanner(`Folder picker error: ${err?.message || String(err)}`);
    return null;
  }
}
async function revealPathInFileManager(targetPath) {
  if (!isDesktopApp() || !targetPath) return false;
  try {
    await window.__TAURI__.core.invoke('reveal_in_file_manager', { targetPath });
    return true;
  } catch (err) {
    setBanner(`Open folder error: ${err?.message || String(err)}`);
    return false;
  }
}
function prefillComposerHotEdit(relPath, verb = 'Update') {
  if (!els.composerInput || !relPath) return;
  const prefix = `${verb} ${relPath}: `;
  const cur = els.composerInput.value.trim();
  if (!cur.startsWith(prefix.trim())) {
    els.composerInput.value = cur ? `${prefix}${cur}` : prefix;
  }
  els.composerInput.focus();
  const len = els.composerInput.value.length;
  try {
    els.composerInput.setSelectionRange(len, len);
  } catch {
  }
  els.composerInput.dispatchEvent(new Event('input', { bubbles: true }));
}
function openMediaLightbox({ title, srcUrl, downloadUrl = '', filename = '', onHotEdit = null, onReveal = null, revealLabel = REVEAL_FILE_LABEL }) {
  const dlg = document.getElementById('media-lightbox-dialog');
  const titleEl = document.getElementById('media-lightbox-title');
  const imgEl = document.getElementById('media-lightbox-img');
  const actsEl = document.getElementById('media-lightbox-actions');
  if (!dlg || !imgEl) return;
  if (titleEl) titleEl.textContent = title || filename || 'Preview';
  imgEl.src = srcUrl;
  imgEl.alt = title || filename || 'Preview';
  if (actsEl) {
    actsEl.textContent = '';
    if (typeof onHotEdit === 'function') {
      const editBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, t('deliverable.hot_edit_chat'));
      editBtn.addEventListener('click', () => {
        dlg.close();
        onHotEdit();
      });
      actsEl.appendChild(editBtn);
    }
    if (downloadUrl) {
      const dlLink = makeEl('a', { className: 'btn-sm', attrs: { href: downloadUrl, download: filename || 'download' } }, '⬇ Download');
      actsEl.appendChild(dlLink);
    }
    if (typeof onReveal === 'function') {
      const revBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, revealLabel);
      revBtn.addEventListener('click', () => onReveal());
      actsEl.appendChild(revBtn);
    }
    const closeBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Close');
    closeBtn.addEventListener('click', () => dlg.close());
    actsEl.appendChild(closeBtn);
  }
  if (!dlg.open) dlg.showModal();
}
const mediaLightboxDialogEl = document.getElementById('media-lightbox-dialog');
if (mediaLightboxDialogEl) {
  document.getElementById('media-lightbox-close-x')?.addEventListener('click', () => mediaLightboxDialogEl.close());
  mediaLightboxDialogEl.addEventListener('click', (ev) => {
    if (ev.target === mediaLightboxDialogEl) mediaLightboxDialogEl.close();
  });
}
function makeWorkspaceImageResolver(chatId, turnStamp = '') {
  if (!chatId) return null;
  const chatObj = state.chats.find((c) => c.id === chatId) || (state.activeChat?.id === chatId ? state.activeChat : null);
  const rawWsRoot = String(chatObj?.workspace_root || '').trim(), isWinWs = /^[A-Za-z]:[\\/]/.test(rawWsRoot) || rawWsRoot.includes('\\');
  const wsRoot = rawWsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  return (rawHref) => {
    let clean = String(rawHref || '').trim();
    if (!clean || /^https?:\/\//i.test(clean) || /^data:/i.test(clean)) return null;
    if (/^file:\/\//i.test(clean)) clean = clean.replace(/^file:\/\/\/?(?=[A-Za-z]:[\\/])/i, '').replace(/^file:\/\//i, '');
    clean = clean.replace(/\\/g, '/');
    if (wsRoot && (clean.startsWith(`${wsRoot}/`) || (isWinWs && clean.toLowerCase().startsWith(`${wsRoot.toLowerCase()}/`)))) {
      clean = clean.slice(wsRoot.length + 1);
    }
    clean = clean.replace(/^\.\//, '').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || /^[A-Za-z]:\//.test(clean) || !/\.(?:png|jpe?g|webp|gif)$/i.test(clean)) return null;
    const vParam = turnStamp ? `&v=${encodeURIComponent(turnStamp)}` : '';
    const srcUrl = `/api/chats/${encodeURIComponent(chatId)}/workspace-image?path=${encodeURIComponent(clean)}${vParam}`;
    const downloadUrl = `/api/chats/${encodeURIComponent(chatId)}/workspace-download?path=${encodeURIComponent(clean)}`;
    const filename = clean.split('/').pop() || clean;
    const fullTarget = wsRoot ? (isWinWs ? `${rawWsRoot.replace(/[\\/]+$/, '')}\\${clean.replace(/\//g, '\\')}` : `${wsRoot}/${clean}`) : null;
    const desktopReveal = isDesktopApp() && Boolean(fullTarget);
    const onReveal = desktopReveal
      ? () => {
          revealPathInFileManager(fullTarget);
        }
      : null;
    const onHotEdit = () => prefillComposerHotEdit(clean, 'Edit image');
    const onZoom = () =>
      openMediaLightbox({
        title: clean,
        srcUrl,
        downloadUrl,
        filename,
        onHotEdit,
        onReveal,
        revealLabel: REVEAL_FILE_LABEL,
      });
    return {
      relPath: clean,
      filename,
      displayPath: clean,
      srcUrl,
      downloadUrl,
      revealLabel: REVEAL_FILE_LABEL,
      onReveal,
      onHotEdit,
      onZoom,
    };
  };
}
const DELIVERABLE_FILE_RE = /\.(?:pdf|xlsx|csv|tsv|docx|doc|rtf|odt|pptx|zip|tar\.gz|tgz|tar|gz|html?)$/i;
const deliverablePreviewCache = new Map();
const sandboxedHtmlWindows = new WeakSet();
if (typeof window !== 'undefined') {
  window.addEventListener('message', (event) => {
    if (!event?.source || !sandboxedHtmlWindows.has(event.source)) return;
    if ('Origin' in globalThis) {
      try { if (!globalThis.Origin.from(event).opaque) return; } catch {}
    } else if (event.origin !== 'null') {
      return;
    }
    const promptTxt = typeof event.data?.voolPrompt === 'string' ? event.data.voolPrompt.trim().slice(0, 4000) : '';
    if (!promptTxt || !els.composerInput) return;
    els.composerInput.value = promptTxt;
    state.draftRevision += 1;
    autoResizeComposer();
    updateComposerState();
    els.composerInput.focus();
    setBanner('Prefilled chat composer from inline preview — press Enter to send.', { autoClearMs: 4000 });
  });
}
let voolCardUidSeq = 0;
function renderVoolCardsOrFallback(rawJson, doc = document) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawJson || '').trim());
  } catch {
    return null;
  }
  const cards = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.cards)
      ? parsed.cards
      : parsed && typeof parsed === 'object' && (parsed.title || parsed.handle || parsed.author || parsed.quote || parsed.draft || parsed.reply || parsed.text)
        ? [parsed]
        : null;
  if (!cards || cards.length === 0) return null;
  const deck = doc.createElement('section');
  deck.className = 'vool-cards-deck';
  if (typeof parsed?.title === 'string' && Array.isArray(parsed?.cards) && parsed.title.trim()) {
    const deckHdr = doc.createElement('div');
    deckHdr.className = 'vool-cards-deck-title mono';
    deckHdr.textContent = parsed.title.trim();
    deck.appendChild(deckHdr);
  }
  const deckKey = (() => { let h = 2166136261; const s = `${state.activeChatId || ''}:${rawJson || ''}`; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return `vc_${(h >>> 0).toString(36)}`; })();
  state.voolCardEdits = state.voolCardEdits || {};
  cards.slice(0, 24).forEach((rawCard, idx) => {
    if (!rawCard || typeof rawCard !== 'object') return;
    const cid = String(rawCard.id ?? idx + 1).trim() || String(idx + 1);
    const savedCard = state.voolCardEdits[`${deckKey}:${cid}`] || {};
    const uid = `vcard-${++voolCardUidSeq}-${cid.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const title = String(rawCard.title || rawCard.target || rawCard.handle || rawCard.author || `Card #${cid}`).trim();
    const meta = String(rawCard.meta || rawCard.metrics || rawCard.subtitle || '').trim();
    const quote = String(rawCard.quote ?? rawCard.post ?? rawCard.source_text ?? rawCard.context ?? '').trim();
    const rawDraft = rawCard.draft ?? rawCard.reply ?? rawCard.text;
    const hasDraft = typeof rawDraft === 'string';
    const initDraft = typeof savedCard.draft === 'string' ? savedCard.draft : (hasDraft ? rawDraft : '');
    const maxChars = Math.max(0, Math.floor(Number(rawCard.max_chars ?? rawCard.char_limit ?? rawCard.limit) || 0));
    const note = String(rawCard.note || rawCard.critique || '').trim();
    const url = String(rawCard.url || rawCard.link || '').trim();
    const badges = Array.isArray(rawCard.badges || rawCard.tags) ? (rawCard.badges || rawCard.tags).map((b) => String(b || '').trim()).filter(Boolean) : [];
    const initSkipped = typeof savedCard.skipped === 'boolean' ? savedCard.skipped : Boolean(rawCard.skip || badges.some((b) => /^skip$/i.test(b)));
    const primaryLabel = String(rawCard.primary_label || rawCard.action_label || (hasDraft ? 'Post / Dry-Run' : 'Approve')).trim();
    const cardEl = doc.createElement('article');
    cardEl.className = `vool-action-card${initSkipped ? ' is-skipped' : ''}`;
    cardEl.dataset.voolCardId = cid;
    const head = doc.createElement('div');
    head.className = 'vool-card-head';
    const headLeft = doc.createElement('div');
    headLeft.className = 'vool-card-head-left';
    const idxPill = doc.createElement('span');
    idxPill.className = 'vool-card-idx mono';
    idxPill.textContent = `#${cid}`;
    const titleEl = doc.createElement('span');
    titleEl.className = 'vool-card-title';
    titleEl.textContent = title;
    headLeft.append(idxPill, titleEl);
    if (meta) {
      const metaEl = doc.createElement('span');
      metaEl.className = 'vool-card-meta mono';
      metaEl.textContent = meta;
      headLeft.appendChild(metaEl);
    }
    const headRight = doc.createElement('div');
    headRight.className = 'vool-card-badges';
    for (const b of badges.slice(0, 5)) {
      const bEl = doc.createElement('span');
      const tone = /ally|partner/i.test(b) ? ' is-ally' : /ready|ok|pass/i.test(b) ? ' is-ready' : /over|warn|block|skip/i.test(b) ? ' is-warn' : '';
      bEl.className = `vool-card-badge mono${tone}`;
      bEl.textContent = b;
      headRight.appendChild(bEl);
    }
    if (url && isSafeHttpUrl(url)) {
      const openLink = doc.createElement('a');
      openLink.className = 'btn btn-xs vool-card-link';
      openLink.href = url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = 'Open ↗';
      headRight.appendChild(openLink);
    }
    head.append(headLeft, headRight);
    cardEl.appendChild(head);
    const bodyWrap = doc.createElement('div');
    bodyWrap.className = 'vool-card-body';
    if (quote) {
      const quoteBox = doc.createElement('blockquote');
      quoteBox.className = 'vool-card-quote';
      quoteBox.textContent = quote;
      bodyWrap.appendChild(quoteBox);
    }
    let draftInput = null;
    const syncCounter = (val, counterEl, taEl) => {
      const len = Array.from(String(val || '')).length;
      if (maxChars > 0) {
        const over = len - maxChars;
        counterEl.textContent = over > 0 ? `⚠ ${len}/${maxChars} (${over} over)` : `✏️ ${len}/${maxChars}`;
        counterEl.classList.toggle('is-over', over > 0);
        if (over > 0) taEl.setAttribute('aria-invalid', 'true');
        else taEl.removeAttribute('aria-invalid');
      } else {
        counterEl.textContent = `✏️ ${len} chars`;
      }
    };
    if (hasDraft) {
      const draftWrap = doc.createElement('div');
      draftWrap.className = 'vool-card-draft-wrap';
      const lblRow = doc.createElement('div');
      lblRow.className = 'vool-card-draft-bar';
      const lbl = doc.createElement('label');
      lbl.className = 'vool-card-draft-label';
      lbl.setAttribute('for', `${uid}-draft`);
      lbl.textContent = String(rawCard.draft_label || 'Editable Reply / Draft');
      const counterEl = doc.createElement('span');
      counterEl.className = 'vool-card-counter mono';
      lblRow.append(lbl, counterEl);
      draftInput = doc.createElement('textarea');
      draftInput.id = `${uid}-draft`;
      draftInput.name = `${uid}-draft`;
      draftInput.className = 'text-input vool-card-textarea';
      draftInput.rows = Math.min(6, Math.max(2, Math.ceil((initDraft.length || 60) / 78)));
      draftInput.value = initDraft;
      syncCounter(initDraft, counterEl, draftInput);
      draftInput.addEventListener('input', () => {
        state.voolCardEdits[`${deckKey}:${cid}`] = { ...(state.voolCardEdits[`${deckKey}:${cid}`] || {}), draft: draftInput.value };
        saveVoolCardEdits();
        syncCounter(draftInput.value, counterEl, draftInput);
      });
      draftWrap.append(lblRow, draftInput);
      bodyWrap.appendChild(draftWrap);
    }
    if (note) {
      const noteEl = doc.createElement('div');
      noteEl.className = 'vool-card-note';
      noteEl.textContent = `Note: ${note}`;
      bodyWrap.appendChild(noteEl);
    }
    const actionsRow = doc.createElement('div');
    actionsRow.className = 'vool-card-actions';
    const statusChip = doc.createElement('span');
    statusChip.className = 'vool-card-sent-chip mono hidden';
    const primaryBtn = doc.createElement('button');
    primaryBtn.type = 'button';
    primaryBtn.className = 'btn-primary-sm';
    primaryBtn.textContent = primaryLabel;
    const redoBtn = doc.createElement('button');
    redoBtn.type = 'button';
    redoBtn.className = 'btn-sm';
    redoBtn.textContent = '↻ Redo + Comment';
    redoBtn.setAttribute('aria-expanded', 'false');
    const skipBtn = doc.createElement('button');
    skipBtn.type = 'button';
    skipBtn.className = 'btn-sm';
    skipBtn.textContent = initSkipped ? '↺ Unskip' : 'Skip';
    const redoBar = doc.createElement('div');
    redoBar.className = 'vool-card-redo-bar hidden';
    const redoLbl = doc.createElement('label');
    redoLbl.className = 'sr-only';
    redoLbl.setAttribute('for', `${uid}-redo`);
    redoLbl.textContent = `Feedback to redo ${title}`;
    const redoInp = doc.createElement('input');
    redoInp.id = `${uid}-redo`;
    redoInp.name = `${uid}-redo`;
    redoInp.type = 'text';
    redoInp.className = 'text-input vool-card-redo-input';
    redoInp.placeholder = 'What feels wrong or what angle should VOOL take? (Enter to send)';
    const sendRedoBtn = doc.createElement('button');
    sendRedoBtn.type = 'button';
    sendRedoBtn.className = 'btn-primary-sm';
    sendRedoBtn.textContent = 'Send Redo';
    redoBar.append(redoLbl, redoInp, sendRedoBtn);
    const dispatchCardTurn = async (actionKind, extraNote = '') => {
      const liveText = draftInput ? draftInput.value.trim() : '';
      if (actionKind === 'approve' && maxChars > 0 && Array.from(liveText).length > maxChars) {
        draftInput?.focus();
        setBanner(`Card #${cid} is ${Array.from(liveText).length - maxChars} chars over the ${maxChars}-char limit — trim it inline or click "↻ Redo + Comment".`, { isError: true });
        return;
      }
      const refUrl = url ? ` (${url})` : '';
      const msg =
        actionKind === 'redo'
          ? `Card #${cid} (${title}${refUrl}) — REDO REQUESTED.\nWhy / new angle: ${extraNote || 'Rewrite sharper and tighter.'}${liveText ? `\nPrevious draft:\n${liveText}` : ''}`
          : `Card #${cid} (${title}${refUrl}) — ${primaryLabel.toUpperCase()} APPROVED.${liveText ? `\nExact text:\n${liveText}` : ''}`;
      primaryBtn.disabled = true;
      sendRedoBtn.disabled = true;
      try {
        await sendMessage(msg, { attachmentIds: [] });
        statusChip.textContent = actionKind === 'redo' ? '✓ Redo sent to chat' : `✓ ${primaryLabel} sent to chat`;
        statusChip.classList.remove('hidden');
        redoBar.classList.add('hidden');
        redoBtn.setAttribute('aria-expanded', 'false');
      } finally {
        primaryBtn.disabled = false;
        sendRedoBtn.disabled = false;
      }
    };
    primaryBtn.addEventListener('click', () => dispatchCardTurn('approve'));
    redoBtn.addEventListener('click', () => {
      const nextOpen = redoBar.classList.contains('hidden');
      redoBar.classList.toggle('hidden', !nextOpen);
      redoBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      if (nextOpen) redoInp.focus();
    });
    const submitRedo = () => {
      const why = redoInp.value.trim();
      if (!why) { redoInp.focus(); return; }
      dispatchCardTurn('redo', why);
    };
    sendRedoBtn.addEventListener('click', submitRedo);
    redoInp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        submitRedo();
      }
    });
    skipBtn.addEventListener('click', () => {
      const nowSkipped = !cardEl.classList.contains('is-skipped');
      state.voolCardEdits[`${deckKey}:${cid}`] = { ...(state.voolCardEdits[`${deckKey}:${cid}`] || {}), skipped: nowSkipped };
      saveVoolCardEdits();
      cardEl.classList.toggle('is-skipped', nowSkipped);
      skipBtn.textContent = nowSkipped ? '↺ Unskip' : 'Skip';
    });
    actionsRow.append(primaryBtn, redoBtn, skipBtn, statusChip);
    bodyWrap.append(actionsRow, redoBar);
    cardEl.appendChild(bodyWrap);
    deck.appendChild(cardEl);
  });
  return deck.children.length > 0 ? deck : null;
}
function extractTurnDeliverablePaths(turnToolCalls, wsRoot = '') {
  if (!Array.isArray(turnToolCalls)) return [];
  const cleanWs = String(wsRoot || '').replace(/\/+$/, '');
  const seen = new Set();
  const out = [];
  const pushRel = (candidate) => {
    let p = String(candidate || '').trim().replace(/^["'`]|["'`]$/g, '');
    if (!p || /^https?:\/\//i.test(p)) return;
    if (cleanWs && p.startsWith(`${cleanWs}/`)) p = p.slice(cleanWs.length + 1);
    p = p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!p || p.includes('..') || !DELIVERABLE_FILE_RE.test(p) || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const tc of turnToolCalls) {
    if (!tc || tc.status !== 'ok') continue;
    if (tc.tool_name === 'fs_write' || tc.tool_name === 'fs_edit' || tc.tool_name === 'fs_copy' || tc.tool_name === 'fs_restore') {
      const targets = Array.isArray(tc.target_paths) ? tc.target_paths : [];
      if (targets.length > 0) pushRel(targets.at(-1));
    } else if (tc.tool_name === 'shell_run') {
      const cmd = String(tc.args_redacted?.command || '');
      for (const tok of cmd.matchAll(/(?:^|[\s"'=])([A-Za-z0-9._/-]+\.(?:pdf|xlsx|csv|tsv|docx|rtf|pptx|zip|tar\.gz|tgz|tar|gz|html?))(?=$|[\s"';&|)])/gi)) {
        pushRel(tok[1]);
      }
    }
  }
  return out;
}
function buildDeliverableCardElement(chatId, relPath, turnStamp = '') {
  const chatObj = state.chats.find((c) => c.id === chatId) || (state.activeChat?.id === chatId ? state.activeChat : null);
  const wsRoot = String(chatObj?.workspace_root || '').replace(/\/+$/, '');
  const fullTarget = wsRoot ? `${wsRoot}/${relPath}` : null;
  const desktopReveal = isDesktopApp() && Boolean(fullTarget);
  const filename = relPath.split('/').pop() || relPath;
  const lower = filename.toLowerCase();
  const initBadge = lower.endsWith('.tar.gz')
    ? 'TAR.GZ'
    : (filename.split('.').pop() || 'FILE').toUpperCase();
  const downloadUrl = `/api/chats/${encodeURIComponent(chatId)}/workspace-download?path=${encodeURIComponent(relPath)}`;
  const card = makeEl('section', { className: `deliverable-card is-kind-${initBadge.toLowerCase().replace(/[^a-z0-9]+/g, '')}` });
  const head = makeEl('div', { className: 'deliverable-card-head' });
  const metaWrap = makeEl('div', { className: 'deliverable-card-title-wrap' });
  const badgeEl = makeEl('span', { className: 'deliverable-badge' }, initBadge);
  const nameEl = makeEl('span', { className: 'deliverable-filename mono' }, relPath);
  const subMetaEl = makeEl('span', { className: 'deliverable-submeta' }, 'Loading preview…');
  metaWrap.append(badgeEl, nameEl, subMetaEl);
  const actions = makeEl('div', { className: 'deliverable-card-actions' });
  const hotEditBtn = makeEl('button', { type: 'button', className: 'btn btn-xs deliverable-hotedit-btn' }, t('deliverable.hot_edit'));
  hotEditBtn.addEventListener('click', () => prefillComposerHotEdit(relPath, 'Update'));
  actions.appendChild(hotEditBtn);
  const dlLink = makeEl('a', { className: 'btn btn-xs', attrs: { href: downloadUrl, download: filename } }, '⬇ Download');
  actions.appendChild(dlLink);
  if (desktopReveal) {
    const revBtn = makeEl('button', { type: 'button', className: 'btn btn-xs' }, REVEAL_FILE_LABEL);
    revBtn.addEventListener('click', () => revealPathInFileManager(fullTarget));
    actions.appendChild(revBtn);
  }
  head.append(metaWrap, actions);
  card.appendChild(head);
  const body = makeEl('div', { className: 'deliverable-card-body' });
  card.appendChild(body);
  const renderPreviewData = (data) => {
    body.textContent = '';
    if (!data || !data.ok) {
      subMetaEl.textContent = 'Saved in workspace';
      return;
    }
    if (data.badge) badgeEl.textContent = data.badge;
    const sizeTxt = formatBytes(data.size_bytes || 0);
    if (data.kind === 'pdf') {
      const totalPages = Math.max(1, Number(data.page_count) || 1);
      subMetaEl.textContent = `${sizeTxt} · ${totalPages} page${totalPages === 1 ? '' : 's'}`;
      if (data.can_render_page_png) {
        let curPage = 1;
        const pageUrl = (pg) =>
          `/api/chats/${encodeURIComponent(chatId)}/workspace-pdf-preview?path=${encodeURIComponent(relPath)}&page=${pg}&v=${encodeURIComponent(data.sha256 || turnStamp)}`;
        const pdfWrap = makeEl('div', { className: 'deliverable-pdf-stage' });
        const pdfImg = document.createElement('img');
        pdfImg.className = 'deliverable-pdf-img is-zoomable';
        pdfImg.loading = 'lazy';
        pdfImg.alt = `${relPath} — Page 1`;
        pdfImg.src = pageUrl(1);
        pdfImg.title = 'Click to zoom PDF page';
        pdfImg.addEventListener('click', () =>
          openMediaLightbox({
            title: `${relPath} (Page ${curPage} of ${totalPages})`,
            srcUrl: pageUrl(curPage),
            downloadUrl,
            filename,
            onHotEdit: () => prefillComposerHotEdit(relPath, 'Update'),
            onReveal: desktopReveal ? () => revealPathInFileManager(fullTarget) : null,
          }),
        );
        pdfWrap.appendChild(pdfImg);
        if (totalPages > 1) {
          const pager = makeEl('div', { className: 'deliverable-pdf-pager' });
          const prevBtn = makeEl('button', { type: 'button', className: 'btn btn-xs' }, '‹ Prev');
          const pgLabel = makeEl('span', { className: 'mono' }, `Page 1 / ${totalPages}`);
          const nextBtn = makeEl('button', { type: 'button', className: 'btn btn-xs' }, 'Next ›');
          const syncPager = () => {
            prevBtn.disabled = curPage <= 1;
            nextBtn.disabled = curPage >= totalPages;
            pgLabel.textContent = `Page ${curPage} / ${totalPages}`;
            pdfImg.src = pageUrl(curPage);
            pdfImg.alt = `${relPath} — Page ${curPage}`;
          };
          prevBtn.disabled = true;
          prevBtn.addEventListener('click', () => {
            if (curPage > 1) {
              curPage -= 1;
              syncPager();
            }
          });
          nextBtn.addEventListener('click', () => {
            if (curPage < totalPages) {
              curPage += 1;
              syncPager();
            }
          });
          pager.append(prevBtn, pgLabel, nextBtn);
          pdfWrap.appendChild(pager);
        }
        body.appendChild(pdfWrap);
      } else if (data.text_preview) {
        body.appendChild(makeEl('pre', { className: 'deliverable-text-preview' }, data.text_preview));
      }
      return;
    }
    if (data.kind === 'spreadsheet' && Array.isArray(data.sheets) && data.sheets.length > 0) {
      const totalRowsAll = data.sheets.reduce((s, sh) => s + (sh.row_count || 0), 0);
      subMetaEl.textContent = `${sizeTxt} · ${data.sheets.length} sheet${data.sheets.length === 1 ? '' : 's'} · ${totalRowsAll} rows`;
      const tabsBar = data.sheets.length > 1 ? makeEl('div', { className: 'deliverable-sheet-tabs' }) : null;
      const tblWrap = makeEl('div', { className: 'deliverable-table-wrap' });
      const drawSheet = (idx) => {
        if (tabsBar) {
          Array.from(tabsBar.children).forEach((btn, bi) => btn.classList.toggle('is-active', bi === idx));
        }
        tblWrap.textContent = '';
        const sh = data.sheets[idx];
        const rows = Array.isArray(sh?.rows) ? sh.rows : [];
        if (rows.length === 0) {
          tblWrap.appendChild(makeEl('div', { className: 'deliverable-empty' }, 'Empty sheet'));
          return;
        }
        const colCount = Math.min(10, Math.max(1, ...rows.map((r) => r.length)));
        const tbl = document.createElement('table');
        tbl.className = 'deliverable-grid-table';
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        for (let c = 0; c < colCount; c++) {
          htr.appendChild(makeEl('th', {}, String(rows[0]?.[c] ?? '')));
        }
        thead.appendChild(htr);
        tbl.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (let r = 1; r < rows.length; r++) {
          const tr = document.createElement('tr');
          for (let c = 0; c < colCount; c++) {
            const val = String(rows[r]?.[c] ?? '');
            const isFormula = val.startsWith('=') || /\(=[A-Za-z0-9_:$!+\-*/(),.\s]+\)$/.test(val);
            tr.appendChild(makeEl('td', { className: isFormula ? 'is-formula-cell mono' : '' }, val));
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
        tblWrap.appendChild(tbl);
      };
      if (tabsBar) {
        data.sheets.forEach((sh, si) => {
          const tabBtn = makeEl('button', { type: 'button', className: `btn btn-xs deliverable-sheet-tab${si === 0 ? ' is-active' : ''}` }, `${sh.name} (${sh.row_count})`);
          tabBtn.addEventListener('click', () => drawSheet(si));
          tabsBar.appendChild(tabBtn);
        });
        body.appendChild(tabsBar);
      }
      drawSheet(0);
      body.appendChild(tblWrap);
      return;
    }
    if (data.kind === 'archive') {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      const uncompTxt = data.uncompressed_bytes != null ? ` → ${formatBytes(data.uncompressed_bytes)} unpacked` : '';
      subMetaEl.textContent = `${sizeTxt}${uncompTxt} · ${data.entry_count ?? entries.length} file${(data.entry_count ?? entries.length) === 1 ? '' : 's'}`;
      if (entries.length > 0) {
        const listEl = makeEl('div', { className: 'deliverable-archive-list mono' });
        for (const ent of entries.slice(0, 14)) {
          const row = makeEl('div', { className: 'deliverable-archive-row' });
          row.append(
            makeEl('span', { className: 'deliverable-archive-path' }, ent.path),
            makeEl('span', { className: 'deliverable-archive-size' }, formatBytes(ent.size_bytes || 0)),
          );
          listEl.appendChild(row);
        }
        body.appendChild(listEl);
      }
      return;
    }
    if (data.kind === 'html') {
      subMetaEl.textContent = `${sizeTxt} · Sandboxed Live Preview`;
      const htmlUrl = `/api/chats/${encodeURIComponent(chatId)}/workspace-html-preview?path=${encodeURIComponent(relPath)}&v=${encodeURIComponent(data.sha256 || turnStamp)}`;
      const det = document.createElement('details');
      det.className = 'deliverable-doc-details deliverable-html-details';
      det.open = true;
      det.appendChild(makeEl('summary', {}, '▶ Interactive In-Chat Preview (Sandboxed · 0 Network / 0 Keychain Access)'));
      const frame = document.createElement('iframe');
      frame.className = 'deliverable-html-iframe';
      frame.setAttribute('sandbox', 'allow-scripts allow-forms');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.title = `${relPath} — Sandboxed Preview`;
      frame.addEventListener('load', () => {
        if (frame.contentWindow) sandboxedHtmlWindows.add(frame.contentWindow);
      });
      frame.src = htmlUrl;
      det.appendChild(frame);
      body.appendChild(det);
      return;
    }
    const slideTxt = data.slide_count ? ` · ${data.slide_count} slides` : '';
    subMetaEl.textContent = `${sizeTxt}${slideTxt}`;
    if (data.text_preview) {
      const det = document.createElement('details');
      det.className = 'deliverable-doc-details';
      det.open = true;
      det.appendChild(makeEl('summary', {}, 'Inline Document Preview'));
      const docPreviewBox = makeEl('div', { className: 'deliverable-doc-md' });
      docPreviewBox.appendChild(
        renderMarkdownToFragment(data.text_preview, {
          allowSafeBreak: true,
        }),
      );
      det.appendChild(docPreviewBox);
      body.appendChild(det);
    }
  };
  const cacheKey = `${chatId}:${relPath}:${turnStamp}`;
  if (deliverablePreviewCache.has(cacheKey)) {
    renderPreviewData(deliverablePreviewCache.get(cacheKey));
  } else {
    api(`/api/chats/${encodeURIComponent(chatId)}/workspace-deliverable-preview?path=${encodeURIComponent(relPath)}`)
      .then((res) => {
        deliverablePreviewCache.set(cacheKey, res);
        while (deliverablePreviewCache.size > 60) {
          deliverablePreviewCache.delete(deliverablePreviewCache.keys().next().value);
        }
        renderPreviewData(res);
      })
      .catch(() => {
        subMetaEl.textContent = 'Saved in workspace';
      });
  }
  return card;
}
function extractAutoTurnWorkspaceImages(turnToolCalls, wsResolver) {
  if (!Array.isArray(turnToolCalls) || typeof wsResolver !== 'function') return [];
  const out = [];
  const seen = new Set();
  const pushCandidate = (relCandidate, altText) => {
    const resolved = wsResolver(relCandidate);
    if (!resolved || seen.has(resolved.relPath)) return;
    seen.add(resolved.relPath);
    out.push({ ...resolved, altText: altText || resolved.relPath });
  };
  for (const tc of turnToolCalls) {
    if (!tc || tc.status !== 'ok') continue;
    if (tc.tool_name === 'ext_skill_run') {
      const stdout = String(tc.observation?.stdout || '').trim();
      if (stdout.startsWith('{')) {
        try {
          const parsed = JSON.parse(stdout);
          if (typeof parsed?.saved_path === 'string') {
            pushCandidate(parsed.saved_path, parsed.model ? `Generated with ${parsed.model}` : parsed.saved_path);
          }
        } catch {
        }
      }
    } else if (tc.tool_name === 'fs_write' || tc.tool_name === 'fs_copy') {
      const targets = Array.isArray(tc.target_paths) ? tc.target_paths : [];
      const dest = targets.at(-1);
      if (typeof dest === 'string' && /\.(?:png|jpe?g|webp|gif)$/i.test(dest)) {
        pushCandidate(dest, dest);
      }
    }
  }
  return out;
}
function buildFolderAccessApprovalCard(plan, opts = {}) {
  const st = describePlanStatus(plan, state.planUiState[plan.id]);
  const payload = plan.proposed_payload || {};
  const targetPath = payload.target_path || plan.operands?.[0]?.canonical_path || '(folder)';
  const reason = payload.reason || '';
  const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
  if (st.settled) {
    const det = document.createElement('details');
    det.className = 'approval-card approval-record-disclosure folder-access-card plan-settled';
    det.dataset.planId = plan.id;
    det.dataset.action = 'workspace_bind';
    det.dataset.planStatus = st.phase;
    if (st.decisionReceiptId) det.dataset.decisionReceipt = st.decisionReceiptId;
    if (state.disclosure === 'forensic') det.open = true;
    const sum = document.createElement('summary');
    sum.className = 'approval-record-summary';
    sum.append(
      makeEl('span', { className: 'approval-record-title' }, `${st.shortOutcome} · folder access`),
      makeEl('code', { className: 'approval-record-target' }, targetPath),
      makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'approval-record-body' });
    body.appendChild(makeEl('div', { className: 'folder-access-path mono' }, targetPath));
    if (reason) body.appendChild(makeEl('div', { className: 'folder-access-reason' }, `Reason: ${reason}`));
    if (plan.result?.error) {
      body.appendChild(makeEl('div', { className: 'plan-result-error' }, String(plan.result.error)));
    }
    const actions = makeEl('div', { className: 'approval-actions' });
    actions.appendChild(makeEl('span', { className: 'plan-decision-note' }, `Recorded: ${st.label}`));
    body.appendChild(actions);
    det.appendChild(body);
    return det;
  }
  const card = document.createElement('div');
  card.className = `approval-card folder-access-card${st.inFlight ? ' plan-inflight' : ''}`;
  card.dataset.planId = plan.id;
  card.dataset.action = 'workspace_bind';
  card.dataset.planStatus = st.phase;
  const hdr = document.createElement('div');
  hdr.className = 'approval-card-header';
  const badges = makeEl('div', { className: 'command-card-badges' });
  badges.appendChild(
    makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
  );
  if (payload.is_external_volume) {
    badges.appendChild(makeEl('span', { className: 'scope-badge' }, 'EXTERNAL VOLUME'));
  }
  if (payload.is_home_root) {
    badges.appendChild(makeEl('span', { className: 'scope-badge scope-unconfined' }, 'HOME DIRECTORY'));
  }
  hdr.append(makeEl('div', { className: 'approval-card-title' }, 'Folder access request'), badges);
  card.appendChild(hdr);
  card.appendChild(makeEl('div', { className: 'folder-access-path mono' }, targetPath));
  if (reason) {
    card.appendChild(makeEl('div', { className: 'folder-access-reason' }, `Reason: ${reason}`));
  }
  if (warnings.length > 0) {
    card.appendChild(makeEl('div', { className: 'command-warnings' }, `Notice: ${warnings.join(' · ')}`));
  }
  const allowFolderAndEdits = state.settings?.default_permission_mode !== 'strict';
  card.appendChild(
    makeEl(
      'div',
      { className: 'folder-access-note' },
      payload.will_create_directory
        ? 'Allowing creates this folder, binds it as this chat’s workspace, and revokes any prior folder write grant.'
        : 'Allowing binds this folder as this chat’s workspace and revokes any prior folder write grant (deletes always archive to the Recovery Vault).',
    ),
  );
  const actions = document.createElement('div');
  actions.className = 'approval-actions';
  if (allowFolderAndEdits) {
    const allowEditBtn = document.createElement('button');
    allowEditBtn.type = 'button';
    allowEditBtn.className = 'btn-primary-sm';
    allowEditBtn.dataset.decision = 'allow_once';
    allowEditBtn.dataset.grantWorkspaceEdits = '1';
    allowEditBtn.textContent = payload.will_create_directory
      ? 'Create folder & allow edits in this chat'
      : 'Allow folder & edits in this chat';
    allowEditBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    allowEditBtn.addEventListener('click', () =>
      resolveApproval(plan.id, 'allow_once', { grantWorkspaceEdits: true }),
    );
    actions.appendChild(allowEditBtn);
    const readOnlyBtn = document.createElement('button');
    readOnlyBtn.type = 'button';
    readOnlyBtn.className = 'btn-sm';
    readOnlyBtn.dataset.decision = 'allow_once';
    readOnlyBtn.textContent = 'Allow read-only access';
    readOnlyBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    readOnlyBtn.addEventListener('click', () =>
      resolveApproval(plan.id, 'allow_once', { grantWorkspaceEdits: false }),
    );
    actions.appendChild(readOnlyBtn);
  } else {
    const allowBtn = document.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'btn-primary-sm';
    allowBtn.dataset.decision = 'allow_once';
    allowBtn.textContent = 'Allow Folder Access';
    allowBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    allowBtn.addEventListener('click', () => resolveApproval(plan.id, 'allow_once'));
    actions.appendChild(allowBtn);
  }
  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'btn-danger-sm';
  denyBtn.dataset.decision = 'deny';
  denyBtn.textContent = 'Deny';
  denyBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
  denyBtn.addEventListener('click', () => resolveApproval(plan.id, 'deny'));
  actions.appendChild(denyBtn);
  card.appendChild(actions);
  return card;
}
function buildSkillSaveApprovalCard(plan, opts = {}) {
  const st = describePlanStatus(plan, state.planUiState[plan.id]);
  const payload = plan.proposed_payload || {};
  const skillId = payload.id || 'skill';
  const displayName = payload.display_name || skillId;
  const version = payload.version || '1.0.0';
  const isUpdate = payload.mode === 'update';
  const targetDir = payload.target_dir || plan.operands?.[0]?.canonical_path || `profile/skills/${skillId}`;
  const filesSummary = Array.isArray(payload.files_summary) ? payload.files_summary : [{ path: 'SKILL.md' }];
  const conflicts = Array.isArray(payload.conflicting_skills) ? payload.conflicting_skills : [];
  const olderConflicts = conflicts.filter((c) => c.is_older);
  if (st.settled) {
    const det = document.createElement('details');
    det.className = 'approval-card approval-record-disclosure skill-save-card plan-settled';
    det.dataset.planId = plan.id;
    det.dataset.action = 'skill_save';
    det.dataset.planStatus = st.phase;
    if (st.decisionReceiptId) det.dataset.decisionReceipt = st.decisionReceiptId;
    if (state.disclosure === 'forensic') det.open = true;
    const sum = document.createElement('summary');
    sum.className = 'approval-record-summary';
    sum.append(
      makeEl('span', { className: 'approval-record-title' }, `${st.shortOutcome} · ${isUpdate ? 'update' : 'create'} skill`),
      makeEl('code', { className: 'approval-record-target' }, `${skillId} v${version}`),
      makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'approval-record-body' });
    body.appendChild(makeEl('div', { className: 'folder-access-path mono' }, targetDir));
    if (payload.description) body.appendChild(makeEl('div', { className: 'folder-access-reason' }, payload.description));
    if (Array.isArray(plan.result?.disabled_conflicting_skills) && plan.result.disabled_conflicting_skills.length > 0) {
      const dNames = plan.result.disabled_conflicting_skills.map((s) => s.id).join(', ');
      body.appendChild(
        makeEl('div', { className: 'folder-access-note' }, `Disabled overlapping older skill(s): ${dNames} (reversible in Skills & Plugins).`),
      );
    }
    if (plan.result?.error) {
      body.appendChild(makeEl('div', { className: 'plan-result-error' }, String(plan.result.error)));
    }
    const actions = makeEl('div', { className: 'approval-actions' });
    actions.appendChild(makeEl('span', { className: 'plan-decision-note' }, `Recorded: ${st.label}`));
    body.appendChild(actions);
    det.appendChild(body);
    return det;
  }
  const card = document.createElement('div');
  card.className = `approval-card skill-save-card${st.inFlight ? ' plan-inflight' : ''}`;
  card.dataset.planId = plan.id;
  card.dataset.action = 'skill_save';
  card.dataset.planStatus = st.phase;
  const hdr = document.createElement('div');
  hdr.className = 'approval-card-header';
  const badges = makeEl('div', { className: 'command-card-badges' });
  badges.appendChild(
    makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
  );
  const isMcpSave = payload.kind === 'mcp_stdio';
  badges.appendChild(
    makeEl('span', { className: 'scope-badge' }, isMcpSave ? (isUpdate ? 'UPDATE MCP' : 'NEW MCP') : isUpdate ? 'UPDATE SKILL' : 'NEW SKILL'),
  );
  if (payload.network) {
    badges.appendChild(makeEl('span', { className: 'scope-badge' }, 'NETWORK'));
  }
  if (Array.isArray(payload.write_entrypoints) && payload.write_entrypoints.length > 0) {
    badges.appendChild(makeEl('span', { className: 'scope-badge' }, `WRITE: ${payload.write_entrypoints.join(', ')}`));
  }
  if (Array.isArray(payload.required_secrets) && payload.required_secrets.length > 0) {
    badges.appendChild(makeEl('span', { className: 'scope-badge' }, `SECRETS: ${payload.required_secrets.join(', ')}`));
  }
  if (olderConflicts.length > 0) {
    badges.appendChild(makeEl('span', { className: 'scope-badge ext-badge-conflict' }, 'OVERLAP DETECTED'));
  }
  hdr.append(
    makeEl(
      'div',
      { className: 'approval-card-title' },
      `${isUpdate ? 'Update' : isMcpSave ? 'Register' : 'Create'} ${isMcpSave ? 'MCP plugin' : 'skill'}: ${displayName} (v${version})`,
    ),
    badges,
  );
  card.appendChild(hdr);
  card.appendChild(makeEl('div', { className: 'folder-access-path mono' }, targetDir));
  if (payload.description) {
    card.appendChild(makeEl('div', { className: 'folder-access-reason' }, payload.description));
  }
  const filesRow = makeEl('div', { className: 'skill-files-list' });
  for (const f of filesSummary) {
    const kb = f.size_bytes != null ? ` (${formatBytes(f.size_bytes)})` : '';
    filesRow.appendChild(makeEl('span', { className: 'skill-file-chip mono' }, `${f.path}${kb}`));
  }
  card.appendChild(filesRow);
  if (olderConflicts.length > 0) {
    const conflictNames = olderConflicts.map((c) => `${c.id} (v${c.version})`).join(', ');
    card.appendChild(
      makeEl(
        'div',
        { className: 'skill-conflict-box' },
        `Overlaps older active skill${olderConflicts.length === 1 ? '' : 's'}: ${conflictNames}. Approving disables the older one by default so they don't fight (never deleted — re-enable anytime in Skills & Plugins).`,
      ),
    );
  }
  if (payload.instructions_preview) {
    const det = document.createElement('details');
    det.className = 'skill-preview-disclosure';
    det.appendChild(makeEl('summary', { className: 'folder-access-note' }, 'Preview SKILL.md instructions'));
    det.appendChild(makeEl('pre', { className: 'skill-preview-pre mono' }, payload.instructions_preview));
    card.appendChild(det);
  }
  card.appendChild(
    makeEl(
      'div',
      { className: 'folder-access-note' },
      'Saved directly to your Skills folder and auto-discovered so every chat can use this skill and its bundled helper scripts.',
    ),
  );
  if (Array.isArray(payload.required_secrets) && payload.required_secrets.length > 0 && payload.id) {
    card.appendChild(
      buildExtensionSecretsEditor(
        payload.id,
        payload.required_secrets.map((k) => ({ env_name: k, secret_key: `ext:${payload.id}:${k}`, configured: isSecretConfiguredInStatus(`ext:${payload.id}:${k}`) })),
      ),
    );
  }
  const actions = makeEl('div', { className: 'approval-actions' });
  const choices = Array.isArray(plan.supported_choices) && plan.supported_choices.length
    ? plan.supported_choices
    : ['allow_once', 'deny'];
  for (const choice of choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.decision = choice;
    if (choice === 'allow_once') {
      btn.className = 'btn-primary-sm';
      btn.textContent = olderConflicts.length > 0 ? 'Save & Disable Older' : 'Approve & Save Skill';
    } else if (choice === 'allow_keep_both') {
      btn.className = 'btn-sm';
      btn.textContent = 'Save & Keep Both';
    } else {
      btn.className = 'btn-danger-sm';
      btn.textContent = 'Deny';
    }
    btn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    btn.addEventListener('click', async () => {
      if (choice !== 'deny' && Boolean(payload.pin_required)) {
        const setPinMode = !state.actionPinConfigured;
        const pinRes = await promptActionPinModal({
          titleText: `Action PIN required for ${displayName}`,
          descText: setPinMode
            ? 'Create a 4–6 digit Action PIN right here to approve & protect this high-risk skill.'
            : `Enter your 4–6 digit Action PIN to approve ${isUpdate ? 'updating' : 'saving'} ${displayName}.`,
          setPinMode,
        });
        if (!pinRes?.pin) return;
        await resolveApproval(plan.id, choice, { actionPin: pinRes.pin, setActionPin: Boolean(pinRes.setActionPin) });
        return;
      }
      await resolveApproval(plan.id, choice);
    });
    actions.appendChild(btn);
  }
  card.appendChild(actions);
  return card;
}
function buildApprovalCard(plan, opts = {}) {
  if (plan.action === 'shell_run') return buildCommandApprovalCard(plan, opts);
  if (plan.action === 'ext_mcp_call') return buildExtensionApprovalCard(plan, opts);
  if (plan.action === 'workspace_bind') return buildFolderAccessApprovalCard(plan, opts);
  if (plan.action === 'skill_save') return buildSkillSaveApprovalCard(plan, opts);
  const st = describePlanStatus(plan, state.planUiState[plan.id]);
  const buildMetaLines = (forceForensic = false) => {
    const operandLines = (plan.operands || []).map((o) => `${o.role}: ${o.relative_path} (${o.canonical_path})`);
    return [
      `Workspace root: ${plan.workspace_root}`,
      ...operandLines,
      ...(forceForensic || state.disclosure === 'forensic' || opts.showMeta
        ? [
            `Expected preimage: ${JSON.stringify(plan.expected_preimage)}`,
            ...(plan.proposed_content_sha256 ? [`Proposed SHA-256: ${plan.proposed_content_sha256}`] : []),
          ]
        : []),
      `Plan digest: ${plan.plan_digest.slice(0, 16)}…`,
    ];
  };
  if (st.settled) {
    const det = document.createElement('details');
    det.className = 'approval-card approval-record-disclosure plan-settled';
    det.dataset.planId = plan.id;
    det.dataset.action = plan.action;
    det.dataset.planStatus = st.phase;
    if (st.decisionReceiptId) det.dataset.decisionReceipt = st.decisionReceiptId;
    if (state.disclosure === 'forensic') det.open = true;
    const targetLabel = (plan.operands || [])
      .map((o) => o.relative_path)
      .filter(Boolean)
      .join(' → ');
    const sum = document.createElement('summary');
    sum.className = 'approval-record-summary';
    sum.append(
      makeEl('span', { className: 'approval-record-title' }, `${st.shortOutcome} · ${plan.action}`),
      ...(targetLabel ? [makeEl('code', { className: 'approval-record-target' }, targetLabel)] : []),
      makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
    );
    det.appendChild(sum);
    const body = makeEl('div', { className: 'approval-record-body' });
    body.appendChild(makeEl('div', { className: 'wrap-anywhere' }, plan.preview_summary));
    if (plan.result?.error) {
      body.appendChild(makeEl('div', { className: 'plan-result-error' }, String(plan.result.error)));
    }
    body.appendChild(
      makeEl('div', { className: 'approval-card-meta' }, buildMetaLines(state.disclosure === 'forensic').join('\n')),
    );
    const actions = makeEl('div', { className: 'approval-actions' });
    actions.appendChild(makeEl('span', { className: 'plan-decision-note' }, `Recorded: ${st.label}`));
    body.appendChild(actions);
    det.appendChild(body);
    return det;
  }
  const card = document.createElement('div');
  card.className = `approval-card${st.inFlight ? ' plan-inflight' : ''}`;
  card.dataset.planId = plan.id;
  card.dataset.action = plan.action;
  card.dataset.planStatus = st.phase;
  const isPinRequired = Boolean(plan.proposed_payload?.pin_required);
  const hdr = document.createElement('div');
  hdr.className = 'approval-card-header';
  hdr.append(
    makeEl('div', { className: 'approval-card-title' }, `Approval required · ${plan.action}`),
    ...(isPinRequired ? [makeEl('span', { className: 'scope-badge mono pin-required-badge' }, '🔒 PIN Required')] : []),
    makeEl('span', { className: `plan-status-badge${st.badgeClass ? ` ${st.badgeClass}` : ''}` }, st.label),
  );
  const summary = makeEl('div', { className: 'wrap-anywhere' }, plan.preview_summary);
  card.append(hdr, summary);
  if (plan.action === 'ext_skill_run' && plan.proposed_payload?.entrypoint) {
    const p = plan.proposed_payload;
    const argPreview = Array.isArray(p.args) && p.args.length ? ` ${JSON.stringify(p.args)}` : '';
    card.appendChild(makeEl('div', { className: 'approval-card-meta mono' }, `Target: ${p.skill_id} → ${p.entrypoint}${argPreview}`));
  }
  if (state.disclosure !== 'everyday' || opts.showMeta) {
    card.appendChild(makeEl('div', { className: 'approval-card-meta' }, buildMetaLines(false).join('\n')));
  }
  const actions = document.createElement('div');
  actions.className = 'approval-actions';
  const rawChoices = plan.supported_choices || ['allow_once', 'deny'];
  const hasWorkspaceChoice = rawChoices.includes('allow_workspace');
  const batchRemaining = Number(plan._batchRemainingCount || 0);
  const orderedChoices = hasWorkspaceChoice
    ? ['allow_workspace', ...rawChoices.filter((c) => c !== 'allow_workspace')]
    : rawChoices;
  const canAuthorizeSkillRead =
    !isPinRequired &&
    plan.action === 'ext_skill_run' &&
    plan.proposed_payload?.approval_reason === 'skill_not_authorized_for_auto_run' &&
    rawChoices.includes('allow_once');
  if (canAuthorizeSkillRead) {
    const authReadBtn = document.createElement('button');
    authReadBtn.type = 'button';
    authReadBtn.className = 'btn-primary-sm';
    authReadBtn.dataset.decision = 'allow_once';
    authReadBtn.dataset.authorizeSkillRead = 'true';
    authReadBtn.textContent = 'Run & authorize read scripts for this skill';
    authReadBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    authReadBtn.addEventListener('click', () =>
      resolveApproval(plan.id, 'allow_once', { authorizeSkillRead: true }),
    );
    actions.appendChild(authReadBtn);
  }
  const canGrantSkillWrites =
    !isPinRequired &&
    plan.action === 'ext_skill_run' &&
    plan.proposed_payload?.mode === 'write' &&
    (state.settings?.default_permission_mode || 'standard') !== 'strict' &&
    rawChoices.includes('allow_once');
  if (canGrantSkillWrites) {
    const grantWritesBtn = makeEl(
      'button',
      { type: 'button', className: 'btn-primary-sm' },
      `Allow ${plan.proposed_payload.skill_id} writes in this chat`,
    );
    grantWritesBtn.dataset.decision = 'allow_once';
    grantWritesBtn.dataset.grantChatSkillWrites = 'true';
    grantWritesBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    grantWritesBtn.addEventListener('click', () =>
      resolveApproval(plan.id, 'allow_once', { grantChatSkillWrites: true }),
    );
    actions.appendChild(grantWritesBtn);
  }
  if (isPinRequired) {
    const pinConfigured = Boolean(state.actionPinConfigured);
    const pinInput = document.createElement('input');
    pinInput.type = 'password';
    pinInput.inputMode = 'numeric';
    pinInput.pattern = '[0-9]{4,6}';
    pinInput.maxLength = 6;
    pinInput.autocomplete = 'off';
    pinInput.className = 'text-input mono action-pin-inline-input';
    pinInput.placeholder = pinConfigured ? '4–6 digit PIN' : 'New 4–6 PIN';
    pinInput.setAttribute('aria-label', '4 to 6 digit Action PIN');
    pinInput.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    const pinApproveBtn = makeEl(
      'button',
      { type: 'button', className: 'btn-primary-sm' },
      pinConfigured ? 'Approve with PIN' : 'Set 4–6 digit PIN & Approve',
    );
    pinApproveBtn.dataset.decision = 'allow_once';
    pinApproveBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    const submitPinApprove = () => {
      const val = pinInput.value.trim();
      if (!/^[0-9]{4,6}$/.test(val)) {
        setBanner('Enter a valid 4–6 digit numeric Action PIN to approve this high-risk action.');
        pinInput.focus();
        return;
      }
      resolveApproval(plan.id, 'allow_once', { actionPin: val, setActionPin: !pinConfigured });
    };
    pinApproveBtn.addEventListener('click', submitPinApprove);
    pinInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (ev.isComposing || ev.keyCode === 229) return;
        submitPinApprove();
      }
    });
    const denyBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, t('approval.deny'));
    denyBtn.dataset.decision = 'deny';
    denyBtn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    denyBtn.addEventListener('click', () => resolveApproval(plan.id, 'deny'));
    actions.append(pinInput, pinApproveBtn, denyBtn);
    card.appendChild(actions);
    return card;
  }
  const choiceMeta = {
    allow_workspace: {
      label:
        batchRemaining > 0
          ? t('approval.allow_all_in_chat', { count: batchRemaining + 1 })
          : t('approval.allow_in_chat'),
      cls: 'btn-primary-sm',
    },
    allow_once: {
      label: t('approval.allow_once'),
      cls: hasWorkspaceChoice || canAuthorizeSkillRead || canGrantSkillWrites ? 'btn-sm' : 'btn-primary-sm',
    },
    allow_unconfined_once: { label: t('approval.run_unconfined'), cls: 'btn-warn-sm' },
    deny: { label: t('approval.deny'), cls: 'btn-danger-sm' },
  };
  for (const choice of orderedChoices) {
    const info = choiceMeta[choice];
    if (!info) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = info.cls;
    btn.dataset.decision = choice;
    btn.textContent = info.label;
    btn.disabled = isChatRunning(state.activeChatId) || st.inFlight;
    btn.addEventListener('click', () =>
      resolveApproval(plan.id, choice, { approveBatch: choice === 'allow_workspace' && batchRemaining > 0 }),
    );
    actions.appendChild(btn);
  }
  card.appendChild(actions);
  return card;
}
function buildRuntimeTruthStrip(turn) {
  const es = turn.disposition?.execution_summary;
  if (!es || es.outcome === 'no_tools_used') return null;
  const strip = document.createElement('div');
  strip.className = `runtime-truth-strip outcome-${es.outcome}`;
  strip.dataset.runtimeOutcome = es.outcome;
  const outcomeLabels = {
    verified_actions: 'Verified actions',
    recovered_after_failures: 'Recovered after failed attempt(s)',
    read_only_verified: 'Read-only · 0 files modified',
    partial_with_failures: 'Partial · tool failure',
    action_denied: 'Denied · 0 files modified',
    action_cancelled: 'Cancelled · see receipt',
    tool_errors_no_mutation: 'Tool error · 0 files modified',
  };
  const top = document.createElement('div');
  top.className = 'runtime-truth-top';
  top.append(
    makeEl('span', { className: 'runtime-truth-eyebrow' }, 'Trusted runtime record'),
    makeEl('span', { className: 'runtime-outcome-pill' }, outcomeLabels[es.outcome] || es.outcome),
  );
  strip.appendChild(top);
  strip.appendChild(makeEl('div', { className: 'runtime-truth-summary' }, es.summary_line));
  if (state.disclosure !== 'everyday') {
    const chips = document.createElement('div');
    chips.className = 'runtime-truth-chips';
    const formatPermLabel = (perm) => {
      if (!perm) return '';
      const map = {
        approved_allow_once: 'allow once',
        approved_allow_unconfined_once: 'allow unconfined once',
        approved_allow_workspace: 'workspace allow',
        allowed_workspace_grant: 'workspace grant',
        allowed_workspace_read: 'workspace read',
        allowed_extension_readonly: 'extension read-only',
        allowed_extension_skill_read: 'skill read',
        denied_by_user: 'denied by user',
        denied_extension_policy: 'revoked by policy',
        denied_secret_policy: 'blocked (host secret)',
      };
      return map[perm] || perm;
    };
    for (const m of es.file_mutations || []) {
      const tgt = (m.target_paths || []).join(' → ');
      const hash = m.sha256 ? ` · sha256 ${m.sha256.slice(0, 12)}` : '';
      const sz = m.size_bytes != null ? ` · ${m.size_bytes} B` : '';
      const byteId = m.byte_identical === true ? ' · unchanged bytes' : '';
      const noRead = m.separate_content_read_performed === false ? ' · not separately read' : '';
      const perm = m.permission_decision ? ` · ${formatPermLabel(m.permission_decision)}` : '';
      chips.appendChild(makeEl('span', { className: 'runtime-chip' }, `OK ${m.tool_name} · ${tgt}${sz}${hash}${byteId}${noRead}${perm}`));
    }
    for (const cmd of es.commands || []) {
      const scopeTxt =
        cmd.execution_scope === 'workspace_sandbox'
          ? 'workspace sandbox'
          : cmd.execution_scope === 'host_unconfined'
            ? 'unconfined host'
            : 'scope unavailable';
      chips.appendChild(
        makeEl(
          'span',
          { className: `runtime-chip${cmd.ok ? '' : ' chip-fail'}` },
          `${cmd.ok ? 'OK' : 'EXIT ' + (cmd.exit_code ?? '?')} terminal · exit ${cmd.exit_code ?? '?'} · ${scopeTxt}`,
        ),
      );
    }
    for (const mem of es.memory_changes || []) {
      chips.appendChild(makeEl('span', { className: 'runtime-chip' }, `OK ${mem.tool_name} · [${(mem.keys || []).join(', ')}]`));
    }
    for (const cfg of es.config_changes || []) {
      const ap = cfg.applied_appearance
        ? `${cfg.applied_appearance.theme} · ${cfg.applied_appearance.accent}${cfg.applied_appearance.custom_colors ? ' · custom' : ''} · ${cfg.applied_appearance.density} · ${cfg.applied_appearance.font_scale}%`
        : 'applied';
      chips.appendChild(makeEl('span', { className: 'runtime-chip' }, `OK ${cfg.tool_name} (${ap})`));
    }
    for (const extAct of es.extension_actions || []) {
      const extName = extAct.extension_id && extAct.server_tool_name
        ? `${extAct.extension_id}/${extAct.server_tool_name}`
        : extAct.tool_name;
      const perm = extAct.permission_decision ? ` · ${formatPermLabel(extAct.permission_decision)}` : '';
      chips.appendChild(
        makeEl(
          'span',
          { className: `runtime-chip${extAct.ok ? '' : ' chip-fail'}` },
          `${extAct.ok ? 'OK' : 'ERR'} MCP ${extName} · unconfined host process${perm}`,
        ),
      );
    }
    for (const f of es.failures || []) {
      const tgt = (f.target_paths || []).join(' → ');
      chips.appendChild(
        makeEl(
          'span',
          { className: 'runtime-chip chip-fail' },
          `FAILED ${f.tool_name}${tgt ? ' · ' + tgt : ''} · ${f.error_code} · 0 modified`,
        ),
      );
    }
    for (const d of es.denials || []) {
      const tgt = (d.target_paths || []).join(' → ');
      const vaultBit = d.vault_entry_preserved ? ' · vault preserved' : '';
      chips.appendChild(
        makeEl(
          'span',
          { className: 'runtime-chip chip-denied' },
          `DENIED ${d.tool_name}${tgt ? ' · ' + tgt : ''} · 0 modified${vaultBit}`,
        ),
      );
    }
    if (chips.childElementCount > 0) strip.appendChild(chips);
  }
  strip.appendChild(
    makeEl(
      'div',
      { className: 'runtime-truth-note' },
      es.semantic_note || 'Derived strictly from runtime tool records; separate from generated prose.',
    ),
  );
  return strip;
}
function updateTurnStatusChipInDom(turnEl, status, customLabel = null) {
  if (!turnEl) return;
  const header = turnEl.querySelector('.msg-assistant-header');
  if (!header) return;
  let chip = header.querySelector('.status-chip[data-turn-status-chip]');
  if (!status || status === 'completed') {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    chip = document.createElement('span');
    chip.dataset.turnStatusChip = 'true';
    header.appendChild(chip);
  }
  chip.className = `status-chip ${status === 'waiting_approval' || status === 'needs_continuation' || status === 'partial' ? 'waiting' : status}`;
  chip.textContent =
    customLabel ||
    (status === 'streaming'
      ? 'Streaming…'
      : status === 'cancelled'
        ? 'Stopped (partial)'
        : status === 'partial'
          ? 'Truncated (output cap)'
          : status === 'waiting_approval'
            ? 'Approval needed'
            : status === 'needs_continuation'
              ? 'Paused (step budget)'
              : status === 'failed'
                ? 'Failed'
                : status);
}
function buildTurnElement(turn) {
  const group = document.createElement('article');
  group.className = 'turn-group';
  group.dataset.turnId = turn.id;
  if (turn.client_request_id) group.dataset.clientMsgId = String(turn.client_request_id);
  if (turn.seq != null) group.dataset.turnSeq = String(turn.seq);
  const userWrap = document.createElement('div');
  userWrap.className = 'msg-user-wrap';
  const turnAtts = state.attachmentsByTurn?.[turn.id] || [];
  if (turnAtts.length > 0) {
    const attRow = document.createElement('div');
    attRow.className = 'turn-attachments';
    for (const a of turnAtts) {
      attRow.appendChild(makeEl('span', { className: 'att-chip' }, `${a.filename} (${a.kind}, ${formatBytes(a.size_bytes)})`));
    }
    userWrap.appendChild(attRow);
  }
  userWrap.appendChild(makeEl('div', { className: 'msg-user' }, turn.user_text));
  if (turn.created_at) {
    const userClock = buildSmartClockElement(turn.created_at, {
      kind: 'user',
      title: `Sent: ${formatFullLocalTimestamp(turn.created_at)}`,
    });
    if (userClock) userWrap.appendChild(userClock);
  }
  group.appendChild(userWrap);
  const asstEl = document.createElement('div');
  asstEl.className = 'msg-assistant';
  const header = document.createElement('div');
  header.className = 'msg-assistant-header';
  if (state.design === 'technical' && turn.seq != null) {
    header.appendChild(makeEl('span', { className: 'turn-seq-badge' }, `TURN #${String(turn.seq).padStart(2, '0')}`));
  }
  const configuredName = state.configuredIdentity?.assistant_name;
  if (configuredName) {
    header.appendChild(makeEl('span', { className: 'assistant-name-tag' }, configuredName));
  }
  const modelIdent = formatTurnModelIdentity(turn);
  if (!appendVoolCloudTurnHeaderNodes(header, turn)) {
    header.appendChild(makeEl('span', {}, modelIdent.headerText));
  }
  if (turn.status && turn.status !== 'completed') {
    const chip = document.createElement('span');
    chip.dataset.turnStatusChip = 'true';
    chip.className = `status-chip ${turn.status === 'waiting_approval' || turn.status === 'needs_continuation' || turn.status === 'partial' ? 'waiting' : turn.status}`;
    const chipMap = { streaming: 'Streaming…', cancelled: 'Stopped (partial)', partial: 'Truncated (output cap)', waiting_approval: 'Approval needed', needs_continuation: 'Paused (step budget)', failed: 'Failed' };
    chip.textContent = chipMap[turn.status] || turn.status;
    header.appendChild(chip);
  }
  if (turn.truncated && (turn.budget?.dropped_turns ?? 0) > 0) {
    header.appendChild(makeEl('span', { className: 'status-chip' }, `History trimmed (${turn.budget.dropped_turns} older turns)`));
  }
  const contInfo = turn.disposition?.continuity;
  if (contInfo && (contInfo.tier1_count > 0 || contInfo.tier2_count > 0 || contInfo.followup_surfaced_id)) {
    const bits = [];
    if (contInfo.tier1_count > 0) bits.push(`T1:${contInfo.tier1_count}`);
    if (contInfo.tier2_count > 0) bits.push(`T2:${contInfo.tier2_count} (${contInfo.tier2_lookup_ms ?? 0}ms)`);
    if (contInfo.followup_surfaced_id) bits.push('follow-up');
    header.appendChild(
      makeEl(
        'span',
        {
          className: 'continuity-chip',
          title: `O(1) Personal Continuity · stored=${contInfo.total_stored_entries ?? '?'} · policy=${contInfo.policy_applied || ''}`,
        },
        `Profile · ${bits.join(' · ')}`,
      ),
    );
  }
  asstEl.appendChild(header);
  const showThinking = state.settings?.show_thinking !== false && state.disclosure !== 'everyday';
  const openThinkingDefault = state.disclosure === 'forensic';
  const buildThinkingBox = (label, text, segIdx = 1) => {
    const det = document.createElement('details');
    det.className = 'thinking-box';
    det.dataset.thinkingSegment = String(segIdx);
    const key = `${turn.id}:${segIdx}`;
    if (openThinkingDefault || state.expandedThinkingKeys.has(key)) det.open = true;
    det.addEventListener('toggle', () => {
      if (det.open) state.expandedThinkingKeys.add(key);
      else state.expandedThinkingKeys.delete(key);
    });
    const sum = document.createElement('summary');
    sum.append(
      makeEl('span', { className: 'thinking-label' }, label),
      makeEl('span', { className: 'thinking-chars' }, `(${text.length} chars)`),
    );
    det.append(sum, makeEl('div', { className: 'thinking-content' }, text));
    return det;
  };
  const persistedPlans = state.plansByTurn?.[turn.id] || [];
  const pendingFallback = (state.pendingPlans || []).filter(
    (p) => p.turn_id === turn.id && !persistedPlans.some((ep) => ep.id === p.id),
  );
  const visiblePlans = [...persistedPlans, ...pendingFallback].filter(
    (p) => p.status !== 'committed' || p.result?.decision !== 'workspace_grant',
  );
  const rawSegments =
    Array.isArray(turn.disposition?.thinking_segments) && turn.disposition.thinking_segments.length > 0
      ? turn.disposition.thinking_segments
      : turn.thinking_text
        ? [{ segment_index: 1, label: 'Thinking', after_plan_id: null, text: turn.thinking_text }]
        : [];
  const isEverydayDesign = state.design === 'everyday';
  const isCookingWithoutAnswer =
    turn.status === 'streaming' && !String(turn.assistant_text || '').trim();
  if (isEverydayDesign && turn.status === 'completed') {
    asstEl.classList.add('is-settled-everyday');
  }
  const renderThinkingAboveAnswer = !isEverydayDesign || isCookingWithoutAnswer;
  if (showThinking && renderThinkingAboveAnswer) {
    const unanchored = rawSegments.filter((s) => !s.after_plan_id && s.text);
    if (isEverydayDesign && isCookingWithoutAnswer && unanchored.length > 0) {
      const joined = unanchored.map((s) => s.text).join('\n\n');
      const cookWrap = makeEl('div', { className: 'everyday-cooking-box' });
      const cookHead = makeEl('div', { className: 'everyday-cooking-head' });
      cookHead.append(makeEl('span', { className: 'everyday-cooking-pulse', 'aria-hidden': 'true' }), makeEl('span', {}, `Cooking answer · Reasoning (${joined.length} chars)`));
      cookWrap.append(cookHead, makeEl('div', { className: 'thinking-content' }, joined));
      asstEl.appendChild(cookWrap);
    } else if (state.disclosure !== 'forensic' && unanchored.length > 1) {
      const joined = unanchored.map((s, i) => `── Step ${i + 1} ──\n${s.text}`).join('\n\n');
      asstEl.appendChild(buildThinkingBox(`Reasoning (${unanchored.length} steps)`, joined, unanchored[0].segment_index));
    } else {
      for (const seg of unanchored) asstEl.appendChild(buildThinkingBox(seg.label || 'Thinking', seg.text, seg.segment_index));
    }
  }
  for (const plan of visiblePlans) {
    asstEl.appendChild(buildApprovalCard(plan));
    if (showThinking && renderThinkingAboveAnswer) {
      const planSegs = rawSegments.filter((s) => s.after_plan_id === plan.id && s.text);
      if (state.disclosure !== 'forensic' && planSegs.length > 1) {
        const joined = planSegs.map((s, i) => `── Step ${i + 1} ──\n${s.text}`).join('\n\n');
        asstEl.appendChild(buildThinkingBox(`Resumed reasoning (${planSegs.length} steps)`, joined, planSegs[0].segment_index));
      } else {
        for (const seg of planSegs) asstEl.appendChild(buildThinkingBox(seg.label || 'Resumed reasoning', seg.text, seg.segment_index));
      }
    }
  }
  if (showThinking && renderThinkingAboveAnswer) {
    const shownPlanIds = new Set(visiblePlans.map((p) => p.id));
    const trailing = rawSegments.filter((s) => s.after_plan_id && !shownPlanIds.has(s.after_plan_id) && s.text);
    if (state.disclosure !== 'forensic' && trailing.length > 1) {
      const joined = trailing.map((s, i) => `── Step ${i + 1} ──\n${s.text}`).join('\n\n');
      asstEl.appendChild(buildThinkingBox(`Resumed reasoning (${trailing.length} steps)`, joined, trailing[0].segment_index));
    } else {
      for (const seg of trailing) asstEl.appendChild(buildThinkingBox(seg.label || 'Reasoning', seg.text, seg.segment_index));
    }
  }
  const progressNotes = Array.isArray(turn.disposition?.progress_notes)
    ? turn.disposition.progress_notes.filter((n) => n && typeof n.text === 'string' && n.text.trim())
    : [];
  if (progressNotes.length > 0) {
    const buildNotesList = () => {
      const wrap = makeEl('div', { className: 'progress-notes-box' });
      for (const note of progressNotes) {
        const row = makeEl('div', { className: 'progress-note-item' });
        row.append(
          makeEl('span', { className: 'progress-note-step' }, `#${note.call_index || 1}`),
          makeEl('span', {}, note.text),
        );
        wrap.appendChild(row);
      }
      return wrap;
    };
    if (turn.status === 'streaming' || turn.status === 'waiting_approval' || turn.status === 'needs_continuation') {
      asstEl.appendChild(buildNotesList());
    } else if (state.disclosure !== 'everyday') {
      const det = document.createElement('details');
      det.className = 'progress-notes-settled';
      det.append(
        makeEl('summary', {}, `Work log (${progressNotes.length} update${progressNotes.length === 1 ? '' : 's'})`),
        buildNotesList(),
      );
      asstEl.appendChild(det);
    }
  }
  const turnToolCalls = state.toolCallsByTurn?.[turn.id] || [];
  const wsImgResolver = makeWorkspaceImageResolver(turn.chat_id || state.activeChatId, turn.updated_at || turn.id || '');
  const mdBox = document.createElement('div');
  mdBox.className = 'assistant-markdown';
  if (turn.assistant_text) {
    mdBox.appendChild(
      renderMarkdownToFragment(turn.assistant_text, {
        chartRenderer: renderChartOrSafeFallback,
        cardsRenderer: renderVoolCardsOrFallback,
        allowSafeBreak: state.design !== 'baseline',
        autoLinkSolanaCluster: detectTurnSolanaCluster(turn, turnToolCalls),
        resolveWorkspaceImage: wsImgResolver,
      }),
    );
  }
  if (turn.status !== 'streaming' && wsImgResolver) {
    const alreadyShown = new Set(
      Array.from(mdBox.querySelectorAll('img.md-ws-img'))
        .map((el) => el.dataset.wsRelPath)
        .filter(Boolean),
    );
    for (const imgInfo of extractAutoTurnWorkspaceImages(turnToolCalls, wsImgResolver)) {
      if (alreadyShown.has(imgInfo.relPath)) continue;
      alreadyShown.add(imgInfo.relPath);
      const fig = document.createElement('figure');
      fig.className = 'md-ws-figure';
      const img = document.createElement('img');
      img.className = 'md-ws-img';
      img.loading = 'lazy';
      img.alt = imgInfo.altText;
      img.src = imgInfo.srcUrl;
      img.dataset.wsRelPath = imgInfo.relPath;
      if (typeof imgInfo.onZoom === 'function') {
        img.classList.add('is-zoomable');
        img.title = 'Click to zoom full preview';
        img.addEventListener('click', () => imgInfo.onZoom());
      }
      fig.appendChild(img);
      const cap = document.createElement('figcaption');
      cap.className = 'md-ws-caption';
      cap.appendChild(makeEl('span', { className: 'md-ws-filename' }, imgInfo.displayPath));
      const actWrap = makeEl('div', { className: 'md-ws-actions' });
      if (typeof imgInfo.onHotEdit === 'function') {
        const editBtn = makeEl('button', { type: 'button', className: 'btn btn-xs md-ws-edit-btn' }, t('deliverable.hot_edit'));
        editBtn.addEventListener('click', () => imgInfo.onHotEdit());
        actWrap.appendChild(editBtn);
      }
      if (imgInfo.downloadUrl) {
        actWrap.appendChild(
          makeEl('a', { className: 'btn btn-xs md-ws-dl-btn', attrs: { href: imgInfo.downloadUrl, download: imgInfo.filename || 'image' } }, '⬇ Save'),
        );
      }
      if (typeof imgInfo.onReveal === 'function') {
        const revBtn = makeEl('button', { type: 'button', className: 'btn btn-xs md-ws-reveal-btn' }, imgInfo.revealLabel);
        revBtn.addEventListener('click', () => imgInfo.onReveal());
        actWrap.appendChild(revBtn);
      }
      cap.appendChild(actWrap);
      fig.appendChild(cap);
      mdBox.appendChild(fig);
    }
  }
  if (turn.status !== 'streaming') {
    const turnChatId = turn.chat_id || state.activeChatId;
    const turnChatObj = state.chats.find((c) => c.id === turnChatId) || state.activeChat;
    const delivPaths = extractTurnDeliverablePaths(turnToolCalls, turnChatObj?.workspace_root || '');
    for (const relDeliv of delivPaths) {
      mdBox.appendChild(buildDeliverableCardElement(turnChatId, relDeliv, turn.updated_at || turn.id || ''));
    }
  }
  asstEl.appendChild(mdBox);
  if (turn.status !== 'streaming') {
    const detectedTxs = extractTurnTransactions(turn, turnToolCalls);
    for (const tx of detectedTxs) {
      asstEl.appendChild(buildTxReceiptStrip(tx));
    }
  }
  const execOutcomeForTurn = turn.disposition?.execution_summary?.outcome;
  const hasToolOrPlanEvidence =
    visiblePlans.length > 0 ||
    turnToolCalls.length > 0 ||
    (execOutcomeForTurn && execOutcomeForTurn !== 'no_tools_used');
  if (hasToolOrPlanEvidence) {
    asstEl.classList.add('has-execution-evidence');
  }
  const isAttentionOutcome =
    execOutcomeForTurn === 'partial_with_failures' ||
    execOutcomeForTurn === 'tool_errors_no_mutation' ||
    execOutcomeForTurn === 'action_denied' ||
    turn.status === 'waiting_approval' ||
    turn.status === 'failed';
  const useQuietEverydayFooter =
    state.design === 'everyday' &&
    turn.status !== 'streaming' &&
    !isAttentionOutcome;
  let truthStripEl = null;
  if (turn.status !== 'streaming') {
    truthStripEl = buildRuntimeTruthStrip(turn);
    if (truthStripEl && !useQuietEverydayFooter) {
      const shouldCollapseTruth =
        state.disclosure !== 'forensic' &&
        turn.status !== 'waiting_approval' &&
        (turn.status === 'failed' ||
          execOutcomeForTurn === 'partial_with_failures' ||
          execOutcomeForTurn === 'tool_errors_no_mutation');
      if (shouldCollapseTruth) {
        const truthDet = document.createElement('details');
        truthDet.className = 'runtime-truth-disclosure';
        const outcomeTxt = String(execOutcomeForTurn || turn.status || 'warnings').replace(/_/g, ' ');
        truthDet.appendChild(
          makeEl('summary', { className: 'runtime-truth-disclosure-summary' }, `Warnings & runtime details · ${outcomeTxt}`),
        );
        truthDet.appendChild(truthStripEl);
        asstEl.appendChild(truthDet);
      } else {
        asstEl.appendChild(truthStripEl);
      }
    }
  }
  const latestChatTurn = Array.isArray(state.turns) && state.turns.length > 0 ? state.turns[state.turns.length - 1] : null;
  const isLatestCompletedTurn = Boolean(latestChatTurn && latestChatTurn.id === turn.id && turn.status === 'completed');
  const suggestCloudMemoryConsent =
    isLatestCompletedTurn &&
    state.settings?.cloud_memory_policy !== 'ordinary_only' &&
    !state.settings?.cloud_memory_prompt_dismissed &&
    !state.dismissedCloudConsentTurns?.[turn.id] &&
    turnToolCalls.some((tc) => tc.observation?.cloud_memory_consent_suggested === true);
  if (suggestCloudMemoryConsent) {
    const consentCard = makeEl('div', { className: 'cloud-memory-consent-card' });
    consentCard.dataset.cloudConsentCard = turn.id;
    consentCard.appendChild(
      makeEl(
        'div',
        { className: 'cloud-memory-consent-text' },
        'Share saved personal preferences (ordinary_only, never secrets) with Cloud models?',
      ),
    );
    const btnRow = makeEl('div', { className: 'approval-actions' });
    const allowBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Allow for Cloud chats');
    allowBtn.dataset.cloudConsentAction = 'allow';
    allowBtn.addEventListener('click', async () => {
      allowBtn.disabled = true;
      try {
        const res = await api('/api/settings', {
          method: 'PATCH',
          body: JSON.stringify({ cloud_memory_policy: 'ordinary_only', cloud_memory_consent_ttl_ms: 30 * 24 * 3600 * 1000 }),
        });
        if (res?.settings) state.settings = res.settings;
        renderTranscript({ preserveScroll: true });
        setBanner('Shared ordinary personal preferences with Cloud chats (30 days; secrets never shared).');
      } catch (err) {
        allowBtn.disabled = false;
        setBanner(err.message || 'Failed to update Cloud memory policy');
      }
    });
    const keepBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Keep Local-Only');
    keepBtn.dataset.cloudConsentAction = 'keep_local';
    keepBtn.addEventListener('click', async () => {
      keepBtn.disabled = true;
      if (!state.dismissedCloudConsentTurns) state.dismissedCloudConsentTurns = {};
      state.dismissedCloudConsentTurns[turn.id] = true;
      if (state.settings) state.settings.cloud_memory_prompt_dismissed = true;
      renderTranscript({ preserveScroll: true });
      try {
        const res = await api('/api/settings', {
          method: 'PATCH',
          body: JSON.stringify({ cloud_memory_prompt_dismissed: true }),
        });
        if (res?.settings) state.settings = res.settings;
      } catch (err) {
        setBanner(err.message || 'Failed to save local-only preference');
      }
    });
    btnRow.append(allowBtn, keepBtn);
    consentCard.appendChild(btnRow);
    asstEl.appendChild(consentCard);
  }
  const missingSecretCall =
    turn.status !== 'streaming'
      ? turnToolCalls.find(
          (tc) =>
            tc.observation?.error_code === 'missing_required_secret' &&
            Array.isArray(tc.observation?.missing_secrets) &&
            tc.observation.missing_secrets.length > 0 &&
            tc.observation.skill_id,
        )
      : null;
  if (missingSecretCall) {
    const sid = missingSecretCall.observation.skill_id;
    asstEl.appendChild(
      buildExtensionSecretsEditor(
        sid,
        missingSecretCall.observation.missing_secrets.map((k) => ({
          env_name: k,
          secret_key: `ext:${sid}:${k}`,
          configured: false,
        })),
      ),
    );
  }
  if (turn.status === 'needs_continuation' || (turn.status === 'partial' && turn.error_code === 'output_token_limit')) {
    const isOutputCap = turn.status === 'partial' && turn.error_code === 'output_token_limit';
    const contCard = document.createElement('div');
    contCard.className = 'continuation-card';
    contCard.dataset.continuationReason = isOutputCap ? 'output_token_limit' : 'step_budget';
    contCard.appendChild(
      makeEl(
        'span',
        {},
        turn.error_message ||
          (isOutputCap
            ? 'Response reached the output token cap and was truncated. Click Continue to generate the rest.'
            : 'Step budget reached with active progress.'),
      ),
    );
    const contBtn = document.createElement('button');
    contBtn.type = 'button';
    contBtn.className = 'btn-primary-sm';
    contBtn.dataset.continueTurnId = turn.id;
    const curPerm = state.settings?.default_permission_mode || 'standard';
    const stepGrant = curPerm === 'host_yolo' ? 35 : curPerm === 'workspace_yolo' ? 20 : 12;
    contBtn.textContent = isOutputCap ? 'Continue' : `Continue (+${stepGrant} steps)`;
    contBtn.disabled = isChatRunning(state.activeChatId);
    contBtn.addEventListener('click', () => continuePausedTurn(turn.id, isOutputCap ? undefined : stepGrant));
    contCard.appendChild(contBtn);
    asstEl.appendChild(contCard);
  }
  if ((turn.status === 'failed' || turn.status === 'cancelled') && turn.error_message) {
    const errDet = document.createElement('details');
    errDet.className = 'error-disclosure';
    errDet.dataset.errorStatus = turn.status;
    if (state.disclosure === 'forensic') errDet.open = true;
    const sum = document.createElement('summary');
    sum.className = 'error-disclosure-summary';
    sum.appendChild(
      makeEl(
        'span',
        { className: 'error-disclosure-badge' },
        turn.status === 'cancelled'
          ? 'Cancelled'
          : turn.error_code === 'execution_uncertain_on_restart' || turn.error_code === 'interrupted_on_restart'
            ? 'Warning'
            : 'Error',
      ),
    );
    const rawMsg = String(turn.error_message).replace(/\s+/g, ' ').trim();
    const previewMsg = rawMsg.length > 96 ? `${rawMsg.slice(0, 93)}…` : rawMsg;
    sum.appendChild(makeEl('span', { className: 'error-disclosure-preview' }, previewMsg));
    if (turn.status === 'failed' && !isChatRunning(state.activeChatId)) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-sm';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state.submitInFlight || retryBtn.disabled) return;
        retryBtn.disabled = true;
        const turnAttIds = (state.attachmentsByTurn?.[turn.id] || turn.attachments || []).map((a) => a?.id).filter(Boolean);
        Promise.resolve(sendMessage(turn.user_text, { attachmentIds: turnAttIds, retryFromTurnId: turn.id })).finally(() => {
          retryBtn.disabled = false;
        });
      });
      sum.appendChild(retryBtn);
    }
    errDet.appendChild(sum);
    errDet.appendChild(makeEl('div', { className: 'error-disclosure-body' }, turn.error_message));
    const localChampForRec = (state.providerModels.ollama || []).find((m) => !m.is_embedding)?.name || state.hardwareAdvice?.gear?.champion?.tag || null;
    const recoveryRow = buildVoolCloudRecoveryRow({
      turn,
      isRunning: isChatRunning(state.activeChatId),
      localChampionTag: localChampForRec,
      onOpenSparkModal: () => openCloudPassDialog(),
      onSwitchToLocal: async () => {
        if (!state.activeChatId || isChatRunning(state.activeChatId)) return;
        await refreshModels(false, 'ollama');
        const firstLocal = (state.providerModels.ollama || []).find((m) => !m.is_embedding)?.name || null;
        await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ routing_mode: 'pinned', provider: 'ollama', selected_model: firstLocal }),
        });
        await syncActiveChat();
        if (firstLocal) {
          const turnAttIds = (state.attachmentsByTurn?.[turn.id] || turn.attachments || []).map((a) => a?.id).filter(Boolean);
          await sendMessage(turn.user_text, { attachmentIds: turnAttIds, retryFromTurnId: turn.id });
        }
      },
    });
    asstEl.appendChild(errDet);
    if (recoveryRow) asstEl.appendChild(recoveryRow);
  }
  const anchorBar = buildAnchorTurnBar({ turn, api });
  if (anchorBar) asstEl.appendChild(anchorBar);
  if (turn.status !== 'streaming' && (turn.metrics || turn.budget || turnToolCalls.length > 0)) {
    const act = document.createElement('details');
    act.className = 'activity-box';
    if (state.disclosure === 'forensic') act.open = true;
    const parts = [];
    if (turn.metrics?.provider_calls != null) {
      parts.push(`${turn.metrics.provider_calls} model call${turn.metrics.provider_calls === 1 ? '' : 's'}`);
    }
    const toolCount = turn.metrics?.tool_calls ?? turnToolCalls.length;
    if (toolCount > 0) parts.push(`${toolCount} tool call${toolCount === 1 ? '' : 's'}`);
    const ttft = turn.metrics?.first_segment_ttft_ms ?? turn.metrics?.ttft_ms;
    if (ttft != null) parts.push(`TTFT ${ttft}ms`);
    const activeMs = turn.metrics?.active_work_ms ?? turn.metrics?.wall_ms;
    if (activeMs != null) parts.push(`active ${(activeMs / 1000).toFixed(2)}s`);
    if (turn.metrics?.queue_wait_ms > 0) parts.push(`queue ${(turn.metrics.queue_wait_ms / 1000).toFixed(2)}s`);
    if (turn.metrics?.approval_wait_ms > 0) parts.push(`wait ${(turn.metrics.approval_wait_ms / 1000).toFixed(2)}s`);
    if (turn.metrics?.prompt_eval_count != null && turn.metrics?.eval_count != null) {
      parts.push(`${turn.metrics.prompt_eval_count}→${turn.metrics.eval_count} tok`);
    }
    act.appendChild(makeEl('summary', {}, `Activity · ${parts.join(' · ') || turn.status}`));
    const content = document.createElement('div');
    content.className = 'activity-content';
    const execOutcome = turn.disposition?.execution_summary?.outcome;
    const kvGrid = makeEl('div', { className: 'receipt-kv-grid' });
    const addKv = (label, value) => {
      const item = makeEl('div', { className: 'receipt-kv-item' });
      item.append(
        makeEl('span', { className: 'receipt-kv-label' }, label),
        makeEl('span', { className: 'receipt-kv-val' }, value),
      );
      kvGrid.appendChild(item);
    };
    addKv('Provider & Model', modelIdent.receiptText);
    addKv(
      'Status & Outcome',
      `${turn.status}${turn.error_code ? ` (${turn.error_code})` : ''}${execOutcome ? ` · ${execOutcome}` : ''}`,
    );
    if (turn.budget) {
      const a = turn.budget.attribution || {};
      const nativeBit =
        turn.budget.native_context_length && turn.budget.native_context_length !== turn.budget.effective_context
          ? ` / native ${turn.budget.native_context_length}`
          : '';
      addKv(
        'Context Budget',
        `${turn.budget.total_input_tokens_est} in + ${turn.budget.output_reserve} out / ${turn.budget.effective_context}${nativeBit} (${turn.budget.capacity_verified ? 'verified' : 'unverified'}, dropped ${turn.budget.dropped_turns})`,
      );
      if (turn.budget.attribution) {
        addKv(
          'Prompt Attribution',
          `sys ${a.system_tokens} · schemas ${a.schema_tokens} · hist ${a.history_tokens} · user ${a.active_user_tokens} · tools ${a.active_tool_tokens}`,
        );
      }
    }
    if (turn.metrics) {
      const m = turn.metrics;
      const fmtMs = (v) => (v != null ? `${v}ms` : 'unavailable');
      addKv(
        'Timing Scopes',
        `active=${fmtMs(m.active_work_ms ?? m.wall_ms)} · end_to_end=${fmtMs(m.end_to_end_wall_ms)} · first_TTFT=${fmtMs(m.first_segment_ttft_ms ?? m.ttft_ms)} · queue_wait=${fmtMs(m.queue_wait_ms ?? 0)} · approval_wait=${fmtMs(m.approval_wait_ms ?? 0)}`,
      );
      addKv(
        'Compute Breakdown',
        `provider=${fmtMs(m.provider_total_ms ?? m.ollama_total_ms)} (load=${fmtMs(m.provider_load_ms ?? m.ollama_load_ms)}, prompt_eval=${fmtMs(m.provider_prompt_eval_ms)}, eval=${fmtMs(m.provider_eval_ms)}) · tools=${fmtMs(m.tool_execution_ms)} · overhead=${fmtMs(m.orchestration_overhead_ms)}`,
      );
      const cacheCov = m.cache_usage_coverage;
      const cachedBit =
        m.prompt_eval_cached_count != null
          ? `cached=${m.prompt_eval_cached_count}, derived_uncached=${m.prompt_eval_uncached_count ?? 'unavailable'}${m.cache_write_tokens != null ? `, write=${m.cache_write_tokens}` : ''}`
          : cacheCov?.status === 'partial'
            ? `cached=partial (${cacheCov.reported_calls}/${cacheCov.total_calls} calls: ${cacheCov.partial_cached_tokens} cached / ${cacheCov.partial_uncached_tokens ?? '?'} derived_uncached)`
            : 'cached=unavailable';
      const estPrefixBit =
        m.estimated_reusable_prefix_tokens != null ? ` · est reusable prefix=${m.estimated_reusable_prefix_tokens}` : '';
      const costCov = m.provider_cost_coverage;
      const costBit =
        m.provider_cost_usd != null
          ? ` · cost=$${m.provider_cost_usd}`
          : costCov?.status === 'partial'
            ? ` · cost=partial (${costCov.reported_calls}/${costCov.total_calls} calls: $${costCov.partial_cost_usd})`
            : '';
      const retryBit =
        m.transport_retries != null || m.semantic_continuations != null
          ? ` · transport_retries=${m.transport_retries ?? 0}${m.tool_continuations != null ? `, tool_cont=${m.tool_continuations}` : ''}, special_cont=${m.semantic_continuations ?? 0}`
          : '';
      const anomBit =
        Array.isArray(m.usage_anomalies) && m.usage_anomalies.length > 0
          ? ` · usage_anomalies=${m.usage_anomalies.map((a) => `call#${a.call_index ?? '?'}:${a.reason}`).join(',')}`
          : '';
      addKv(
        'Tokens & Cache',
        `gross_prompt=${m.prompt_eval_count ?? 'unavailable'}, ${cachedBit}, output=${m.eval_count ?? 'unavailable'}${estPrefixBit}${costBit}${retryBit}${anomBit}`,
      );
    }
    content.appendChild(kvGrid);
    if (Array.isArray(turn.metrics?.provider_call_breakdown) && turn.metrics.provider_call_breakdown.length > 0) {
      const perCall = turn.metrics.provider_call_breakdown
        .map((c) => {
          const tags = [];
          if (c.transport_retry_count > 0) tags.push(`429x${c.transport_retry_count}`);
          else if (c.retry_reason && !c.continuation_reason) tags.push(c.retry_reason);
          if (c.continuation_reason) tags.push(`cont=${c.continuation_reason}`);
          const tag = tags.length > 0 ? `:${tags.join(',')}` : '';
          const cHit =
            c.prompt_eval_cached_count != null
              ? ` (cached=${c.prompt_eval_cached_count})`
              : c.usage_anomaly
                ? ` (anomaly=${c.usage_anomaly.reason})`
                : '';
          const fmtCallMs = (v) => (v != null ? `${v}ms` : 'n/a');
          return `Call #${c.call_index} (${c.role}${tag}): ${c.prompt_eval_count ?? '?'}${cHit}→${c.eval_count ?? '?'} tok [ttft=${fmtCallMs(c.ttft_ms)}, load=${fmtCallMs(c.load_ms)}, peval=${fmtCallMs(c.prompt_eval_ms)}, eval=${fmtCallMs(c.eval_ms)}, total=${fmtCallMs(c.provider_total_ms ?? c.wall_ms)}]`;
        })
        .join(' | ');
      content.appendChild(makeEl('div', { className: 'receipt-calls-breakdown' }, `Per-call breakdown: ${perCall}`));
    }
    if (turnToolCalls.length > 0) {
      content.appendChild(makeEl('div', { className: 'activity-section-hdr' }, 'Tool execution record:'));
      const toolListEl = makeEl('div', { className: 'receipt-tool-list' });
      const webUrls = [];
      for (const tc of turnToolCalls) {
        const rowEl = makeEl('div', { className: 'receipt-tool-row' });
        const headEl = makeEl('div', { className: 'receipt-tool-head' });
        const statusTone =
          tc.status === 'ok'
            ? 'is-ok'
            : tc.status === 'denied'
              ? 'is-denied'
              : tc.status === 'cancelled'
                ? 'is-cancelled'
                : 'is-failed';
        headEl.append(
          makeEl('span', { className: `receipt-status-pill ${statusTone}` }, tc.status || 'unknown'),
          makeEl('span', { className: 'receipt-tool-name' }, `#${tc.call_index} ${tc.tool_name}`),
        );
        if (tc.observation?.truncated === true) {
          const tDetail =
            tc.observation.returned_chars != null && tc.observation.total_chars != null
              ? `TRUNCATED (${tc.observation.returned_chars}/${tc.observation.total_chars} chars)`
              : 'TRUNCATED';
          headEl.appendChild(makeEl('span', { className: 'receipt-truncated-pill' }, tDetail));
        }
        const targets =
          Array.isArray(tc.target_paths) && tc.target_paths.length
            ? tc.target_paths.map((t) => (isSafeHttpUrl(t) ? formatCompactUrlLabel(t, 52) : t)).join(' → ')
            : '';
        const metaBits = [];
        if (targets) metaBits.push(targets);
        if (tc.permission_decision) metaBits.push(tc.permission_decision);
        const linkedPlan =
          persistedPlans.find((p) => p.id === tc.plan_id) ||
          visiblePlans.find((p) => p.id === tc.plan_id) ||
          null;
        if (tc.tool_name === 'shell_run') {
          const didExecute =
            tc.observation?.exit_code != null ||
            tc.observation?.timed_out === true ||
            tc.observation?.cancelled === true ||
            tc.status === 'ok';
          if (didExecute) {
            metaBits.push(`exit ${tc.observation?.exit_code ?? 'none'}`);
            const obsScope = tc.observation?.execution_scope;
            metaBits.push(
              obsScope === 'workspace_sandbox'
                ? 'scope: workspace_sandbox'
                : obsScope === 'host_unconfined'
                  ? 'scope: host_unconfined'
                  : 'scope: unavailable',
            );
          } else {
            metaBits.push('not executed');
            const propScope = tc.observation?.execution_scope || linkedPlan?.proposed_payload?.execution_scope || null;
            if (propScope === 'workspace_sandbox' || propScope === 'host_unconfined') {
              metaBits.push(`proposed scope: ${propScope}`);
            }
          }
        }
        if (tc.tool_name?.startsWith('mcp__')) {
          const mcpExecuted =
            tc.observation?.extension_executed === true ||
            (tc.observation?.extension_executed === undefined &&
              (tc.status === 'ok' || tc.observation?.exit_code != null || tc.observation?.untrusted_extension_output === true));
          const mcpScope =
            tc.observation?.execution_scope || linkedPlan?.proposed_payload?.execution_scope || 'host_process_unconfined';
          metaBits.push(
            mcpExecuted
              ? `scope: ${mcpScope}`
              : `not executed (proposed scope: ${mcpScope})`,
          );
          if (typeof tc.observation?.extension_executed === 'boolean') {
            metaBits.push(`executed=${tc.observation.extension_executed}`);
          }
          if (tc.observation?.exit_code != null) metaBits.push(`exit ${tc.observation.exit_code}`);
          if (tc.observation?.signal) metaBits.push(`signal ${tc.observation.signal}`);
        }
        if (tc.tool_name === 'ext_skill_read') {
          metaBits.push('scope: confined_skill_dir_read');
        }
        if (tc.effect_id) metaBits.push(`effect ${tc.effect_id.slice(0, 12)}`);
        if (tc.error_code) metaBits.push(`err: ${tc.error_code}`);
        if (tc.duration_ms != null) metaBits.push(`${tc.duration_ms}ms`);
        const metaEl = makeEl('div', { className: 'receipt-tool-meta' }, metaBits.join(' · '));
        if (Array.isArray(tc.target_paths) && tc.target_paths.some((t) => isSafeHttpUrl(t))) {
          metaEl.title = tc.target_paths.join(' → ');
        }
        rowEl.append(headEl, metaEl);
        if (tc.tool_name === 'shell_run' && tc.observation && (tc.observation.stdout || tc.observation.stderr)) {
          const bits = [];
          if (tc.observation.command) bits.push(`$ ${tc.observation.command}`);
          if (tc.observation.stdout) bits.push(tc.observation.stdout.slice(0, 1500));
          if (tc.observation.stderr) bits.push(`[stderr]\n${tc.observation.stderr.slice(0, 800)}`);
          rowEl.appendChild(makeEl('pre', { className: 'diag-pre' }, bits.join('\n')));
        } else if (tc.tool_name?.startsWith('mcp__') && tc.observation?.content_text) {
          const txt = String(tc.observation.content_text);
          rowEl.appendChild(
            makeEl('pre', { className: 'diag-pre' }, txt.length > 600 ? `${txt.slice(0, 600)}…` : txt),
          );
        }
        toolListEl.appendChild(rowEl);
        if (tc.tool_name === 'web_fetch' && tc.observation?.source_url && isSafeHttpUrl(tc.observation.source_url)) {
          webUrls.push({ title: tc.observation.title || tc.observation.source_url, url: tc.observation.source_url });
        }
        if (tc.tool_name === 'web_search' && Array.isArray(tc.observation?.results)) {
          for (const r of tc.observation.results.slice(0, 5)) {
            if (r?.url && isSafeHttpUrl(r.url)) webUrls.push({ title: r.title || r.url, url: r.url });
          }
        }
      }
      content.appendChild(toolListEl);
      if (webUrls.length > 0) {
        const linksWrap = makeEl('div', { className: 'web-links-list' });
        linksWrap.appendChild(makeEl('span', {}, 'Retrieved sources:'));
        const seen = new Set();
        for (const item of webUrls) {
          if (seen.has(item.url)) continue;
          seen.add(item.url);
          const a = document.createElement('a');
          a.className = 'web-source-link';
          a.href = item.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = item.url;
          a.textContent =
            item.title && item.title !== item.url
              ? item.title.slice(0, 56) + (item.title.length > 56 ? '…' : '')
              : formatCompactUrlLabel(item.url, 56);
          linksWrap.appendChild(a);
        }
        content.appendChild(linksWrap);
      }
    }
    act.appendChild(content);
    if (isEverydayDesign && !isCookingWithoutAnswer) {
      appendEverydayPostMessageControls({
        asstEl,
        turn,
        rawSegments,
        buildThinkingBox,
        truthStripEl: useQuietEverydayFooter ? truthStripEl : null,
        activityContentEl: content,
        parts,
        execOutcomeForTurn,
      });
    } else {
      if (state.design !== 'baseline' && turn.seq != null) {
        const inspRow = makeEl('div', { className: 'activity-inspect-row' });
        const focusBtn = makeEl('button', { type: 'button', className: 'turn-inspect-link' }, `Inspect #${turn.seq}`);
        focusBtn.addEventListener('click', () => {
          focusInspectorOnTurn(turn.id);
        });
        inspRow.appendChild(focusBtn);
        content.prepend(inspRow);
      }
      asstEl.appendChild(act);
    }
  } else if (isEverydayDesign && !isCookingWithoutAnswer) {
    appendEverydayPostMessageControls({
      asstEl,
      turn,
      rawSegments,
      buildThinkingBox,
      truthStripEl: useQuietEverydayFooter ? truthStripEl : null,
      activityContentEl: null,
      parts: [],
      execOutcomeForTurn,
    });
  }
  if (!isEverydayDesign && turn.status !== 'streaming') {
    const asstClock = buildAssistantSmartClock(turn);
    if (asstClock) {
      const footer = makeEl('div', { className: 'msg-assistant-footer' });
      footer.appendChild(asstClock);
      asstEl.appendChild(footer);
    }
  }
  group.appendChild(asstEl);
  return group;
}
function appendEverydayPostMessageControls({
  asstEl,
  turn,
  rawSegments,
  buildThinkingBox,
  truthStripEl,
  activityContentEl,
  parts,
  execOutcomeForTurn,
}) {
  const totalThinkingChars = (rawSegments || []).reduce((acc, s) => acc + (s.text?.length || 0), 0);
  const hasThinking = totalThinkingChars > 0;
  const hasReceiptOrActivity = Boolean(truthStripEl || activityContentEl);
  const thinkingKey = `${turn.id}:thinking`;
  const receiptKey = `${turn.id}:receipt`;
  const isInterruptedTurn = turn.status === 'cancelled' || turn.status === 'partial' || turn.status === 'waiting_approval';
  const showThinkingDrawer =
    hasThinking &&
    (state.disclosure === 'forensic' || isInterruptedTurn || state.everydayOpenDrawers.has(thinkingKey));
  const showReceiptDrawer =
    hasReceiptOrActivity &&
    (state.disclosure === 'forensic' || state.everydayOpenDrawers.has(receiptKey));
  if (turn.status === 'streaming' && hasThinking) {
    const segs = rawSegments.filter((s) => s.text);
    if (state.disclosure !== 'forensic' && segs.length > 1) {
      const joined = segs.map((s, i) => `── Step ${i + 1} ──\n${s.text}`).join('\n\n');
      asstEl.appendChild(buildThinkingBox(`Reasoning (${segs.length} steps) (cooked)`, joined, segs[0].segment_index));
    } else {
      for (const seg of segs) asstEl.appendChild(buildThinkingBox(`${seg.label || 'Initial reasoning'} (cooked)`, seg.text, seg.segment_index));
    }
    return;
  }
  const actionRow = makeEl('div', { className: 'everyday-action-row', role: 'toolbar', 'aria-label': 'Message actions' });
  const copyBtn = makeEl('button', {
    type: 'button',
    className: 'everyday-act-btn',
    title: 'Copy response Markdown',
    'aria-label': 'Copy response',
  });
  copyBtn.appendChild(createIcon('copy', 14));
  copyBtn.addEventListener('click', async () => {
    try {
      await writeClipboardText(turn.assistant_text || '');
      copyBtn.textContent = '';
      copyBtn.appendChild(createIcon('check', 14));
      copyBtn.classList.add('is-selected');
      setTimeout(() => {
        copyBtn.textContent = '';
        copyBtn.appendChild(createIcon('copy', 14));
        copyBtn.classList.remove('is-selected');
      }, 1400);
    } catch {
    }
  });
  actionRow.appendChild(copyBtn);
  const fb = state.turnFeedback[turn.id] !== undefined ? state.turnFeedback[turn.id] : (turn.feedback || null);
  const fbReason = state.turnFeedbackReason[turn.id] !== undefined ? state.turnFeedbackReason[turn.id] : (turn.feedback_reason || null);
  const persistTurnFeedback = async (nextFb, nextReason = null) => {
    const cid = turn.chat_id || state.activeChatId;
    state.turnFeedback[turn.id] = nextFb;
    state.turnFeedbackReason[turn.id] = nextFb === 'down' ? nextReason : null;
    turn.feedback = nextFb;
    turn.feedback_reason = nextFb === 'down' ? nextReason : null;
    if (nextFb !== 'down' || !nextReason || nextReason === 'inaccurate') delete state.turnFeedbackSavedBadge[turn.id];
    renderTranscript({ preserveScroll: true });
    if (!cid || !turn.id) return;
    try {
      const res = await api(`/api/chats/${encodeURIComponent(cid)}/turns/${encodeURIComponent(turn.id)}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ feedback: nextFb, reason: nextFb === 'down' ? nextReason : null }),
      });
      if (res?.style_pref_saved) {
        state.turnFeedbackSavedBadge[turn.id] = true;
        renderTranscript({ preserveScroll: true });
      }
    } catch {}
  };
  const upBtn = makeEl('button', {
    type: 'button',
    className: `everyday-act-btn turn-fb-up-btn${fb === 'up' ? ' is-selected' : ''}`,
    title: 'Good response',
    'aria-label': 'Good response',
    'aria-pressed': String(fb === 'up'),
  });
  upBtn.appendChild(createIcon('thumbUp', 14));
  upBtn.addEventListener('click', () => {
    persistTurnFeedback(fb === 'up' ? null : 'up', null);
  });
  const downBtn = makeEl('button', {
    type: 'button',
    className: `everyday-act-btn turn-fb-down-btn${fb === 'down' ? ' is-selected' : ''}`,
    title: 'Needs improvement',
    'aria-label': 'Needs improvement',
    'aria-pressed': String(fb === 'down'),
  });
  downBtn.appendChild(createIcon('thumbDown', 14));
  downBtn.addEventListener('click', () => {
    const next = fb === 'down' ? null : 'down';
    persistTurnFeedback(next, next === 'down' ? fbReason : null);
  });
  actionRow.append(upBtn, downBtn);
  const moreAnchor = makeEl('div', { className: 'everyday-more-anchor' });
  const isMenuOpen = state.everydayOpenMenuTurnId === turn.id;
  const moreBtn = makeEl('button', {
    type: 'button',
    className: `everyday-act-btn${isMenuOpen ? ' is-open' : ''}`,
    title: 'More actions, reasoning & runtime details',
    'aria-label': 'More actions and reasoning',
    'aria-expanded': String(isMenuOpen),
  });
  moreBtn.appendChild(createIcon('moreHorizontal', 15));
  moreBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (state.everydayOpenMenuTurnId === turn.id) {
      state.everydayOpenMenuTurnId = null;
      state.everydayMenuDropup = false;
    } else {
      const btnRect = moreBtn.getBoundingClientRect();
      const scRect = els.messagesScroll
        ? els.messagesScroll.getBoundingClientRect()
        : { top: 0, bottom: window.innerHeight };
      const spaceBelow = scRect.bottom - btnRect.bottom;
      const spaceAbove = btnRect.top - scRect.top;
      state.everydayMenuDropup = spaceBelow < 245 && spaceAbove > spaceBelow;
      state.everydayOpenMenuTurnId = turn.id;
    }
    renderTranscript({ preserveScroll: true });
  });
  moreAnchor.appendChild(moreBtn);
  if (isMenuOpen) {
    const menu = makeEl('div', {
      className: `everyday-more-menu${state.everydayMenuDropup ? ' is-dropup' : ''}`,
      role: 'menu',
    });
    menu.addEventListener('click', (ev) => ev.stopPropagation());
    const meta = makeEl('div', { className: 'everyday-more-meta' });
    const nameStr = state.configuredIdentity?.assistant_name || 'VOOL';
    const timeStr = turn.completed_at
      ? new Date(turn.completed_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : 'Local turn';
    const durMs = turn.metrics?.active_work_ms ?? turn.metrics?.wall_ms;
    const durBit = durMs != null ? ` · ${(durMs / 1000).toFixed(1)}s` : '';
    const menuModelIdent = formatTurnModelIdentity(turn);
    meta.append(
      makeEl('strong', {}, `${nameStr} · ${menuModelIdent.menuModelText}`),
      document.createElement('br'),
      document.createTextNode(`${timeStr}${durBit}`),
    );
    const usageStatsMenu = computeTurnUsageStats(turn);
    if (usageStatsMenu) {
      const costPart = !usageStatsMenu.isCloud
        ? 'Local ($0.00)'
        : usageStatsMenu.isFree
          ? 'FREE'
          : usageStatsMenu.costUsd != null
            ? `${usageStatsMenu.costEstimated ? '~' : ''}${formatUsdMeter(usageStatsMenu.costUsd)}`
            : '';
      meta.append(
        document.createElement('br'),
        document.createTextNode(
          `${usageStatsMenu.isCloud ? 'Cloud' : 'Local'}: ${formatTokCompact(usageStatsMenu.inTok)} in (${usageStatsMenu.cachePct}% cached) · ${formatTokCompact(usageStatsMenu.outTok)} out${costPart ? ` · ${costPart}` : ''}`,
        ),
      );
    }
    menu.appendChild(meta);
    if (hasThinking) {
      const thinkItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
      thinkItem.append(
        createIcon('brain', 14),
        makeEl('span', {}, state.everydayOpenDrawers.has(thinkingKey) ? 'Hide reasoning' : 'Initial reasoning'),
        makeEl('span', { className: 'everyday-more-item-sub' }, `${totalThinkingChars}c`),
      );
      thinkItem.addEventListener('click', () => {
        if (state.everydayOpenDrawers.has(thinkingKey)) state.everydayOpenDrawers.delete(thinkingKey);
        else state.everydayOpenDrawers.add(thinkingKey);
        state.everydayOpenMenuTurnId = null;
        renderTranscript({ preserveScroll: true });
      });
      menu.appendChild(thinkItem);
    }
    if (hasReceiptOrActivity) {
      const recItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
      recItem.append(
        createIcon('shield', 14),
        makeEl('span', {}, state.everydayOpenDrawers.has(receiptKey) ? 'Hide runtime receipt' : 'Execution & receipt'),
        makeEl('span', { className: 'everyday-more-item-sub' }, parts.slice(0, 2).join(' · ') || 'verified'),
      );
      recItem.addEventListener('click', () => {
        if (state.everydayOpenDrawers.has(receiptKey)) state.everydayOpenDrawers.delete(receiptKey);
        else state.everydayOpenDrawers.add(receiptKey);
        state.everydayOpenMenuTurnId = null;
        renderTranscript({ preserveScroll: true });
      });
      menu.appendChild(recItem);
    }
    if (turn.seq != null) {
      const inspItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
      inspItem.append(
        createIcon('terminal', 14),
        makeEl('span', {}, `Inspect Turn #${turn.seq}`),
      );
      inspItem.addEventListener('click', () => {
        state.everydayOpenMenuTurnId = null;
        focusInspectorOnTurn(turn.id);
        renderTranscript({ preserveScroll: true });
      });
      menu.appendChild(inspItem);
    }
    menu.appendChild(makeEl('div', { className: 'everyday-more-sep' }));
    const retryItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
    retryItem.append(createIcon('rotate', 14), makeEl('span', {}, 'Retry'));
    retryItem.addEventListener('click', () => {
      state.everydayOpenMenuTurnId = null;
      if (!state.submitInFlight && !isChatRunning(state.activeChatId) && turn.user_text) {
        els.composerInput.value = turn.user_text;
        autoResizeComposer();
        updateComposerState();
        els.composerInput.focus();
      }
      renderTranscript({ preserveScroll: true });
    });
    menu.appendChild(retryItem);
    const branchItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
    branchItem.append(createIcon('branch', 14), makeEl('span', {}, 'Branch in new chat'));
    branchItem.addEventListener('click', () => {
      state.everydayOpenMenuTurnId = null;
      setBanner(`Ready to branch conversation from Turn #${turn.seq || 1} (zero inference).`);
      renderTranscript({ preserveScroll: true });
    });
    menu.appendChild(branchItem);
    const bugItem = makeEl('button', { type: 'button', className: 'everyday-more-item', role: 'menuitem' });
    bugItem.append(
      createIcon('bug', 14),
      makeEl('span', {}, 'Report bug…'),
      makeEl('span', { className: 'everyday-more-item-sub' }, 'Private'),
    );
    bugItem.addEventListener('click', () => {
      state.everydayOpenMenuTurnId = null;
      renderTranscript({ preserveScroll: true });
      openHelpSupportDialog({ tab: 'bug', turnId: turn.id, scope: 'selected_turn' });
    });
    menu.appendChild(bugItem);
    moreAnchor.appendChild(menu);
  }
  actionRow.appendChild(moreAnchor);
  if (truthStripEl) {
    const toolCount = turn.metrics?.tool_calls ?? (state.toolCallsByTurn?.[turn.id]?.length || 0);
    const pillMeta =
      execOutcomeForTurn === 'read_only_verified'
        ? { label: `Read-only · ${toolCount || 1} tool${toolCount === 1 ? '' : 's'}`, tone: '' }
        : execOutcomeForTurn === 'verified_actions'
          ? { label: `Verified · ${toolCount || 1} action${toolCount === 1 ? '' : 's'}`, tone: '' }
          : execOutcomeForTurn === 'recovered_after_failures'
            ? { label: `Recovered · ${toolCount || 1} tool${toolCount === 1 ? '' : 's'}`, tone: ' is-warn' }
            : execOutcomeForTurn === 'action_denied'
              ? { label: 'Denied · 0 modified', tone: ' is-warn' }
              : execOutcomeForTurn === 'action_cancelled'
                ? { label: 'Cancelled · see receipt', tone: ' is-warn' }
                : execOutcomeForTurn === 'partial_with_failures'
                  ? { label: 'Partial · tool failure', tone: ' is-warn' }
                  : { label: 'Tool error · 0 modified', tone: ' is-error' };
    const trustBtn = makeEl('button', {
      type: 'button',
      className: `everyday-trust-pill${pillMeta.tone}${showReceiptDrawer ? ' is-open' : ''}`,
      title: 'Click to view Trusted Runtime Record & tool telemetry',
    });
    trustBtn.append(
      makeEl('span', { className: 'everyday-receipt-dot', 'aria-hidden': 'true' }),
      makeEl('span', {}, pillMeta.label),
    );
    trustBtn.addEventListener('click', () => {
      if (state.everydayOpenDrawers.has(receiptKey)) state.everydayOpenDrawers.delete(receiptKey);
      else state.everydayOpenDrawers.add(receiptKey);
      renderTranscript({ preserveScroll: true });
    });
    actionRow.appendChild(trustBtn);
  }
  const turnUsage = computeTurnUsageStats(turn);
  if (turnUsage) {
    const meter = makeEl('span', { className: 'cloud-turn-meter mono' });
    meter.dataset.cloudTurnMeter = turn.id;
    meter.dataset.turnProvider = turnUsage.provider;
    if (isMixedModelChatTurns()) {
      meter.appendChild(makeEl('span', { className: 'turn-meter-model' }, `${turnUsage.shortModel} · `));
    }
    meter.appendChild(makeEl('span', {}, `${formatTokCompact(turnUsage.inTok)} in`));
    if (turnUsage.hasCacheMetric) {
      meter.appendChild(makeEl('span', { className: 'is-cached' }, `(${turnUsage.cachePct}% cached)`));
    }
    meter.appendChild(makeEl('span', {}, `· ${formatTokCompact(turnUsage.outTok)} out`));
    if (!turnUsage.isCloud) {
      meter.appendChild(makeEl('span', { className: 'is-cached' }, '· Local ($0.00)'));
    } else if (turnUsage.isFree) {
      meter.appendChild(makeEl('span', { className: 'is-cached' }, '· FREE'));
    } else if (turnUsage.costUsd != null) {
      meter.appendChild(
        makeEl('span', { className: 'is-cost' }, `· ${turnUsage.costEstimated ? '~' : ''}${formatUsdMeter(turnUsage.costUsd)}`),
      );
    }
    meter.title =
      `${turnUsage.isCloud ? 'Cloud' : 'Local'} turn usage (${turnUsage.modelId || turnUsage.provider}):\n` +
      `Input: ${turnUsage.inTok.toLocaleString()} tok (${turnUsage.cachedTok.toLocaleString()} cached / ${turnUsage.uncachedTok.toLocaleString()} uncached, ${turnUsage.cachePct}% hit)\n` +
      `Output: ${turnUsage.outTok.toLocaleString()} tok` +
      (!turnUsage.isCloud
        ? '\nCost: $0.000000 (local runtime)'
        : turnUsage.costUsd != null
          ? `\nCost: $${turnUsage.costUsd.toFixed(6)}${turnUsage.costEstimated ? ' (estimated)' : ' (provider billed)'}`
          : '');
    actionRow.appendChild(meter);
  }
  const asstClock = buildAssistantSmartClock(turn);
  if (asstClock) actionRow.appendChild(asstClock);
  asstEl.appendChild(actionRow);
  if (fb === 'down') {
    const chipRow = makeEl('div', { className: 'turn-feedback-chips', role: 'group', 'aria-label': 'Feedback reason' });
    for (const [rKey, rLabel] of [['too_long', 'Too long'], ['too_brief', 'Too brief'], ['wrong_format', 'Wrong format'], ['inaccurate', 'Inaccurate']]) {
      const selected = fbReason === rKey;
      const chip = makeEl('button', {
        type: 'button',
        className: `turn-feedback-chip${selected ? ' is-selected' : ''}`,
        'aria-pressed': String(selected),
      }, rLabel);
      chip.dataset.reason = rKey;
      chip.addEventListener('click', () => persistTurnFeedback('down', selected ? null : rKey));
      chipRow.appendChild(chip);
    }
    if (state.turnFeedbackSavedBadge[turn.id] || (fbReason && fbReason !== 'inaccurate')) {
      chipRow.appendChild(makeEl('span', { className: 'turn-feedback-saved', role: 'status', 'aria-live': 'polite' }, 'Saved to style prefs'));
    }
    asstEl.appendChild(chipRow);
  }
  if (showThinkingDrawer || showReceiptDrawer) {
    const drawers = makeEl('div', { className: 'everyday-post-drawers' });
    if (showThinkingDrawer) {
      const segs = rawSegments.filter((s) => s.text);
      const boxes = state.disclosure !== 'forensic' && segs.length > 1
        ? [buildThinkingBox(`Reasoning (${segs.length} steps)`, segs.map((s, i) => `── Step ${i + 1} ──\n${s.text}`).join('\n\n'), segs[0].segment_index)]
        : segs.map((seg) => buildThinkingBox(seg.label || 'Initial reasoning', seg.text, seg.segment_index));
      for (const box of boxes) {
        if (state.everydayOpenDrawers.has(thinkingKey) || state.disclosure === 'forensic') box.open = true;
        drawers.appendChild(box);
      }
    }
    if (showReceiptDrawer) {
      const panel = makeEl('div', { className: 'everyday-drawer-panel' });
      const head = makeEl('div', { className: 'everyday-drawer-head' });
      head.append(makeEl('span', {}, `EXECUTION & RUNTIME TELEMETRY · ${parts.join(' · ')}`));
      panel.appendChild(head);
      if (truthStripEl) panel.appendChild(truthStripEl);
      if (activityContentEl) panel.appendChild(activityContentEl);
      drawers.appendChild(panel);
    }
    asstEl.appendChild(drawers);
  }
}
function focusInspectorOnTurn(turnId) {
  state.inspectedTurnId = turnId;
  const isCompact =
    state.design === 'technical'
      ? window.innerWidth <= 959
      : window.innerWidth <= 1120;
  if (isCompact) state.mobileInspectorOpen = true;
  else state.inspectorOpen = true;
  applyShellLayout();
  renderInspector();
}
function renderInspector() {
  const body = els.inspectorBody;
  body.textContent = '';
  const pending = (state.pendingPlans || []).filter((p) => p.status === 'pending');
  const selectedTurn =
    (state.design !== 'baseline' && state.inspectedTurnId
      ? state.turns.find((t) => t.id === state.inspectedTurnId)
      : null) ||
    state.turns[state.turns.length - 1] ||
    null;
  const latestTurn = selectedTurn;
  const latestTools = latestTurn ? state.toolCallsByTurn?.[latestTurn.id] || [] : [];
  const latestOutcome = latestTurn?.disposition?.execution_summary?.outcome || null;
  if (state.design !== 'baseline' && state.turns.length > 1) {
    const picker = makeEl('div', { className: 'insp-turn-picker', role: 'group', 'aria-label': 'Inspect turn' });
    picker.appendChild(makeEl('span', { className: 'insp-turn-picker-label' }, 'Inspect Turn'));
    for (const t of state.turns) {
      const seqNum = t.seq ?? state.turns.indexOf(t) + 1;
      const isAct = latestTurn && t.id === latestTurn.id;
      const btn = makeEl(
        'button',
        {
          type: 'button',
          className: `insp-turn-pill${isAct ? ' is-active' : ''}`,
          'aria-pressed': String(Boolean(isAct)),
        },
        `#${seqNum}`,
      );
      btn.addEventListener('click', () => {
        state.inspectedTurnId = t.id;
        renderInspector();
      });
      picker.appendChild(btn);
    }
    body.appendChild(picker);
  }
  els.inspectorStatusPill.className = 'status-pill';
  if (pending.length > 0) {
    els.inspectorStatusPill.classList.add('is-warn');
    els.inspectorStatusPill.textContent = `pending (${pending.length})`;
  } else if (isChatRunning(state.activeChatId)) {
    els.inspectorStatusPill.classList.add('is-warn');
    els.inspectorStatusPill.textContent = 'streaming';
  } else if (isChatQueuedForSlot(state.activeChatId)) {
    els.inspectorStatusPill.classList.add('is-warn');
    els.inspectorStatusPill.textContent = 'queued';
  } else if (latestOutcome === 'partial_with_failures' || latestOutcome === 'tool_errors_no_mutation') {
    els.inspectorStatusPill.classList.add('is-danger');
    els.inspectorStatusPill.textContent = 'error';
  } else if (latestOutcome === 'verified_actions' || latestOutcome === 'read_only_verified') {
    els.inspectorStatusPill.classList.add('is-ok');
    els.inspectorStatusPill.textContent = 'verified';
  } else {
    els.inspectorStatusPill.textContent = latestTurn ? latestTurn.status : 'idle';
  }
  if (pending.length > 0) {
    for (const plan of pending) {
      const card = document.createElement('div');
      card.className = 'fb-insp-card is-pending';
      card.appendChild(makeEl('div', { className: 'fb-insp-title' }, `PENDING APPROVAL · ${plan.id.slice(0, 12)}`));
      card.appendChild(buildApprovalCard(plan, { compact: true, showMeta: true }));
      body.appendChild(card);
    }
  }
  const latestSeq = latestTurn?.seq ?? (state.turns.length || null);
  const turnLabel = latestSeq ? ` · Turn #${latestSeq}` : '';
  const latestShellCalls = latestTools.filter((tc) => tc.tool_name === 'shell_run');
  const latestShell = latestShellCalls[latestShellCalls.length - 1] || null;
  let earlierShell = null;
  let earlierShellSeq = null;
  if (!latestShell) {
    for (let i = state.turns.length - 2; i >= 0; i--) {
      const t = state.turns[i];
      const sc = (state.toolCallsByTurn?.[t.id] || []).filter((tc) => tc.tool_name === 'shell_run');
      if (sc.length > 0) {
        earlierShell = sc[sc.length - 1];
        earlierShellSeq = t.seq ?? i + 1;
        break;
      }
    }
  }
  const liveShellIds = Object.keys(state.liveShellOutputs);
  const activeLiveOut = liveShellIds.length ? state.liveShellOutputs[liveShellIds[liveShellIds.length - 1]] : null;
  const termCard = document.createElement('div');
  termCard.className = 'fb-insp-card';
  termCard.dataset.inspectorTurnSeq = latestSeq ? String(latestSeq) : '';
  const termHead = makeEl('div', { className: 'fb-insp-title' });
  const termTitleText =
    activeLiveOut || latestShell
      ? `TERMINAL STDOUT / STDERR${turnLabel}`
      : earlierShell
        ? `TERMINAL · Turn #${latestSeq} (none; last: Turn #${earlierShellSeq})`
        : `TERMINAL STDOUT / STDERR${turnLabel}`;
  termHead.appendChild(makeEl('span', {}, termTitleText));
  if (latestShell?.observation?.exit_code != null) {
    termHead.appendChild(
      makeEl(
        'span',
        { className: `status-pill ${latestShell.observation.exit_code === 0 ? 'is-ok' : 'is-danger'}` },
        `exit ${latestShell.observation.exit_code}`,
      ),
    );
  }
  termCard.appendChild(termHead);
  let termText = latestSeq
    ? `# No governed terminal command executed in Turn #${latestSeq}.`
    : '# No governed terminal command executed in this chat yet.';
  if (activeLiveOut) {
    termText = activeLiveOut;
  } else if (latestShell?.observation) {
    const bits = [];
    if (latestShell.observation.command) bits.push(`$ ${latestShell.observation.command}`);
    if (latestShell.observation.stdout) bits.push(latestShell.observation.stdout.slice(0, 2400));
    if (latestShell.observation.stderr) bits.push(`[stderr]\n${latestShell.observation.stderr.slice(0, 1000)}`);
    if (!latestShell.observation.stdout && !latestShell.observation.stderr) bits.push('(no output)');
    termText = bits.join('\n');
  } else if (earlierShell?.observation) {
    const cmdLine = earlierShell.observation.command ? `$ ${earlierShell.observation.command}` : '(command)';
    termText = `# No terminal command in Turn #${latestSeq}.\n# Earlier Turn #${earlierShellSeq} ran: ${cmdLine} (exit ${earlierShell.observation.exit_code ?? '?'})`;
  }
  termCard.appendChild(makeEl('pre', { className: 'diag-pre mono', id: 'inspector-terminal-pre' }, termText));
  body.appendChild(termCard);
  const toolCard = document.createElement('div');
  toolCard.className = 'fb-insp-card';
  toolCard.appendChild(makeEl('div', { className: 'fb-insp-title' }, `TOOL EXECUTION FEED${turnLabel} (${latestTools.length})`));
  if (!latestTools.length) {
    toolCard.appendChild(makeEl('div', { className: 'field-help' }, latestSeq ? `No tool calls in Turn #${latestSeq}.` : 'No tool calls in latest turn.'));
  } else {
    const feed = makeEl('div', { className: 'fb-tool-feed' });
    for (const tc of latestTools) {
      const row = makeEl('div', { className: `fb-tool-row${tc.status !== 'ok' ? ' is-err' : ''}` });
      const top = makeEl('div', { className: 'fb-tool-row-top' });
      top.append(
        makeEl('span', {}, `#${tc.call_index} ${tc.tool_name}`),
        makeEl('span', {}, `${tc.status} · ${tc.duration_ms ?? '?'}ms`),
      );
      row.appendChild(top);
      if (Array.isArray(tc.target_paths) && tc.target_paths.length) {
        row.appendChild(makeEl('div', { className: 'field-help mono wrap-anywhere' }, tc.target_paths.join(' → ')));
      }
      if (tc.error_code) {
        row.appendChild(makeEl('div', { className: 'command-warnings mono' }, `error: ${tc.error_code}`));
      }
      if (state.disclosure === 'forensic' && tc.effect_id) {
        row.appendChild(makeEl('div', { className: 'field-help mono' }, `effect: ${tc.effect_id}`));
      }
      feed.appendChild(row);
    }
    toolCard.appendChild(feed);
  }
  body.appendChild(toolCard);
  if (latestTurn?.metrics) {
    const m = latestTurn.metrics;
    const telCard = document.createElement('div');
    telCard.className = 'fb-insp-card';
    telCard.appendChild(makeEl('div', { className: 'fb-insp-title' }, `TURN TELEMETRY${turnLabel}`));
    const dl = makeEl('dl', { className: 'fb-kv mono' });
    const addKv = (k, v) => dl.append(makeEl('dt', {}, k), makeEl('dd', {}, v));
    const inspIdent = formatTurnModelIdentity(latestTurn);
    addKv('Model', inspIdent.inspectorModelText);
    addKv('Digest', inspIdent.digestShort || 'unavailable');
    addKv('Calls', `${m.provider_calls ?? 0} LLM · ${m.tool_calls ?? latestTools.length} tools`);
    addKv(
      'Active / E2E',
      `${m.active_work_ms != null ? `${(m.active_work_ms / 1000).toFixed(2)}s` : 'n/a'} / ${m.end_to_end_wall_ms != null ? `${(m.end_to_end_wall_ms / 1000).toFixed(2)}s` : 'n/a'}`,
    );
    addKv(
      'Prefill / Eval',
      `${m.provider_prompt_eval_ms != null ? `${m.provider_prompt_eval_ms}ms` : 'n/a'} / ${m.provider_eval_ms != null ? `${m.provider_eval_ms}ms` : 'n/a'}`,
    );
    addKv('TTFT', (m.first_segment_ttft_ms ?? m.ttft_ms) != null ? `${m.first_segment_ttft_ms ?? m.ttft_ms}ms` : 'n/a');
    addKv(
      'Tools / Ovhl',
      `${m.tool_execution_ms != null ? `${m.tool_execution_ms}ms` : '0ms'} / ${m.orchestration_overhead_ms != null ? `${m.orchestration_overhead_ms}ms` : 'n/a'}`,
    );
    addKv('Tokens', `${m.prompt_eval_count ?? '?'} in → ${m.eval_count ?? '?'} out`);
    const inspCacheCov = m.cache_usage_coverage;
    addKv(
      'Cache',
      m.prompt_eval_cached_count != null
        ? `${m.prompt_eval_cached_count} cached / ${m.prompt_eval_uncached_count ?? '?'} derived uncached${m.cache_write_tokens != null ? ` (+${m.cache_write_tokens}w)` : ''}`
        : inspCacheCov?.status === 'partial'
          ? `partial (${inspCacheCov.reported_calls}/${inspCacheCov.total_calls} calls): ${inspCacheCov.partial_cached_tokens} cached / ${inspCacheCov.partial_uncached_tokens ?? '?'} uncached`
          : 'unavailable',
    );
    if (m.estimated_reusable_prefix_tokens != null) {
      addKv('Est prefix', `~${m.estimated_reusable_prefix_tokens} tok`);
    }
    const inspCostCov = m.provider_cost_coverage;
    if (m.provider_cost_usd != null) {
      addKv('Provider cost', `$${m.provider_cost_usd}`);
    } else if (inspCostCov?.status === 'partial') {
      addKv('Provider cost', `partial (${inspCostCov.reported_calls}/${inspCostCov.total_calls} calls): $${inspCostCov.partial_cost_usd}`);
    }
    if (Array.isArray(m.usage_anomalies) && m.usage_anomalies.length > 0) {
      addKv('Usage warning', m.usage_anomalies.map((a) => `call#${a.call_index ?? '?'}:${a.reason}`).join(', '));
    }
    if (latestTurn.budget?.effective_context) {
      const b = latestTurn.budget;
      const ctxVal =
        b.native_context_length && b.native_context_length !== b.effective_context
          ? `${b.effective_context} eff / ${b.native_context_length} native`
          : `${b.effective_context} (${b.ctx_source || 'ctx'})`;
      addKv('Context', ctxVal);
    }
    if (state.disclosure === 'forensic' && state.cloudPricingReference?.models?.length && m.prompt_eval_count != null) {
      const pTok = Number(m.prompt_eval_count) || 0;
      const oTok = Number(m.eval_count) || 0;
      const sonnet = state.cloudPricingReference.models.find((x) => x.id.includes('claude')) || state.cloudPricingReference.models[0];
      const noCacheUsd = (pTok / 1e6) * sonnet.input_per_1m_usd + (oTok / 1e6) * sonnet.output_per_1m_usd;
      addKv('Sim Cloud', `$${noCacheUsd.toFixed(4)} (${sonnet.id.split('/')[1]}, $0 local)`);
    }
    telCard.appendChild(dl);
    body.appendChild(telCard);
  }
  const ledger = latestTurn?.disposition?.evidence_ledger;
  if (ledger && typeof ledger === 'object') {
    const ledCard = document.createElement('div');
    ledCard.className = 'fb-insp-card';
    ledCard.dataset.evidenceLedger = 'true';
    const vCnt = ledger.verified_count ?? 0;
    const cCnt = ledger.contradicted_count ?? 0;
    const uCnt = ledger.unverified_count ?? 0;
    const head = makeEl('div', { className: 'fb-insp-title' });
    head.appendChild(makeEl('span', {}, `EVIDENCE LEDGER${turnLabel} (0 LLM)`));
    const badgeCls = cCnt > 0 ? 'is-danger' : uCnt > 0 ? 'is-warn' : 'is-ok';
    head.appendChild(makeEl('span', { className: `status-pill ${badgeCls}` }, `${vCnt}✓ ${cCnt}✗ ${uCnt}?`));
    ledCard.appendChild(head);
    ledCard.appendChild(
      makeEl(
        'div',
        { className: 'field-help mono' },
        `Verified=${vCnt} · Contradicted=${cCnt} · Unverified=${uCnt} · ${ledger.compute_ms ?? 0}ms`,
      ),
    );
    const claims = Array.isArray(ledger.claims) ? ledger.claims.slice(0, 8) : [];
    if (claims.length > 0) {
      const feed = makeEl('div', { className: 'fb-tool-feed' });
      for (const c of claims) {
        const row = makeEl('div', { className: `fb-tool-row${c.status === 'contradicted_by_receipt' ? ' is-err' : ''}` });
        row.append(
          makeEl('div', { className: 'fb-tool-row-top' }, `${c.kind} · ${c.status}`),
          makeEl('div', { className: 'field-help mono wrap-anywhere' }, c.value || c.detail || ''),
        );
        feed.appendChild(row);
      }
      ledCard.appendChild(feed);
    }
    body.appendChild(ledCard);
  }
}
function isNearBottom(threshold = 64) {
  const el = els.messagesScroll;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}
function updateJumpLatestVisibility() {
  if (!els.jumpLatestBtn) return;
  const shouldShow = state.userDetachedScroll && state.turns.length > 0 && !isNearBottom(64);
  els.jumpLatestBtn.classList.toggle('hidden', !shouldShow);
  if (shouldShow) {
    els.jumpLatestBtn.textContent = isChatRunning(state.activeChatId) ? '↓ New output' : '↓ Jump to latest';
  }
}
function saveCurrentScroll(chatId = state.activeChatId) {
  if (!chatId || !els.messagesScroll) return;
  const detached = state.userDetachedScroll && !isNearBottom(64);
  if (detached) {
    state.scrollByChat[chatId] = { top: Math.max(0, Math.round(els.messagesScroll.scrollTop)), detached: true };
  } else {
    delete state.scrollByChat[chatId];
  }
  saveScrollByChatToStorage();
}
async function ensureHardwareAdviceLoaded() {
  if (state.hardwareAdvice || state.hardwareAdviceLoading) return;
  state.hardwareAdviceLoading = true;
  try {
    state.hardwareAdvice = await api('/api/setup/hardware-advice');
    const curModel = state.activeChat?.selected_model || els.modelSelect?.value || '';
    if (isZeroModelSetupState() || isLegacyQwen25CoderModel(curModel)) {
      renderTranscript({ preserveScroll: true });
    }
  } catch {
  } finally {
    state.hardwareAdviceLoading = false;
  }
}
async function runInteractiveLocalScan({ includeDownloads = false, silentFocus = false } = {}) {
  if (state.setupScanInFlight) return null;
  state.setupScanInFlight = true;
  if (!silentFocus) renderTranscript({ preserveScroll: true });
  let scan = null;
  try {
    scan = await api('/api/setup/scan-local', {
      method: 'POST',
      body: JSON.stringify({ include_downloads: Boolean(includeDownloads), auto_connect: true, chat_id: state.activeChatId || null }),
    });
    state.setupScanResult = scan;
    if (scan?.advice) state.hardwareAdvice = scan.advice;
    if (!state.setupPullInFlight && (scan?.ready || scan?.can_pull_ollama)) {
      state.setupPullStatus = ''; state.setupPullPercent = null; state.setupPullBytesText = '';
    }
    const curProv = activeProvider();
    if (scan?.ready && scan.ready_provider && scan.ready_model) {
      await refreshModels(true, scan.ready_provider);
      const hc = state.activeChat?.id === state.activeChatId ? state.activeChat : null;
      const allowBind = Boolean(hc) && (!silentFocus ? scan.ready_provider === curProv || curProv === 'ollama' : !hc.selected_model && (hc.provider || 'ollama') === scan.ready_provider);
      if (allowBind && state.activeChatId) {
        await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, { method: 'PATCH', body: JSON.stringify({ provider: scan.ready_provider, selected_model: scan.ready_model }) }).catch(() => {});
        await syncActiveChat({ preserveScroll: true });
        setBanner(`✓ Found & connected to ${scan.ready_model} — ready to chat!`);
      } else if (!silentFocus && curProv === 'local_openai') {
        setBanner(`No server responded at ${state.localOpenAiUrl || '127.0.0.1:1234/v1'} — start your server or click "Switch to Local Ollama (${scan.ready_model} ready)" below.`);
      }
    } else if (scan?.can_pull_ollama) {
      await refreshModels(true, 'ollama').catch(() => {});
      if (!silentFocus) setBanner('✓ Local GPU engine is online — click a 1-click model download button below!');
    }
    return scan;
  } catch (err) {
    if (!silentFocus) setBanner(`Local scan failed: ${err?.message || 'Unable to scan local servers.'}`);
    return null;
  } finally {
    state.setupScanInFlight = false;
    if (!silentFocus || isZeroModelSetupState()) renderTranscript({ preserveScroll: true });
  }
}
function updateSetupPullProgressInDom() {
  const statusEl = document.getElementById('setup-pull-status-text');
  const progEl = document.getElementById('setup-pull-progress-bar');
  if (!statusEl && !progEl) return false;
  const pctBit = typeof state.setupPullPercent === 'number' ? ` · ${state.setupPullPercent}%` : '';
  const bytesBit = state.setupPullBytesText ? ` (${state.setupPullBytesText})` : '';
  const qBit =
    state.setupPullQueue.length > 0
      ? ` · Queued next: ${state.setupPullQueue.map((q) => q.tag).join(', ')}`
      : '';
  if (statusEl) {
    statusEl.textContent = `${state.setupPullStatus}${bytesBit}${pctBit}${qBit}`;
  }
  if (progEl) {
    if (typeof state.setupPullPercent === 'number') {
      progEl.value = state.setupPullPercent;
    } else {
      progEl.removeAttribute('value');
    }
  }
  return true;
}
function cancelInAppOllamaPull({ clearQueue = false } = {}) {
  if (clearQueue) {
    state.setupPullQueue = [];
  }
  if (state.setupPullAbort) {
    try {
      state.setupPullAbort.abort();
    } catch {
    }
  } else if (clearQueue) {
    renderTranscript({ preserveScroll: true });
  }
}
function enqueueOrStartOllamaPull(modelTag, approxSizeGb = 0) {
  if (!modelTag) return;
  if (!state.setupPullInFlight) {
    startInAppOllamaPull(modelTag, approxSizeGb);
    return;
  }
  if (state.setupPullModel === modelTag) return;
  const existingIdx = state.setupPullQueue.findIndex((q) => q.tag === modelTag);
  if (existingIdx !== -1) {
    state.setupPullQueue.splice(existingIdx, 1);
    setBanner(`Removed ${modelTag} from download queue.`);
    renderTranscript({ preserveScroll: true });
    return;
  }
  const freeDiskGib = state.hardwareAdvice?.hardware?.free_disk_gib;
  const queuedGb =
    (Number(state.setupPullApproxGb) || 0) +
    state.setupPullQueue.reduce((acc, q) => acc + (Number(q.approxSizeGb) || 0), 0) +
    (Number(approxSizeGb) || 0);
  if (typeof freeDiskGib === 'number' && queuedGb + 1.5 > freeDiskGib) {
    setBanner(
      `Queued ${modelTag} — heads up: ~${queuedGb.toFixed(1)} GB total queued vs ${Math.round(freeDiskGib)} GB free disk.`,
    );
  } else {
    setBanner(`Queued ${modelTag} (#${state.setupPullQueue.length + 1}) — will download automatically next.`);
  }
  state.setupPullQueue.push({ tag: modelTag, approxSizeGb: Number(approxSizeGb) || 0 });
  renderTranscript({ preserveScroll: true });
}
async function startInAppOllamaPull(modelTag, approxSizeGb = 0) {
  if (!modelTag) return;
  if (state.setupPullInFlight) {
    enqueueOrStartOllamaPull(modelTag, approxSizeGb);
    return;
  }
  const abortCtl = new AbortController();
  state.setupPullAbort = abortCtl;
  state.setupPullInFlight = true;
  state.setupPullModel = modelTag;
  state.setupPullApproxGb = Number(approxSizeGb) || 0;
  state.setupPullStatus = `Downloading ${modelTag}…`;
  state.setupPullBytesText = '';
  state.setupPullPercent = 0;
  renderTranscript({ preserveScroll: true });
  try {
    const res = await fetch('/api/ollama/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelTag,
        chat_id: state.activeChatId || null,
        auto_select: !state.activeChat?.selected_model,
        ...(state.setupSelectedModelsDir ? { models_dir: state.setupSelectedModelsDir } : {}),
      }),
      signal: abortCtl.signal,
    });
    if (!res.ok || !res.body) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let curEvent = 'message';
    let pullDoneModel = null;
    let pullFailedMsg = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) {
          curEvent = 'message';
          continue;
        }
        if (line.startsWith('event:')) {
          curEvent = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          try {
            const payload = JSON.parse(line.slice(5).trim());
            if (curEvent === 'progress') {
              state.setupPullStatus = `${modelTag} · ${payload.status || 'downloading'}`;
              if (typeof payload.completed === 'number' && typeof payload.total === 'number' && payload.total > 0) {
                const doneGb = (payload.completed / 1024 ** 3).toFixed(2);
                const totGb = (payload.total / 1024 ** 3).toFixed(2);
                state.setupPullBytesText = `${doneGb} / ${totGb} GB`;
              }
              if (typeof payload.percent === 'number') {
                state.setupPullPercent = payload.percent;
              }
              if (!updateSetupPullProgressInDom()) {
                renderTranscript({ preserveScroll: true });
              }
            } else if (curEvent === 'done' && payload.ok) {
              pullDoneModel = payload.model || modelTag;
              state.setupPullPercent = 100;
              state.setupPullStatus = `Installed ${pullDoneModel}!`;
            } else if (curEvent === 'error') {
              pullFailedMsg = payload.error || 'Ollama pull failed.';
            }
          } catch {
          }
        }
      }
    }
    if (pullFailedMsg) {
      throw new Error(pullFailedMsg);
    }
    await refreshModels(true, 'ollama');
    if (state.activeChatId && pullDoneModel) {
      const shouldBindChat =
        !state.activeChat?.selected_model &&
        (activeProvider() === 'ollama' || !state.openRouterConfigured);
      if (shouldBindChat) {
        await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ provider: 'ollama', selected_model: pullDoneModel }),
        }).catch(() => {});
        await syncActiveChat({ preserveScroll: true });
        setBanner(
          state.setupPullQueue.length > 0
            ? `Connected to ${pullDoneModel} — ready to chat! (${state.setupPullQueue.length} queued model continuing in background)`
            : `Connected to ${pullDoneModel} — ready to chat!`,
        );
      } else {
        setBanner(`Downloaded ${pullDoneModel} — now available in your Local Ollama model picker!`);
      }
    }
  } catch (err) {
    if (abortCtl.signal.aborted) {
      state.setupPullStatus = `Download of ${modelTag} cancelled.`;
      state.setupPullPercent = null;
      state.setupPullBytesText = '';
    } else {
      state.setupPullStatus = `Download failed: ${err?.message || 'Unable to pull model.'}`;
      state.setupPullPercent = null;
      state.setupPullBytesText = '';
      setBanner(state.setupPullStatus);
    }
  } finally {
    state.setupPullInFlight = false;
    state.setupPullAbort = null;
    state.setupPullApproxGb = 0;
    if (state.setupPullQueue.length > 0) {
      const nextItem = state.setupPullQueue.shift();
      renderTranscript({ preserveScroll: true });
      startInAppOllamaPull(nextItem.tag, nextItem.approxSizeGb);
    } else {
      renderTranscript({ preserveScroll: true });
    }
  }
}
function openKeyDiscoveryModal() {
  const dlg = document.getElementById('key-discovery-dialog');
  if (!dlg) return;
  renderKeyDiscoveryModalContent();
  if (!dlg.open) {
    dlg.showModal();
  }
}
function renderKeyDiscoveryModalContent() {
  const dlg = document.getElementById('key-discovery-dialog');
  const content = document.getElementById('key-discovery-dialog-content');
  if (!dlg || !content) return;
  content.textContent = '';
  const leadRow = makeEl('div', { className: 'setup-discovered-top' });
  leadRow.append(
    makeEl(
      'p',
      { className: 'setup-benefit-note' },
      'VOOL scans public Keychain labels, environment variables, and shell configs read-only. Secrets stay locked until you click Unlock & Test, and only save to VOOL Keychain if you click Enable & Save.',
    ),
  );
  const rescanBtn = makeEl(
    'button',
    { className: 'btn-sm', attrs: { type: 'button', id: 'key-discovery-rescan-btn' } },
    state.setupKeyScanInFlight ? 'Scanning…' : '↻ Scan Again',
  );
  rescanBtn.disabled = state.setupKeyScanInFlight;
  rescanBtn.addEventListener('click', () => runExplicitKeyDiscovery({ openModal: true }));
  leadRow.appendChild(rescanBtn);
  content.appendChild(leadRow);
  if (state.setupKeyScanInFlight) {
    content.appendChild(
      makeEl(
        'div',
        { className: 'setup-pull-box', attrs: { role: 'status', 'aria-live': 'polite' } },
        'Scanning OS credential vault labels, environment & shell profiles…',
      ),
    );
    return;
  }
  if (state.setupKeyScanError) {
    content.appendChild(makeEl('p', { className: 'setup-warn-note' }, state.setupKeyScanError));
  }
  if (state.setupDiscoveredKeys.length === 0) {
    const emptyBox = makeEl('div', { className: 'setup-discovered-item' });
    emptyBox.append(
      makeEl(
        'strong',
        {},
        '0 unsaved API keys found on this machine',
      ),
      makeEl(
        'p',
        { className: 'setup-benefit-note' },
        'Checked OS credential vault labels (Windows Credential Manager / macOS Keychain / Linux Keyring), environment variables, and shell/.env profiles. Paste an OpenRouter key below or grab one in 10 seconds:',
      ),
    );
    const pasteRow = makeEl('div', { className: 'setup-cloud-inline-row' });
    const modalKeyInput = makeEl('input', {
      type: 'password',
      id: 'modal-inline-openrouter-key',
      className: 'text-input mono setup-inline-key-input',
      autocomplete: 'off',
      placeholder: 'sk-or-v1-… (saved directly in OS Keychain)',
      'aria-label': 'OpenRouter API key',
    });
    const modalSaveBtn = makeEl(
      'button',
      { className: 'btn-primary-sm', attrs: { type: 'button' } },
      'Save & Connect Cloud',
    );
    modalSaveBtn.addEventListener('click', async () => {
      await switchActiveChatToOpenRouterCloud(modalKeyInput.value);
      if (state.openRouterConfigured) dlg.close('connected');
    });
    const getLink = makeEl(
      'a',
      {
        className: 'setup-link-chip',
        attrs: { href: 'https://openrouter.ai/keys', target: '_blank', rel: 'noopener noreferrer' },
      },
      'Get OpenRouter Key ↗',
    );
    pasteRow.append(modalKeyInput, modalSaveBtn, getLink);
    emptyBox.appendChild(pasteRow);
    content.appendChild(emptyBox);
  } else {
    const activeCount = state.setupDiscoveredKeys.filter((c) => !c.adopted).length;
    const adoptedCount = state.setupDiscoveredKeys.filter((c) => c.adopted).length;
    content.appendChild(
      makeEl(
        'p',
        { className: 'field-help mono' },
        `Found ${state.setupDiscoveredKeys.length} key(s)${adoptedCount ? ` · ${adoptedCount} enabled in VOOL` : ''}${activeCount ? ` · ${activeCount} available to test` : ''}`,
      ),
    );
    const list = makeEl('div', { className: 'setup-discovered-list' });
    for (const cand of state.setupDiscoveredKeys) {
      const cls = cand.adopted
        ? 'setup-discovered-item is-adopted'
        : cand.category === 'core'
          ? 'setup-discovered-item is-core-upgrade'
          : 'setup-discovered-item';
      const row = makeEl('div', {
        className: cls,
        attrs: { 'data-candidate-id': cand.candidate_id },
      });
      const top = makeEl('div', { className: 'setup-discovered-top' });
      const meta = makeEl('div', { className: 'setup-discovered-meta' });
      meta.append(
        makeEl('strong', {}, cand.provider_label),
        makeEl(
          'span',
          { className: 'setup-benefit-badge' },
          cand.category === 'core' ? 'VOOL Core Upgrade' : 'Blind Skill Vault',
        ),
        ...(cand.replaces_existing && !cand.adopted && !cand.already_saved
          ? [makeEl('span', { className: 'setup-benefit-badge' }, 'Configured in VOOL')]
          : []),
        makeEl('code', { className: 'md-inline-code' }, cand.masked_preview),
        makeEl('span', { className: 'setup-rec-note' }, cand.source_label),
      );
      top.appendChild(meta);
      const acts = makeEl('div', { className: 'setup-rec-actions' });
      if (cand.adopted || cand.already_saved) {
        acts.appendChild(
          makeEl(
            'span',
            { className: 'setup-discovered-status is-valid' },
            cand.already_saved
              ? '✓ Key already saved & approved for use in VOOL'
              : `✓ Enabled in ${cand.saved_storage || 'VOOL Keychain'}`,
          ),
        );
      } else {
        if (!cand.tested || cand.requires_os_unlock) {
          const unlockLabel = cand.testing
            ? cand.requires_os_unlock
              ? 'Waiting for OS Keychain permission…'
              : 'Testing live…'
            : cand.requires_os_unlock
              ? '🔓 Unlock & Test Key'
              : '⚡ Test If Working';
          const testBtn = makeEl(
            'button',
            { className: 'btn-primary-sm', attrs: { type: 'button', 'data-action': 'test-discovered-key' } },
            unlockLabel,
          );
          testBtn.disabled = cand.testing || cand.saving;
          testBtn.addEventListener('click', () => testDiscoveredCandidate(cand.candidate_id));
          acts.appendChild(testBtn);
        } else if (cand.valid) {
          const useBtn = makeEl(
            'button',
            { className: 'btn-primary-sm', attrs: { type: 'button', 'data-action': 'adopt-discovered-key' } },
            cand.saving ? 'Saving…' : '✓ Enable & Save to VOOL',
          );
          useBtn.disabled = cand.saving;
          useBtn.addEventListener('click', () => resolveDiscoveredCandidate(cand.candidate_id, 'adopt'));
          acts.appendChild(useBtn);
        }
        const noBtn = makeEl(
          'button',
          { className: 'btn-sm', attrs: { type: 'button', 'data-action': 'dismiss-discovered-key' } },
          cand.tested && cand.valid ? "No, Don't Use" : 'Ignore',
        );
        noBtn.disabled = cand.testing || cand.saving;
        noBtn.addEventListener('click', () => resolveDiscoveredCandidate(cand.candidate_id, 'dismiss'));
        acts.appendChild(noBtn);
      }
      top.appendChild(acts);
      row.appendChild(top);
      if (cand.benefit_note) {
        row.appendChild(makeEl('p', { className: 'setup-benefit-note' }, `Improves: ${cand.benefit_note}`));
      }
      if (cand.tested && cand.status_label) {
        row.appendChild(
          makeEl(
            'span',
            { className: `setup-discovered-status ${cand.valid ? 'is-valid' : 'is-invalid'}` },
            cand.status_label,
          ),
        );
      }
      list.appendChild(row);
    }
    content.appendChild(list);
  }
  const footer = makeEl('div', { className: 'modal-actions' });
  const doneBtn = makeEl(
    'button',
    { className: 'btn-primary-sm', attrs: { type: 'button', id: 'key-discovery-done-btn' } },
    'Done',
  );
  doneBtn.addEventListener('click', () => dlg.close('done'));
  footer.appendChild(doneBtn);
  content.appendChild(footer);
}
const keyDiscCloseX = document.getElementById('key-discovery-close-x');
if (keyDiscCloseX) {
  keyDiscCloseX.addEventListener('click', () => {
    document.getElementById('key-discovery-dialog')?.close('close');
  });
}
async function runExplicitKeyDiscovery({ openModal = true } = {}) {
  if (state.setupKeyScanInFlight) {
    if (openModal) openKeyDiscoveryModal();
    return;
  }
  state.setupKeyScanInFlight = true;
  state.setupKeyScanError = '';
  if (openModal) openKeyDiscoveryModal();
  renderTranscript({ preserveScroll: true });
  renderSettingsKeyAssistHost();
  try {
    const res = await api('/api/setup/discover-keys', { method: 'POST', body: JSON.stringify({}) });
    state.setupKeyScanDone = true;
    state.setupKeyStorageTarget = res?.storage_target || '';
    state.setupDiscoveredKeys = Array.isArray(res?.candidates)
      ? res.candidates.map((c) => ({
          ...c,
          testing: false,
          tested: false,
          valid: null,
          status_label: '',
          saving: false,
          adopted: false,
          saved_storage: '',
        }))
      : [];
  } catch (err) {
    state.setupKeyScanError = `Key scan failed: ${err?.message || 'Unable to scan local configs.'}`;
  } finally {
    state.setupKeyScanInFlight = false;
    renderKeyDiscoveryModalContent();
    renderTranscript({ preserveScroll: true });
    renderSettingsKeyAssistHost();
  }
}
async function testDiscoveredCandidate(candidateId) {
  const item = state.setupDiscoveredKeys.find((c) => c.candidate_id === candidateId);
  if (!item || item.testing) return;
  item.testing = true;
  renderKeyDiscoveryModalContent();
  try {
    const res = await api('/api/setup/test-discovered-key', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId }),
    });
    item.tested = true;
    item.valid = Boolean(res?.valid);
    if (typeof res?.requires_os_unlock === 'boolean') {
      item.requires_os_unlock = res.requires_os_unlock;
    }
    if (typeof res?.replaces_existing === 'boolean') {
      item.replaces_existing = res.replaces_existing;
    }
    if (res?.already_saved) {
      item.already_saved = true;
      item.adopted = true;
    }
    if (res?.masked_preview) {
      item.masked_preview = res.masked_preview;
    }
    item.status_label = res?.status_label || (item.valid ? '✓ Working key' : '✗ Invalid key');
  } catch (err) {
    item.tested = true;
    item.valid = false;
    item.status_label = `✗ Test failed: ${err?.message || 'error'}`;
  } finally {
    item.testing = false;
    renderKeyDiscoveryModalContent();
  }
}
async function resolveDiscoveredCandidate(candidateId, action = 'adopt') {
  const item = state.setupDiscoveredKeys.find((c) => c.candidate_id === candidateId);
  if (!item || item.saving) return;
  item.saving = true;
  renderKeyDiscoveryModalContent();
  try {
    let pinPayload = {};
    const needsExtPin =
      action === 'adopt' &&
      !item.already_saved &&
      item.replaces_existing &&
      String(item.secret_key || '').startsWith('ext:') &&
      (state.actionPinConfigured || PROTECTED_WALLET_KEY_RE.test(String(item.secret_key || '')));
    if (needsExtPin) {
      const setPinMode = !state.actionPinConfigured;
      const pinRes = await promptActionPinModal({
        titleText: `Action PIN required for ${item.provider_label}`,
        descText: setPinMode
          ? 'Create a 4–6 digit Action PIN to replace an existing protected wallet key.'
          : 'Enter your 4–6 digit Action PIN to replace this existing Blind Skill Vault secret with a new key.',
        setPinMode,
      });
      if (!pinRes?.pin) {
        item.saving = false;
        renderKeyDiscoveryModalContent();
        return;
      }
      pinPayload = {
        action_pin: pinRes.pin,
        ...(pinRes.setActionPin ? { set_action_pin: true } : {}),
      };
    }
    const res = await api('/api/setup/adopt-discovered-key', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId, action, ...pinPayload }),
    });
    if (action === 'dismiss') {
      state.setupDiscoveredKeys = state.setupDiscoveredKeys.filter((c) => c.candidate_id !== candidateId);
    } else if (res?.adopted) {
      item.adopted = true;
      item.already_saved = Boolean(res.already_saved);
      item.saving = false;
      item.saved_storage = res.storage || 'VOOL Keychain';
      if (res.status_label) item.status_label = res.status_label;
      if (res.secrets_status) {
        state.secretsStatus = res.secrets_status;
        updateSecretsStatusUi();
      }
      if (res.settings && typeof res.settings === 'object') {
        state.settings = res.settings;
      }
      if (res.secret_key === 'ext:fal-media:FAL_KEY') {
        await loadExtensionsPanel().catch(() => {});
      }
      if (res.secret_key === 'openrouter_api_key') {
        state.openRouterConfigured = true;
        if (isZeroModelSetupState() || activeProvider() === 'openrouter') {
          await switchActiveChatToOpenRouterCloud('');
        } else {
          await loadProviderModels('openrouter', { refresh: true }).catch(() => {});
        }
      }
    }
  } catch (err) {
    item.saving = false;
    item.status_label = `✗ Could not save: ${err?.message || 'error'}`;
  } finally {
    renderKeyDiscoveryModalContent();
    renderTranscript({ preserveScroll: true });
    renderSettingsKeyAssistHost();
  }
}
function buildKeyDiscoveryAndTerminalControls({ eagerHardwareAdvice = false } = {}) {
  if (eagerHardwareAdvice) ensureHardwareAdviceLoaded();
  const wrap = makeEl('div', { className: 'setup-key-assist-host' });
  const bar = makeEl('div', { className: 'setup-key-assist-bar' });
  const findBtn = makeEl(
    'button',
    { className: 'btn-sm', attrs: { type: 'button', 'data-action': 'find-existing-keys' } },
    state.setupKeyScanInFlight ? t('setup.scanning_keys') : t('setup.find_keys_btn'),
  );
  findBtn.addEventListener('click', () => runExplicitKeyDiscovery({ openModal: true }));
  bar.appendChild(findBtn);
  const osCmd = state.hardwareAdvice?.os_keychain_command;
  if (osCmd?.command) {
    const copyCmdBtn = makeEl(
      'button',
      { className: 'btn-sm', attrs: { type: 'button', 'data-action': 'copy-os-keychain-cmd' } },
      t('setup.copy_keychain_cmd', { os: osCmd.os_label }),
    );
    copyCmdBtn.addEventListener('click', () => {
      state.setupShowKeychainCmd = true;
      copyTextSafe(osCmd.command, copyCmdBtn);
      renderTranscript({ preserveScroll: true });
      renderSettingsKeyAssistHost();
    });
    bar.appendChild(copyCmdBtn);
  }
  wrap.appendChild(bar);
  if (state.setupShowKeychainCmd && osCmd?.command) {
    const cmdBox = makeEl('div', { className: 'setup-keychain-cmd-box' });
    cmdBox.append(
      makeEl(
        'span',
        { className: 'setup-rec-note' },
        `${osCmd.os_label} — paste in Terminal to enter your OpenRouter key with hidden input (0 terminal echo, 0 history):`,
      ),
      makeEl('pre', { className: 'setup-keychain-cmd-pre' }, osCmd.command),
      makeEl('span', { className: 'setup-rec-note' }, osCmd.verify_hint || ''),
    );
    wrap.appendChild(cmdBox);
  }
  return wrap;
}
function renderSettingsKeyAssistHost() {
  const host = document.getElementById('settings-key-assist-host');
  if (!host) return;
  host.textContent = '';
  host.appendChild(buildKeyDiscoveryAndTerminalControls({ eagerHardwareAdvice: state.activeView === 'settings' }));
}
function buildPullProgressBox() {
  if (!state.setupPullInFlight && !state.setupPullStatus && state.setupPullQueue.length === 0) {
    return null;
  }
  const pullBox = makeEl('div', { className: 'setup-pull-box', attrs: { id: 'bg-pull-queue-strip' } });
  const pullTop = makeEl('div', { className: 'setup-pull-header' });
  const pctText =
    typeof state.setupPullPercent === 'number' ? ` · ${state.setupPullPercent}%` : '';
  const bytesText = state.setupPullBytesText ? ` (${state.setupPullBytesText})` : '';
  const qBit =
    state.setupPullQueue.length > 0
      ? ` · Queued next: ${state.setupPullQueue.map((q) => q.tag).join(', ')}`
      : '';
  pullTop.appendChild(
    makeEl(
      'span',
      {
        className: 'mono field-help',
        attrs: { id: 'setup-pull-status-text', role: 'status', 'aria-live': 'polite' },
      },
      `${state.setupPullStatus}${bytesText}${pctText}${qBit}`,
    ),
  );
  if (state.setupPullInFlight || state.setupPullQueue.length > 0) {
    const cancelActs = makeEl('div', { className: 'setup-rec-actions' });
    if (state.setupPullQueue.length > 0) {
      const clearQBtn = makeEl(
        'button',
        { className: 'btn-sm', attrs: { type: 'button' } },
        `Clear Queue (${state.setupPullQueue.length})`,
      );
      clearQBtn.addEventListener('click', () => {
        state.setupPullQueue = [];
        renderTranscript({ preserveScroll: true });
      });
      cancelActs.appendChild(clearQBtn);
    }
    if (state.setupPullInFlight) {
      const cancelBtn = makeEl(
        'button',
        { className: 'btn-sm', attrs: { type: 'button' } },
        'Cancel Active',
      );
      cancelBtn.addEventListener('click', () => cancelInAppOllamaPull({ clearQueue: false }));
      cancelActs.appendChild(cancelBtn);
    }
    pullTop.appendChild(cancelActs);
  }
  pullBox.appendChild(pullTop);
  if (state.setupPullInFlight || typeof state.setupPullPercent === 'number') {
    const prog = document.createElement('progress');
    prog.id = 'setup-pull-progress-bar';
    prog.className = 'setup-pull-progress';
    prog.max = 100;
    prog.setAttribute('aria-label', `Model download progress for ${state.setupPullModel || 'local model'}`);
    if (typeof state.setupPullPercent === 'number') {
      prog.value = state.setupPullPercent;
    }
    pullBox.appendChild(prog);
  }
  return pullBox;
}
function buildGpuSpilloverBanner() {
  if (activeProvider() !== 'ollama' || !Array.isArray(state.runningModels) || state.runningModels.length === 0) {
    return null;
  }
  const activeModel = state.activeChat?.selected_model || els.modelSelect?.value || '';
  const hit = state.runningModels.find(
    (m) =>
      (!activeModel || String(m.name || '').toLowerCase() === activeModel.toLowerCase()) &&
      typeof m.size === 'number' &&
      typeof m.size_vram === 'number' &&
      m.size_vram > 0 &&
      m.size - m.size_vram > 256 * 1024 * 1024,
  );
  if (!hit || state.dismissedGpuSpillModel === hit.name) return null;
  const spilledGb = ((hit.size - hit.size_vram) / 1024 ** 3).toFixed(1);
  const strip = makeEl('div', { className: 'gpu-spill-warning-strip', attrs: { role: 'status' } });
  strip.appendChild(
    makeEl(
      'span',
      {},
      `⚠ GPU VRAM limit exceeded: ${hit.name} spilled ${spilledGb} GB onto CPU/Swap — causing slow prefill & machine lag. Switch to a smaller 100%-GPU model when multitasking.`,
    ),
  );
  const acts = makeEl('div', { className: 'setup-rec-actions' });
  const fastModel = (state.providerModels.ollama || []).find((m) =>
    /^(?:qwen3\.5:9b|qwen3:8b|qwen3:4b|qwen3\.5:4b)$/i.test(m.name),
  );
  if (fastModel && state.activeChatId && fastModel.name !== hit.name) {
    const swBtn = makeEl('button', { className: 'btn-primary-sm', attrs: { type: 'button' } }, `Switch to ${fastModel.name}`);
    swBtn.addEventListener('click', async () => {
      await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ provider: 'ollama', selected_model: fastModel.name }),
      }).catch(() => {});
      await syncActiveChat({ preserveScroll: true });
    });
    acts.appendChild(swBtn);
  }
  const dismBtn = makeEl('button', { className: 'btn-sm', attrs: { type: 'button' } }, 'Dismiss');
  dismBtn.addEventListener('click', () => {
    state.dismissedGpuSpillModel = hit.name;
    renderTranscript({ preserveScroll: true });
  });
  acts.appendChild(dismBtn);
  strip.appendChild(acts);
  return strip;
}
function buildLegacyQwen25UpgradeBanner() {
  const activeModel = state.activeChat?.selected_model || els.modelSelect?.value || '';
  if (activeProvider() === 'ollama' && isLegacyQwen25CoderModel(activeModel) && !state.hardwareAdvice) {
    ensureHardwareAdviceLoaded();
  }
  return renderLegacyQwen25UpgradeNudge({
    activeProviderName: activeProvider(),
    activeModel,
    advice: state.hardwareAdvice,
    installedOllamaModels: state.providerModels.ollama || [],
    pullInFlight: state.setupPullInFlight,
    pullModel: state.setupPullModel,
    makeEl,
    onSwitchModel: (tag) => switchActiveChatToOllamaModel(tag),
    onPullModel: (tag, approxGb) => enqueueOrStartOllamaPull(tag, approxGb),
  });
}
async function startInstalledEngineFromCard(engine = '') {
  if (state.setupStartEngineInFlight) return;
  state.setupStartEngineInFlight = true;
  renderTranscript({ preserveScroll: true });
  try {
    const scan = await api('/api/setup/start-local-engine', {
      method: 'POST',
      body: JSON.stringify({
        engine,
        ...(state.setupSelectedModelsDir ? { models_dir: state.setupSelectedModelsDir } : {}),
      }),
    });
    state.setupScanResult = scan;
    if (scan?.advice) state.hardwareAdvice = scan.advice;
    if (!state.setupPullInFlight && (scan?.ready || scan?.can_pull_ollama)) {
      state.setupPullStatus = '';
      state.setupPullPercent = null;
      state.setupPullBytesText = '';
    }
    await refreshModels(true, 'ollama').catch(() => {});
    await refreshModels(true, 'local_openai').catch(() => {});
    if (scan?.ready && scan.ready_provider && scan.ready_model && state.activeChatId) {
      await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ provider: scan.ready_provider, selected_model: scan.ready_model }),
      }).catch(() => {});
      await syncActiveChat({ preserveScroll: true });
      setBanner(`Connected to ${scan.ready_model} — ready to chat!`);
    } else if (scan?.can_pull_ollama) {
      setBanner('Local Ollama started — click a 1-click model download button below!');
    }
  } catch (err) {
    setBanner(`Could not auto-start local engine: ${err?.message || 'start it manually and click Scan & Connect.'}`);
  } finally {
    state.setupStartEngineInFlight = false;
    renderTranscript({ preserveScroll: true });
  }
}
async function switchActiveChatToOpenRouterCloud(optionalNewKey = '') {
  if (state.setupInlineKeySaving) return;
  const cleanKey = String(optionalNewKey || '').trim();
  if (!state.openRouterConfigured && !cleanKey) {
    setBanner('Paste an OpenRouter API key (sk-or-v1-…) first.');
    return;
  }
  state.setupInlineKeySaving = true;
  renderTranscript({ preserveScroll: true });
  try {
    if (cleanKey) {
      await api('/api/secrets', {
        method: 'POST',
        body: JSON.stringify({ key: 'openrouter_api_key', value: cleanKey }),
      });
      state.openRouterConfigured = true;
    }
    await loadProviderModels('openrouter', { refresh: true }).catch(() => {});
    const orList = Array.isArray(state.providerModels?.openrouter) ? state.providerModels.openrouter : [];
    const preferredCloud = [
      'deepseek/deepseek-v4.1-flash-1214',
      'deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-chat',
      'google/gemini-3.5-flash-lite',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6-luna',
    ];
    const chosenCloudModel =
      (state.settings?.default_provider === 'openrouter' && state.settings?.default_model) ||
      preferredCloud.find((id) => orList.some((m) => (m.name || m.id) === id)) ||
      orList.find((m) => String(m.name || m.id || '').startsWith('deepseek/deepseek-v4.1-flash'))?.name ||
      orList[0]?.name ||
      orList[0]?.id ||
      'deepseek/deepseek-v4.1-flash-1214';
    await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ default_provider: 'openrouter', default_model: chosenCloudModel }),
    }).catch(() => {});
    if (state.activeChatId) {
      const updated = await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ provider: 'openrouter', selected_model: chosenCloudModel }),
      });
      if (updated?.chat) state.activeChat = updated.chat;
      await syncActiveChat({ preserveScroll: true });
    }
    setBanner(`Connected to OpenRouter Cloud (${chosenCloudModel}) — ready to chat!`);
  } catch (err) {
    setBanner(`OpenRouter setup failed: ${err?.message || 'Check your API key.'}`);
  } finally {
    state.setupInlineKeySaving = false;
    renderTranscript({ preserveScroll: true });
  }
}
async function switchActiveChatToOllamaModel(modelTag) {
  if (!modelTag) return;
  if (!state.setupPullInFlight) {
    state.setupPullStatus = '';
    state.setupPullPercent = null;
    state.setupPullBytesText = '';
  }
  persistDefaultProviderAndModel('ollama', modelTag);
  if (state.activeChatId) {
    const updated = await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'ollama', selected_model: modelTag }),
    }).catch(() => null);
    if (updated?.chat) state.activeChat = updated.chat;
    await syncActiveChat({ preserveScroll: true });
  }
  setBanner(`Connected to Local Ollama (${modelTag}) — ready to chat!`);
}
function buildHardwareSetupCard() {
  ensureHardwareAdviceLoaded();
  const curProv = activeProvider();
  if (!state.setupInitialScanDone && !state.setupScanInFlight) {
    state.setupInitialScanDone = true;
    queueMicrotask(() => {
      runInteractiveLocalScan({ includeDownloads: false, silentFocus: true }).catch(() => {});
    });
  }
  const advice = state.hardwareAdvice;
  const ollamaDaemonUp = Boolean(state.ollamaOk || state.setupScanResult?.can_pull_ollama);
  const installedOllamaModels = (state.providerModels.ollama || []).filter((m) => !m.is_embedding);
  const installedOllamaLower = new Set(installedOllamaModels.map((m) => String(m.name || '').toLowerCase()));
  const installedApps = Array.isArray(state.setupScanResult?.installed_apps)
    ? state.setupScanResult.installed_apps
    : [];
  const card = makeEl('section', {
    className: 'setup-advisor-card',
    attrs: { 'aria-label': 'Hardware and Model Setup Advisor' },
  });
  if (curProv === 'local_openai') {
    const hdr = makeEl('div', { className: 'setup-card-header' });
    const titleWrap = makeEl('span', { className: 'vool-label-with-help' });
    titleWrap.append(
      makeEl('h3', { className: 'setup-card-title' }, 'Local OpenAI Server (:1234 / :8080) Is Not Running'),
      createHelpTipBadge('local_server_advanced'),
    );
    hdr.append(
      titleWrap,
      makeEl('span', { className: 'setup-hw-badge' }, state.localOpenAiUrl || 'http://127.0.0.1:1234/v1'),
    );
    card.appendChild(hdr);
    card.appendChild(
      makeEl(
        'p',
        { className: 'setup-card-lead' },
        installedOllamaModels.length > 0
          ? `Local Ollama already has ${installedOllamaModels[0].name} downloaded and ready on your GPU ($0, zero extra software needed). Use Local Server (:1234 / :8080) only if you are deliberately running your own llama-server, mlx_lm.server, vLLM, or LM Studio Developer Server.`
          : 'No OpenAI-compatible server responded on :1234 or :8080. Switch to Local Ollama for 1-click in-app model downloads, or point VOOL to your running local server URL below.',
      ),
    );
    const lsBox = makeEl('div', { className: 'setup-local-server-box' });
    const primaryRow = makeEl('div', { className: 'setup-actions-row' });
    if (installedOllamaModels.length > 0) {
      const readyTag = installedOllamaModels[0].name;
      const useOllamaBtn = makeEl(
        'button',
        { className: 'btn-primary-sm', attrs: { type: 'button', 'data-action': 'switch-ready-ollama' } },
        `✓ Use Local Ollama (${readyTag} Already Installed)`,
      );
      useOllamaBtn.addEventListener('click', () => switchActiveChatToOllamaModel(readyTag));
      primaryRow.appendChild(useOllamaBtn);
    } else {
      const backOllamaBtn = makeEl(
        'button',
        { className: 'btn-primary-sm', attrs: { type: 'button', 'data-action': 'switch-ollama-setup' } },
        '← Switch to Local Ollama (1-Click Model Download)',
      );
      backOllamaBtn.addEventListener('click', async () => {
        if (state.activeChatId) {
          await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ provider: 'ollama', selected_model: null }),
          }).catch(() => {});
          await syncActiveChat({ preserveScroll: true });
        }
      });
      primaryRow.appendChild(backOllamaBtn);
    }
    const lmInstalled = installedApps.find((a) => a.engine === 'lmstudio');
    if (lmInstalled) {
      const startLmBtn = makeEl(
        'button',
        { className: 'btn-sm', attrs: { type: 'button' } },
        state.setupStartEngineInFlight ? 'Starting LM Studio…' : `▶ Start Installed ${lmInstalled.name}`,
      );
      startLmBtn.disabled = state.setupStartEngineInFlight;
      startLmBtn.addEventListener('click', () => startInstalledEngineFromCard('lmstudio'));
      primaryRow.appendChild(startLmBtn);
    } else {
      const directBinUrl = resolveDirectLocalServerDownloadUrl(advice);
      const isDirectDmg = directBinUrl.includes('/darwin/arm64');
      const isDirectAppImage = directBinUrl.includes('/linux/');
      const dlLabel = isDirectDmg
        ? '⬇ Direct Download LM Studio (.dmg · Apple MLX :1234) ↗'
        : isDirectAppImage
          ? '⬇ Direct Download LM Studio (.AppImage · :1234) ↗'
          : directBinUrl.includes('win32')
            ? '⬇ Direct Download LM Studio (.exe · :1234) ↗'
            : '⬇ Download llama.cpp Server (:8080) ↗';
      primaryRow.appendChild(
        makeEl(
          'a',
          {
            className: 'setup-link-chip',
            attrs: { href: directBinUrl, target: '_blank', rel: 'noopener noreferrer', 'data-action': 'direct-download-local-server' },
          },
          dlLabel,
        ),
      );
      const llamaCmd = advice?.links?.llama_cpp_cmd || 'brew install llama.cpp && llama-server --port 8080';
      const copyLlamaBtn = makeEl(
        'button',
        { className: 'btn-sm', attrs: { type: 'button' } },
        '>_ Copy llama-server (:8080) Install Command',
      );
      copyLlamaBtn.addEventListener('click', () => copyTextSafe(llamaCmd, copyLlamaBtn));
      primaryRow.appendChild(copyLlamaBtn);
    }
    lsBox.appendChild(primaryRow);
    lsBox.appendChild(
      makeEl(
        'span',
        { className: 'setup-rec-note' },
        'Quick setup: 1) Install & open LM Studio (.dmg) → 2) Download any MLX/GGUF model & turn Developer → Local Server (:1234) ON → 3) Click Test & Connect below.',
      ),
    );
    const urlRow = makeEl('div', { className: 'setup-url-inline-row' });
    const urlInput = makeEl('input', {
      type: 'url',
      className: 'text-input mono setup-inline-key-input',
      value: state.settings?.local_openai_base_url || state.localOpenAiUrl || 'http://127.0.0.1:1234/v1',
      placeholder: 'http://127.0.0.1:1234/v1 or http://127.0.0.1:8080/v1',
      'aria-label': 'Local OpenAI server base URL',
    });
    const probeBtn = makeEl(
      'button',
      { className: 'btn-sm', attrs: { type: 'button' } },
      state.setupScanInFlight ? 'Testing…' : '↻ Test & Connect Endpoint',
    );
    probeBtn.addEventListener('click', async () => {
      const nextUrl = urlInput.value.trim() || 'http://127.0.0.1:1234/v1';
      if (nextUrl !== state.settings?.local_openai_base_url) {
        const sRes = await api('/api/settings', {
          method: 'PATCH',
          body: JSON.stringify({ local_openai_base_url: nextUrl }),
        }).catch(() => null);
        if (sRes?.settings) state.settings = sRes.settings;
      }
      await refreshModels(true, 'local_openai');
      const found = (state.providerModels.local_openai || []).filter((m) => !m.is_embedding);
      if (state.localOpenAiOk && found.length > 0 && state.activeChatId) {
        persistDefaultProviderAndModel('local_openai', found[0].name);
        await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ provider: 'local_openai', selected_model: found[0].name }),
        }).catch(() => {});
        await syncActiveChat({ preserveScroll: true });
        setBanner(`Connected to Local Server (${found[0].name}) — ready to chat!`);
      } else if (state.localOpenAiOk) {
        setBanner(`Connected to ${nextUrl}, but 0 models are loaded on that server yet.`);
      } else {
        setBanner(`No server responded at ${nextUrl} — keep Local Ollama or start your server first.`);
      }
    });
    urlRow.append(urlInput, probeBtn);
    lsBox.appendChild(urlRow);
    card.appendChild(lsBox);
    return card;
  }
  const hdr = makeEl('div', { className: 'setup-card-header' });
  const titleWrap = makeEl('span', { className: 'vool-label-with-help' });
  titleWrap.append(
    makeEl('h3', { className: 'setup-card-title' }, t('setup.choose_title')),
    createHelpTipBadge('provider_pq'),
  );
  const hdrRight = makeEl('div', { className: 'setup-actions-row' });
  hdrRight.append(
    makeEl(
      'span',
      { className: 'setup-hw-badge' },
      advice?.hardware?.summary || 'Detecting Mac / PC hardware…',
    ),
    createQuickLanguageSelect('setup-card-lang-select'),
  );
  hdr.append(titleWrap, hdrRight);
  card.appendChild(hdr);
  card.appendChild(
    makeEl(
      'p',
      { className: 'setup-card-lead' },
      ollamaDaemonUp
        ? `Local Ollama is ready — download or start a model matched to your ${advice?.hardware?.total_ram_gb || ''} GB RAM below ($0, 100% private on your device), or connect a Cloud / Search / Media API key.`
        : 'Click Download & Start on any hardware-matched model below for 1-click silent in-chat GPU engine + model setup ($0, 100% private on your device) — or connect OpenRouter Cloud instantaneously.',
    ),
  );
  const choices = Array.isArray(advice?.pull_choices) && advice.pull_choices.length > 0
    ? advice.pull_choices
    : advice?.recommendations
      ? [
          {
            id: 'best',
            badge: `★ ${advice.recommendations.deep_coding.label || 'Best / Coding'}`,
            tag: advice.recommendations.deep_coding.alternate_tag || advice.recommendations.deep_coding.tag,
            alternate_tag: advice.recommendations.deep_coding.alternate_tag
              ? advice.recommendations.deep_coding.tag
              : null,
            approx_size_gb: advice.recommendations.deep_coding.approx_size_gb,
            primary: true,
            note: advice.recommendations.deep_coding.note,
          },
          {
            id: 'fast',
            badge: `⚡ ${advice.recommendations.fast_everyday.label || 'Fast Everyday'}`,
            tag: advice.recommendations.fast_everyday.tag,
            alternate_tag: null,
            approx_size_gb: advice.recommendations.fast_everyday.approx_size_gb,
            primary: false,
            note: advice.recommendations.fast_everyday.note,
          },
        ]
      : [];
  if (choices.length > 0) {
    const storageDrives = Array.isArray(state.setupScanResult?.storage_drives) ? state.setupScanResult.storage_drives : [];
    const activeDriveWarn = state.setupScanResult?.active_models_drive_warning || null;
    if (storageDrives.length > 1 || activeDriveWarn) {
      const recDrive = storageDrives.find((d) => d.recommended) || storageDrives.find((d) => !d.is_slow_hdd) || storageDrives[0] || null;
      const activeHdd = storageDrives.find((d) => d.is_active && d.is_slow_hdd) || null;
      if (!state.setupSelectedModelsDir || (storageDrives.length > 0 && !storageDrives.some((d) => d.models_dir === state.setupSelectedModelsDir))) {
        state.setupSelectedModelsDir = (!state.setupUserPickedDrive && activeHdd ? activeHdd.models_dir : recDrive?.models_dir) || '';
      }
      const driveBox = makeEl('div', { className: 'setup-drive-picker-box' });
      const hddWarnBanner = makeEl('div', {
        className: 'setup-hdd-warning-banner hidden',
        attrs: { id: 'setup-hdd-warning-banner', role: 'alert' },
      });
      const hddWarnText = makeEl('span', { className: 'setup-hdd-warning-text' });
      hddWarnBanner.appendChild(hddWarnText);
      if (recDrive && !recDrive.is_slow_hdd) {
        const fastSwitchBtn = makeEl(
          'button',
          { className: 'btn-primary-sm', attrs: { type: 'button', 'data-action': 'switch-recommended-ssd' } },
          `Switch to ${recDrive.drive} ${recDrive.media_type} ★`,
        );
        fastSwitchBtn.addEventListener('click', () => {
          state.setupSelectedModelsDir = recDrive.models_dir;
          state.setupUserPickedDrive = true;
          renderTranscript({ preserveScroll: true });
        });
        hddWarnBanner.appendChild(fastSwitchBtn);
      }
      const syncHddWarningBanner = (chosenDir) => {
        const curEntry = storageDrives.find((d) => d.models_dir === chosenDir) || null;
        const showWarn = Boolean(curEntry?.is_slow_hdd || (!state.setupUserPickedDrive && activeDriveWarn));
        hddWarnBanner.classList.toggle('hidden', !showWarn);
        if (showWarn) {
          hddWarnText.textContent = `⚠️ ${curEntry?.warning || activeDriveWarn || 'Spinning HDD selected — model cold loads take ~60–115s vs ~14s on SSD. Switch to SSD for 5× faster startup.'}`;
        }
      };
      if (storageDrives.length > 0) {
        const pickerRow = makeEl('div', { className: 'setup-drive-picker-row' });
        pickerRow.appendChild(makeEl('label', { className: 'field-label', attrs: { for: 'setup-model-drive-select' } }, 'Model Storage Drive'));
        const driveSel = makeEl('select', {
          className: 'text-input mono setup-drive-select',
          attrs: { id: 'setup-model-drive-select', 'aria-label': 'Select model storage drive' },
        });
        for (const drv of storageDrives) {
          const opt = makeEl('option', { value: drv.models_dir }, drv.label || `${drv.models_dir} · ${drv.media_type}`);
          if (drv.models_dir === state.setupSelectedModelsDir) opt.selected = true;
          driveSel.appendChild(opt);
        }
        driveSel.addEventListener('change', () => {
          state.setupSelectedModelsDir = driveSel.value;
          state.setupUserPickedDrive = true;
          syncHddWarningBanner(driveSel.value);
        });
        pickerRow.appendChild(driveSel);
        driveBox.appendChild(pickerRow);
      }
      syncHddWarningBanner(state.setupSelectedModelsDir);
      driveBox.appendChild(hddWarnBanner);
      card.appendChild(driveBox);
    }
    const renderPullOrQueueButton = (tag, approxGb, isPrimary) => {
      const alreadyInstalled = installedOllamaLower.has(String(tag || '').toLowerCase());
      if (alreadyInstalled) {
        const useBtn = makeEl(
          'button',
          {
            className: isPrimary ? 'btn-primary-sm' : 'btn-sm',
            attrs: { type: 'button', 'data-use-installed-model': tag },
          },
          `✓ Installed — Use ${tag} Now`,
        );
        useBtn.addEventListener('click', () => switchActiveChatToOllamaModel(tag));
        return useBtn;
      }
      const isPullingThis = state.setupPullInFlight && state.setupPullModel === tag;
      const qIdx = state.setupPullQueue.findIndex((q) => q.tag === tag);
      const isQueued = qIdx !== -1;
      const label = isPullingThis
        ? t('setup.downloading', { model: tag })
        : isQueued
          ? `✓ Queued (#${qIdx + 1}) · Remove ${tag}`
          : state.setupPullInFlight
            ? `+ Queue ${tag} (~${approxGb} GB)`
            : `⬇ ${t('setup.download_start', { model: tag })} (~${approxGb} GB)`;
      const btn = makeEl(
        'button',
        {
          className: isPrimary && !state.setupPullInFlight ? 'btn-primary-sm' : 'btn-sm',
          attrs: { type: 'button', 'data-pull-model': tag },
        },
        label,
      );
      btn.disabled = isPullingThis;
      btn.addEventListener('click', () => enqueueOrStartOllamaPull(tag, approxGb));
      return btn;
    };
    card.appendChild(renderLocalGearChoicesSection({ advice, choices, makeEl, renderPullOrQueueButton }));
  }
  const inlinePullBox = buildPullProgressBox();
  if (inlinePullBox) {
    card.appendChild(inlinePullBox);
  }
  if (advice?.low_disk_warning) {
    card.appendChild(makeEl('p', { className: 'setup-warn-note' }, advice.low_disk_warning));
  }
  const actionsRow = makeEl('div', { className: 'setup-actions-row' });
  if (!ollamaDaemonUp && installedApps.length > 0) {
    for (const appInfo of installedApps) {
      const startEngineBtn = makeEl(
        'button',
        { className: 'btn-primary-sm', attrs: { type: 'button' } },
        state.setupStartEngineInFlight
          ? `Starting ${appInfo.name}…`
          : `▶ Start Installed ${appInfo.name} & Connect`,
      );
      startEngineBtn.disabled = state.setupStartEngineInFlight || state.setupPullInFlight;
      startEngineBtn.addEventListener('click', () => startInstalledEngineFromCard(appInfo.engine));
      actionsRow.appendChild(startEngineBtn);
    }
  }
  if (!ollamaDaemonUp) {
    const directOllamaHref = advice?.links?.ollama_direct || advice?.links?.ollama || 'https://ollama.com/download';
    actionsRow.appendChild(
      makeEl(
        'a',
        {
          className: 'setup-link-chip',
          attrs: { href: directOllamaHref, target: '_blank', rel: 'noopener noreferrer' },
        },
        'Manual Ollama Installer ↗',
      ),
    );
  }
  const scanBtn = makeEl(
    'button',
    {
      className: ollamaDaemonUp ? 'btn-sm' : 'btn-primary-sm',
      attrs: { type: 'button', 'data-action': 'scan-local-engines' },
    },
    state.setupScanInFlight ? t('setup.scanning') : t('setup.scan_engine_btn'),
  );
  scanBtn.disabled = state.setupScanInFlight || state.setupPullInFlight;
  scanBtn.addEventListener('click', () => runInteractiveLocalScan({ includeDownloads: true }));
  actionsRow.appendChild(scanBtn);
  if (state.setupScanInFlight) {
    const livePill = makeEl('span', {
      className: 'setup-scan-pill is-scanning',
      attrs: { id: 'setup-scan-live-pill', role: 'status', 'aria-live': 'polite' },
    });
    livePill.append(
      makeEl('span', { className: 'setup-scan-spinner', attrs: { 'aria-hidden': 'true' } }),
      makeEl('span', {}, t('setup.scanning_ports')),
    );
    actionsRow.appendChild(livePill);
  } else if (state.setupScanResult?.probe_summary) {
    const secStr = ((Number(state.setupScanResult.elapsed_ms) || 120) / 1000).toFixed(2);
    const donePill = makeEl(
      'span',
      {
        className: `setup-scan-pill${state.setupScanResult.ready || ollamaDaemonUp ? ' is-ready' : ''}`,
        attrs: { id: 'setup-scan-live-pill', role: 'status', 'aria-live': 'polite' },
      },
      `${t('setup.scan_done_prefix', { sec: secStr })} · ${state.setupScanResult.probe_summary}`,
    );
    actionsRow.appendChild(donePill);
  }
  card.appendChild(actionsRow);
  const directFreeBox = buildDirectFreeTierOnboardingBox();
  if (directFreeBox) card.appendChild(directFreeBox);
  const cloudRow = makeEl('div', { className: 'setup-cloud-inline-row' });
  if (state.openRouterConfigured) {
    const useCloudBtn = makeEl(
      'button',
      { className: 'btn-primary-sm', attrs: { type: 'button', id: 'setup-switch-cloud-btn' } },
      state.setupInlineKeySaving
        ? 'Connecting OpenRouter Cloud…'
        : t('setup.switch_cloud_ready'),
    );
    useCloudBtn.disabled = state.setupInlineKeySaving;
    useCloudBtn.addEventListener('click', () => switchActiveChatToOpenRouterCloud(''));
    cloudRow.append(
      makeEl('span', { className: 'setup-rec-note' }, t('setup.prefer_cloud_note')),
      useCloudBtn,
      createHelpTipBadge('api_keys_vault'),
    );
  } else {
    const provSel = makeEl('select', {
      className: 'text-input secret-provider-select',
      attrs: { id: 'setup-inline-key-provider', 'aria-label': 'Select key provider' },
    });
    for (const optSpec of SECRET_PROVIDER_CATALOG.filter((p) => p.key !== 'custom_ext')) {
      provSel.appendChild(makeEl('option', { value: optSpec.key }, optSpec.shortLabel));
    }
    const keyInput = makeEl('input', {
      type: 'password',
      id: 'setup-inline-openrouter-key',
      className: 'text-input mono setup-inline-key-input',
      autocomplete: 'off',
      placeholder: SECRET_PROVIDER_CATALOG[0].placeholder,
      'aria-label': 'API key value',
    });
    provSel.addEventListener('change', () => {
      const hit = SECRET_PROVIDER_CATALOG.find((p) => p.key === provSel.value) || SECRET_PROVIDER_CATALOG[0];
      keyInput.placeholder = hit.placeholder;
    });
    const saveCloudBtn = makeEl(
      'button',
      { className: 'btn-sm', attrs: { type: 'button', id: 'setup-connect-cloud-btn' } },
      state.setupInlineKeySaving ? 'Saving…' : t('setup.test_save_key'),
    );
    saveCloudBtn.disabled = state.setupInlineKeySaving;
    const handleInlineSave = async () => {
      const chosenKey = provSel.value;
      const rawVal = keyInput.value.trim();
      if (!rawVal) {
        setBanner('Paste an API key first.');
        return;
      }
      if (chosenKey === 'openrouter_api_key') {
        await switchActiveChatToOpenRouterCloud(rawVal);
        return;
      }
      await verifyAndSaveExplicitSecret({ secretKey: chosenKey, rawValue: rawVal, statusNode: null });
      keyInput.value = '';
    };
    saveCloudBtn.addEventListener('click', handleInlineSave);
    keyInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        handleInlineSave();
      }
    });
    cloudRow.append(provSel, keyInput, saveCloudBtn, createHelpTipBadge('api_keys_vault'));
  }
  card.appendChild(cloudRow);
  card.appendChild(buildKeyDiscoveryAndTerminalControls({ eagerHardwareAdvice: true }));
  if (state.setupScanResult?.summary_message && !ollamaDaemonUp) {
    card.appendChild(
      makeEl('p', { className: 'setup-scan-status' }, state.setupScanResult.summary_message.replace(/\*\*/g, '')),
    );
  }
  return card;
}
function renderTranscript({ preserveScroll = false, restoreSavedScroll = false } = {}) {
  const prevScrollTop = els.messagesScroll ? els.messagesScroll.scrollTop : 0;
  const wasDetached = preserveScroll && state.userDetachedScroll;
  const savedScroll = restoreSavedScroll && state.activeChatId ? state.scrollByChat[state.activeChatId] : null;
  const showSetupAdvisor = isZeroModelSetupState();
  const topNodes = [
    buildGpuSpilloverBanner(),
    buildLegacyQwen25UpgradeBanner(),
    !showSetupAdvisor && (state.setupPullInFlight || state.setupPullQueue.length > 0) ? buildPullProgressBox() : null,
  ].filter(Boolean);
  if (!state.turns.length) {
    const emptyNode = showSetupAdvisor
      ? buildHardwareSetupCard()
      : (() => {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.append(
            makeEl('span', { className: 'empty-kicker' }, 'VOOL FORGE BENCH // LOCAL-FIRST WORKBENCH'),
            makeEl('h2', {}, 'Ready when you are.'),
            makeEl(
              'p',
              {},
              state.ollamaOk || state.localOpenAiOk
                ? 'Ask a question, attach files, or work inside your bound workspace with explicit approvals and runtime receipts.'
                : 'Start local Ollama (:11434) or LM Studio (:1234/v1) and click Refresh — or configure an optional OpenRouter key in Settings.',
            ),
          );
          return empty;
        })();
    reconcileTranscriptContainer({ container: els.messagesInner, topNodes, turns: [], emptyNodes: [emptyNode] });
    state.userDetachedScroll = false;
    updateJumpLatestVisibility();
    renderCloudChatMeter();
    return;
  }
  const latestChatTurn = state.turns[state.turns.length - 1] || null;
  const chatRunning = isChatRunning(state.activeChatId);
  const pendingPlanIds = new Set((state.pendingPlans || []).map((p) => p?.id).filter(Boolean));
  const uiLang = getActiveUiLanguage();
  const sparkState = getVoolSparkFactState();
  const mixedModels = isMixedModelChatTurns();
  reconcileTranscriptContainer({
    container: els.messagesInner,
    topNodes,
    turns: state.turns,
    bottomNodes: showSetupAdvisor ? [buildHardwareSetupCard()] : [],
    buildTurnNode: (turn) => buildTurnElement(turn),
    isInteractingWithNode: (node, turn) => isEditingOrSelectingInsideTurnNode(node, turn),
    computeDigest: (turn) => computeTurnDigestFromAppState(turn, state, { latestChatTurn, chatRunning, pendingPlanIds, uiLang, sparkState, mixedModels }),
  });
  renderCloudChatMeter();
  if (savedScroll && savedScroll.detached && Number.isFinite(savedScroll.top)) {
    const maxScroll = Math.max(0, els.messagesScroll.scrollHeight - els.messagesScroll.clientHeight);
    els.messagesScroll.scrollTop = Math.min(savedScroll.top, maxScroll);
    state.userDetachedScroll = !isNearBottom(64);
    updateJumpLatestVisibility();
  } else if (wasDetached) {
    const maxScroll = Math.max(0, els.messagesScroll.scrollHeight - els.messagesScroll.clientHeight);
    els.messagesScroll.scrollTop = Math.min(prevScrollTop, maxScroll);
    state.userDetachedScroll = !isNearBottom(64);
    updateJumpLatestVisibility();
  } else {
    scrollToBottom({ force: !preserveScroll });
  }
}
function scrollToBottom({ force = false } = {}) {
  if (!els.messagesScroll) return;
  if (!force && state.userDetachedScroll) {
    updateJumpLatestVisibility();
    return;
  }
  els.messagesScroll.scrollTop = els.messagesScroll.scrollHeight;
  state.userDetachedScroll = false;
  updateJumpLatestVisibility();
}
function updateComposerState() {
  const chatId = state.activeChatId;
  const running = isChatRunning(chatId);
  const queuedForSlot = isChatQueuedForSlot(chatId);
  const waitingApproval = hasPendingApprovalOwner();
  const ownerActive = isChatOwnerActive(chatId);
  const prov = activeProvider();
  const provChatModels = (state.providerModels[prov] || []).filter((m) => !m.is_embedding);
  const providerReady = prov === 'vool_cloud' ? isVoolSparkUsable()
    : isDirectProvider(prov) ? isDirectProviderConfigured(prov, state) && provChatModels.length > 0
    : prov === 'openrouter' ? state.openRouterConfigured
    : prov === 'local_openai' ? state.localOpenAiOk && provChatModels.length > 0
    : state.ollamaOk && provChatModels.length > 0;
  const zeroModelSetupIntercept = isZeroModelSetupState();
  const hasDraftOrAtt =
    Boolean(els.composerInput?.value?.trim()) || getUnqueuedPendingAttachments().length > 0;
  const queueInsteadOfSend = Boolean(running || waitingApproval || queuedForSlot);
  els.sendBtn.classList.remove('hidden');
  els.sendBtn.textContent = queueInsteadOfSend ? t('composer.queue') : t('composer.send');
  els.sendBtn.title =
    waitingApproval && !running
      ? 'Queue this message FIFO — will wait until the pending approval is approved, denied, or cancelled'
      : queueInsteadOfSend
        ? 'Queue this message FIFO to send automatically after this chat’s active turn'
        : 'Send message (Enter)';
  els.stopBtn.classList.toggle('hidden', !ownerActive);
  els.stopBtn.textContent = running
    ? t('composer.stop')
    : waitingApproval
      ? t('composer.cancel_pending')
      : queuedForSlot
        ? t('composer.cancel_queued')
        : t('composer.cancel');
  els.stopBtn.title = running
    ? 'Stop active generation in this chat cleanly (never cancels other chats)'
    : queuedForSlot
      ? 'Cancel this chat’s queued request before dispatch (never cancels other chats)'
      : 'Immediately cancel the pending approval in this chat without executing';
  const uploadsBusy = Number(state.uploadsInFlight || 0) > 0;
  if (els.stopAndSendBtn) {
    const showStopAndSend = (running || waitingApproval || hasPausedContinuationOwner()) && hasDraftOrAtt && !state.stopAndSendInFlight;
    els.stopAndSendBtn.classList.toggle('hidden', !showStopAndSend);
    els.stopAndSendBtn.disabled = uploadsBusy || !providerReady || !els.modelSelect.value || state.stopAndSendInFlight;
  }
  const vcUnfundedIntercept = prov === 'vool_cloud' && !isVoolSparkUsable();
  els.attachBtn.disabled = !chatId;
  if (uploadsBusy) {
    els.sendBtn.title = 'Waiting for attachment upload to finish…';
  }
  els.sendBtn.disabled =
    uploadsBusy ||
    ((zeroModelSetupIntercept || vcUnfundedIntercept)
      ? !chatId || (ownerActive && !hasDraftOrAtt)
      : !providerReady || !els.modelSelect.value || (ownerActive && !hasDraftOrAtt));
  if (els.copyAllBtn) els.copyAllBtn.disabled = !chatId;
}
async function loadProviderModels(provider, { refresh = false } = {}) {
  return refreshModels(Boolean(refresh), provider);
}
async function refreshModels(forceRefresh = false, providerOverride = null) {
  const prov = providerOverride || activeProvider();
  if (!forceRefresh && state.providerModelsInFlight?.[prov]) return state.providerModelsInFlight[prov];
  const runPromise = (async () => {
    try {
      const data = await api(`/api/models?provider=${encodeURIComponent(prov)}${forceRefresh ? '&refresh=1' : ''}`);
      state.milestoneBEnabled = Boolean(data.milestone_b_enabled);
      state.openRouterConfigured = Boolean(data.openrouter_configured);
      if (data.vool_cloud_configured !== undefined) state.voolCloudConfigured = Boolean(data.vool_cloud_configured);
      if (prov === 'vool_cloud') {
        state.voolCloudError = data.error || null;
        state.providerModels.vool_cloud = Array.isArray(data.models) ? data.models : [];
        if (state.voolCloudConfigured) await refreshVoolCloudFuelStatus().catch(() => {});
        else state.voolCloudPass = null;
        syncVoolSparkStateBanner();
        updateComposerState();
      } else if (prov === 'ollama') {
        state.ollamaOk = Boolean(data.ok);
        state.ollamaError = data.error || null;
        state.ollamaUrl = data.ollama_url || '';
        state.ollamaVersion = data.ollama_version || null;
        if (data.local_openai_url) state.localOpenAiUrl = data.local_openai_url;
        state.providerModels.ollama = Array.isArray(data.models) ? data.models : [];
        state.runningModels = Array.isArray(data.running) ? data.running : [];
        if (activeProvider() === 'ollama') {
          if (!state.ollamaOk) {
            if (!isZeroModelSetupState()) {
              setBanner(`Cannot reach Ollama at ${state.ollamaUrl}: ${state.ollamaError || 'connection failed'}. Start Ollama locally and click Retry.`, { actionLabel: 'Retry', onAction: () => refreshModels(true, 'ollama') });
            }
          } else if (state.providerModels.ollama.filter((m) => !m.is_embedding).length === 0) {
            if (!isZeroModelSetupState()) {
              setBanner('Ollama is reachable, but no chat models are installed locally.', { actionLabel: 'Refresh', onAction: () => refreshModels(true, 'ollama') });
            }
          } else setBanner('');
        }
      } else if (prov === 'local_openai') {
        state.localOpenAiOk = Boolean(data.ok);
        state.localOpenAiError = data.error || null;
        state.localOpenAiUrl = data.local_openai_url || state.localOpenAiUrl;
        state.providerModels.local_openai = Array.isArray(data.models) ? data.models : [];
        if (activeProvider() === 'local_openai') {
          if (!state.localOpenAiOk) {
            if (!isZeroModelSetupState()) {
              setBanner(`Cannot reach Local OpenAI server (${state.localOpenAiUrl}) — not running yet. Use the Direct Download (.dmg) or llama-server (:8080) options below, or switch back to Local Ollama.`, { actionLabel: 'Retry', onAction: () => refreshModels(true, 'local_openai') });
            }
          } else if (state.providerModels.local_openai.filter((m) => !m.is_embedding).length === 0) {
            setBanner(`Local OpenAI server at ${state.localOpenAiUrl} is running, but no chat model is loaded yet.`, { actionLabel: 'Refresh', onAction: () => refreshModels(true, 'local_openai') });
          } else setBanner('');
        }
      } else if (isDirectProvider(prov)) {
        syncDirectRefreshModels(prov, data);
      } else {
        state.openRouterError = data.error || null;
        state.providerModels.openrouter = Array.isArray(data.models) ? data.models : [];
        if (activeProvider() === 'openrouter') {
          if (!state.openRouterConfigured) {
            setBanner(`OpenRouter API key not configured. Add it in Settings (stored in ${state.secretsStatus?.storage || 'OS Keychain'}) or switch to Local Ollama.`, { actionLabel: 'Open Settings', onAction: () => setActiveView('settings') });
          } else if (data.error) {
            setBanner(`OpenRouter models unavailable: ${data.error}`, { actionLabel: 'Retry', onAction: () => refreshModels(true, 'openrouter') });
          } else setBanner('');
        }
      }
      renderModelSelector(); renderToolsHeader(); renderPendingAttachments(); updateComposerState(); updateProviderStatusPill(); syncProviderSelectLabels();
      if (state.turns.length === 0) renderTranscript({ preserveScroll: true });
    } catch (err) {
      if (err.errorCode === 'unauthorized') { showSignedOutBanner(); return; }
      if (prov === 'ollama') state.ollamaOk = false;
      if (prov === 'local_openai') state.localOpenAiOk = false;
      updateProviderStatusPill();
      if (activeProvider() === prov) {
        setBanner(`Failed to query local server: ${err.message}`, { actionLabel: 'Retry', onAction: () => refreshModels(true, prov) });
      }
    } finally {
      if (state.providerModelsFetched) state.providerModelsFetched[prov] = true;
      if (state.providerModelsInFlight?.[prov] === runPromise) state.providerModelsInFlight[prov] = null;
    }
  })();
  if (state.providerModelsInFlight) state.providerModelsInFlight[prov] = runPromise;
  return runPromise;
}
async function loadChats({ selectId = null } = {}) {
  const data = await api('/api/chats');
  state.chats = data.chats || [];
  if (state.chats.length === 0) {
    const created = await api('/api/chats', { method: 'POST', body: JSON.stringify({}) });
    state.chats = [created.chat];
  }
  const storedId = loadSelectedChatId();
  const hasChat = (id) => Boolean(id && state.chats.some((c) => c.id === id));
  const fallbackChat = state.chats.find((c) => !c.archived) || state.chats[0];
  const targetId = hasChat(selectId)
    ? selectId
    : hasChat(state.activeChatId)
      ? state.activeChatId
      : hasChat(storedId)
        ? storedId
        : fallbackChat.id;
  if (storedId && !hasChat(storedId)) {
    saveSelectedChatId(null);
  }
  await selectChat(targetId);
}
async function refreshChatsListOnly() {
  try {
    const chatsData = await api('/api/chats');
    state.chats = chatsData.chats || [];
    if (chatsData.scheduler) state.scheduler = chatsData.scheduler;
    for (const c of state.chats) {
      if (c.runtime_state) state.chatRuntimeById[c.id] = c.runtime_state;
    }
    if (state.activeChatId) {
      const updatedActive = state.chats.find((c) => c.id === state.activeChatId);
      if (updatedActive) state.activeChat = updatedActive;
    }
    renderExplorer();
    renderStatusBar();
  } catch {
  }
}
let pendingSyncPreserveScroll = true;
function scheduleActiveChatSync({ preserveScroll = true, delayMs = 40 } = {}) {
  if (!preserveScroll) pendingSyncPreserveScroll = false;
  if (state.pendingActiveSyncTimer) return;
  state.pendingActiveSyncTimer = setTimeout(() => {
    state.pendingActiveSyncTimer = null;
    const usePreserve = pendingSyncPreserveScroll;
    pendingSyncPreserveScroll = true;
    syncActiveChat({ preserveScroll: usePreserve }).catch(() => {});
  }, delayMs);
}
async function syncActiveChat({ preserveScroll = true, restoreSavedScroll = false } = {}) {
  const targetChatId = state.activeChatId;
  if (!targetChatId) return;
  const reqSeq = ++state.syncSeq;
  let chatsData;
  let activeData;
  try {
    [chatsData, activeData] = await Promise.all([
      api('/api/chats'),
      api(`/api/chats/${encodeURIComponent(targetChatId)}`),
    ]);
  } catch (err) {
    if (reqSeq !== state.syncSeq || state.activeChatId !== targetChatId) return;
    if (err?.status === 404 || /not found/i.test(String(err?.message || ''))) {
      delete state.scrollByChat[targetChatId];
      saveScrollByChatToStorage();
      if (loadSelectedChatId() === targetChatId) saveSelectedChatId(null);
      state.activeChatId = null;
      await loadChats();
      return;
    }
    throw err;
  }
  if (reqSeq !== state.syncSeq || state.activeChatId !== targetChatId) return;
  state.chats = chatsData.chats || [];
  if (chatsData.scheduler) state.scheduler = chatsData.scheduler;
  for (const c of state.chats) {
    if (c.runtime_state) state.chatRuntimeById[c.id] = c.runtime_state;
  }
  if (activeData.runtime_state) {
    state.chatRuntimeById[targetChatId] = activeData.runtime_state;
  }
  state.activeChat = activeData.chat;
  state.configuredIdentity = activeData.configured_identity || { assistant_name: null, user_name: null };
  state.turns = mergeInFlightOptimisticTurns({
    serverTurns: activeData.turns || [],
    optimisticMap: state.optimisticTurnsByChat,
    chatId: targetChatId,
  });
  for (const tr of state.turns) {
    state.turnFeedback[tr.id] = tr.feedback || null;
    state.turnFeedbackReason[tr.id] = tr.feedback_reason || null;
  }
  state.activeOwner = activeData.active_owner || null;
  state.workspaceGrant = activeData.workspace_grant || null;
  state.workspaceGitStatus = activeData.git_status ?? null;
  if (Array.isArray(activeData.deleted_files)) state.deletions = activeData.deleted_files;
  state.pendingPlans = activeData.pending_plans || [];
  syncDockAndBellBadge();
  state.plansByTurn = activeData.plans_by_turn || {};
  state.toolCallsByTurn = activeData.tool_calls_by_turn || {};
  state.pendingAttachments = activeData.pending_attachments || [];
  state.attachmentsByTurn = activeData.attachments_by_turn || {};
  state.queuePausedByChat[targetChatId] = Boolean(activeData.queue_paused);
  if (activeData.live_turn && activeData.live_turn.chat_id === targetChatId) {
    state.liveTurnsByChat[targetChatId] = activeData.live_turn;
    const lt = activeData.live_turn;
    if (lt.live_shell_outputs && typeof lt.live_shell_outputs === 'object') {
      state.liveShellOutputs = { ...state.liveShellOutputs, ...lt.live_shell_outputs };
    }
    const existingIdx = state.turns.findIndex((t) => t.id === lt.id);
    if (existingIdx !== -1) {
      state.turns[existingIdx] = {
        ...state.turns[existingIdx],
        assistant_text: lt.assistant_text || state.turns[existingIdx].assistant_text || '',
        thinking_text: lt.thinking_text || state.turns[existingIdx].thinking_text || '',
        status: lt.status === 'queued' ? 'streaming' : lt.status || state.turns[existingIdx].status,
        live_phase_label: lt.live_phase_label || null,
        disposition: {
          ...(state.turns[existingIdx].disposition || {}),
          ...(Array.isArray(lt.thinking_segments) && lt.thinking_segments.length > 0
            ? { thinking_segments: lt.thinking_segments }
            : {}),
          ...(Array.isArray(lt.progress_notes) && lt.progress_notes.length > 0
            ? { progress_notes: lt.progress_notes }
            : {}),
        },
      };
    } else if (lt.status === 'streaming') {
      state.turns.push({
        ...lt,
        disposition: {
          thinking_segments: Array.isArray(lt.thinking_segments) ? lt.thinking_segments : [],
          ...(Array.isArray(lt.progress_notes) && lt.progress_notes.length > 0
            ? { progress_notes: lt.progress_notes }
            : {}),
        },
      });
    }
  } else if (!isChatRunning(targetChatId)) {
    delete state.liveTurnsByChat[targetChatId];
  }
  if (Array.isArray(activeData.queue_items)) {
    const serverMapped = activeData.queue_items.map((sq) => ({
      id: sq.id,
      text: sq.text || '',
      attachmentIds: Array.isArray(sq.attachment_ids) ? sq.attachment_ids : [],
      attachmentNames: Array.isArray(sq.attachment_names) ? sq.attachment_names : [],
      createdAt: sq.created_at,
      globalSeq: sq.global_seq ?? sq.position,
      autoDispatch: Boolean(sq.auto_dispatch),
    }));
    state.queueByChat[targetChatId] = serverMapped;
    saveQueueToStorage();
  }
  if (!isChatRunning(targetChatId)) {
    state.planUiState = {};
    state.liveShellOutputs = {};
    clearTransientBanner('streaming_guard');
  }
  if (state.activeChat.provider === 'openrouter' && state.providerModels.openrouter.length === 0 && state.openRouterConfigured) {
    await refreshModels(false, 'openrouter');
  } else if (state.activeChat.provider === 'vool_cloud' && state.providerModels.vool_cloud.length === 0) {
    await refreshModels(false, 'vool_cloud');
  } else if (
    state.bootCompleted &&
    (state.activeChat.provider === 'ollama' || state.activeChat.routing_mode === 'vool_hybrid') &&
    !state.providerModelsFetched?.ollama
  ) {
    await refreshModels(false, 'ollama');
  } else if (
    state.bootCompleted &&
    state.activeChat.provider === 'local_openai' &&
    !state.providerModelsFetched?.local_openai
  ) {
    await refreshModels(false, 'local_openai');
  }
  renderExplorer();
  renderModelSelector();
  renderToolsHeader();
  renderDispatchQueue();
  renderPendingAttachments();
  renderTranscript({ preserveScroll, restoreSavedScroll });
  renderInspector();
  updateComposerState();
  await refreshWorkspaceSideData();
}
async function selectChat(chatId) {
  if (state.pendingActiveSyncTimer) {
    clearTimeout(state.pendingActiveSyncTimer);
    state.pendingActiveSyncTimer = null;
    pendingSyncPreserveScroll = true;
  }
  clearTransientBanner('streaming_guard');
  if (state.activeChatId && state.activeChatId !== chatId) {
    saveCurrentDraft();
    saveCurrentScroll(state.activeChatId);
  }
  state.activeChatId = chatId;
  const knownChat = (state.chats || []).find((c) => c.id === chatId);
  if (knownChat) state.activeChat = knownChat;
  saveSelectedChatId(chatId);
  state.unreadCompletedChats.delete(chatId);
  state.unreadFailedChats.delete(chatId);
  state.selectedPreviewPath = null;
  state.selectedPreviewData = null;
  state.userDetachedScroll = Boolean(state.scrollByChat[chatId]?.detached);
  restoreDraftForChat(chatId);
  renderExplorer();
  await syncActiveChat({ preserveScroll: false, restoreSavedScroll: true });
  if (state.activeView === 'chat' && !IS_EMBED) els.composerInput.focus();
}
async function createNewChat() {
  saveCurrentDraft();
  const prov = activeProvider() || state.settings?.default_provider || 'ollama';
  const preferredModel = state.activeChat?.selected_model || els.modelSelect.value || state.settings?.default_model || null;
  const data = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ provider: prov, selected_model: preferredModel }),
  });
  state.draftsByChat[data.chat.id] = '';
  saveDraftsToStorage();
  state.activeView = 'chat';
  applyShellLayout();
  await loadChats({ selectId: data.chat.id });
}
async function uploadFiles(fileList) {
  if (!fileList?.length) return;
  if (!state.activeChatId) await createNewChat();
  if (!state.activeChatId) return;
  const targetChatId = state.activeChatId;
  for (const file of Array.from(fileList)) {
    const lowerName = String(file.name || '').toLowerCase();
    const mime = String(file.type || '').toLowerCase();
    const isImg = mime.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i.test(lowerName);
    const isAv =
      mime.startsWith('audio/') ||
      mime.startsWith('video/') ||
      /\.(?:mp3|wav|m4a|ogg|flac|mp4|webm|mov)$/i.test(lowerName);
    const maxBytes = isAv ? 25 * 1024 * 1024 : isImg ? 20 * 1024 * 1024 : 15 * 1024 * 1024;
    if (typeof file.size === 'number' && file.size > maxBytes) {
      setBanner(
        `Attachment "${file.name}" (${formatBytes(file.size)}) exceeds the ${formatBytes(maxBytes)} size limit for this format.`,
        { isError: true },
      );
      continue;
    }
    state.uploadsInFlight = Math.max(0, Number(state.uploadsInFlight || 0)) + 1;
    renderPendingAttachments();
    updateComposerState();
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const res = await api(`/api/chats/${encodeURIComponent(targetChatId)}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name,
          mime_type: file.type || 'application/octet-stream',
          content_base64: btoa(bin),
        }),
      });
      if (res.attachment && state.activeChatId === targetChatId) {
        const existingIds = new Set((state.pendingAttachments || []).map((a) => a.id));
        if (!existingIds.has(res.attachment.id)) {
          state.pendingAttachments = [...(state.pendingAttachments || []), res.attachment];
        }
      }
    } catch (err) {
      const cleanMsg =
        err?.status === 413 || /413|too large|payload/i.test(String(err?.message || ''))
          ? `File exceeds the local upload size limit (${formatBytes(maxBytes)}).`
          : err.message;
      setBanner(`Attachment "${file.name}" failed: ${cleanMsg}`, { isError: true });
    } finally {
      state.uploadsInFlight = Math.max(0, Number(state.uploadsInFlight || 0) - 1);
      if (state.activeChatId === targetChatId) {
        renderPendingAttachments();
        updateComposerState();
      }
    }
  }
  if (state.activeChatId === targetChatId) {
    renderPendingAttachments();
    updateComposerState();
    if (!isChatRunning(targetChatId)) {
      await syncActiveChat({ preserveScroll: true });
    }
  }
}
function openDeleteDialog(chat) {
  els.deleteDialogBody.textContent = `Permanently delete "${chat.title}" and its local message history & attachments?`;
  els.deleteDialog.returnValue = '';
  els.deleteDialog.showModal();
  els.deleteDialog.addEventListener(
    'close',
    async () => {
      const choice = els.deleteDialog.returnValue;
      els.deleteDialog.returnValue = '';
      if (choice === 'confirm') {
        await api(`/api/chats/${encodeURIComponent(chat.id)}`, { method: 'DELETE' });
        delete state.draftsByChat[chat.id];
        saveDraftsToStorage();
        delete state.scrollByChat[chat.id];
        saveScrollByChatToStorage();
        delete state.queueByChat[chat.id];
        delete state.queuePausedByChat[chat.id];
        delete state.chatRuntimeById[chat.id];
        delete state.liveTurnsByChat[chat.id];
        state.unreadCompletedChats.delete(chat.id);
        state.unreadFailedChats.delete(chat.id);
        saveQueueToStorage();
        if (loadSelectedChatId() === chat.id) saveSelectedChatId(null);
        if (state.activeChatId === chat.id) state.activeChatId = null;
        await loadChats();
      }
    },
    { once: true },
  );
}
let activeRenameChat = null;
let renameSubmitting = false;
let renameTriggerEl = null;
function restoreRenameFocus(chatId = null) {
  if (renameTriggerEl && renameTriggerEl.isConnected) {
    renameTriggerEl.focus();
    renameTriggerEl = null;
    return;
  }
  renameTriggerEl = null;
  if (chatId) {
    const rowBtn = els.chatList?.querySelector(`.chat-item[data-chat-id="${CSS.escape(chatId)}"] .chat-item-main`);
    if (rowBtn) rowBtn.focus();
  }
}
if (els.renameInput) {
  els.renameInput.addEventListener('input', () => {
    els.renameInput.setCustomValidity('');
    els.renameInput.removeAttribute('aria-invalid');
  });
  els.renameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.stopPropagation();
      e.preventDefault();
      if (e.isComposing || e.keyCode === 229 || renameSubmitting) {
        return;
      }
      els.renameForm?.requestSubmit();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      if (!renameSubmitting) {
        els.renameDialog.close('cancel');
      }
    }
  });
}
if (els.renameCancelBtn) {
  els.renameCancelBtn.addEventListener('click', () => {
    if (renameSubmitting) return;
    els.renameDialog.close('cancel');
  });
}
if (els.renameForm) {
  els.renameForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (renameSubmitting || !activeRenameChat) return;
    const next = els.renameInput.value.trim();
    if (!next) {
      els.renameInput.setAttribute('aria-invalid', 'true');
      els.renameInput.setCustomValidity('Please enter a non-empty conversation title.');
      els.renameInput.reportValidity();
      els.renameInput.focus();
      return;
    }
    const targetChat = activeRenameChat;
    renameSubmitting = true;
    if (els.renameSaveBtn) els.renameSaveBtn.disabled = true;
    try {
      await api(`/api/chats/${encodeURIComponent(targetChat.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: next }),
      });
      activeRenameChat = null;
      els.renameDialog.close('save');
      await refreshChatsListOnly();
      restoreRenameFocus(targetChat.id);
    } catch (err) {
      setBanner(`Rename failed: ${err.message}`);
    } finally {
      renameSubmitting = false;
      if (els.renameSaveBtn) els.renameSaveBtn.disabled = false;
    }
  });
}
if (els.renameDialog) {
  els.renameDialog.addEventListener('cancel', (e) => {
    if (renameSubmitting) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();
  });
  els.renameDialog.addEventListener('close', () => {
    const returnVal = els.renameDialog.returnValue;
    const chatId = activeRenameChat?.id || null;
    els.renameDialog.returnValue = '';
    if (!renameSubmitting) {
      activeRenameChat = null;
      if (returnVal !== 'save') restoreRenameFocus(chatId);
    }
  });
}
function openRenameDialog(chat, triggerEl = null) {
  activeRenameChat = chat;
  renameTriggerEl = triggerEl || document.activeElement || null;
  renameSubmitting = false;
  els.renameInput.setCustomValidity('');
  els.renameInput.removeAttribute('aria-invalid');
  els.renameInput.value = chat.title || '';
  if (els.renameSaveBtn) els.renameSaveBtn.disabled = false;
  els.renameDialog.returnValue = '';
  els.renameDialog.showModal();
  els.renameInput.focus();
  els.renameInput.select();
}
async function openWorkspaceDialog() {
  if (!state.activeChat) return;
  const content = els.workspaceDialogContent;
  content.textContent = '';
  content.appendChild(
    makeEl(
      'div',
      { className: 'diag-box mono' },
      state.activeChat.workspace_root
        ? `Active root: ${state.activeChat.workspace_root}\nPermission mode: ${
            state.workspaceGrant
              ? `${state.workspaceGrant.mode === 'workspace_yolo' ? 'YOLO — this workspace' : 'Trust workspace'} (${(state.workspaceGrant.allowed_actions || []).join(', ')}) until ${state.workspaceGrant.expires_at}`
              : 'Ask (per-action confirmation before writes)'
          }`
        : `No folder bound yet.\nPrivate scratch folder base: ${state.paths?.workspace_base || '(private per-chat folder)'}`,
    ),
  );
  const modeField = makeEl('div', { className: 'field' });
  modeField.appendChild(makeEl('span', { className: 'field-label' }, 'Workspace permission mode (scoped strictly to this chat root; never shell or external paths)'));
  const modeGroup = makeEl('div', { className: 'workspace-mode-group' });
  const curMode = !state.workspaceGrant
    ? 'ask'
    : state.workspaceGrant.mode === 'workspace_yolo'
      ? 'workspace_yolo'
      : 'trust_workspace';
  const vaultDelCheck = document.createElement('input');
  vaultDelCheck.type = 'checkbox';
  vaultDelCheck.id = 'workspace-yolo-vault-delete';
  vaultDelCheck.checked = Boolean(state.workspaceGrant?.allow_vault_delete);
  const vaultDelLabel = makeEl('label', { className: 'field-inline' }, '');
  vaultDelLabel.append(vaultDelCheck, makeEl('span', {}, ' Also allow recoverable vault delete in YOLO'));
  const setGrantMode = async (nextMode) => {
    if (nextMode === 'ask') {
      await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}/workspace-grant`, { method: 'DELETE' });
    } else {
      await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}/workspace-grant`, {
        method: 'POST',
        body: JSON.stringify({
          mode: nextMode,
          allow_vault_delete: nextMode === 'workspace_yolo' && vaultDelCheck.checked,
        }),
      });
    }
    await syncActiveChat();
    openWorkspaceDialog();
  };
  for (const [key, label] of [
    ['ask', 'Ask (default)'],
    ['trust_workspace', 'Trust workspace'],
    ['workspace_yolo', 'YOLO — this workspace'],
  ]) {
    const btn = makeEl(
      'button',
      {
        type: 'button',
        className: `btn-sm workspace-mode-btn${curMode === key ? ' is-active' : ''}`,
        'data-workspace-mode': key,
      },
      label,
    );
    btn.addEventListener('click', () => setGrantMode(key));
    modeGroup.appendChild(btn);
  }
  modeField.append(modeGroup, vaultDelLabel);
  content.appendChild(modeField);
  const form = document.createElement('form');
  form.className = 'modal-form';
  const curWs = String(state.activeChat.workspace_root || '');
  const normWsSlash = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const wsNorm = normWsSlash(curWs), baseNorm = normWsSlash(state.paths?.workspace_base || '');
  const isInsideScratchBase = Boolean(curWs && baseNorm && (wsNorm.toLowerCase() === baseNorm.toLowerCase() || wsNorm.toLowerCase().startsWith(`${baseNorm.toLowerCase()}/`)));
  const isExternalBoundWs = Boolean(curWs && (!baseNorm ? !/\/workspaces\/chat-[a-z0-9_-]+$/i.test(wsNorm) : !isInsideScratchBase));
  const defaultScratchName = `chat-${state.activeChat.id.slice(-8)}`;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'text-input';
  input.id = 'workspace-folder-input';
  input.value = curWs && !isExternalBoundWs ? (curWs.split(/[\\/]+/).filter(Boolean).pop() || defaultScratchName) : defaultScratchName;
  const absInput = document.createElement('input');
  absInput.type = 'text';
  absInput.className = 'text-input';
  absInput.id = 'workspace-abs-input';
  absInput.value = isExternalBoundWs ? curWs : '';
  absInput.placeholder = 'Select or paste folder path (leave blank to use private scratch folder above)';
  const l1 = makeEl('label', { className: 'field' });
  l1.append(makeEl('span', { className: 'field-label' }, 'Private per-chat scratch folder name'), input);
  const l2 = makeEl('div', { className: 'field' });
  const absRow = makeEl('div', { className: 'folder-picker-row' });
  absRow.appendChild(absInput);
  if (isDesktopApp()) {
    const browseBtn = makeEl('button', { type: 'button', className: 'btn-sm', id: 'workspace-browse-btn' }, 'Browse Folder…');
    browseBtn.addEventListener('click', async () => {
      const picked = await pickNativeFolder({
        defaultPath: absInput.value.trim() || state.activeChat?.workspace_root || null,
        title: 'Choose a workspace folder for this chat',
      });
      if (picked) {
        absInput.value = picked;
      }
    });
    absRow.appendChild(browseBtn);
  }
  l2.append(
    makeEl('label', { className: 'field-label', htmlFor: 'workspace-abs-input' }, 'Or select/paste any folder on this machine (revokes prior edits grant)'),
    absRow,
  );
  const actions = makeEl('div', { className: 'modal-actions' });
  if (state.workspaceGrant) {
    const revokeBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Revoke workspace edits grant');
    revokeBtn.addEventListener('click', async () => {
      await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}/workspace-grant`, { method: 'DELETE' });
      await syncActiveChat();
      els.workspaceDialog.close();
    });
    actions.appendChild(revokeBtn);
  }
  const closeBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Close');
  closeBtn.addEventListener('click', () => els.workspaceDialog.close());
  actions.append(closeBtn, makeEl('button', { type: 'submit', className: 'btn-primary-sm' }, 'Use workspace'));
  form.append(l1, l2, actions);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const absPath = absInput.value.trim();
    const body = absPath ? { path: absPath, create: false } : { folder_name: input.value.trim() };
    try {
      await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}/workspace`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      await syncActiveChat();
      els.workspaceDialog.close();
    } catch (err) {
      setBanner(`Workspace change failed: ${err.message}`);
    }
  });
  content.appendChild(form);
  els.workspaceDialog.showModal();
}
async function renderMemoryView() {
  const content = els.memoryViewContent;
  content.textContent = '';
  try {
    const rulesRes = await api('/api/rules');
    const rules = Array.isArray(rulesRes.rules) ? rulesRes.rules : [];
    const activeCount = rules.filter((r) => r.enabled).length;
    const rulesSec = makeEl('section', { className: 'settings-group', id: 'global-rules-section' });
    rulesSec.appendChild(makeEl('h2', {}, `Global Rules (${activeCount} active)`));
    rulesSec.appendChild(
      makeEl(
        'p',
        { className: 'field-help' },
        'Global Rules are followed in every chat — both Local and Cloud (0 prompt tokens when empty). Local Memory (KYU — what VOOL remembers) below remains local-only under exclude_all. You can also tell VOOL "add this to my rules: …" in any chat.',
      ),
    );
    const ruleForm = document.createElement('form');
    ruleForm.className = 'global-rules-form';
    const ruleInput = makeEl('input', {
      type: 'text',
      id: 'global-rule-input',
      className: 'text-input',
      placeholder: 'e.g. Always answer in concise bullet points and ask before modifying files outside /tmp',
      maxlength: '400',
    });
    const ruleAddBtn = makeEl('button', { type: 'submit', id: 'global-rule-add-btn', className: 'btn-primary-sm' }, 'Add Rule');
    ruleForm.append(ruleInput, ruleAddBtn);
    const ruleErr = makeEl('div', { className: 'ext-error hidden', id: 'global-rule-error' });
    ruleForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      ruleErr.classList.add('hidden');
      const txt = ruleInput.value.trim();
      if (!txt) return;
      try {
        await api('/api/rules', { method: 'POST', body: JSON.stringify({ text: txt }) });
        await renderMemoryView();
      } catch (err) {
        ruleErr.textContent = err.message || 'Could not add rule.';
        ruleErr.classList.remove('hidden');
      }
    });
    rulesSec.append(ruleForm, ruleErr);
    const rulesList = makeEl('div', { className: 'global-rules-list', id: 'global-rules-list' });
    if (rules.length === 0) {
      rulesList.appendChild(
        makeEl('div', { className: 'field-help' }, 'No global rules set yet. Zero prompt tokens added.'),
      );
    } else {
      for (const rule of rules) {
        const row = makeEl('div', { className: `global-rule-row${rule.enabled ? '' : ' is-disabled'}` });
        row.dataset.ruleId = rule.id;
        row.appendChild(makeEl('span', { className: 'global-rule-text' }, rule.text));
        const rowActs = makeEl('div', { className: 'global-rule-actions' });
        const toggleBtn = makeEl(
          'button',
          { type: 'button', className: 'btn-sm' },
          rule.enabled ? 'Enabled' : 'Paused',
        );
        toggleBtn.dataset.ruleAction = 'toggle';
        toggleBtn.addEventListener('click', async () => {
          await api(`/api/rules/${encodeURIComponent(rule.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !rule.enabled }),
          });
          await renderMemoryView();
        });
        const delBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Remove');
        delBtn.dataset.ruleAction = 'delete';
        delBtn.addEventListener('click', async () => {
          await api(`/api/rules/${encodeURIComponent(rule.id)}`, { method: 'DELETE' });
          await renderMemoryView();
        });
        rowActs.append(toggleBtn, delBtn);
        row.appendChild(rowActs);
        rulesList.appendChild(row);
      }
    }
    rulesSec.appendChild(rulesList);
    content.appendChild(rulesSec);
  } catch {
  }
  if (state.labFlags?.continuity) {
    const profile = await api('/api/continuity/profile');
    const sg = profile.scaling_guarantees || {};
    const pol = profile.policies || {};
    const scaleSec = makeEl('section', { className: 'settings-group', id: 'o1-scaling-section' });
    scaleSec.appendChild(makeEl('h2', {}, 'Local Memory (KYU) — What VOOL Remembers'));
    scaleSec.appendChild(
      makeEl(
        'p',
        { className: 'field-help' },
        profile.storage_disclosure ||
          'Local explicit-only SQLite profile with O(1) prompt overhead regardless of total stored entries.',
      ),
    );
    const bar = makeEl('div', { className: 'o1-metrics-bar' });
    const addTile = (lbl, val, id) => {
      const t = makeEl('div', { className: 'o1-metric-tile', ...(id ? { id } : {}) });
      t.append(makeEl('span', { className: 'o1-metric-label' }, lbl), makeEl('span', { className: 'o1-metric-val' }, val));
      bar.appendChild(t);
    };
    addTile('Tier-1 Prefix Cap', `<= ${sg.tier1_max_core_prefs ?? 5} prefs (<= ${sg.tier1_max_chars ?? 400}c)`, 'o1-tile-tier1');
    addTile('Tier-2 On-Demand', `<= ${sg.tier2_max_retrieved_facts ?? 3} facts (0 on unrelated)`, 'o1-tile-tier2');
    addTile('Active Stored', String(sg.total_active_entries ?? (profile.entries || []).length), 'o1-tile-total');
    addTile('Indexed Tokens', String(sg.indexed_token_rows ?? 0), 'o1-tile-tokens');
    scaleSec.appendChild(bar);
    const polGrid = makeEl('div', { className: 'settings-grid' });
    const buildPolicySelect = (id, label, key, value, opts) => {
      const wrap = makeEl('label', { className: 'field' });
      wrap.appendChild(makeEl('span', { className: 'field-label' }, label));
      const sel = makeEl('select', { id, className: 'text-input' });
      for (const [v, text] of opts) {
        const o = makeEl('option', { value: v }, text);
        if (v === value) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', async () => {
        const res =
          key === 'cloud_memory_policy'
            ? await api('/api/continuity/cloud-consent', {
                method: 'POST',
                body: JSON.stringify(
                  sel.value === 'ordinary_only'
                    ? { action: 'grant', ttl_ms: 24 * 3600 * 1000 }
                    : { action: 'revoke' },
                ),
              })
            : await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ [key]: sel.value }) });
        state.settings = res.settings;
        await renderMemoryView();
      });
      wrap.appendChild(sel);
      return wrap;
    };
    polGrid.append(
      buildPolicySelect('policy-memory-select', 'Memory policy', 'memory_policy', pol.memory_policy || 'explicit_only', [
        ['off', 'Off (0 memory & 0 continuity schemas)'],
        ['explicit_only', 'Explicit only (default)'],
        ['opt_in_learning', 'Opt-in learning (user-confirmed)'],
      ]),
      buildPolicySelect('policy-followup-select', 'Follow-up policy', 'followup_policy', pol.followup_policy || 'ask_first', [
        ['off', 'Off'],
        ['ask_first', 'Ask first (default)'],
        ['opted_in_low_risk', 'Opted-in low-risk'],
      ]),
      buildPolicySelect('policy-cloud-mem-select', 'Cloud memory egress', 'cloud_memory_policy', pol.cloud_memory_policy || 'exclude_all', [
        ['exclude_all', 'Exclude all from cloud (default)'],
        ['ordinary_only', 'Allow ordinary preferences for cloud (opt-in)'],
      ]),
    );
    scaleSec.appendChild(polGrid);
    const consentRow = makeEl('div', { className: 'field-hint', id: 'cloud-consent-status-row' });
    if (pol.cloud_memory_consent_expired) {
      consentRow.textContent =
        'Cloud memory consent expired — reverted to exclude_all. Local memory is withheld from cloud providers until re-enabled.';
    } else if (pol.cloud_memory_policy === 'ordinary_only') {
      const expText = pol.cloud_memory_consent_expires_at
        ? `expires ${new Date(pol.cloud_memory_consent_expires_at).toLocaleString()}`
        : 'no expiry set';
      consentRow.textContent = `Scoped cloud consent active for ordinary preferences only (${expText}). Sensitive entries and follow-ups remain strictly local.`;
    } else {
      consentRow.textContent =
        'Default privacy active (exclude_all): cloud providers never receive local memory values, keys, existence, or counts.';
    }
    scaleSec.appendChild(consentRow);
    if (pol.cloud_memory_policy === 'ordinary_only') {
      const consentActions = makeEl('div', { className: 'modal-actions modal-actions-start' });
      const ttlBtn24 = makeEl('button', { type: 'button', className: 'btn-sm', id: 'cloud-consent-24h-btn' }, 'Scope for 24h');
      ttlBtn24.addEventListener('click', async () => {
        const res = await api('/api/continuity/cloud-consent', {
          method: 'POST',
          body: JSON.stringify({ action: 'grant', ttl_ms: 24 * 3600 * 1000 }),
        });
        state.settings = res.settings;
        await renderMemoryView();
      });
      const revokeBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm', id: 'cloud-consent-revoke-btn' }, 'Revoke cloud consent');
      revokeBtn.addEventListener('click', async () => {
        const res = await api('/api/continuity/cloud-consent', {
          method: 'POST',
          body: JSON.stringify({ action: 'revoke' }),
        });
        state.settings = res.settings;
        await renderMemoryView();
      });
      consentActions.append(ttlBtn24, revokeBtn);
      scaleSec.appendChild(consentActions);
    }
    const actRow = makeEl('div', { className: 'modal-actions modal-actions-start' });
    const exportBtn = makeEl('button', { type: 'button', className: 'btn-sm', id: 'export-profile-btn' }, 'Export Profile JSON');
    exportBtn.addEventListener('click', async () => {
      const exported = await api('/api/continuity/export');
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vool-goblin-profile-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setBanner('Exported profile JSON snapshot. Note: exported files are separate copies not erased by Forget/Reset.');
    });
    const resetBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm', id: 'reset-profile-btn' }, 'Reset Profile');
    resetBtn.addEventListener('click', async () => {
      const res = await api('/api/continuity/reset', { method: 'POST', body: '{}' });
      setBanner(res.transcript_and_export_note || 'Profile reset.');
      await renderMemoryView();
    });
    actRow.append(exportBtn, resetBtn);
    scaleSec.appendChild(actRow);
    content.appendChild(scaleSec);
    const addGroup = makeEl('section', { className: 'settings-group' });
    addGroup.appendChild(makeEl('h2', {}, 'Add Explicit Profile Entry'));
    const form = document.createElement('form');
    form.className = 'settings-grid';
    const keyIn = makeEl('input', { type: 'text', className: 'text-input', id: 'mem-key-input', placeholder: 'Key (e.g. user_name, project_hydra)', required: 'true' });
    const valIn = makeEl('input', { type: 'text', className: 'text-input', id: 'mem-value-input', placeholder: 'Value', required: 'true' });
    const catSel = makeEl('select', { className: 'text-input', id: 'mem-cat-select' });
    for (const c of ['core_preference', 'preference', 'user_fact', 'project', 'hardware_note', 'continuity_plan']) {
      catSel.appendChild(makeEl('option', { value: c }, c));
    }
    const sensSel = makeEl('select', { className: 'text-input', id: 'mem-sens-select' });
    sensSel.append(makeEl('option', { value: 'ordinary' }, 'ordinary'), makeEl('option', { value: 'sensitive' }, 'sensitive'));
    const addBtn = makeEl('button', { type: 'submit', className: 'btn-primary-sm', id: 'mem-save-btn' }, 'Save entry');
    form.append(keyIn, valIn, catSel, sensSel, addBtn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/continuity/memory', {
          method: 'POST',
          body: JSON.stringify({
            key: keyIn.value.trim(),
            value: valIn.value.trim(),
            category: catSel.value,
            sensitivity: sensSel.value,
          }),
        });
        await renderMemoryView();
      } catch (err) {
        setBanner(`Memory save refused: ${err.message}`);
      }
    });
    addGroup.appendChild(form);
    content.appendChild(addGroup);
    const entries = profile.entries || [];
    const list = makeEl('section', { className: 'settings-group', id: 'memory-entries-list' });
    list.appendChild(makeEl('h2', {}, `Active Profile Entries (${entries.length})`));
    if (!entries.length) {
      list.appendChild(makeEl('div', { className: 'field-help' }, 'No active profile entries stored.'));
    } else {
      for (const entry of entries) {
        const row = makeEl('div', { className: 'profile-card' });
        row.dataset.memoryKey = entry.key;
        const hdr = makeEl('div', { className: 'memory-entry-hdr' });
        const left = makeEl('div', { className: 'profile-badges' });
        left.append(
          makeEl('strong', {}, `${entry.key}: ${entry.value}`),
          makeEl('span', { className: 'pill-tag' }, entry.category || 'preference'),
          makeEl('span', { className: `pill-tag${entry.sensitivity === 'sensitive' ? ' is-sensitive' : ''}` }, entry.sensitivity || 'ordinary'),
        );
        const forgetBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Forget');
        forgetBtn.addEventListener('click', async () => {
          await api(`/api/continuity/memory/${encodeURIComponent(entry.key)}`, { method: 'DELETE' });
          await renderMemoryView();
        });
        hdr.append(left, forgetBtn);
        row.append(
          hdr,
          makeEl('div', { className: 'field-help mono' }, `Source: "${entry.source_quote}" · updated ${entry.updated_at}`),
        );
        list.appendChild(row);
      }
    }
    content.appendChild(list);
    const followups = profile.followups || [];
    const fupSec = makeEl('section', { className: 'settings-group', id: 'followups-section' });
    fupSec.appendChild(makeEl('h2', {}, `Opted-In Follow-Ups (${followups.length})`));
    if (!followups.length) {
      fupSec.appendChild(makeEl('div', { className: 'field-help' }, 'No follow-ups scheduled.'));
    } else {
      for (const f of followups) {
        const row = makeEl('div', { className: 'profile-card' });
        row.dataset.followupId = f.id;
        const hdr = makeEl('div', { className: 'memory-entry-hdr' });
        const left = makeEl('div', { className: 'profile-badges' });
        left.append(
          makeEl('strong', {}, f.subject),
          makeEl('span', { className: 'pill-tag' }, f.status),
          makeEl('span', { className: 'pill-tag' }, `due ${f.due_after}`),
        );
        const btns = makeEl('div', { className: 'profile-badges' });
        if (f.status === 'pending' || f.status === 'surfaced') {
          const doneBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Complete');
          doneBtn.addEventListener('click', async () => {
            await api(`/api/continuity/followups/${encodeURIComponent(f.id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'completed' }) });
            await renderMemoryView();
          });
          const canBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Cancel');
          canBtn.addEventListener('click', async () => {
            await api(`/api/continuity/followups/${encodeURIComponent(f.id)}`, { method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }) });
            await renderMemoryView();
          });
          btns.append(doneBtn, canBtn);
        }
        hdr.append(left, btns);
        row.appendChild(hdr);
        fupSec.appendChild(row);
      }
    }
    content.appendChild(fupSec);
    const sups = profile.suppressions || [];
    const supSec = makeEl('section', { className: 'settings-group', id: 'suppressions-section' });
    supSec.appendChild(makeEl('h2', {}, `Suppressed Topics ("Don't Ask Again") (${sups.length})`));
    const supForm = document.createElement('form');
    supForm.className = 'secret-row';
    const supIn = makeEl('input', { type: 'text', className: 'text-input', id: 'suppression-topic-input', placeholder: 'Topic to suppress (e.g. PC repair)', required: 'true' });
    const supBtn = makeEl('button', { type: 'submit', className: 'btn-sm', id: 'suppression-add-btn' }, 'Suppress topic');
    supForm.append(supIn, supBtn);
    supForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/continuity/suppressions', { method: 'POST', body: JSON.stringify({ topic_label: supIn.value.trim() }) });
      await renderMemoryView();
    });
    supSec.appendChild(supForm);
    for (const s of sups) {
      const row = makeEl('div', { className: 'profile-card' });
      const hdr = makeEl('div', { className: 'memory-entry-hdr' });
      hdr.appendChild(makeEl('span', { className: 'mono' }, `${s.topic_label} (${s.normalized_topic})`));
      const clrBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Clear');
      clrBtn.addEventListener('click', async () => {
        await api(`/api/continuity/suppressions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        await renderMemoryView();
      });
      hdr.appendChild(clrBtn);
      row.appendChild(hdr);
      supSec.appendChild(row);
    }
    content.appendChild(supSec);
  } else {
    const data = await api('/api/memory');
    content.appendChild(
      makeEl(
        'p',
        { className: 'field-help' },
        'Explicit owner-stated preferences only. Zero background extraction. Forgetting removes the active preference and does not erase past chat transcripts.',
      ),
    );
    const addGroup = makeEl('section', { className: 'settings-group' });
    addGroup.appendChild(makeEl('h2', {}, 'Add Explicit Preference'));
    const form = document.createElement('form');
    form.className = 'settings-grid';
    const keyIn = makeEl('input', { type: 'text', className: 'text-input', id: 'mem-key-input', placeholder: 'Key (e.g. preferred_report_section)', required: 'true' });
    const valIn = makeEl('input', { type: 'text', className: 'text-input', id: 'mem-value-input', placeholder: 'Value (e.g. Evidence)', required: 'true' });
    const addBtn = makeEl('button', { type: 'submit', className: 'btn-primary-sm' }, 'Save preference');
    form.append(keyIn, valIn, addBtn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await api('/api/memory', {
        method: 'POST',
        body: JSON.stringify({ key: keyIn.value.trim(), value: valIn.value.trim() }),
      });
      await renderMemoryView();
    });
    addGroup.appendChild(form);
    content.appendChild(addGroup);
    const list = makeEl('section', { className: 'settings-group', id: 'memory-entries-list' });
    list.appendChild(makeEl('h2', {}, `Active Preferences (${data.entries.length})`));
    if (!data.entries.length) {
      list.appendChild(makeEl('div', { className: 'field-help' }, 'No active personal preferences saved.'));
    } else {
      for (const entry of data.entries) {
        const row = makeEl('div', { className: 'approval-card' });
        row.dataset.memoryKey = entry.key;
        const hdr = makeEl('div', { className: 'memory-entry-hdr' });
        hdr.appendChild(makeEl('strong', {}, `${entry.key}: ${entry.value}`));
        const forgetBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Forget');
        forgetBtn.addEventListener('click', async () => {
          await api(`/api/memory/${encodeURIComponent(entry.key)}`, { method: 'DELETE' });
          await renderMemoryView();
        });
        hdr.appendChild(forgetBtn);
        row.append(
          hdr,
          makeEl('div', { className: 'field-help mono' }, `Source: "${entry.source_quote}" · updated ${entry.updated_at}`),
        );
        list.appendChild(row);
      }
    }
    content.appendChild(list);
  }
  if (state.labFlags?.selfAwareness) {
    try {
      const q = state.activeChatId ? `?chat_id=${encodeURIComponent(state.activeChatId)}` : '';
      const selfData = await api(`/api/self-awareness${q}`);
      const selfSec = makeEl('section', { className: 'settings-group', id: 'self-awareness-section' });
      selfSec.appendChild(makeEl('h2', {}, 'Live Runtime Self-Awareness (Authoritative — Not Memory)'));
      selfSec.appendChild(
        makeEl(
          'p',
          { className: 'field-help' },
          'Inspected live on demand via system_info(scope="self") with 0 extra tool schemas and 0 static prompt bloat.',
        ),
      );
      selfSec.appendChild(makeEl('pre', { className: 'diag-pre mono', id: 'self-awareness-pre' }, JSON.stringify(selfData.self, null, 2)));
      content.appendChild(selfSec);
    } catch {
    }
  }
}
function updateProviderStatusPill() {
  const applyPill = (pill, labelEl, cls, label, title) => {
    if (!pill || !labelEl) return;
    pill.classList.remove('is-ok', 'is-warn', 'is-err', 'is-pending');
    pill.classList.add(cls);
    labelEl.textContent = label;
    pill.title = title;
  };
  const prov = activeProvider();
  const storageDesc = state.secretsStatus?.storage || 'OS Keychain';
  const orCount = (state.providerModels.openrouter || []).length;
  const ollamaCount = (state.providerModels.ollama || []).filter((m) => !m.is_embedding).length;
  const localOpenAiCount = (state.providerModels.local_openai || []).filter((m) => !m.is_embedding).length;
  const vcFact = getVoolSparkFactState(), vcInactive = vcFact !== 'active' && vcFact !== 'error';
  els.providerStatusPill?.classList.toggle('hidden', prov === 'vool_cloud' && vcInactive);
  if (prov === 'vool_cloud') {
    if (vcFact === 'error') applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-err', t('topbar.status.error'), `VOOL Spark error: ${state.voolCloudError}`);
    else if (vcInactive) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-warn', 'Get VOOL Spark', 'Click to open VOOL Spark');
    else { const pqReady = Boolean(state.postQuantum?.pq_tls_supported); applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', pqReady ? t('topbar.status.ready_pq') : t('topbar.status.connected'), `VOOL Spark active (${storageDesc}) · VOOL Mind ready · PQ-TLS · Local Memory (KYU) scrubbed by default`); }
  } else if (prov === 'openrouter') {
    if (!state.openRouterConfigured) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-warn', t('topbar.status.key_needed'), 'OpenRouter API key not set — click to add it in Settings');
    else if (state.openRouterError) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-err', t('topbar.status.error'), `OpenRouter error: ${state.openRouterError} (click to retry)`);
    else { const mInfo = orCount > 0 ? ` · ${orCount} models loaded` : '', pqReady = Boolean(state.postQuantum?.pq_tls_supported); applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', pqReady ? t('topbar.status.ready_pq') : t('topbar.status.connected'), pqReady ? `TLS 1.3 · Post-Quantum Hybrid Key Exchange (X25519MLKEM768 · NIST FIPS 203) — Protects cloud prompts against Harvest-Now-Decrypt-Later capture · OpenRouter (${storageDesc})${mInfo}` : `OpenRouter connected (${storageDesc})${mInfo} · Click to refresh`); }
  } else if (applyDirectProviderStatusPill(prov, applyPill, storageDesc)) {
    // Direct BYOK provider status pill applied
  } else if (prov === 'local_openai') {
    const engineName = state.localOpenAiUrl.includes(':1234') ? 'LM Studio' : 'Local Server';
    if (state.localOpenAiOk && localOpenAiCount > 0) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', t('topbar.status.ready'), `100% Local Loopback (127.0.0.1) — Zero internet egress; immune to network Harvest-Now-Decrypt-Later capture · ${engineName} (${state.localOpenAiUrl}) · ${localOpenAiCount} model${localOpenAiCount === 1 ? '' : 's'}`);
    else if (state.localOpenAiOk) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-warn', t('topbar.status.no_model'), `Local server (${state.localOpenAiUrl}) running with 0 models loaded · Click to refresh`);
    else applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-err', t('topbar.status.offline'), `LM Studio / llama-server unreachable (${state.localOpenAiUrl}) · Click to retry`);
  } else {
    const ver = state.ollamaVersion ? ` v${state.ollamaVersion}` : '';
    if (state.ollamaOk) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', t('topbar.status.ready'), `100% Local Loopback (127.0.0.1) — Zero internet egress; immune to network Harvest-Now-Decrypt-Later capture · Local Ollama${ver} · ${ollamaCount} chat model${ollamaCount === 1 ? '' : 's'}`);
    else if (isHybridWithUsableSpark()) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-ok', 'VOOL Mind Ready', 'VOOL Hybrid · VOOL Spark cloud active (Local Ollama engine idle — click to wake)');
    else if (state.ollamaError) applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-err', t('topbar.status.offline'), `Local Ollama unreachable: ${state.ollamaError} · Click to retry`);
    else applyPill(els.providerStatusPill, els.providerStatusLabel, 'is-pending', t('topbar.status.checking'), 'Checking local Ollama connection…');
  }
  if (state.openRouterConfigured) {
    applyPill(
      els.orSettingsStatusPill,
      els.orSettingsStatusLabel,
      'is-ok',
      'Connected',
      `OpenRouter API key saved in ${storageDesc}`,
    );
  } else {
    applyPill(
      els.orSettingsStatusPill,
      els.orSettingsStatusLabel,
      'is-warn',
      'Not set',
      'No OpenRouter API key saved yet',
    );
  }
}
const SECRET_PROVIDER_CATALOG = [
  { key: 'vool_cloud_token', label: 'VOOL Spark', shortLabel: 'VOOL Spark (vool_cp_…)', statusField: 'vool_cloud_token', placeholder: 'vool_cp_… (saved safely in OS Keychain)' },
  { key: 'openrouter_api_key', label: 'OpenRouter Cloud', shortLabel: 'OpenRouter Cloud (300+ Models)', statusField: 'openrouter_api_key', placeholder: 'sk-or-v1-… (saved safely in OS Keychain)' },
  { key: 'exa_api_key', label: 'Exa AI Search', shortLabel: 'Exa AI Search (Neural Highlights)', statusField: 'exa_api_key', placeholder: 'Exa API key (saved safely in OS Keychain)' },
  { key: 'brave_search_api_key', label: 'Brave Search', shortLabel: 'Brave Search API (Web)', statusField: 'brave_search_api_key', placeholder: 'BSA… Brave Search API key (OS Keychain)' },
  { key: 'tavily_api_key', label: 'Tavily Search', shortLabel: 'Tavily Search API (Web)', statusField: 'tavily_api_key', placeholder: 'tvly-… Tavily Search API key (OS Keychain)' },
  { key: 'ext:fal-media:FAL_KEY', label: 'Fal.ai Media', shortLabel: 'Fal.ai Media API (Images/Video)', statusField: 'fal_media_key', placeholder: 'key_id:key_secret (Blind Skill Vault)' },
  { key: 'phone_telegram_bot_token', label: 'Telegram Bot', shortLabel: 'Telegram Bot Token (Phone Push)', statusField: 'phone_telegram_bot_token', placeholder: '123456789:ABC-… (OS Keychain)' },
  { key: 'custom_ext', label: 'Custom Skill Key', shortLabel: 'Custom Skill Secret (ext:skill:VAR)', statusField: null, placeholder: 'Secret value (stored in Blind Skill Vault · 0 external calls)' },
];
function resolveDirectLocalServerDownloadUrl(advice = state.hardwareAdvice) {
  if (advice?.links?.lmstudio_binary) return advice.links.lmstudio_binary;
  const ua = navigator.userAgent || '';
  if (/Mac/i.test(ua)) return 'https://lmstudio.ai/download/latest/darwin/arm64';
  if (/Linux/i.test(ua)) return 'https://lmstudio.ai/download/latest/linux/x64';
  if (/Win/i.test(ua)) return 'https://lmstudio.ai/download/latest/win32/x64';
  return 'https://github.com/ggml-org/llama.cpp/releases/latest';
}
function renderSettingsModelStorageBox() {
  const box = $id('settings-model-storage-box');
  if (!box) return;
  box.textContent = '';
  const storageDrives = (Array.isArray(state.modelStorage?.storage_drives) && state.modelStorage.storage_drives.length > 0 ? state.modelStorage.storage_drives : state.setupScanResult?.storage_drives) || [];
  if (!storageDrives.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const activeWarn = state.modelStorage?.active_models_drive_warning ?? state.setupScanResult?.active_models_drive_warning ?? null;
  const recDrive = storageDrives.find((d) => d.recommended) || storageDrives.find((d) => !d.is_slow_hdd) || storageDrives[0];
  const activeDrive = storageDrives.find((d) => d.is_active) || null;
  let chosenDir = (state.setupSelectedModelsDir && storageDrives.some((d) => d.models_dir === state.setupSelectedModelsDir) ? state.setupSelectedModelsDir : '') || state.modelStorage?.active_models_dir || activeDrive?.models_dir || recDrive?.models_dir || '';
  state.setupSelectedModelsDir = chosenDir;
  const pickerRow = makeEl('div', { className: 'setup-drive-picker-row' });
  pickerRow.appendChild(makeEl('label', { className: 'field-label', attrs: { for: 'settings-model-drive-select' } }, 'Local Model Storage Drive'));
  const driveSel = makeEl('select', { className: 'text-input mono setup-drive-select', attrs: { id: 'settings-model-drive-select', 'aria-label': 'Select local model storage drive' } });
  for (const drv of storageDrives) {
    const opt = makeEl('option', { value: drv.models_dir }, drv.label || `${drv.models_dir} · ${drv.media_type}`);
    if (drv.models_dir === chosenDir) opt.selected = true;
    driveSel.appendChild(opt);
  }
  pickerRow.appendChild(driveSel);
  box.appendChild(pickerRow);
  const hddWarnBanner = makeEl('div', { className: 'setup-hdd-warning-banner hidden', attrs: { id: 'settings-hdd-warning-banner', role: 'alert' } });
  const hddWarnText = makeEl('span', { className: 'setup-hdd-warning-text' });
  hddWarnBanner.appendChild(hddWarnText);
  const statusEl = makeEl('p', { className: 'field-help mono', attrs: { id: 'settings-model-drive-status', role: 'status', 'aria-live': 'polite' } });
  const syncWarn = (dirVal, serverWarn = undefined) => {
    const curEntry = storageDrives.find((d) => d.models_dir === dirVal) || null;
    const effWarn = curEntry?.is_slow_hdd ? (curEntry.warning || serverWarn || activeWarn) : (serverWarn !== undefined ? serverWarn : null);
    const showWarn = Boolean(curEntry?.is_slow_hdd || effWarn);
    hddWarnBanner.classList.toggle('hidden', !showWarn);
    if (showWarn) hddWarnText.textContent = `⚠️ ${effWarn || 'Spinning HDD selected — model cold loads take ~60–115s vs ~14s on SSD. Switch to SSD for 5× faster startup.'}`;
  };
  const applyDriveChoice = async (nextDir) => {
    if (!nextDir) return;
    chosenDir = nextDir; driveSel.value = nextDir; state.setupSelectedModelsDir = nextDir; state.setupUserPickedDrive = true;
    syncWarn(nextDir); statusEl.textContent = `Saving preferred model storage drive (${nextDir})…`;
    try {
      const res = await api('/api/setup/model-storage-drive', { method: 'POST', body: JSON.stringify({ models_dir: nextDir }) });
      state.modelStorage = { storage_drives: res.storage_drives || storageDrives, active_models_dir: res.active_models_dir || nextDir, active_models_drive_warning: res.active_models_drive_warning || null };
      if (state.setupScanResult) Object.assign(state.setupScanResult, state.modelStorage);
      syncWarn(nextDir, res.active_models_drive_warning || null);
      statusEl.textContent = `✓ Preferred local model storage saved: ${res.models_dir || nextDir}${res.restarted ? ' (local Ollama restarted on selected drive)' : ''}.`;
      if (isZeroModelSetupState()) renderTranscript({ preserveScroll: true });
    } catch (err) { statusEl.textContent = `✗ ${err?.message || 'Failed updating model storage drive.'}`; }
  };
  if (recDrive && !recDrive.is_slow_hdd) {
    const fastSwitchBtn = makeEl('button', { className: 'btn-primary-sm', attrs: { type: 'button', id: 'settings-switch-ssd-btn', 'data-action': 'switch-recommended-ssd' } }, `Switch to ${recDrive.drive} ${recDrive.media_type} ★`);
    fastSwitchBtn.addEventListener('click', () => applyDriveChoice(recDrive.models_dir));
    hddWarnBanner.appendChild(fastSwitchBtn);
  }
  driveSel.addEventListener('change', () => applyDriveChoice(driveSel.value));
  syncWarn(chosenDir, activeWarn);
  box.append(hddWarnBanner, statusEl);
}
function renderSettingsLocalServerInstallRow(localServerReady) {
  const row = document.getElementById('settings-local-server-install-row');
  if (!row) return;
  row.textContent = '';
  if (localServerReady) { row.classList.add('hidden'); return; }
  ensureHardwareAdviceLoaded();
  row.classList.remove('hidden');
  const installedApps = Array.isArray(state.setupScanResult?.installed_apps) ? state.setupScanResult.installed_apps : [];
  const lmInstalled = installedApps.find((a) => a.engine === 'lmstudio');
  row.appendChild(makeEl('span', { className: 'setup-rec-note' }, 'Want optional Apple MLX / llama.cpp Local Server (:1234 / :8080)?'));
  if (lmInstalled) {
    const startBtn = makeEl('button', { className: 'btn-sm', attrs: { type: 'button' } }, `▶ Start Installed ${lmInstalled.name}`);
    startBtn.addEventListener('click', () => startInstalledEngineFromCard('lmstudio'));
    row.appendChild(startBtn);
  } else {
    const directUrl = resolveDirectLocalServerDownloadUrl(state.hardwareAdvice);
    const dlTxt = directUrl.includes('/darwin/arm64') ? '⬇ Direct Download LM Studio (.dmg · :1234) ↗' : directUrl.includes('/linux/') ? '⬇ Direct Download LM Studio (.AppImage · :1234) ↗' : '⬇ Direct Download Local Server (:1234 / :8080) ↗';
    row.appendChild(makeEl('a', { className: 'setup-link-chip', attrs: { href: directUrl, target: '_blank', rel: 'noopener noreferrer' } }, dlTxt));
  }
  const checkBtn = makeEl('button', { className: 'btn-sm', attrs: { type: 'button', id: 'settings-probe-local-server-btn' } }, '↻ Check Server (:1234 / :8080)');
  checkBtn.addEventListener('click', async () => {
    await refreshModels(true, 'local_openai'); syncProviderSelectLabels();
    setBanner(state.localOpenAiOk ? `Connected to Local Server (${state.localOpenAiUrl}) — you can now select it as default!` : `No server running on ${state.localOpenAiUrl || '127.0.0.1:1234/v1'} yet — install/start it and click Check Server.`);
  });
  row.appendChild(checkBtn);
}
function syncProviderSelectLabels() {
  const ollamaCount = (state.providerModels.ollama || []).filter((m) => !m.is_embedding).length;
  const localOpenAiCount = (state.providerModels.local_openai || []).filter((m) => !m.is_embedding).length;
  const localServerReady = Boolean(state.localOpenAiOk && localOpenAiCount > 0);
  const topOllamaOpt = els.providerSelect?.querySelector('option[value="ollama"]');
  const topLocalOpt = els.providerSelect?.querySelector('option[value="local_openai"]');
  const topHybridOpt = els.providerSelect?.querySelector('option[value="vool_hybrid"]');
  const topVcOpt = els.providerSelect?.querySelector('option[value="vool_cloud"]');
  const topOrOpt = els.providerSelect?.querySelector('option[value="openrouter"]');
  if (topVcOpt) topVcOpt.textContent = getVoolSparkSelectLabel();
  if (topHybridOpt) {
    const hasAnyLocal = (state.ollamaOk && ollamaCount > 0) || localServerReady;
    const bothReady = hasAnyLocal && isVoolSparkUsable();
    topHybridOpt.hidden = !(bothReady || state.activeChat?.routing_mode === 'vool_hybrid');
    topHybridOpt.textContent = bothReady ? 'VOOL Hybrid ($0 Local + VOOL Mind · Ready)' : 'VOOL Hybrid (Local $0 + VOOL Mind)';
  }
  if (topOllamaOpt) topOllamaOpt.textContent = state.ollamaOk && ollamaCount > 0 ? `Local Ollama (${ollamaCount} ready)` : 'Local Ollama';
  if (topLocalOpt) topLocalOpt.textContent = localServerReady ? `Local Server :1234/:8080 (${localOpenAiCount} ready)` : state.localOpenAiOk ? 'Local Server :1234/:8080 (0 models)' : 'Local Server :1234/:8080 (Not running)';
  if (topOrOpt) topOrOpt.textContent = state.openRouterConfigured ? 'OpenRouter (Cloud)' : 'OpenRouter (Cloud · Add key)';
  if (els.settingDefaultProvider) {
    const setOllama = els.settingDefaultProvider.querySelector('option[value="ollama"]');
    const setLocal = els.settingDefaultProvider.querySelector('option[value="local_openai"]');
    const setVc = els.settingDefaultProvider.querySelector('option[value="vool_cloud"]');
    const setOr = els.settingDefaultProvider.querySelector('option[value="openrouter"]');
    if (setVc) setVc.textContent = isVoolSparkUsable() ? 'VOOL Spark — Active (VOOL Mind · Saved in Keychain)' : `${getVoolSparkSelectLabel()} (Zero Keys · $5 / $15)`;
    if (setOllama) setOllama.textContent = state.ollamaOk && ollamaCount > 0 ? `Local Ollama — Ready (${ollamaCount} local model${ollamaCount === 1 ? '' : 's'} installed)` : 'Local Ollama (private, on your device)';
    if (setLocal) {
      setLocal.disabled = !(localServerReady || state.settings?.default_provider === 'local_openai');
      setLocal.textContent = localServerReady ? `Local Server (:1234 / :8080) — Ready (${localOpenAiCount} model${localOpenAiCount === 1 ? '' : 's'})` : 'Local Server (:1234 / :8080) — Not running (start server first to set as default)';
    }
    if (setOr) {
      setOr.disabled = !(state.openRouterConfigured || state.settings?.default_provider === 'openrouter');
      setOr.textContent = state.openRouterConfigured ? 'OpenRouter Cloud — Ready (API key saved in Keychain)' : 'OpenRouter Cloud — Save an OpenRouter key below first';
    }
    const hintEl = document.getElementById('setting-default-provider-hint');
    if (hintEl) hintEl.textContent = !localServerReady ? 'Local Ollama is your active 1-click local engine. Advanced Local Server (:1234 / :8080) unlocks automatically whenever a local server is running.' : 'Choose whether new chats start privately on your computer or use OpenRouter cloud models.';
    renderSettingsLocalServerInstallRow(localServerReady);
  }
  syncDirectProviderLabelsAndCard();
}
function getSelectedSettingsSecretKey() {
  const rawSel = els.secretProviderSelect?.value || 'openrouter_api_key';
  return rawSel === 'custom_ext' ? (els.secretCustomExtName?.value || '').trim() : rawSel;
}
function isSecretConfiguredInStatus(secretKey) {
  const st = state.secretsStatus;
  if (!st || !secretKey) return false;
  if (secretKey === 'ext:fal-media:FAL_KEY') return Boolean(st.fal_media_key || (st.configured_extension_keys || []).includes(secretKey));
  return secretKey.startsWith('ext:') ? Boolean((st.configured_extension_keys || []).includes(secretKey)) : Boolean(st[secretKey]);
}
function syncSelectedSecretProviderUi() {
  const rawSel = els.secretProviderSelect?.value || 'openrouter_api_key';
  const spec = SECRET_PROVIDER_CATALOG.find((p) => p.key === rawSel) || SECRET_PROVIDER_CATALOG[0];
  els.secretCustomExtName?.classList.toggle('hidden', rawSel !== 'custom_ext');
  const isSaved = isSecretConfiguredInStatus(getSelectedSettingsSecretKey());
  if (els.openRouterKeyInput) els.openRouterKeyInput.placeholder = isSaved ? `Saved in ${state.secretsStatus?.storage || 'OS Keychain'} — paste new key to replace` : spec.placeholder;
  if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = '';
}
function renderConfiguredKeyPills() {
  const host = els.configuredKeysPills, st = state.secretsStatus;
  if (!host || !st) return;
  host.textContent = '';
  for (const item of SECRET_PROVIDER_CATALOG.filter((p) => p.key !== 'custom_ext')) {
    const saved = isSecretConfiguredInStatus(item.key);
    const pill = makeEl('button', { type: 'button', className: `configured-key-pill${saved ? ' is-saved' : ''}`, attrs: { title: `Select ${item.label} in the key bar above` } }, `${saved ? '✓' : '○'} ${item.label}: ${saved ? 'Saved in Keychain' : 'Not set'}`);
    pill.addEventListener('click', () => { if (els.secretProviderSelect) { els.secretProviderSelect.value = item.key; syncSelectedSecretProviderUi(); els.openRouterKeyInput?.focus(); } });
    host.appendChild(pill);
  }
}
async function verifyAndSaveExplicitSecret({ secretKey, rawValue, statusNode = null } = {}) {
  const cleanKey = String(secretKey || '').trim();
  const cleanVal = String(rawValue || '').trim();
  if (!cleanKey) {
    const msg = 'Enter a valid skill secret name like ext:my-skill:API_KEY first.';
    if (statusNode) statusNode.textContent = msg;
    else setBanner(msg);
    return false;
  }
  if (!cleanVal) {
    const msg = 'Paste a key value first.';
    if (statusNode) statusNode.textContent = msg;
    else setBanner(msg);
    return false;
  }
  if (statusNode) statusNode.textContent = 'Testing key solely against selected provider…';
  try {
    const vRes = await api('/api/secrets/verify', {
      method: 'POST',
      body: JSON.stringify({ key: cleanKey, value: cleanVal }),
    });
    if (!vRes?.valid) {
      const failMsg = vRes?.status_label || '✗ Key rejected by selected provider.';
      if (statusNode) statusNode.textContent = failMsg;
      else setBanner(failMsg);
      return false;
    }
    let pinPayload = {};
    const replacesExistingExt = cleanKey.startsWith('ext:') && isSecretConfiguredInStatus(cleanKey);
    if (replacesExistingExt && (state.actionPinConfigured || PROTECTED_WALLET_KEY_RE.test(cleanKey))) {
      const setPinMode = !state.actionPinConfigured;
      const pinRes = await promptActionPinModal({
        titleText: `Action PIN required to replace ${cleanKey}`,
        descText: setPinMode
          ? 'Create a 4–6 digit Action PIN to replace this protected Blind Skill Vault key.'
          : 'Enter your 4–6 digit Action PIN to overwrite this existing Blind Skill Vault key.',
        setPinMode,
      });
      if (!pinRes?.pin) {
        if (statusNode) statusNode.textContent = 'Cancelled — existing key left untouched.';
        return false;
      }
      pinPayload = { action_pin: pinRes.pin, ...(pinRes.setActionPin ? { set_action_pin: true } : {}) };
    }
    const res = await api('/api/secrets', {
      method: 'POST',
      body: JSON.stringify({ key: cleanKey, value: cleanVal, ...pinPayload }),
    });
    state.secretsStatus = res.secrets_status;
    if (res.settings) state.settings = res.settings;
    updateSecretsStatusUi();
    if (cleanKey === 'openrouter_api_key') {
      await refreshModels(true, 'openrouter').catch(() => {});
    } else if (isDirectProvider(cleanKey.replace(/_api_key$/, ''))) {
      await refreshModels(true, cleanKey.replace(/_api_key$/, '')).catch(() => {});
    } else if (cleanKey === 'ext:fal-media:FAL_KEY') {
      await loadExtensionsPanel().catch(() => {});
    }
    const okMsg = `${vRes.status_label} · Saved in ${res.storage || 'OS Keychain'}`;
    if (statusNode) statusNode.textContent = okMsg;
    setBanner(okMsg);
    renderTranscript({ preserveScroll: true });
    return true;
  } catch (err) {
    const errMsg = `✗ ${err?.message || 'Failed saving key'}`;
    if (statusNode) statusNode.textContent = errMsg;
    else setBanner(errMsg);
    return false;
  }
}
function updateSecretsStatusUi() {
  const st = state.secretsStatus;
  if (!st) return;
  const hasOr = Boolean(st.openrouter_api_key);
  const savedCount = ['openrouter_api_key', 'exa_api_key', 'brave_search_api_key', 'tavily_api_key', 'ext:fal-media:FAL_KEY', 'phone_telegram_bot_token'].filter((k) => isSecretConfiguredInStatus(k)).length;
  els.openRouterKeyStatus.textContent = `Stored in ${st.storage} (${savedCount} provider key${savedCount === 1 ? '' : 's'} saved) — VOOL checks only the exact provider you pick above.`;
  state.openRouterConfigured = hasOr;
  state.voolCloudConfigured = Boolean(st.vool_cloud_token);
  syncSelectedSecretProviderUi(); renderConfiguredKeyPills(); renderVoolCloudFuelPill();
  if (state.voolCloudConfigured && !state.voolCloudPass) refreshVoolCloudFuelStatus().catch(() => {});
  if (els.phonePushStatus) {
    const hasNtfy = Boolean(st.phone_ntfy_topic), hasTg = Boolean(st.phone_telegram_bot_token && st.phone_telegram_chat_id);
    els.phonePushStatus.textContent = `Keychain status (${st.storage}): ntfy topic ${hasNtfy ? 'saved' : 'not set'} · Telegram ${hasTg ? 'saved' : 'not set'}.`;
  }
  if (els.phoneNtfyTopicInput) els.phoneNtfyTopicInput.placeholder = st.phone_ntfy_topic ? 'Saved in Keychain — paste to replace' : 'ntfy secret topic (saved in OS Keychain)';
  if (els.phoneTgTokenInput) els.phoneTgTokenInput.placeholder = st.phone_telegram_bot_token ? 'Bot token saved in Keychain' : 'Telegram Bot Token (OS Keychain)';
  if (els.phoneTgChatInput) els.phoneTgChatInput.placeholder = st.phone_telegram_chat_id ? 'Chat ID saved in Keychain' : 'Telegram Chat ID (OS Keychain)';
  updateProviderStatusPill(); syncProviderSelectLabels(); renderSettingsKeyAssistHost();
}
function applySettingsTabUi() {
  const sq = state.settingsFilter.trim().toLowerCase(), prefix = t('settings.heading_prefix');
  const labels = { model: t('settings.tab.model'), tools: t('settings.tab.tools'), extensions: t('settings.tab.extensions'), privacy: t('settings.tab.privacy'), diagnostics: t('settings.tab.diagnostics') };
  els.settingsViewHeading.textContent = sq ? `${prefix} · "${sq}"` : `${prefix} · ${labels[state.activeSettingsTab] || t('settings.tab.model')}`;
  els.railExtensionsBtn?.classList.toggle('is-active', state.activeView === 'settings' && state.activeSettingsTab === 'extensions');
  els.railSettingsBtn?.classList.toggle(
    'is-active',
    state.activeView === 'settings' && state.activeSettingsTab !== 'extensions',
  );
  for (const tab of document.querySelectorAll('.fb-set-tab')) {
    const active = tab.dataset.setTab === state.activeSettingsTab;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const panel of document.querySelectorAll('[data-set-panel]')) {
    if (sq) {
      const matches = panel.textContent.toLowerCase().includes(sq);
      panel.classList.toggle('hidden', !matches);
      for (const det of panel.querySelectorAll('details.settings-disclosure')) {
        if (det.textContent.toLowerCase().includes(sq)) det.open = true;
      }
    } else {
      panel.classList.toggle('hidden', panel.dataset.setPanel !== state.activeSettingsTab);
    }
  }
}
let _settingsFetchGen = 0;
function applySettingsToFormControls(s, dirtyIds = null) {
  if (!s) return;
  const setVal = (el, val) => { if (el && (!dirtyIds || !dirtyIds.has(el.id))) el.value = val; };
  const setChk = (el, val) => { if (el && (!dirtyIds || !dirtyIds.has(el.id))) el.checked = Boolean(val); };
  setVal(els.settingDefaultProvider, s.default_provider || 'ollama');
  if (els.settingDefaultModel && (!dirtyIds || !dirtyIds.has(els.settingDefaultModel.id))) {
    els.settingDefaultModel.textContent = '';
    els.settingDefaultModel.appendChild(makeEl('option', { value: '' }, '(First available local model)'));
    for (const m of (state.providerModels.ollama || []).filter((x) => !x.is_embedding)) {
      const opt = makeEl('option', { value: m.name }, m.name);
      if (m.name === s.default_model) opt.selected = true;
      els.settingDefaultModel.appendChild(opt);
    }
  }
  setVal(els.settingTemperature, s.temperature ?? 0.7);
  setVal(els.settingMaxOutput, s.max_output_tokens ?? '');
  setVal(els.settingUiLanguage, s.ui_language || 'en');
  setVal(els.settingTheme, s.theme || 'system');
  setVal(els.settingAppearanceAccent, s.appearance_accent || 'amber');
  setVal(els.settingAppearanceDensity, s.appearance_density || 'comfortable');
  setVal(els.settingAppearanceFontScale, String(s.appearance_font_scale || 100));
  setVal(els.settingSystemPrompt, s.system_prompt || '');
  setChk(els.settingShowThinking, s.show_thinking !== false);
  setVal(els.settingThinkMode, s.think_mode || 'auto');
  setChk(els.settingDefaultTools, s.default_tools_enabled !== false);
  setChk(els.settingWebAccess, s.web_access_enabled !== false);
  setVal(els.settingSearchAdapter, s.web_search_adapter || 'public_default');
  setVal(els.settingSearchEndpoint, s.web_search_endpoint || '');
  setVal(els.settingMaxToolSteps, s.max_tool_steps ?? 18);
  setVal(els.settingCloudConcurrency, s.cloud_max_concurrency ?? 2);
  setVal(els.settingLocalOpenAiUrl, s.local_openai_base_url || 'http://127.0.0.1:1234/v1');
  setVal(els.settingOpenRouterUrl, s.openrouter_base_url || 'https://openrouter.ai/api/v1');
  setVal(els.settingProviderPromptCaching, s.provider_prompt_caching || 'auto');
  if (!dirtyIds || dirtyIds.size === 0) syncLiveSettingsControls(s);
  setChk(els.settingCheckUpdates, s.check_updates !== false);
  setVal(els.settingCtxOverride, s.context_cap_override ?? '');
  setVal(els.settingKeepAlive, s.keep_alive ?? '');
  setVal(els.settingDefaultWorkspace, s.default_workspace_dir || '');
  setVal(els.settingPermissionMode, s.default_permission_mode || 'standard');
}
async function populateSettingsView() {
  const myGen = ++_settingsFetchGen;
  delete els.settingsForm.dataset.settingsLoaded;
  if (state.settings) applySettingsToFormControls(state.settings, null);
  const dirtyIds = new Set();
  const onDirty = (ev) => { if (ev?.target?.id) dirtyIds.add(ev.target.id); };
  els.settingsForm.addEventListener('change', onDirty);
  els.settingsForm.addEventListener('input', onDirty);
  let data;
  try {
    data = await api('/api/settings');
  } finally {
    els.settingsForm.removeEventListener('change', onDirty);
    els.settingsForm.removeEventListener('input', onDirty);
  }
  if (myGen !== _settingsFetchGen) return;
  state.settings = data.settings;
  state.actionPinConfigured = Boolean(data.action_pin_configured);
  if (data.locale_preferences) state.localePreferences = data.locale_preferences;
  if (data.post_quantum) state.postQuantum = data.post_quantum;
  state.secretsStatus = data.secrets_status;
  if (data.model_storage) state.modelStorage = data.model_storage;
  state.paths = data.paths;
  state.provenance = data.provenance;
  if (state.provenance?.version) {
    document.querySelectorAll('.brand-tag').forEach((el) => { el.textContent = `v${state.provenance.version}`; });
    updateNotifier.hydrateFromCacheOnBoot(state.provenance.version);
  }
  state.cloudPricingReference = data.cloud_pricing_reference || null;
  if (data.lab_flags) state.labFlags = data.lab_flags;
  applySettingsToFormControls(state.settings, dirtyIds);
  if (els.settingDefaultWsBrowse) {
    els.settingDefaultWsBrowse.classList.toggle('hidden', !isDesktopApp());
  }
  updatePermissionStatusUi();
  renderActionPinSettingsUi();
  renderShortcutsSettingsUi();
  els.openRouterKeyInput.value = '';
  els.searchKeyInput.value = '';
  updateSecretsStatusUi();
  renderSettingsModelStorageBox();
  els.settingsMemorySummary.textContent =
    `Profile: ${state.paths.profile_dir}\nDatabase: ${state.paths.db_path}\nAttachments: ${state.paths.attachments_dir}\nRecovery vault: ${state.paths.vault_dir}`;
  els.settingsDiagnostics.textContent = JSON.stringify(
    {
      version: state.provenance.version,
      git_branch: state.provenance.git_branch,
      git_commit: state.provenance.git_commit,
      git_dirty: state.provenance.git_dirty,
      source_manifest_sha256: state.provenance.source_manifest_sha256,
      node: state.provenance.node_version,
      ollama_url: state.ollamaUrl,
      ollama_version: state.ollamaVersion,
      secrets_status: state.secretsStatus,
      running_models: state.runningModels,
    },
    null,
    2,
  );
  applySettingsTabUi();
  await loadExtensionsPanel();
  els.settingsForm.dataset.settingsLoaded = '1';
}
function syncExtensionKindFields() {
  if (!els.extRegKind) return;
  const isMcp = els.extRegKind.value === 'mcp_stdio';
  els.extSkillFields?.classList.toggle('hidden', isMcp);
  els.extMcpFields?.classList.toggle('hidden', !isMcp);
}
function setExtensionsStatus(msg, isError = false) {
  if (!els.extStatusMsg) return;
  els.extStatusMsg.textContent = msg || '';
  els.extStatusMsg.classList.toggle('ext-error', Boolean(isError));
}
function renderExtensionsPanel() {
  if (!els.extList || !els.extOverheadBanner) return;
  const sum = state.extensionsSummary || {
    enabled_skills_count: 0,
    authorized_mcp_tools_count: 0,
    offered_schema_count: 0,
    schema_bytes: 0,
    schema_tokens_est: 0,
    prompt_bytes: 0,
    prompt_tokens_est: 0,
    total_tokens_est: 0,
  };
  if (sum.offered_schema_count === 0) {
    els.extOverheadBanner.classList.remove('is-active');
    els.extOverheadBanner.textContent =
      `Disabled · ${state.extensions.length} registered · 0 enabled · 0 extra schemas · 0 extra tokens (zero overhead)`;
  } else {
    els.extOverheadBanner.classList.add('is-active');
    const totalTok = sum.total_tokens_est ?? (sum.schema_tokens_est + (sum.prompt_tokens_est || 0));
    const promptTok = sum.prompt_tokens_est || 0;
    const totalBytes = (sum.schema_bytes || 0) + (sum.prompt_bytes || 0);
    els.extOverheadBanner.textContent =
      `Active · ${sum.enabled_skills_count} skill(s) · ${sum.authorized_mcp_tools_count} authorized MCP tool(s) · ${sum.offered_schema_count} offered schema(s) (~${totalTok} tok total: ${sum.schema_tokens_est} schema + ${promptTok} prompt / ${totalBytes} B)`;
  }
  renderStatusBar();
  els.extList.textContent = '';
  if (!state.extensions || state.extensions.length === 0) {
    els.extList.appendChild(
      makeEl(
        'div',
        { className: 'field-help' },
        'No local extensions registered yet. Add a local Skill directory or local stdio MCP server above.',
      ),
    );
    return;
  }
  for (const ext of state.extensions) {
    const card = makeEl('div', { className: 'ext-card' });
    card.dataset.extensionId = ext.id;
    card.dataset.extensionKind = ext.kind;
    const head = makeEl('div', { className: 'ext-card-head' });
    const titleWrap = makeEl('div', { className: 'ext-card-title' });
    titleWrap.append(
      makeEl('span', {}, ext.display_name || ext.id),
      makeEl('code', { className: 'scope-badge mono' }, ext.id),
      makeEl('span', { className: 'scope-badge' }, ext.kind === 'skill' ? 'Skill' : 'MCP stdio'),
      makeEl('span', { className: 'scope-badge mono' }, `v${ext.version || '0.0.0'}`),
      makeEl(
        'span',
        { className: `plan-status-badge${ext.enabled ? ' status-committed' : ''}` },
        ext.enabled ? 'Enabled' : 'Disabled',
      ),
      makeEl('span', { className: 'scope-badge' }, ext.discovery_status || 'undiscovered'),
    );
    if (ext.has_stale_permissions) {
      titleWrap.appendChild(makeEl('span', { className: 'scope-badge ext-badge-stale' }, 'Stale permissions'));
    }
    const bundledCount = Array.isArray(ext.capabilities?.bundled_files) ? ext.capabilities.bundled_files.length : 0;
    if (ext.kind === 'skill' && bundledCount > 0) {
      titleWrap.appendChild(
        makeEl('span', { className: 'scope-badge mono' }, `+${bundledCount} file${bundledCount === 1 ? '' : 's'}`),
      );
    }
    const overlaps = Array.isArray(ext.overlapping_skills) ? ext.overlapping_skills : [];
    if (ext.kind === 'skill' && ext.enabled && overlaps.length > 0) {
      titleWrap.appendChild(
        makeEl(
          'span',
          { className: 'scope-badge ext-badge-conflict' },
          `Overlaps: ${overlaps.map((c) => c.id).join(', ')}`,
        ),
      );
    }
    const actions = makeEl('div', { className: 'ext-card-actions' });
    const discoverBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Discover');
    discoverBtn.dataset.extAction = 'discover';
    discoverBtn.addEventListener('click', () => handleDiscoverExtension(ext.id));
    const toggleBtn = makeEl(
      'button',
      { type: 'button', className: ext.enabled ? 'btn-sm' : 'btn-primary-sm' },
      ext.enabled ? 'Disable' : 'Enable',
    );
    toggleBtn.dataset.extAction = ext.enabled ? 'disable' : 'enable';
    toggleBtn.disabled = !ext.enabled && ext.discovery_status !== 'discovered';
    toggleBtn.addEventListener('click', () => handleToggleExtension(ext.id, !ext.enabled));
    const removeBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Remove');
    removeBtn.dataset.extAction = 'remove';
    removeBtn.addEventListener('click', () => handleRemoveExtension(ext.id));
    actions.append(discoverBtn, toggleBtn, removeBtn);
    head.append(titleWrap, actions);
    card.appendChild(head);
    if (ext.description) {
      card.appendChild(makeEl('div', { className: 'ext-meta' }, ext.description));
    }
    const srcText =
      ext.kind === 'skill'
        ? `Path: ${ext.source_config?.path || '(unset)'}`
        : `Command: ${ext.source_config?.command || ''} ${(ext.source_config?.args || []).join(' ')}`.trim();
    const shaText = ext.manifest_sha256 ? ` · manifest_sha256: ${ext.manifest_sha256.slice(0, 16)}…` : '';
    card.appendChild(makeEl('div', { className: 'ext-meta mono' }, `${srcText}${shaText}`));
    if (ext.discovery_error) {
      card.appendChild(makeEl('div', { className: 'ext-error' }, `Discovery error: ${ext.discovery_error}`));
    }
    if (ext.kind === 'skill' && ext.enabled && overlaps.length > 0) {
      const olderOverlaps = overlaps.filter((c) => c.is_older);
      const conflictBar = makeEl('div', { className: 'ext-conflict-bar' });
      const msgText =
        olderOverlaps.length > 0
          ? `Overlaps older active skill${olderOverlaps.length === 1 ? '' : 's'}: ${olderOverlaps.map((c) => `${c.id} (v${c.version})`).join(', ')}. Keeping both active may confuse VOOL.`
          : `Overlaps newer active skill${overlaps.length === 1 ? '' : 's'}: ${overlaps.map((c) => `${c.id} (v${c.version})`).join(', ')}.`;
      conflictBar.appendChild(makeEl('span', {}, msgText));
      if (olderOverlaps.length > 0) {
        const resolveBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Disable older');
        resolveBtn.dataset.extAction = 'resolve-conflicts';
        resolveBtn.addEventListener('click', () => handleResolveSkillConflicts(ext.id));
        conflictBar.appendChild(resolveBtn);
      }
      card.appendChild(conflictBar);
    }
    const valErrors = ext.capabilities?.validation_errors || [];
    if (valErrors.length > 0) {
      card.appendChild(
        makeEl(
          'div',
          { className: 'ext-error' },
          `Rejected ${valErrors.length} invalid/colliding tool(s): ${valErrors.map((e) => e.error).join(' | ')}`,
        ),
      );
    }
    const reqSecrets = Array.isArray(ext.required_secrets_status) ? ext.required_secrets_status : [];
    if (reqSecrets.length > 0) {
      card.appendChild(buildExtensionSecretsEditor(ext.id, reqSecrets));
    }
    if (ext.kind === 'mcp_stdio' && Array.isArray(ext.capabilities?.tools) && ext.capabilities.tools.length > 0) {
      const toolsList = makeEl('div', { className: 'ext-tools-list' });
      for (const tool of ext.capabilities.tools) {
        const row = makeEl('div', { className: 'ext-tool-row' });
        row.dataset.canonicalTool = tool.canonical_name;
        const info = makeEl('div', { className: 'ext-tool-info' });
        const nameLine = makeEl('div', { className: 'ext-card-title' });
        nameLine.append(
          makeEl('code', { className: 'mono' }, tool.server_name),
          makeEl('span', { className: 'ext-meta mono' }, `(${tool.canonical_name})`),
        );
        if (tool.annotations?.readOnlyHint) {
          nameLine.appendChild(makeEl('span', { className: 'scope-badge' }, 'readOnlyHint'));
        }
        if (tool.stale_permission) {
          nameLine.appendChild(
            makeEl('span', { className: 'scope-badge ext-badge-stale' }, 'STALE — re-authorize'),
          );
        }
        info.append(
          nameLine,
          makeEl('div', { className: 'ext-meta' }, tool.description || ''),
          makeEl('div', { className: 'ext-meta mono' }, `digest: ${String(tool.tool_digest || '').slice(0, 16)}…`),
        );
        const controls = makeEl('div', { className: 'ext-tool-controls' });
        const authCb = document.createElement('input');
        authCb.type = 'checkbox';
        authCb.id = `ext-auth-${ext.id}-${tool.server_name}`;
        authCb.checked = Boolean(tool.authorized);
        authCb.dataset.extToolAuth = tool.canonical_name;
        const authLbl = document.createElement('label');
        authLbl.htmlFor = authCb.id;
        authLbl.className = 'field-label';
        authLbl.textContent = tool.stale_permission ? 'Re-authorize' : 'Authorize';
        const modeSel = document.createElement('select');
        modeSel.className = 'text-input ext-mode-select';
        modeSel.dataset.extToolMode = tool.canonical_name;
        modeSel.setAttribute('aria-label', `Approval mode for ${tool.server_name}`);
        modeSel.appendChild(makeEl('option', { value: 'ask' }, 'Ask every call (default)'));
        if (tool.annotations?.readOnlyHint) {
          modeSel.appendChild(makeEl('option', { value: 'allow_readonly' }, 'Allow read-only'));
        }
        modeSel.value = tool.approval_mode === 'allow_readonly' && tool.annotations?.readOnlyHint ? 'allow_readonly' : 'ask';
        const applyToolAuth = async () => {
          await handleUpdateToolAuth(ext.id, tool.canonical_name, authCb.checked, modeSel.value);
        };
        authCb.addEventListener('change', applyToolAuth);
        modeSel.addEventListener('change', () => {
          if (authCb.checked) applyToolAuth();
        });
        controls.append(authCb, authLbl, modeSel);
        row.append(info, controls);
        toolsList.appendChild(row);
      }
      card.appendChild(toolsList);
    }
    els.extList.appendChild(card);
  }
}
const BURNER_SECRET_NAME_RE = /(?:SOL|SOLANA|WALLET|SIGNER|BURNER).*(?:KEY|SECRET)/i;
const PROTECTED_WALLET_KEY_RE = /(?:PRIVATE_KEY|SECRET_KEY|SEED|MNEMONIC|WALLET)/i;
function promptActionPinModal({ titleText, descText, setPinMode = false }) {
  return new Promise((resolve) => {
    const dlg = makeEl('dialog', { className: 'modal-dialog' });
    const titleId = `pin-modal-title-${Date.now()}`;
    dlg.setAttribute('aria-labelledby', titleId);
    const h1 = makeEl('h1', { id: titleId, className: 'modal-title' }, titleText);
    const desc = makeEl('p', { className: 'modal-body' }, descText);
    const form = makeEl('form', { className: 'modal-form' });
    form.method = 'dialog';
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.inputMode = 'numeric';
    inp.pattern = '\\d{4,6}';
    inp.maxLength = 6;
    inp.autocomplete = 'off';
    inp.className = 'text-input mono';
    inp.placeholder = setPinMode ? 'Create 4–6 digit Action PIN' : 'Enter 4–6 digit Action PIN';
    inp.autofocus = true;
    const errEl = makeEl('p', { className: 'field-help' }, '');
    const actions = makeEl('div', { className: 'modal-actions' });
    const cancelBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Cancel');
    const okBtn = makeEl('button', { type: 'submit', className: 'btn-primary-sm' }, 'Confirm');
    cancelBtn.addEventListener('click', () => { dlg.returnValue = ''; dlg.close(''); });
    form.addEventListener('submit', (e) => {
      const pin = inp.value.trim();
      if (!/^\d{4,6}$/.test(pin)) {
        e.preventDefault();
        errEl.textContent = 'Enter 4 to 6 numeric digits (0–9).';
        inp.focus();
        return;
      }
      dlg.returnValue = 'confirm';
    });
    dlg.addEventListener('close', () => {
      const confirmed = dlg.returnValue === 'confirm';
      const pin = inp.value.trim();
      dlg.returnValue = '';
      dlg.remove();
      resolve(confirmed && /^\d{4,6}$/.test(pin) ? { pin, setActionPin: Boolean(setPinMode) } : null);
    });
    actions.append(cancelBtn, okBtn);
    form.append(inp, errEl, actions);
    dlg.append(h1, desc, form);
    document.body.appendChild(dlg);
    dlg.showModal();
  });
}
async function triggerGenerateBurnerWallet(extId, envName = 'SOLANA_PRIVATE_KEY', alreadyConfigured = false) {
  let pinRes = null;
  if (alreadyConfigured) {
    const setPinMode = !state.actionPinConfigured;
    pinRes = await promptActionPinModal({
      titleText: `Replace ${envName}?`,
      descText: setPinMode
        ? `Replacing an existing burner wallet key requires an Action PIN. Create a 4–6 digit Action PIN to continue.`
        : `Enter your 4–6 digit Action PIN to replace existing ${envName} in OS Keychain.`,
      setPinMode,
    });
    if (!pinRes) return;
  }
  try {
    const res = await api(`/api/extensions/${encodeURIComponent(extId)}/generate-wallet`, {
      method: 'POST',
      body: JSON.stringify({
        chain: 'solana',
        env_name: envName,
        overwrite: Boolean(alreadyConfigured),
        ...(pinRes ? { action_pin: pinRes.pin, ...(pinRes.setActionPin ? { set_action_pin: true } : {}) } : {}),
      }),
    });
    if (pinRes?.setActionPin) state.actionPinConfigured = true;
    if (res?.public_address) {
      const nextPubs = { ...(state.settings?.extension_public_addresses || {}), [`ext:${extId}:${envName}:pub`]: res.public_address };
      state.settings = { ...(state.settings || {}), extension_public_addresses: nextPubs };
      const msg = `Generated blind Solana burner key in OS Keychain — Public address: ${res.public_address}`;
      setExtensionsStatus?.(msg);
      setBanner(msg, { autoClearMs: 5000 });
    }
    await loadExtensionsPanel();
    if (state.activeChatId) await syncActiveChat({ preserveScroll: true });
  } catch (err) {
    const errMsg = err?.message || 'Failed generating burner wallet.';
    setExtensionsStatus?.(errMsg, true);
    setBanner(errMsg, { isError: true });
  }
}
function buildSkillKeychainTerminalCommand(extId, secretItems) {
  const keys = secretItems.map((it) => it.env_name).filter(Boolean);
  if (IS_WINDOWS_UI) {
    return keys.map((k) => `$v = Read-Host -AsSecureString "${k}"; $p = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($v)); cmdkey /generic:"vool-desktop/ext:${extId}:${k}" /user:"ext:${extId}:${k}" /pass:$p`).join('; ');
  }
  const isMac = /mac|darwin|iphone|ipad/i.test(navigator?.platform || navigator?.userAgent || '');
  if (isMac) {
    return `for k in ${keys.join(' ')}; do printf "%s (hidden): " "$k" && read -rs V && echo; if [ -n "$V" ]; then /usr/bin/security add-generic-password -U -s vool-desktop -a "ext:${extId}:$k" -w "$V" && echo "  ✓ saved ext:${extId}:$k"; fi; unset V; done`;
  }
  return `for k in ${keys.join(' ')}; do printf "%s (hidden): " "$k" && stty -echo 2>/dev/null; IFS= read -r V; stty echo 2>/dev/null; echo; if [ -n "$V" ]; then printf "%s" "$V" | secret-tool store --label="VOOL (${extId}:$k)" service vool-desktop account "ext:${extId}:$k" && echo "  ✓ saved ext:${extId}:$k"; fi; unset V; done`;
}
function buildExtensionSecretsEditor(extId, secretItems) {
  const box = makeEl('div', { className: 'ext-secrets-box' });
  box.dataset.extSecretsFor = extId;
  const hdr = makeEl('div', { className: 'ext-secrets-hdr' });
  hdr.appendChild(makeEl('div', { className: 'ext-meta' }, `Scoped Keychain secrets for "${extId}" (injected only into this skill, never global shell):`));
  const toolsBar = makeEl('div', { className: 'ext-secrets-actions' });
  const rowUpdaters = new Map();
  const refreshBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, '↻ Refresh Keychain');
  refreshBtn.title = 'Re-scan OS Keychain now (picks up keys added via Terminal immediately)';
  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true;
    refreshBtn.textContent = '↻ Checking…';
    try {
      const r = await api('/api/secrets/refresh', { method: 'POST', body: '{}' });
      if (r.secrets_status) state.secretsStatus = r.secrets_status;
      if (Array.isArray(r.extensions)) state.extensions = r.extensions;
      let readyCount = 0;
      for (const it of secretItems) {
        const nowCfg = isSecretConfiguredInStatus(it.secret_key);
        if (nowCfg) readyCount++;
        rowUpdaters.get(it.secret_key)?.(nowCfg);
      }
      const msg = `✓ Keychain refreshed for "${extId}" — ${readyCount}/${secretItems.length} secret(s) saved & ready.`;
      setExtensionsStatus?.(msg);
      setBanner(msg, { autoClearMs: 4500 });
      loadExtensionsPanel().catch(() => {});
    } catch (err) {
      setBanner(err?.message || 'Keychain refresh failed.', { isError: true });
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.textContent = '↻ Refresh Keychain';
    }
  });
  const copyCmdBtn = makeEl('button', { type: 'button', className: 'btn-sm mono' }, '>_ Copy Terminal Command');
  copyCmdBtn.title = 'Copy 1-paste hidden-input OS Keychain command with exact skill account names';
  copyCmdBtn.addEventListener('click', async () => {
    await copyTextSafe(buildSkillKeychainTerminalCommand(extId, secretItems), copyCmdBtn);
    setBanner(`Copied hidden-input Keychain command for "${extId}". Run it in Terminal, then click "↻ Refresh Keychain".`, { autoClearMs: 5500 });
  });
  toolsBar.append(refreshBtn, copyCmdBtn);
  hdr.appendChild(toolsBar);
  box.appendChild(hdr);
  for (const item of secretItems) {
    let isConfigured = Boolean(item.configured);
    const row = makeEl('div', { className: `ext-secret-row${isConfigured ? ' is-configured' : ' is-missing'}` });
    const statusBadge = makeEl('span', { className: 'scope-badge mono' }, '');
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.className = 'text-input mono ext-secret-input';
    inp.autocomplete = 'off';
    inp.dataset.extSecretKey = item.secret_key;
    const saveBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Save');
    const delBtn = makeEl('button', { type: 'button', className: 'btn-danger-sm' }, 'Clear');
    const isWalletSecret = Boolean(item.public_address || state.settings?.extension_public_addresses?.[`${item.secret_key}:pub`] || PROTECTED_WALLET_KEY_RE.test(item.secret_key));
    const syncRowUi = (cfg) => {
      isConfigured = Boolean(cfg);
      item.configured = isConfigured;
      row.classList.toggle('is-configured', isConfigured);
      row.classList.toggle('is-missing', !isConfigured);
      statusBadge.textContent = isConfigured ? `✓ ${item.env_name} · Saved` : `⚠ ${item.env_name} · Missing`;
      statusBadge.classList.toggle('status-committed', isConfigured);
      statusBadge.classList.toggle('ext-secret-missing-pill', !isConfigured);
      inp.placeholder = isConfigured ? `•••••••••••• (${item.env_name} saved in Keychain — paste to replace)` : `Paste ${item.env_name} (OS Keychain)…`;
      saveBtn.textContent = isConfigured ? 'Replace' : 'Save';
      delBtn.classList.toggle('hidden', !isConfigured);
    };
    rowUpdaters.set(item.secret_key, syncRowUi);
    syncRowUi(isConfigured);
    saveBtn.addEventListener('click', async () => {
      const val = inp.value.trim();
      if (!val) { inp.focus(); return; }
      let pinRes = null;
      if (isConfigured && (state.actionPinConfigured || isWalletSecret)) {
        const setPinMode = !state.actionPinConfigured;
        pinRes = await promptActionPinModal({
          titleText: `Overwrite ${item.env_name}?`,
          descText: setPinMode ? `Create a 4–6 digit Action PIN to overwrite ${item.env_name}.` : `Enter your 4–6 digit Action PIN to overwrite ${item.env_name}.`,
          setPinMode,
        });
        if (!pinRes) return;
      }
      saveBtn.disabled = true;
      try {
        const res = await api('/api/secrets', {
          method: 'POST',
          body: JSON.stringify({ key: item.secret_key, value: val, ...(pinRes ? { action_pin: pinRes.pin, ...(pinRes.setActionPin ? { set_action_pin: true } : {}) } : {}) }),
        });
        if (pinRes?.setActionPin) state.actionPinConfigured = true;
        if (res?.secrets_status) state.secretsStatus = res.secrets_status;
        inp.value = '';
        syncRowUi(true);
        const msg = `✓ Saved ${item.env_name} to OS Keychain for "${extId}".`;
        setExtensionsStatus?.(msg);
        setBanner(msg, { autoClearMs: 4000 });
        loadExtensionsPanel().catch(() => {});
      } catch (err) {
        const errMsg = err?.message || `Failed saving ${item.secret_key}.`;
        setExtensionsStatus?.(errMsg, true);
        setBanner(errMsg, { isError: true });
      } finally {
        saveBtn.disabled = false;
      }
    });
    delBtn.addEventListener('click', async () => {
      let pinRes = null;
      if (state.actionPinConfigured || isWalletSecret) {
        const setPinMode = !state.actionPinConfigured;
        pinRes = await promptActionPinModal({
          titleText: `Clear ${item.env_name}?`,
          descText: setPinMode ? `Create a 4–6 digit Action PIN to delete ${item.env_name} from OS Keychain.` : `Enter your 4–6 digit Action PIN to delete ${item.env_name} from OS Keychain.`,
          setPinMode,
        });
        if (!pinRes) return;
      }
      try {
        const res = await api(`/api/secrets/${encodeURIComponent(item.secret_key)}`, {
          method: 'DELETE',
          ...(pinRes ? { headers: { 'X-Goblin-Action-Pin': pinRes.pin }, body: JSON.stringify({ action_pin: pinRes.pin, ...(pinRes.setActionPin ? { set_action_pin: true } : {}) }) } : {}),
        });
        if (pinRes?.setActionPin) state.actionPinConfigured = true;
        if (res?.secrets_status) state.secretsStatus = res.secrets_status;
        syncRowUi(false);
        const msg = `Cleared ${item.env_name} from OS Keychain.`;
        setExtensionsStatus?.(msg);
        setBanner(msg, { autoClearMs: 3500 });
        loadExtensionsPanel().catch(() => {});
      } catch (err) {
        const errMsg = err?.message || `Failed clearing ${item.secret_key}.`;
        setExtensionsStatus?.(errMsg, true);
        setBanner(errMsg, { isError: true });
      }
    });
    row.append(statusBadge, inp, saveBtn);
    if (BURNER_SECRET_NAME_RE.test(item.env_name)) {
      const genBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Generate Solana Burner Key in Keychain');
      genBtn.dataset.generateWalletEnv = item.env_name;
      genBtn.addEventListener('click', () => triggerGenerateBurnerWallet(extId, item.env_name, Boolean(isConfigured)));
      row.appendChild(genBtn);
    }
    row.appendChild(delBtn);
    box.appendChild(row);
    const pubAddr = item.public_address || state.settings?.extension_public_addresses?.[`${item.secret_key}:pub`] || null;
    if (pubAddr) {
      const pubRow = makeEl('div', { className: 'wallet-pub-row mono' });
      pubRow.appendChild(makeEl('span', {}, `Public Address (${item.env_name}): ${pubAddr}`));
      const copyBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Copy Address');
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(pubAddr);
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy Address'; }, 1400);
        } catch {}
      });
      pubRow.appendChild(copyBtn);
      box.appendChild(pubRow);
    }
  }
  return box;
}
async function loadSkillsFolder() {
  if (!els.extSkillsDirPath || !els.extDiscoveredSkills) return;
  try {
    const data = await api('/api/extensions/skills-folder');
    state.skillsFolderInfo = data;
    els.extSkillsDirPath.textContent = data.skills_dir || '';
    if (els.extOpenSkillsDirBtn) {
      els.extOpenSkillsDirBtn.classList.toggle('hidden', !isDesktopApp());
    }
    if (els.extRegBrowseBtn) {
      els.extRegBrowseBtn.classList.toggle('hidden', !isDesktopApp());
    }
    els.extDiscoveredSkills.textContent = '';
    const items = Array.isArray(data.discovered) ? data.discovered : [];
    if (items.length === 0) {
      els.extDiscoveredSkills.appendChild(
        makeEl(
          'div',
          { className: 'field-help' },
          'Drop any folder containing a SKILL.md here (or create one below), then click Scan Folder.',
        ),
      );
      return;
    }
    for (const item of items) {
      const row = makeEl('div', { className: 'ext-discovered-row' });
      row.dataset.discoveredSkill = item.suggested_id;
      const info = makeEl('div', { className: 'ext-discovered-info' });
      const titleLine = makeEl('div', { className: 'ext-card-title' });
      titleLine.append(
        makeEl('span', {}, item.display_name || item.folder_name),
        makeEl('code', { className: 'scope-badge mono' }, item.folder_name),
      );
      info.appendChild(titleLine);
      if (item.description) {
        info.appendChild(makeEl('div', { className: 'ext-meta' }, item.description));
      }
      row.appendChild(info);
      if (item.already_registered) {
        row.appendChild(makeEl('span', { className: 'scope-badge' }, 'Registered'));
      } else {
        const importBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm' }, 'Import & Enable');
        importBtn.dataset.extImportSkill = item.suggested_id;
        importBtn.addEventListener('click', async () => {
          try {
            setExtensionsStatus(`Importing skill "${item.suggested_id}"…`);
            await api('/api/extensions', {
              method: 'POST',
              body: JSON.stringify({
                id: item.suggested_id,
                kind: 'skill',
                display_name: item.display_name || item.folder_name,
                source_config: { path: item.path },
              }),
            });
            await api(`/api/extensions/${encodeURIComponent(item.suggested_id)}/discover`, {
              method: 'POST',
              body: '{}',
            });
            await api(`/api/extensions/${encodeURIComponent(item.suggested_id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ enabled: true }),
            });
            setExtensionsStatus(`Imported and enabled skill "${item.suggested_id}".`);
            await loadExtensionsPanel();
          } catch (err) {
            setExtensionsStatus(err.message || `Failed importing "${item.suggested_id}".`, true);
            await loadExtensionsPanel();
          }
        });
        row.appendChild(importBtn);
      }
      els.extDiscoveredSkills.appendChild(row);
    }
  } catch (err) {
    els.extSkillsDirPath.textContent = err.message || 'Unable to inspect skills folder.';
  }
}
async function handleCreateSkill() {
  const rawName = (els.extNewSkillName?.value || '').trim();
  let id = (els.extNewSkillId?.value || '').trim();
  if (!id && rawName) {
    id = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 40);
  }
  const description = (els.extNewSkillDesc?.value || '').trim();
  const instructions = (els.extNewSkillBody?.value || '').trim();
  if (!id) {
    setExtensionsStatus('Enter a Skill ID or Name first.', true);
    return;
  }
  if (!instructions) {
    setExtensionsStatus('Enter instructions for the skill.', true);
    return;
  }
  try {
    setExtensionsStatus(`Creating skill "${id}"…`);
    await api('/api/extensions/skills-create', {
      method: 'POST',
      body: JSON.stringify({
        id,
        display_name: rawName || id,
        description,
        instructions,
        enable: true,
      }),
    });
    if (els.extNewSkillId) els.extNewSkillId.value = '';
    if (els.extNewSkillName) els.extNewSkillName.value = '';
    if (els.extNewSkillDesc) els.extNewSkillDesc.value = '';
    if (els.extNewSkillBody) els.extNewSkillBody.value = '';
    if (els.extQuickCreateDetails) els.extQuickCreateDetails.open = false;
    setExtensionsStatus(`Created and enabled skill "${id}" in your Skills folder.`);
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || `Failed creating skill "${id}".`, true);
  }
}
const verifiedCatalogUi = createVerifiedCatalogController({ api: (...a) => api(...a), setExtensionsStatus: (...a) => setExtensionsStatus(...a), setBanner: (...a) => setBanner(...a), refreshExtensions: () => loadExtensionsPanel() });
async function loadExtensionsPanel() {
  if (!els.extList) return;
  try {
    const data = await api('/api/extensions');
    state.extensions = Array.isArray(data.extensions) ? data.extensions : [];
    state.extensionsSummary = data.active_summary || null;
    renderExtensionsPanel();
    await loadSkillsFolder();
    await verifiedCatalogUi.refresh();
  } catch (err) {
    setExtensionsStatus(err.message || 'Failed to load extensions.', true);
  }
}
async function handleRegisterExtension() {
  const id = (els.extRegId?.value || '').trim();
  const kind = els.extRegKind?.value || 'skill';
  const displayName = (els.extRegName?.value || '').trim() || undefined;
  let sourceConfig;
  if (kind === 'skill') {
    sourceConfig = { path: (els.extRegPath?.value || '').trim() };
  } else {
    const rawArgs = (els.extRegArgs?.value || '').trim();
    let parsedArgs = [];
    if (rawArgs) {
      if (rawArgs.startsWith('[')) {
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          setExtensionsStatus('Arguments starting with "[" must be a valid JSON array of strings.', true);
          return;
        }
      } else {
        parsedArgs = rawArgs.split(/\s+/).filter(Boolean);
      }
    }
    const cwd = (els.extRegCwd?.value || '').trim() || undefined;
    sourceConfig = {
      command: (els.extRegCmd?.value || '').trim(),
      args: parsedArgs,
      ...(cwd ? { cwd } : {}),
    };
  }
  try {
    setExtensionsStatus('Registering local extension…');
    await api('/api/extensions', {
      method: 'POST',
      body: JSON.stringify({ id, kind, display_name: displayName, source_config: sourceConfig }),
    });
    if (els.extRegId) els.extRegId.value = '';
    if (els.extRegName) els.extRegName.value = '';
    if (els.extRegPath) els.extRegPath.value = '';
    if (els.extRegCmd) els.extRegCmd.value = '';
    if (els.extRegArgs) els.extRegArgs.value = '';
    if (els.extRegCwd) els.extRegCwd.value = '';
    setExtensionsStatus(`Registered "${id}" (disabled). Click Discover to inspect its manifest/tools.`);
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || 'Failed to register extension.', true);
  }
}
async function handleResolveSkillConflicts(id) {
  try {
    setExtensionsStatus(`Disabling older overlapping skills for "${id}"…`);
    const res = await api(`/api/extensions/${encodeURIComponent(id)}/resolve-conflicts`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    await loadExtensionsPanel();
    const names = (res.disabled_skills || []).map((s) => s.id).join(', ');
    setExtensionsStatus(
      names
        ? `Disabled overlapping older skill(s): ${names} (reversible anytime).`
        : `No older overlapping active skills found for "${id}".`,
    );
  } catch (err) {
    setExtensionsStatus(err.message, true);
  }
}
async function handleDiscoverExtension(id) {
  try {
    setExtensionsStatus(`Discovering "${id}"…`);
    await api(`/api/extensions/${encodeURIComponent(id)}/discover`, { method: 'POST', body: '{}' });
    setExtensionsStatus(`Discovered "${id}". Review capabilities and explicitly enable/authorize as needed.`);
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || `Discovery failed for "${id}".`, true);
    await loadExtensionsPanel();
  }
}
async function handleToggleExtension(id, enabled) {
  try {
    setExtensionsStatus(`${enabled ? 'Enabling' : 'Disabling'} "${id}"…`);
    await api(`/api/extensions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
    setExtensionsStatus(`Extension "${id}" ${enabled ? 'enabled' : 'disabled'}.`);
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || `Failed updating "${id}".`, true);
    await loadExtensionsPanel();
  }
}
async function handleUpdateToolAuth(extId, canonicalName, authorized, approvalMode) {
  try {
    await api(`/api/extensions/${encodeURIComponent(extId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        tool_authorizations: {
          [canonicalName]: authorized ? { authorized: true, approval_mode: approvalMode } : false,
        },
      }),
    });
    setExtensionsStatus(
      authorized
        ? `Authorized ${canonicalName} (${approvalMode}).`
        : `Revoked authorization for ${canonicalName}.`,
    );
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || `Failed updating authorization for ${canonicalName}.`, true);
    await loadExtensionsPanel();
  }
}
async function handleRemoveExtension(id) {
  try {
    await api(`/api/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setExtensionsStatus(`Removed extension "${id}".`);
    await loadExtensionsPanel();
  } catch (err) {
    setExtensionsStatus(err.message || `Failed removing "${id}".`, true);
  }
}
function buildCommandItems() {
  return [
    { label: 'New Chat Session', kbd: 'Chat', run: () => createNewChat() },
    { label: 'Copy All Conversation Markdown', kbd: 'Export', run: () => copyAllConversation() },
    { label: 'Open Workspace Files & Recovery Vault', kbd: 'Files', run: () => setActiveView('files') },
    { label: 'Open Local Memory (KYU — What VOOL Remembers)', kbd: 'Memory', run: () => setActiveView('memory') },
    { label: '✦ VOOL Spark & VOOL Mind (Cloud — Zero Keys)', kbd: 'Cloud', run: () => openCloudPassDialog() },
    { label: 'Open Settings Workbench', kbd: '⌘,', run: () => setActiveView('settings') },
    {
      label: 'Extensions — Manage Local Skills & Stdio MCP',
      kbd: 'Opt-in',
      run: () => {
        state.activeSettingsTab = 'extensions';
        setActiveView('settings');
      },
    },
    { label: 'Disclosure Mode: Everyday', kbd: 'Dial', run: () => setDisclosure('everyday') },
    { label: 'Disclosure Mode: Detailed', kbd: 'Dial', run: () => setDisclosure('detailed') },
    { label: 'Disclosure Mode: Forensic', kbd: 'Dial', run: () => setDisclosure('forensic') },
    { label: 'Toggle Dark / Light Theme', kbd: 'Theme', run: () => toggleThemeQuick() },
    { label: 'Toggle Live Execution Inspector', kbd: 'Pane', run: () => toggleInspector() },
    { label: 'Bind / Change Workspace Folder', kbd: 'WS', run: () => openWorkspaceDialog() },
    { label: 'Help, FAQ & Security Architecture Guide', kbd: 'Help', run: () => openHelpSupportDialog({ tab: 'faq' }) },
    { label: 'Report a Bug (Private, PII-Scrubbed Team Triage)', kbd: 'Support', run: () => openHelpSupportDialog({ tab: 'bug', scope: 'selected_turn' }) },
    ...state.chats.slice(0, 8).map((c) => ({
      label: `Switch chat: ${c.title || 'New chat'}`,
      kbd: c.selected_model || 'chat',
      run: () => {
        setActiveView('chat');
        selectChat(c.id);
      },
    })),
  ];
}
function isEditingOrSelectingInsideTurnNode(node, turn) {
  if (!node || typeof document === 'undefined') return false;
  const activeEl = document.activeElement;
  if (
    activeEl &&
    activeEl !== document.body &&
    node.contains(activeEl) &&
    (/^(?:INPUT|SELECT|TEXTAREA)$/i.test(activeEl.tagName || '') || activeEl.isContentEditable === true)
  ) {
    return true;
  }
  if (
    isChatRunning(state.activeChatId) &&
    state.everydayOpenMenuTurnId !== turn?.id &&
    typeof window !== 'undefined' &&
    typeof window.getSelection === 'function'
  ) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (node.contains(r.startContainer) || node.contains(r.endContainer)) return true;
    }
  }
  return false;
}
function isUserInteractingInsideNode(node) {
  if (!node || typeof document === 'undefined') return false;
  const activeEl = document.activeElement;
  if (
    activeEl &&
    activeEl !== document.body &&
    node.contains(activeEl) &&
    /^(?:BUTTON|A|SUMMARY|INPUT|SELECT|TEXTAREA)$/i.test(activeEl.tagName || '')
  ) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (node.contains(r.startContainer) || node.contains(r.endContainer)) return true;
    }
  }
  return false;
}
function renderCommandPaletteList() {
  const q = els.cmdSearchInput.value.trim().toLowerCase();
  const items = buildCommandItems().filter((it) => !q || it.label.toLowerCase().includes(q) || it.kbd.toLowerCase().includes(q));
  els.cmdList.textContent = '';
  state.cmdActiveIndex = items.length > 0 ? Math.max(0, Math.min(Number(state.cmdActiveIndex) || 0, items.length - 1)) : -1;
  items.forEach((it, idx) => {
    const isActive = idx === state.cmdActiveIndex;
    const btn = makeEl('button', {
      type: 'button',
      className: `cmd-item${isActive ? ' is-active' : ''}`,
      attrs: { 'aria-selected': String(isActive), 'data-cmd-index': String(idx) },
    });
    btn.append(makeEl('span', {}, it.label), makeEl('span', { className: 'cmd-kbd' }, it.kbd));
    btn.addEventListener('click', () => {
      els.cmdPaletteDialog.close();
      it.run();
    });
    els.cmdList.appendChild(btn);
  });
}
function openCommandPalette() {
  els.cmdSearchInput.value = '';
  state.cmdActiveIndex = 0;
  renderCommandPaletteList();
  els.cmdPaletteDialog.showModal();
  els.cmdSearchInput.focus();
}
async function toggleThemeQuick() {
  const next = effectiveThemeIsDark() ? 'light' : 'dark';
  applyTheme(next);
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ theme: next }) });
    state.settings = res.settings;
  } catch {
  }
}
function toggleInspector() {
  const isCompact =
    state.design === 'technical'
      ? window.innerWidth <= 959
      : window.innerWidth <= 1120;
  if (isCompact) {
    state.mobileInspectorOpen = !state.mobileInspectorOpen;
    state.mobileDrawerOpen = false;
  } else {
    state.inspectorOpen = !state.inspectorOpen;
    if (!IS_EMBED) savePref(STORAGE_INSPECTOR_KEY, state.inspectorOpen ? '1' : '0');
  }
  applyShellLayout();
}
async function consumeSseStream(res, liveTurn, liveEl) {
  let thinkingBodyEl = null;
  let thinkingLabelEl = null;
  let thinkingCharsEl = null;
  let thinkingCharsTimer = null;
  let liveStreamSteps = 0;
  let segCounter = liveEl ? liveEl.querySelectorAll('.thinking-box, .everyday-cooking-box').length : 0;
  let activeThinkingBuf = '';
  let mdBoxEl = liveEl?.querySelector('.assistant-markdown');
  let renderTimer = null;
  let livePhaseChipEl = null;
  let recordedFirstDelta = false;
  const setLivePhase = (label) => {
    if (!liveEl) return;
    const header = liveEl.querySelector('.msg-assistant-header');
    if (!header) return;
    if (!label) {
      if (livePhaseChipEl) {
        livePhaseChipEl.remove();
        livePhaseChipEl = null;
      }
      return;
    }
    if (!livePhaseChipEl) {
      livePhaseChipEl = document.createElement('span');
      livePhaseChipEl.className = 'phase-chip';
      livePhaseChipEl.dataset.livePhase = 'true';
      header.appendChild(livePhaseChipEl);
    }
    if (livePhaseChipEl.textContent !== label) livePhaseChipEl.textContent = label;
  };
  const flushThinkingChars = () => {
    thinkingCharsTimer = null;
    if (thinkingCharsEl) {
      thinkingCharsEl.textContent = `(${activeThinkingBuf.length} chars)`;
    }
  };
  const flushMarkdown = () => {
    renderTimer = null;
    if (!mdBoxEl) return;
    if (isUserInteractingInsideNode(mdBoxEl)) {
      renderTimer = setTimeout(flushMarkdown, 140);
      return;
    }
    if (state.design === 'everyday' && liveTurn.assistant_text && liveEl) {
      const asst = liveEl.querySelector('.msg-assistant');
      if (asst) {
        let slot = asst.querySelector('.everyday-live-reasoning-slot');
        const boxes = [...asst.querySelectorAll('.thinking-box, .everyday-cooking-box')].filter(
          (el) => !slot || !slot.contains(el),
        );
        if (boxes.length > 0) {
          if (!slot) {
            slot = document.createElement('div');
            slot.className = 'everyday-live-reasoning-slot';
            mdBoxEl.insertAdjacentElement('afterend', slot);
          }
          for (const tb of boxes) {
            if (tb.tagName === 'DETAILS') tb.open = false;
            slot.appendChild(tb);
          }
        }
      }
    }
    mdBoxEl.textContent = '';
    mdBoxEl.appendChild(
      renderMarkdownToFragment(liveTurn.assistant_text, {
        chartRenderer: renderChartOrSafeFallback,
        cardsRenderer: renderVoolCardsOrFallback,
        allowSafeBreak: state.design !== 'baseline',
        resolveWorkspaceImage: makeWorkspaceImageResolver(state.activeChatId, liveTurn.id || ''),
      }),
    );
    scrollToBottom();
  };
  const openFreshThinkingBox = (label = 'Thinking') => {
    if (state.settings?.show_thinking === false || state.disclosure === 'everyday' || !liveEl) return;
    if (thinkingCharsTimer) {
      clearTimeout(thinkingCharsTimer);
      flushThinkingChars();
    }
    segCounter += 1;
    liveStreamSteps += 1;
    if (state.disclosure !== 'forensic' && thinkingBodyEl && liveStreamSteps > 1) {
      if (thinkingLabelEl) thinkingLabelEl.textContent = `${liveStreamSteps === segCounter ? 'Reasoning' : 'Resumed reasoning'} (${liveStreamSteps} steps)`;
      const sep = activeThinkingBuf ? `\n\n── Step ${liveStreamSteps} ──\n` : '';
      if (sep) { activeThinkingBuf += sep; thinkingBodyEl.appendChild(document.createTextNode(sep)); flushThinkingChars(); }
      return;
    }
    const currentSeg = segCounter;
    const asst = liveEl.querySelector('.msg-assistant');
    const det = document.createElement('details');
    det.className = 'thinking-box';
    det.dataset.thinkingSegment = String(currentSeg);
    const keyForTurn = () => `${liveTurn.id || 'pending'}:${currentSeg}`;
    if (state.disclosure === 'forensic' || state.expandedThinkingKeys.has(keyForTurn())) {
      det.open = true;
    }
    det.addEventListener('toggle', () => {
      const k = keyForTurn();
      if (det.open) state.expandedThinkingKeys.add(k);
      else state.expandedThinkingKeys.delete(k);
    });
    const sum = document.createElement('summary');
    const labelSpan = makeEl('span', { className: 'thinking-label' }, label);
    const charsSpan = makeEl('span', { className: 'thinking-chars' }, '(0 chars)');
    sum.append(labelSpan, charsSpan);
    const body = makeEl('div', { className: 'thinking-content' });
    det.append(sum, body);
    const existingSlot = asst.querySelector('.everyday-live-reasoning-slot');
    if (state.design === 'everyday' && existingSlot) {
      existingSlot.appendChild(det);
    } else {
      asst.insertBefore(det, mdBoxEl);
    }
    activeThinkingBuf = '';
    thinkingLabelEl = labelSpan;
    thinkingCharsEl = charsSpan;
    thinkingBodyEl = body;
  };
  const ensureThinkingBox = () => {
    if (state.settings?.show_thinking === false || state.disclosure === 'everyday') return;
    if (thinkingBodyEl || !liveEl) return;
    openFreshThinkingBox('Thinking');
  };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const handleSseBlock = (block) => {
    let eventName = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let payload;
    try {
      payload = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    if (eventName === 'turn_started') {
      const oldId = liveTurn.id || 'pending';
      liveTurn.id = payload.turn_id;
      liveTurn.provider = payload.provider || 'ollama';
      liveTurn.requested_model = payload.requested_model;
      liveTurn.model_digest = payload.model_digest;
      if (liveEl) liveEl.dataset.turnId = payload.turn_id;
      if (oldId !== payload.turn_id) {
        if (state.attachmentsByTurn?.[oldId]) {
          state.attachmentsByTurn[payload.turn_id] = state.attachmentsByTurn[oldId];
          delete state.attachmentsByTurn[oldId];
        }
        for (const k of [...state.expandedThinkingKeys]) {
          if (k.startsWith(`${oldId}:`)) {
            state.expandedThinkingKeys.delete(k);
            state.expandedThinkingKeys.add(`${payload.turn_id}:${k.slice(oldId.length + 1)}`);
          }
        }
      }
    } else if (eventName === 'phase_change') {
      if (payload.phase === 'prefill') setLivePhase('Prefilling…');
      else if (payload.phase === 'tool') setLivePhase('Running tool…');
    } else if (eventName === 'tool_call_started') {
      setLivePhase(`Running ${payload.tool_name || 'tool'}…`);
    } else if (eventName === 'appearance_updated') {
      if (payload.appearance) {
        state.settings = {
          ...(state.settings || {}),
          theme: payload.appearance.theme ?? state.settings?.theme ?? 'system',
          appearance_accent: payload.appearance.accent ?? state.settings?.appearance_accent ?? 'amber',
          appearance_custom_colors: payload.appearance.custom_colors !== undefined ? payload.appearance.custom_colors : (state.settings?.appearance_custom_colors ?? null),
          appearance_density: payload.appearance.density ?? state.settings?.appearance_density ?? 'comfortable',
          appearance_font_scale: payload.appearance.font_scale ?? state.settings?.appearance_font_scale ?? 100,
        };
        applyAppearance(state.settings);
        customPaletteUi.syncFromSettings(state.settings);
      }
    } else if (eventName === 'thinking_segment_start') {
      openFreshThinkingBox(payload.label || 'Resumed reasoning');
    } else if (eventName === 'thinking_delta') {
      const t0 = performance.now();
      liveTurn.thinking_text = (liveTurn.thinking_text || '') + payload.text;
      ensureThinkingBox();
      setLivePhase('Reasoning live…');
      if (thinkingBodyEl) {
        activeThinkingBuf += payload.text;
        thinkingBodyEl.appendChild(document.createTextNode(payload.text));
        if (!thinkingCharsTimer) {
          thinkingCharsTimer = setTimeout(flushThinkingChars, 150);
        }
      }
      if (!recordedFirstDelta) {
        recordedFirstDelta = true;
        try {
          window.__goblinThinkingPerf = {
            firstDeltaPerfMs: t0,
            insertLatencyMs: Number((performance.now() - t0).toFixed(2)),
            segmentCount: segCounter,
          };
        } catch {
        }
      }
    } else if (eventName === 'progress_note') {
      if (payload.text && liveEl) {
        const asst = liveEl.querySelector('.msg-assistant');
        if (asst && mdBoxEl) {
          let box = asst.querySelector('.progress-notes-box');
          if (!box) {
            box = makeEl('div', { className: 'progress-notes-box' });
            asst.insertBefore(box, mdBoxEl);
          }
          const row = makeEl('div', { className: 'progress-note-item' });
          row.append(
            makeEl('span', { className: 'progress-note-step' }, `#${payload.call_index || box.children.length + 1}`),
            makeEl('span', {}, String(payload.text)),
          );
          box.appendChild(row);
          scrollToBottom();
        }
      }
    } else if (eventName === 'assistant_reset') {
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
      liveTurn.assistant_text = '';
      if (mdBoxEl) mdBoxEl.textContent = '';
    } else if (eventName === 'content_delta') {
      setLivePhase('Streaming…');
      liveTurn.assistant_text = (liveTurn.assistant_text || '') + payload.text;
      if (!renderTimer) renderTimer = setTimeout(flushMarkdown, 40);
    } else if (eventName === 'approval_required') {
      setTimeout(() => syncDockAndBellBadge({ bounce: true }), 0);
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
      setLivePhase(null);
      if (payload.plan) {
        const planWithBatch =
          Number(payload.batch_remaining_count || 0) > 0
            ? { ...payload.plan, _batchRemainingCount: Number(payload.batch_remaining_count) }
            : payload.plan;
        state.pendingPlans.push(planWithBatch);
        liveTurn.status = 'waiting_approval';
        updateTurnStatusChipInDom(liveEl, 'waiting_approval');
        if (liveEl) {
          const asst = liveEl.querySelector('.msg-assistant');
          if (asst && !asst.querySelector(`[data-plan-id="${CSS.escape(planWithBatch.id)}"]`)) {
            asst.insertBefore(buildApprovalCard(planWithBatch), mdBoxEl);
            scrollToBottom();
          }
        }
        renderDispatchQueue();
        updateComposerState();
        renderInspector();
      }
    } else if (eventName === 'shell_output') {
      if (payload.plan_id && payload.text) {
        const prev = state.liveShellOutputs[payload.plan_id] || '';
        state.liveShellOutputs[payload.plan_id] = `${prev}${payload.text}`.slice(-4000);
        const inspPre = document.getElementById('inspector-terminal-pre');
        if (inspPre) inspPre.textContent = state.liveShellOutputs[payload.plan_id];
        const card = els.messagesInner.querySelector(`[data-plan-id="${CSS.escape(payload.plan_id)}"]`);
        if (card) {
          let liveOut = card.querySelector('.command-live-out');
          if (!liveOut) {
            liveOut = makeEl('pre', { className: 'command-live-out' });
            card.appendChild(liveOut);
          }
          liveOut.textContent = state.liveShellOutputs[payload.plan_id];
          scrollToBottom();
        }
      }
    } else if (eventName === 'workspace_updated') {
      if (payload.workspace_root && state.activeChat && payload.chat_id === state.activeChat.id) {
        state.activeChat.workspace_root = payload.workspace_root;
        state.workspaceGrant = null;
        state.workspaceGitStatus = null;
        renderToolsHeader();
        renderStatusBar();
        refreshWorkspaceSideData().catch(() => {});
      }
    } else if (eventName === 'extensions_updated') {
      loadExtensionsPanel().catch(() => {});
    } else if (eventName === 'approval_resolved') {
      setTimeout(() => syncDockAndBellBadge(), 0);
      if (payload.plan?.id) {
        state.pendingPlans = (state.pendingPlans || []).filter((p) => p.id !== payload.plan.id);
        delete state.planUiState[payload.plan.id];
        updatePlanCardInDom(payload.plan.id, payload.plan);
        updateTurnStatusChipInDom(
          liveEl,
          'streaming',
          payload.plan.status === 'denied' ? 'Denied — finishing response…' : 'Approved — continuing…',
        );
        thinkingBodyEl = null;
        thinkingCharsEl = null;
        renderInspector();
      }
    } else if (
      eventName === 'turn_done' ||
      eventName === 'turn_cancelled' ||
      eventName === 'turn_error' ||
      eventName === 'turn_needs_continuation'
    ) {
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
      if (thinkingCharsTimer) { clearTimeout(thinkingCharsTimer); flushThinkingChars(); }
      setLivePhase(null);
      if (payload.turn) {
        const idx = state.turns.indexOf(liveTurn);
        if (idx !== -1) state.turns[idx] = payload.turn;
      } else if (eventName === 'turn_error') {
        liveTurn.status = 'failed';
        liveTurn.error_message = payload.message || 'Unknown error';
      }
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (block.trim()) handleSseBlock(block);
      }
    }
  } finally {
    if (renderTimer) clearTimeout(renderTimer);
    if (thinkingCharsTimer) clearTimeout(thinkingCharsTimer);
    flushThinkingChars();
    setLivePhase(null);
  }
}
function flushActiveLiveTurnDom(chatId) {
  if (chatId !== state.activeChatId) return;
  const lt = state.liveTurnsByChat[chatId];
  if (!lt) return;
  let target = state.turns.find((t) => t.id === lt.id);
  if (!target) {
    target = {
      id: lt.id,
      chat_id: chatId,
      seq: lt.seq || state.turns.length + 1,
      user_text: lt.user_text || '',
      assistant_text: lt.assistant_text || '',
      thinking_text: lt.thinking_text || '',
      provider: lt.provider || activeProvider(),
      requested_model: lt.requested_model || state.activeChat?.selected_model || null,
      status: lt.status === 'queued' ? 'streaming' : lt.status || 'streaming',
      disposition: {
        thinking_segments: lt.thinking_segments || [],
        ...(Array.isArray(lt.progress_notes) && lt.progress_notes.length > 0 ? { progress_notes: lt.progress_notes } : {}),
      },
    };
    state.turns.push(target);
  } else {
    target.assistant_text = lt.assistant_text || '';
    target.thinking_text = lt.thinking_text || '';
    target.status = lt.status === 'queued' ? 'streaming' : lt.status || 'streaming';
    target.disposition = {
      ...(target.disposition || {}),
      thinking_segments: Array.isArray(lt.thinking_segments) ? lt.thinking_segments : [],
      ...(Array.isArray(lt.progress_notes) && lt.progress_notes.length > 0 ? { progress_notes: lt.progress_notes } : {}),
    };
  }
  const liveEl = els.messagesInner?.querySelector(`[data-turn-id="${CSS.escape(String(lt.id))}"]`);
  if (!liveEl) {
    renderTranscript({ preserveScroll: true });
    return;
  }
  if (Array.isArray(lt.progress_notes) && lt.progress_notes.length > 0) {
    const asst = liveEl.querySelector('.msg-assistant');
    const mdTarget = liveEl.querySelector('.assistant-markdown');
    if (asst && mdTarget) {
      let box = asst.querySelector('.progress-notes-box');
      if (!box) {
        box = makeEl('div', { className: 'progress-notes-box' });
        asst.insertBefore(box, mdTarget);
      }
      if (box.children.length !== lt.progress_notes.length) {
        box.textContent = '';
        for (const note of lt.progress_notes) {
          const row = makeEl('div', { className: 'progress-note-item' });
          row.append(
            makeEl('span', { className: 'progress-note-step' }, `#${note.call_index || 1}`),
            makeEl('span', {}, note.text),
          );
          box.appendChild(row);
        }
      }
    }
  }
  const mdBox = liveEl.querySelector('.assistant-markdown');
  if (mdBox) {
    if (isUserInteractingInsideNode(mdBox)) {
      if (!state.liveRenderTimer) {
        state.liveRenderTimer = setTimeout(() => {
          state.liveRenderTimer = null;
          flushActiveLiveTurnDom(chatId);
        }, 140);
      }
    } else {
      mdBox.textContent = '';
      if (lt.assistant_text) {
        mdBox.appendChild(
          renderMarkdownToFragment(lt.assistant_text, {
            onCopyCode: (code, btn) => copyTextSafe(code, btn),
            chartRenderer: renderChartOrSafeFallback,
            cardsRenderer: renderVoolCardsOrFallback,
            allowSafeBreak: state.design !== 'baseline',
            resolveWorkspaceImage: makeWorkspaceImageResolver(state.activeChatId, lt.id || ''),
          }),
        );
      }
    }
  }
  if (lt.live_phase_label) {
    updateTurnStatusChipInDom(liveEl, 'streaming', lt.live_phase_label);
  }
  if (lt.thinking_text && state.settings?.show_thinking !== false && state.disclosure !== 'everyday') {
    const segs = Array.isArray(lt.thinking_segments) && lt.thinking_segments.length
      ? lt.thinking_segments
      : [{ segment_index: 1, label: 'Initial reasoning', text: lt.thinking_text }];
    const asst = liveEl.querySelector('.msg-assistant');
    if (asst) {
      for (const seg of segs) {
        let box = asst.querySelector(`details.thinking-box[data-thinking-segment="${seg.segment_index}"]`);
        if (!box) {
          box = document.createElement('details');
          box.className = 'thinking-box';
          box.dataset.thinkingSegment = String(seg.segment_index);
          const key = `${lt.id}:${seg.segment_index}`;
          if (state.disclosure === 'forensic' || state.expandedThinkingKeys.has(key)) box.open = true;
          box.addEventListener('toggle', () => {
            if (box.open) state.expandedThinkingKeys.add(key);
            else state.expandedThinkingKeys.delete(key);
          });
          const sum = document.createElement('summary');
          sum.append(
            makeEl('span', { className: 'thinking-label' }, seg.label || 'Thinking'),
            makeEl('span', { className: 'thinking-chars' }, `(${(seg.text || '').length} chars)`),
          );
          const body = makeEl('div', { className: 'thinking-content' }, seg.text || '');
          box.append(sum, body);
          const existingSlot = asst.querySelector('.everyday-live-reasoning-slot');
          if (state.design === 'everyday' && existingSlot) existingSlot.appendChild(box);
          else if (mdBox) asst.insertBefore(box, mdBox);
          else asst.appendChild(box);
        } else {
          const body = box.querySelector('.thinking-content');
          const chars = box.querySelector('.thinking-chars');
          if (body && body.textContent !== (seg.text || '')) body.textContent = seg.text || '';
          if (chars) chars.textContent = `(${(seg.text || '').length} chars)`;
        }
      }
    }
  }
  if (state.design === 'everyday' && lt.assistant_text) {
    const slot = liveEl.querySelector('.everyday-live-reasoning-slot');
    if (slot) slot.classList.add('hidden');
  }
  scrollToBottom();
}
function scheduleActiveLiveRender(chatId) {
  if (chatId !== state.activeChatId) return;
  if (state.liveRenderTimer) return;
  state.liveRenderTimer = setTimeout(() => {
    state.liveRenderTimer = null;
    flushActiveLiveTurnDom(chatId);
  }, 40);
}
function handleServerEvent(eventName, payload) {
  if (!payload || typeof payload !== 'object') return;
  if (eventName === 'snapshot') {
    if (payload.chats_runtime && typeof payload.chats_runtime === 'object') {
      state.chatRuntimeById = { ...payload.chats_runtime };
      for (const cid of Object.keys(state.liveTurnsByChat)) {
        const rt = state.chatRuntimeById[cid];
        if (!rt || !['streaming', 'executing_effect', 'queued'].includes(rt.phase)) {
          delete state.liveTurnsByChat[cid];
        }
      }
    }
    if (payload.scheduler) state.scheduler = payload.scheduler;
    renderExplorer();
    renderStatusBar();
    updateComposerState();
    if (state.eventSourceConnectedOnce && state.activeChatId) {
      scheduleActiveChatSync({ preserveScroll: true, delayMs: 20 });
    }
    state.eventSourceConnectedOnce = true;
    return;
  }
  if (eventName === 'scheduler_updated') {
    if (payload.chats_runtime && typeof payload.chats_runtime === 'object') {
      state.chatRuntimeById = { ...state.chatRuntimeById, ...payload.chats_runtime };
    }
    if (payload.scheduler) state.scheduler = payload.scheduler;
    renderExplorer();
    renderDispatchQueue();
    renderModelSelector();
    renderToolsHeader();
    updateComposerState();
    renderStatusBar();
    return;
  }
  if (eventName === 'chat_updated') {
    refreshChatsListOnly().then(() => {
      if (payload.chat_id && payload.chat_id === state.activeChatId && payload.action !== 'deleted') {
        renderModelSelector();
        renderToolsHeader();
        updateComposerState();
      }
    });
    if (payload.action === 'deleted') {
      delete state.scrollByChat[payload.chat_id];
      saveScrollByChatToStorage();
      if (loadSelectedChatId() === payload.chat_id) saveSelectedChatId(null);
      if (payload.chat_id === state.activeChatId) {
        if (state.pendingActiveSyncTimer) {
          clearTimeout(state.pendingActiveSyncTimer);
          state.pendingActiveSyncTimer = null;
        }
        state.activeChatId = null;
        loadChats().catch(() => {});
      }
    }
    return;
  }
  if (eventName === 'settings_updated' && payload.settings) {
    state.appearanceOverrides = null;
    state.settings = { ...(state.settings || {}), ...payload.settings };
    applyAppearanceSettings(state.settings);
    applyLanguage(state.settings.ui_language);
    syncLiveSettingsControls(state.settings);
    updatePermissionStatusUi();
    return;
  }
  if (eventName === 'notification_fired') {
    const n = payload.notification;
    if (n) {
      state.notifications = [n, ...(state.notifications || []).filter((item) => item.id !== n.id)].slice(0, 40);
    }
    if (typeof payload.unread_count === 'number') state.unreadNotificationsCount = payload.unread_count;
    else state.unreadNotificationsCount = (state.notifications || []).filter((item) => !item.read_at).length;
    syncDockAndBellBadge({ bounce: true });
    if (n) {
      showReminderToast(n);
      if (
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted' &&
        (document.hidden || !document.hasFocus())
      ) {
        try {
          const osNotif = new Notification(n.title || 'VOOL Reminder', { body: n.body || '', tag: n.id });
          osNotif.onclick = () => {
            try { window.focus(); } catch {}
            const total = Math.max(0, Number(state.unreadNotificationsCount || 0) + computePendingApprovalsCount());
            if (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) {
              window.__TAURI__.core.invoke('set_dock_badge', { count: total, bounce: false, focus: true }).catch(() => {});
            }
            if (n.chat_id) {
              setActiveView('chat');
              selectChat(n.chat_id);
              ackNotificationRead(n.id);
            } else {
              try { els.notifPopover?.showPopover?.(); } catch {}
            }
            try { osNotif.close?.(); } catch {}
          };
        } catch {}
      }
    }
    return;
  }
  if (eventName === 'notifications_updated') {
    if (Array.isArray(payload.notifications)) state.notifications = payload.notifications;
    if (typeof payload.unread_count === 'number') state.unreadNotificationsCount = payload.unread_count;
    syncDockAndBellBadge();
    return;
  }
  if (eventName === 'local_engine_ready') { refreshModels(true, 'ollama').catch(() => {}); return; }
  if (eventName === 'local_models_unloaded') { state.runningModels = []; updateProviderStatusPill(); return; }
  const chatId = payload.chat_id || null;
  if (!chatId) return;
  if (eventName === 'queue_updated') {
    if (Array.isArray(payload.queue_items)) {
      state.queueByChat[chatId] = payload.queue_items.map((sq) => ({
        id: sq.id,
        text: sq.text || '',
        attachmentIds: Array.isArray(sq.attachment_ids) ? sq.attachment_ids : [],
        attachmentNames: Array.isArray(sq.attachment_names) ? sq.attachment_names : [],
        createdAt: sq.created_at,
        globalSeq: sq.global_seq ?? sq.position,
        autoDispatch: Boolean(sq.auto_dispatch),
      }));
      saveQueueToStorage();
    }
    if (typeof payload.queue_paused === 'boolean') {
      state.queuePausedByChat[chatId] = payload.queue_paused;
    }
    if (payload.chat_runtime) {
      state.chatRuntimeById[chatId] = payload.chat_runtime;
    }
    renderExplorer();
    if (chatId === state.activeChatId) {
      renderDispatchQueue();
      renderPendingAttachments();
      updateComposerState();
    }
    return;
  }
  if (eventName === 'appearance_updated' && payload.appearance) {
    const nextCustom = payload.appearance.custom_colors !== undefined ? payload.appearance.custom_colors : (state.settings?.appearance_custom_colors ?? null);
    state.settings = { ...(state.settings || {}), theme: payload.appearance.theme ?? state.settings?.theme ?? 'system', appearance_accent: payload.appearance.accent ?? state.settings?.appearance_accent ?? 'amber', appearance_custom_colors: nextCustom, appearance_density: payload.appearance.density ?? state.settings?.appearance_density ?? 'comfortable', appearance_font_scale: payload.appearance.font_scale ?? state.settings?.appearance_font_scale ?? 100 };
    customPaletteUi.syncFromSettings(state.settings);
    applyAppearance(state.settings);
    return;
  }
  if (eventName === 'turn_queued') {
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: 'queued',
      turn_id: payload.turn_id || state.chatRuntimeById[chatId]?.turn_id || null,
      global_queue_position: payload.position ?? 1,
      resource_key: payload.resource_key || null,
    };
    renderExplorer();
    if (chatId === state.activeChatId) {
      renderDispatchQueue();
      updateComposerState();
      renderInspector();
    }
    return;
  }
  if (eventName === 'turn_started') {
    state.unreadCompletedChats.delete(chatId);
    state.unreadFailedChats.delete(chatId);
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: 'streaming',
      turn_id: payload.turn_id,
      global_queue_position: null,
      resource_key: payload.resource_key || null,
    };
    if (payload.turn_id) {
      adoptServerTurnIdInState({
        turns: chatId === state.activeChatId ? state.turns : null,
        optimisticMap: state.optimisticTurnsByChat,
        chatId,
        clientRequestId: payload.client_request_id || null,
        serverTurnId: payload.turn_id,
        attachmentsByTurn: state.attachmentsByTurn,
        expandedThinkingKeys: state.expandedThinkingKeys,
        container: chatId === state.activeChatId ? els.messagesInner : null,
      });
    }
    const prevLt = state.liveTurnsByChat[chatId];
    const dbTurn = chatId === state.activeChatId ? state.turns.find((t) => t.id === payload.turn_id) : null;
    const keepPrior = Boolean(payload.continuation_append || payload.continuation_resume);
    const seedSegs = prevLt?.thinking_segments?.length
      ? prevLt.thinking_segments
      : Array.isArray(dbTurn?.disposition?.thinking_segments)
        ? dbTurn.disposition.thinking_segments.map((s) => ({ ...s }))
        : [];
    state.liveTurnsByChat[chatId] = {
      id: payload.turn_id,
      chat_id: chatId,
      seq: payload.seq || prevLt?.seq || dbTurn?.seq || null,
      user_text: prevLt?.user_text || dbTurn?.user_text || '',
      assistant_text: payload.continuation_append ? prevLt?.assistant_text || dbTurn?.assistant_text || '' : '',
      thinking_text: keepPrior ? prevLt?.thinking_text || dbTurn?.thinking_text || '' : '',
      thinking_segments: keepPrior ? seedSegs : [],
      progress_notes: keepPrior ? (prevLt?.progress_notes || dbTurn?.disposition?.progress_notes || []).slice() : [],
      provider: payload.provider || dbTurn?.provider || 'ollama',
      requested_model: payload.requested_model || dbTurn?.requested_model || null,
      status: 'streaming',
      phase: 'streaming',
      live_phase_label: payload.continuation_resume || payload.continuation_append ? 'Continuing…' : 'Prefilling…',
      live_shell_outputs: prevLt?.live_shell_outputs || {},
    };
    renderExplorer();
    if (chatId === state.activeChatId) {
      renderModelSelector();
      renderToolsHeader();
      updateComposerState();
      scheduleActiveChatSync({ preserveScroll: Boolean(state.userDetachedScroll), delayMs: 15 });
    }
    return;
  }
  if (
    eventName === 'phase_change' ||
    eventName === 'tool_call_started' ||
    eventName === 'thinking_segment_start' ||
    eventName === 'thinking_delta' ||
    eventName === 'progress_note' ||
    eventName === 'assistant_reset' ||
    eventName === 'content_delta' ||
    eventName === 'shell_output'
  ) {
    let lt = state.liveTurnsByChat[chatId];
    if (!lt && payload.turn_id) {
      const dbTurn = chatId === state.activeChatId ? state.turns.find((t) => t.id === payload.turn_id) : null;
      lt = { id: payload.turn_id, chat_id: chatId, seq: dbTurn?.seq || null, user_text: dbTurn?.user_text || '', assistant_text: '', thinking_text: dbTurn?.thinking_text || '', thinking_segments: Array.isArray(dbTurn?.disposition?.thinking_segments) ? dbTurn.disposition.thinking_segments.map((s) => ({ ...s })) : [], progress_notes: Array.isArray(dbTurn?.disposition?.progress_notes) ? dbTurn.disposition.progress_notes.slice() : [], provider: dbTurn?.provider || activeProvider(), requested_model: dbTurn?.requested_model || null, status: 'streaming', phase: 'streaming', live_phase_label: 'Streaming…', live_shell_outputs: {} };
      state.liveTurnsByChat[chatId] = lt;
    }
    if (!lt) return;
    if (eventName === 'phase_change') {
      lt.phase = payload.phase || lt.phase;
      lt.live_phase_label =
        payload.phase === 'prefill'
          ? 'Prefilling…'
          : payload.phase === 'tool'
            ? 'Running tool…'
            : payload.phase === 'rate_limit_backoff'
              ? `Rate-limited (429) — retry #${payload.attempt || 1}…`
              : lt.live_phase_label;
    } else if (eventName === 'tool_call_started') {
      lt.phase = 'tool';
      lt.live_phase_label = `Running ${payload.tool_name || 'tool'}…`;
    } else if (eventName === 'thinking_segment_start') {
      lt.thinking_segments = [
        ...(lt.thinking_segments || []),
        {
          segment_index: payload.segment_index || (lt.thinking_segments?.length || 0) + 1,
          label: payload.label || 'Resumed reasoning',
          after_plan_id: payload.after_plan_id || null,
          text: '',
        },
      ];
    } else if (eventName === 'thinking_delta') {
      const txt = payload.text || '';
      lt.thinking_text = (lt.thinking_text || '') + txt;
      lt.live_phase_label = 'Reasoning live…';
      const segIdx = payload.segment_index || 1;
      lt.thinking_segments = lt.thinking_segments || [];
      let seg = lt.thinking_segments.find((s) => s.segment_index === segIdx);
      if (!seg) {
        seg = { segment_index: segIdx, label: segIdx === 1 ? 'Initial reasoning' : 'Resumed reasoning', text: '' };
        lt.thinking_segments.push(seg);
      }
      seg.text += txt;
    } else if (eventName === 'progress_note') {
      if (payload.text) {
        lt.progress_notes = Array.isArray(lt.progress_notes) ? lt.progress_notes : [];
        lt.progress_notes.push({
          call_index: payload.call_index || lt.progress_notes.length + 1,
          text: String(payload.text).slice(0, 600),
        });
        if (lt.progress_notes.length > 16) lt.progress_notes = lt.progress_notes.slice(-16);
      }
    } else if (eventName === 'assistant_reset') {
      lt.assistant_text = '';
    } else if (eventName === 'content_delta') {
      lt.assistant_text = (lt.assistant_text || '') + (payload.text || '');
      lt.live_phase_label = 'Streaming…';
    } else if (eventName === 'shell_output' && payload.plan_id && payload.text) {
      const prev = lt.live_shell_outputs?.[payload.plan_id] || '';
      lt.live_shell_outputs = { ...(lt.live_shell_outputs || {}), [payload.plan_id]: `${prev}${payload.text}`.slice(-4000) };
      if (chatId === state.activeChatId) {
        state.liveShellOutputs[payload.plan_id] = lt.live_shell_outputs[payload.plan_id];
        const inspPre = document.getElementById('inspector-terminal-pre');
        if (inspPre) inspPre.textContent = state.liveShellOutputs[payload.plan_id];
        const card = els.messagesInner?.querySelector(`[data-plan-id="${CSS.escape(payload.plan_id)}"]`);
        if (card) {
          let liveOut = card.querySelector('.command-live-out');
          if (!liveOut) {
            liveOut = makeEl('pre', { className: 'command-live-out' });
            card.appendChild(liveOut);
          }
          liveOut.textContent = state.liveShellOutputs[payload.plan_id];
          scrollToBottom();
        }
      }
      return;
    }
    if (chatId === state.activeChatId) {
      scheduleActiveLiveRender(chatId);
    }
    return;
  }
  if (eventName === 'approval_required') {
    delete state.liveTurnsByChat[chatId];
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: 'waiting_approval',
      turn_id: payload.plan?.turn_id || payload.turn?.id || null,
      waiting_approval: true,
      pending_plan_count: (state.chatRuntimeById[chatId]?.pending_plan_count || 0) + 1,
    };
    renderExplorer();
    syncDockAndBellBadge({ bounce: true });
    if (chatId === state.activeChatId) {
      scheduleActiveChatSync({ preserveScroll: false, delayMs: 15 });
    }
    return;
  }
  if (eventName === 'approval_resolved') {
    if (payload.plan?.id) {
      delete state.planUiState[payload.plan.id];
      if (chatId === state.activeChatId) {
        state.pendingPlans = (state.pendingPlans || []).filter((p) => p.id !== payload.plan.id);
        updatePlanCardInDom(payload.plan.id, payload.plan);
        renderInspector();
      }
    }
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: 'streaming',
      waiting_approval: false,
      pending_plan_count: 0,
    };
    renderExplorer();
    syncDockAndBellBadge();
    return;
  }
  if (
    eventName === 'turn_done' ||
    eventName === 'turn_cancelled' ||
    eventName === 'turn_error' ||
    eventName === 'turn_needs_continuation'
  ) {
    delete state.liveTurnsByChat[chatId];
    const nextPhase = eventName === 'turn_needs_continuation' ? 'needs_continuation' : 'idle';
    const lastStatus =
      eventName === 'turn_done'
        ? payload.turn?.status || 'completed'
        : eventName === 'turn_cancelled'
          ? 'cancelled'
          : eventName === 'turn_needs_continuation'
            ? 'needs_continuation'
            : 'failed';
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: nextPhase,
      turn_id: nextPhase === 'idle' ? null : payload.turn?.id || null,
      waiting_approval: false,
      pending_plan_count: 0,
      last_turn_status: lastStatus,
    };
    if (chatId !== state.activeChatId) {
      if (eventName === 'turn_done') {
        state.unreadCompletedChats.add(chatId);
        state.unreadFailedChats.delete(chatId);
      } else if (eventName === 'turn_error') {
        state.unreadFailedChats.add(chatId);
      }
    }
    renderExplorer();
    if (chatId === state.activeChatId) {
      if (state.liveRenderTimer) {
        clearTimeout(state.liveRenderTimer);
        state.liveRenderTimer = null;
      }
      scheduleActiveChatSync({ preserveScroll: true, delayMs: 20 });
    }
    if (state.voolCloudConfigured && (payload?.turn?.provider === 'vool_cloud' || activeProvider() === 'vool_cloud')) {
      refreshVoolCloudFuelStatus().catch(() => {});
    }
  }
}
function connectEventStream() {
  if (IS_EMBED || typeof EventSource === 'undefined') return;
  if (state.eventSource) {
    try {
      state.eventSource.close();
    } catch {
    }
  }
  const es = new EventSource('/api/events');
  state.eventSource = es;
  const eventTypes = [
    'snapshot',
    'scheduler_updated',
    'chat_updated',
    'queue_updated',
    'turn_queued',
    'turn_started',
    'phase_change',
    'tool_call_started',
    'tool_call_result',
    'thinking_segment_start',
    'thinking_delta',
    'progress_note',
    'assistant_reset',
    'content_delta',
    'shell_output',
    'approval_required',
    'approval_resolved',
    'appearance_updated',
    'settings_updated',
    'notification_fired',
    'notifications_updated',
    'local_engine_ready',
    'local_models_unloaded',
    'turn_done',
    'turn_cancelled',
    'turn_error',
    'turn_needs_continuation',
  ];
  for (const type of eventTypes) {
    es.addEventListener(type, (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        handleServerEvent(type, parsed);
      } catch {
      }
    });
  }
}
async function sendMessage(textOverride = null, { attachmentIds = null, retryFromTurnId = null } = {}) {
  const chatId = state.activeChatId;
  if (!chatId) return;
  if (Number(state.uploadsInFlight || 0) > 0) {
    setBanner('Please wait for attachment upload to finish before sending.', { tone: 'info', autoClearMs: 3500 });
    return;
  }
  if (activeProvider() === 'vool_cloud' && !isVoolSparkUsable()) {
    openCloudPassDialog();
    return;
  }
  if (state.submitInFlight) return;
  const unqueuedAtts = getUnqueuedPendingAttachments(chatId);
  const draftRevAtSubmit = state.draftRevision;
  const text = (textOverride ?? els.composerInput.value).trim();
  const pendingIds = Array.isArray(attachmentIds) ? attachmentIds : unqueuedAtts.map((a) => a.id);
  const submittedAttObjs = (state.pendingAttachments || []).filter((a) => pendingIds.includes(a.id));
  if (!text && pendingIds.length === 0) return;
  state.submitInFlight = true;
  const clientRequestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  if (textOverride === null && state.draftRevision === draftRevAtSubmit) {
    els.composerInput.value = '';
    delete state.draftsByChat[chatId];
    saveDraftsToStorage();
    state.draftRevision += 1;
    autoResizeComposer();
  }
  const acceptedDraftRev = state.draftRevision;
  if (pendingIds.length > 0) {
    const idSet = new Set(pendingIds);
    state.pendingAttachments = (state.pendingAttachments || []).filter((a) => !idSet.has(a.id));
    renderPendingAttachments();
  }
  setBanner('');
  const canOptimisticInsert =
    !retryFromTurnId &&
    !isChatRunning(chatId) &&
    !hasPendingApprovalOwner() &&
    !isChatQueuedForSlot(chatId) &&
    !isZeroModelSetupState();
  if (canOptimisticInsert) {
    const effText = text || 'Please inspect the attached file(s).';
    const optTurn = createOptimisticTurnRecord({
      clientRequestId,
      chatId,
      seq: (state.turns?.length || 0) + 1,
      userText: effText,
      provider: activeProvider(),
      requestedModel: state.activeChat?.selected_model || els.modelSelect?.value || null,
    });
    let chatOptMap = state.optimisticTurnsByChat.get(chatId);
    if (!chatOptMap) {
      chatOptMap = new Map();
      state.optimisticTurnsByChat.set(chatId, chatOptMap);
    }
    chatOptMap.set(clientRequestId, { turn: optTurn, adoptedTurnId: null });
    if (submittedAttObjs.length > 0) {
      state.attachmentsByTurn[clientRequestId] = submittedAttObjs.slice();
    }
    state.turns.push(optTurn);
    renderTranscript({ preserveScroll: false });
  }
  try {
    const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        attachment_ids: pendingIds,
        attachment_names: submittedAttObjs.map((a) => a.filename),
        mode: 'async',
        close_paused_continuation: true,
        client_request_id: clientRequestId,
        ...(retryFromTurnId ? { retry_from_turn_id: retryFromTurnId } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.chat_runtime) state.chatRuntimeById[chatId] = data.chat_runtime;
    if (data.scheduler) state.scheduler = data.scheduler;
    if (Array.isArray(data.queue_items)) {
      state.queueByChat[chatId] = data.queue_items.map((sq) => ({
        id: sq.id,
        text: sq.text || '',
        attachmentIds: Array.isArray(sq.attachment_ids) ? sq.attachment_ids : [],
        attachmentNames: Array.isArray(sq.attachment_names) ? sq.attachment_names : [],
        createdAt: sq.created_at,
        globalSeq: sq.global_seq ?? sq.position,
        autoDispatch: Boolean(sq.auto_dispatch),
      }));
      saveQueueToStorage();
    }
    state.queuePausedByChat[chatId] = false;
    if (data.action === 'setup_intercepted') {
      removeOptimisticTurnFromState({
        turns: state.activeChatId === chatId ? state.turns : null,
        optimisticMap: state.optimisticTurnsByChat,
        chatId,
        clientRequestId,
        attachmentsByTurn: state.attachmentsByTurn,
      });
      state.setupScanResult = data.scan || null;
      if (data.scan?.advice) state.hardwareAdvice = data.scan.advice;
      if (data.connected && data.scan?.ready_provider) {
        await refreshModels(true, data.scan.ready_provider);
        setBanner(`Connected to ${data.scan.ready_model} — ready to chat!`);
      }
      await syncActiveChat({ preserveScroll: false });
      renderExplorer();
      return;
    }
    if (data.action === 'dispatched' && data.turn_id) {
      adoptServerTurnIdInState({
        turns: state.activeChatId === chatId ? state.turns : null,
        optimisticMap: state.optimisticTurnsByChat,
        chatId,
        clientRequestId,
        serverTurnId: data.turn_id,
        attachmentsByTurn: state.attachmentsByTurn,
        expandedThinkingKeys: state.expandedThinkingKeys,
        container: state.activeChatId === chatId ? els.messagesInner : null,
      });
    } else if (data.action !== 'dispatched' && canOptimisticInsert) {
      const removed = removeOptimisticTurnFromState({
        turns: state.activeChatId === chatId ? state.turns : null,
        optimisticMap: state.optimisticTurnsByChat,
        chatId,
        clientRequestId,
        attachmentsByTurn: state.attachmentsByTurn,
      });
      if (removed && state.activeChatId === chatId) renderTranscript({ preserveScroll: true });
    }
    logDispatchEvent(data.action === 'dispatched' ? 'dispatched' : 'enqueued', {
      chatId,
      itemId: data.queue_item?.id,
      action: data.action,
      text: text.slice(0, 60),
    });
    renderExplorer();
    if (state.activeChatId === chatId) {
      renderDispatchQueue();
      renderModelSelector();
      renderToolsHeader();
      updateComposerState();
      renderStatusBar();
      if (data.action === 'dispatched') {
        scheduleActiveChatSync({ preserveScroll: false, delayMs: 25 });
      }
    }
  } catch (err) {
    const rolledBack = removeOptimisticTurnFromState({
      turns: state.activeChatId === chatId ? state.turns : null,
      optimisticMap: state.optimisticTurnsByChat,
      chatId,
      clientRequestId,
      attachmentsByTurn: state.attachmentsByTurn,
    });
    if (state.activeChatId === chatId) {
      if (rolledBack) renderTranscript({ preserveScroll: true });
      if (textOverride === null && state.draftRevision === acceptedDraftRev && !els.composerInput.value) {
        els.composerInput.value = text;
        saveCurrentDraft();
        autoResizeComposer();
      }
      if (submittedAttObjs.length > 0) {
        const existingIds = new Set((state.pendingAttachments || []).map((a) => a.id));
        state.pendingAttachments = [
          ...(state.pendingAttachments || []),
          ...submittedAttObjs.filter((a) => !existingIds.has(a.id)),
        ];
        renderPendingAttachments();
      }
      setBanner(`Send rejected: ${err?.message || 'Submission failed.'}`);
      updateComposerState();
    }
  } finally {
    state.submitInFlight = false;
  }
}
async function resolveApproval(
  planId,
  decision,
  {
    grantChatCommand = false,
    grantChatSandbox = false,
    grantWorkspaceEdits = false,
    authorizeSkillRead = false,
    grantChatSkillWrites = false,
    actionPin = null,
    setActionPin = false,
    approveBatch = false,
  } = {},
) {
  const chatId = state.activeChatId;
  if (!chatId || isChatRunning(chatId)) return;
  if (state.planUiState[planId]?.phase === 'submitting') return;
  state.planUiState[planId] = { phase: 'submitting', decision };
  clearTransientBanner('streaming_guard');
  const existingPlan =
    (state.pendingPlans || []).find((p) => p.id === planId) ||
    Object.values(state.plansByTurn || {}).flat().find((p) => p.id === planId);
  updatePlanCardInDom(planId, existingPlan || { id: planId, status: 'pending' }, state.planUiState[planId]);
  updateComposerState();
  const targetTurn =
    (existingPlan && state.turns.find((t) => t.id === existingPlan.turn_id)) ||
    state.turns.find((t) => t.status === 'waiting_approval') ||
    state.turns[state.turns.length - 1];
  const liveEl = targetTurn
    ? els.messagesInner.querySelector(`[data-turn-id="${targetTurn.id}"]`)
    : els.messagesInner.lastElementChild;
  updateTurnStatusChipInDom(
    liveEl,
    'streaming',
    decision === 'deny' ? 'Denied — finishing response…' : 'Approved — continuing…',
  );
  try {
    const res = await fetch(
      `/api/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(planId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision,
          mode: 'async',
          ...(grantChatCommand ? { grant_chat_command: true } : {}),
          ...(grantChatSandbox ? { grant_chat_sandbox: true } : {}),
          ...(grantWorkspaceEdits ? { grant_workspace_edits: true } : {}),
          ...(authorizeSkillRead ? { authorize_skill_read: true } : {}),
          ...(grantChatSkillWrites ? { grant_chat_skill_writes: true } : {}),
          ...(actionPin ? { action_pin: actionPin } : {}),
          ...(setActionPin ? { set_action_pin: true } : {}),
          ...(approveBatch ? { approve_batch: true } : {}),
        }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.decision_receipt_id && state.planUiState[planId]) {
      state.planUiState[planId].decisionReceiptId = data.decision_receipt_id;
    }
    if (setActionPin && actionPin) state.actionPinConfigured = true;
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: data.active_owner?.phase || 'streaming',
      turn_id: data.turn_id || existingPlan?.turn_id || null,
      waiting_approval: false,
      pending_plan_count: 0,
    };
    renderExplorer();
    updateComposerState();
  } catch (err) {
    delete state.planUiState[planId];
    setBanner(`Approval resolution failed: ${err.message}`);
    await syncActiveChat({ preserveScroll: true });
    const cardEl = els.messagesInner?.querySelector(`[data-plan-id="${planId}"]`);
    cardEl?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    cardEl?.querySelector?.('.action-pin-inline-input')?.focus?.();
  }
}
async function continuePausedTurn(turnId, extraSteps) {
  const chatId = state.activeChatId;
  if (!chatId || isChatRunning(chatId)) return;
  clearTransientBanner('streaming_guard');
  const targetTurn = state.turns.find((t) => t.id === turnId) || { status: 'needs_continuation' };
  const isOutputCapContinuation = targetTurn.status === 'partial';
  const liveEl = els.messagesInner.querySelector(`[data-turn-id="${turnId}"]`);
  liveEl?.querySelector('.continuation-card')?.remove();
  updateTurnStatusChipInDom(liveEl, 'streaming', isOutputCapContinuation ? 'Continuing output…' : 'Continuing…');
  const curPerm = state.settings?.default_permission_mode || 'standard';
  const stepsToGrant = Number(extraSteps) || (curPerm === 'host_yolo' ? 35 : curPerm === 'workspace_yolo' ? 20 : 12);
  try {
    const res = await fetch(
      `/api/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(turnId)}/continue`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extra_steps: stepsToGrant, mode: 'async' }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.chatRuntimeById[chatId] = {
      ...(state.chatRuntimeById[chatId] || { chat_id: chatId }),
      phase: data.active_owner?.phase || 'streaming',
      turn_id: turnId,
    };
    renderExplorer();
    updateComposerState();
  } catch (err) {
    setBanner(`Continuation failed: ${err.message}`);
    await syncActiveChat({ preserveScroll: true });
  }
}
async function stopGeneration() {
  const chatId = state.activeChatId;
  if (!chatId) return;
  const rt = getChatRuntime(chatId);
  const queue = getChatQueue(chatId);
  if (!isChatRunning(chatId) && !hasPendingApprovalOwner() && !hasPausedContinuationOwner() && isChatQueuedForSlot(chatId) && queue.length > 0) {
    try {
      await api(`/api/chats/${encodeURIComponent(chatId)}/queue/${encodeURIComponent(queue[0].id)}?reason=cancelled_before_dispatch`, {
        method: 'DELETE',
      });
    } catch (err) {
      setBanner(`Cancel queued failed: ${err.message}`);
    }
    await syncActiveChat({ preserveScroll: true });
    return;
  }
  const targetTurnId = state.activeOwner?.turn_id || rt?.turn_id || null;
  let cancelRes = null;
  try {
    cancelRes = await api(`/api/chats/${encodeURIComponent(chatId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({
        ...(targetTurnId ? { turn_id: targetTurnId } : {}),
        pause_queue: true,
      }),
    });
  } catch {
  }
  if (getChatQueue(chatId).length > 0) {
    state.queuePausedByChat[chatId] = true;
    logDispatchEvent('stop_paused', { chatId, queueLen: getChatQueue(chatId).length });
  }
  await syncActiveChat({ preserveScroll: true });
  if (cancelRes?.effect_outcome === 'already_committed') {
    setBanner('Approved action had already committed before Stop arrived; committed change was preserved (not rolled back).');
  } else if (cancelRes?.effect_outcome === 'interrupted_after_start') {
    setBanner('Approved command was interrupted after starting; partial side effects are possible (inspect workspace before retrying).');
  }
}
async function stopAndSendReplacement({ fromQueueItem = null } = {}) {
  const chatId = state.activeChatId;
  if (!chatId || !isChatOwnerActive(chatId) || state.stopAndSendInFlight) return;
  let replacementText;
  let replacementAttIds;
  let replacementAttNames;
  let fromQueueItemId = null;
  if (fromQueueItem) {
    replacementText = String(fromQueueItem.text || '').trim();
    replacementAttIds = Array.isArray(fromQueueItem.attachmentIds) ? fromQueueItem.attachmentIds : [];
    replacementAttNames = Array.isArray(fromQueueItem.attachmentNames) ? fromQueueItem.attachmentNames : [];
    fromQueueItemId = fromQueueItem.id || null;
  } else {
    const unqueuedAtts = getUnqueuedPendingAttachments(chatId);
    replacementText = els.composerInput.value.trim();
    replacementAttIds = unqueuedAtts.map((a) => a.id);
    replacementAttNames = unqueuedAtts.map((a) => a.filename);
    if (!replacementText && replacementAttIds.length === 0) return;
    els.composerInput.value = '';
    delete state.draftsByChat[chatId];
    saveDraftsToStorage();
    autoResizeComposer();
  }
  if (!replacementText && replacementAttIds.length === 0) return;
  state.stopAndSendInFlight = true;
  updateComposerState();
  renderDispatchQueue();
  logDispatchEvent('stop_and_send_requested', { chatId, queueItemId: fromQueueItemId, text: replacementText.slice(0, 60) });
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chatId)}/stop-and-send`, {
      method: 'POST',
      body: JSON.stringify({
        text: replacementText,
        attachment_ids: replacementAttIds,
        attachment_names: replacementAttNames,
        ...(fromQueueItemId ? { from_queue_item_id: fromQueueItemId } : {}),
        client_request_id: `sas_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      }),
    });
    const cancelRes = res.cancel_result;
    if (cancelRes?.effect_outcome === 'already_committed') {
      setBanner('Previous approved action had already committed before Stop & Send arrived; committed change was preserved.');
    } else if (cancelRes?.effect_outcome === 'interrupted_after_start') {
      setBanner('Previous command was interrupted after starting; partial side effects are possible.');
    }
    logDispatchEvent('stop_and_send_dispatched', { chatId, action: res.action, text: replacementText.slice(0, 60) });
  } catch (err) {
    setBanner(`Stop & Send failed: ${err.message}`);
  } finally {
    state.stopAndSendInFlight = false;
    if (state.activeChatId === chatId) {
      await syncActiveChat({ preserveScroll: false });
    }
  }
}
els.railChatBtn.addEventListener('click', () => setActiveView('chat'));
els.railFilesBtn.addEventListener('click', () => setActiveView('files'));
els.railMemoryBtn.addEventListener('click', () => setActiveView('memory'));
els.railExtensionsBtn?.addEventListener('click', () => {
  state.activeSettingsTab = 'extensions';
  setActiveView('settings');
});
els.railSettingsBtn.addEventListener('click', () => {
  if (state.activeSettingsTab === 'extensions') state.activeSettingsTab = 'model';
  setActiveView('settings');
});
els.railInspectorBtn.addEventListener('click', () => {
  if (state.activeView !== 'chat') setActiveView('chat');
  toggleInspector();
});
els.railCmdBtn.addEventListener('click', openCommandPalette);
els.railHelpBtn?.addEventListener('click', () => openHelpSupportDialog({ tab: 'faq' }));
els.railThemeBtn.addEventListener('click', toggleThemeQuick);
els.toggleExplorerBtn.addEventListener('click', () => {
  if (window.innerWidth <= 1120) {
    state.mobileDrawerOpen = !state.mobileDrawerOpen;
    state.mobileInspectorOpen = false;
  } else {
    state.explorerCollapsed = !state.explorerCollapsed;
  }
  applyShellLayout();
});
els.explorerCloseMobileBtn.addEventListener('click', () => {
  state.mobileDrawerOpen = false;
  applyShellLayout();
});
els.toggleInspectorBtn.addEventListener('click', toggleInspector);
els.inspectorCloseBtn.addEventListener('click', () => {
  state.inspectorOpen = false;
  state.mobileInspectorOpen = false;
  savePref(STORAGE_INSPECTOR_KEY, '0');
  applyShellLayout();
});
els.explorerFilter.addEventListener('input', (e) => {
  state.explorerFilter = e.target.value;
  renderExplorer();
});
for (const btn of document.querySelectorAll('.fb-dial-btn')) {
  btn.addEventListener('click', () => setDisclosure(btn.dataset.disclosure));
}
for (const btn of document.querySelectorAll('.fb-design-btn')) {
  btn.addEventListener('click', () => setDesignMode(btn.dataset.designChoice));
}
for (const tab of document.querySelectorAll('.fb-set-tab')) {
  tab.addEventListener('click', () => {
    state.activeSettingsTab = tab.dataset.setTab;
    applySettingsTabUi();
    if (state.activeSettingsTab === 'extensions') loadExtensionsPanel();
  });
}
els.extRegKind?.addEventListener('change', syncExtensionKindFields);
els.extRegisterBtn?.addEventListener('click', handleRegisterExtension);
els.extRefreshBtn?.addEventListener('click', loadExtensionsPanel);
els.extScanSkillsBtn?.addEventListener('click', loadSkillsFolder);
els.extOpenSkillsDirBtn?.addEventListener('click', async () => {
  const dir = state.skillsFolderInfo?.skills_dir;
  if (dir) await revealPathInFileManager(dir);
});
els.extCreateSkillBtn?.addEventListener('click', handleCreateSkill);
els.extRegBrowseBtn?.addEventListener('click', async () => {
  const picked = await pickNativeFolder({
    defaultPath: (els.extRegPath?.value || '').trim() || state.skillsFolderInfo?.skills_dir || null,
    title: 'Select a local Skill folder (containing SKILL.md)',
  });
  if (picked && els.extRegPath) {
    els.extRegPath.value = picked;
    const base = picked.split(/[\\/]+/).filter(Boolean).pop() || '';
    if (base && els.extRegId && !els.extRegId.value.trim()) {
      els.extRegId.value = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 40);
    }
    if (base && els.extRegName && !els.extRegName.value.trim()) {
      els.extRegName.value = base;
    }
  }
});
if (els.explorerWsDetails) {
  els.explorerWsDetails.open = loadSavedPref('vool_exp_ws_open', '0') === '1';
  els.explorerWsDetails.addEventListener('toggle', () => {
    if (!state.explorerFilter.trim()) {
      savePref('vool_exp_ws_open', els.explorerWsDetails.open ? '1' : '0');
    }
  });
}
els.orModelPickerBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (els.orModelPickerBtn.disabled) return;
  setOrPickerOpen(!state.orPickerOpen);
});
els.orPickerSearch?.addEventListener('input', (e) => {
  state.orPickerSearch = e.target.value;
  state.orPickerActiveIndex = -1;
  const allChatModels = (state.providerModels.openrouter || []).filter((m) => !m.is_embedding);
  renderOpenRouterPicker(allChatModels, state.activeChat?.selected_model || '', isChatRunning(state.activeChatId));
});
els.orPickerSearch?.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
  const pickBtns = Array.from(els.orPickerList?.querySelectorAll('button.or-model-pick-btn') || []);
  if (!pickBtns.length) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const target = pickBtns[state.orPickerActiveIndex >= 0 ? state.orPickerActiveIndex : 0];
    target?.click();
    return;
  }
  e.preventDefault();
  const nextIdx =
    e.key === 'ArrowDown'
      ? (state.orPickerActiveIndex + 1) % pickBtns.length
      : (state.orPickerActiveIndex - 1 + pickBtns.length) % pickBtns.length;
  state.orPickerActiveIndex = nextIdx;
  pickBtns.forEach((btn, idx) => {
    const row = btn.closest('.or-picker-row');
    row?.classList.toggle('is-kbd-active', idx === nextIdx);
  });
  const activeBtn = pickBtns[nextIdx];
  const parentDet = activeBtn?.closest('details.or-picker-group');
  if (parentDet && !parentDet.open) parentDet.open = true;
  activeBtn?.scrollIntoView?.({ block: 'nearest' });
});
els.orModelPickerPanel?.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !state.orPickerOpen) return;
  const focusables = Array.from(
    els.orModelPickerPanel.querySelectorAll('input, summary, button:not([disabled])'),
  ).filter((el) => {
    const det = el.closest('details');
    return !det || det.open || el.tagName === 'SUMMARY';
  });
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});
document.addEventListener('click', (e) => {
  if (state.orPickerOpen && els.orModelPickerWrap && !els.orModelPickerWrap.contains(e.target)) {
    setOrPickerOpen(false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.orPickerOpen) {
    setOrPickerOpen(false);
    els.orModelPickerBtn?.focus();
  }
});
syncExtensionKindFields();
els.settingsFilter.addEventListener('input', (e) => {
  state.settingsFilter = e.target.value;
  applySettingsTabUi();
});
els.newChatBtn.addEventListener('click', createNewChat);
els.expWsBindBtn.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  openWorkspaceDialog();
});
els.workspacePill.addEventListener('click', openWorkspaceDialog);
els.statusWsText?.addEventListener('click', openWorkspaceDialog);
els.statusPermBtn?.addEventListener('click', () => {
  state.activeSettingsTab = 'privacy';
  setActiveView('settings');
});
els.statusExtBtn?.addEventListener('click', () => {
  state.activeSettingsTab = 'extensions';
  setActiveView('settings');
});
els.workspaceCloseX.addEventListener('click', () => els.workspaceDialog.close());
els.filesBindBtn.addEventListener('click', openWorkspaceDialog);
els.filesRefreshBtn.addEventListener('click', refreshWorkspaceSideData);
els.filesBackBtn.addEventListener('click', () => setActiveView('chat'));
els.memoryBackBtn.addEventListener('click', () => setActiveView('chat'));
els.settingsBackBtn.addEventListener('click', () => setActiveView('chat'));
els.settingsCancelBtn.addEventListener('click', () => setActiveView('chat'));
for (const ctrl of [
  els.settingUiLanguage,
  els.settingTheme,
  els.settingAppearanceAccent,
  els.settingAppearanceDensity,
  els.settingAppearanceFontScale,
]) {
  ctrl?.addEventListener('change', previewAppearanceFromSettingsForm);
}
els.cmdCloseX.addEventListener('click', () => els.cmdPaletteDialog.close());
els.cmdSearchInput.addEventListener('input', () => {
  state.cmdActiveIndex = 0;
  renderCommandPaletteList();
});
els.cmdSearchInput.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
  const btns = Array.from(els.cmdList?.querySelectorAll('button.cmd-item') || []);
  if (!btns.length) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    const target = btns[state.cmdActiveIndex >= 0 ? state.cmdActiveIndex : 0];
    target?.click();
    return;
  }
  e.preventDefault();
  const nextIdx =
    e.key === 'ArrowDown'
      ? (state.cmdActiveIndex + 1) % btns.length
      : (state.cmdActiveIndex - 1 + btns.length) % btns.length;
  state.cmdActiveIndex = nextIdx;
  btns.forEach((b, idx) => {
    const on = idx === nextIdx;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', String(on));
  });
  btns[nextIdx]?.scrollIntoView?.({ block: 'nearest' });
});
els.copyAllBtn.addEventListener('click', copyAllConversation);
els.refreshModelsBtn.addEventListener('click', () => refreshModels(true));
els.returnLocalBtn.addEventListener('click', async () => {
  if (!state.activeChatId || isChatRunning(state.activeChatId)) return;
  await refreshModels(false, 'ollama');
  const firstLocal = (state.providerModels.ollama || []).find((m) => !m.is_embedding)?.name || null;
  await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ provider: 'ollama', selected_model: firstLocal }),
  });
  await syncActiveChat();
});
if (els.dismissCloudBannerBtn) {
  els.dismissCloudBannerBtn.addEventListener('click', () => {
    setCloudBannerDismissed(true);
    syncCloudBannerVisibility();
  });
}
if (els.restoreCloudBannerBtn) {
  els.restoreCloudBannerBtn.addEventListener('click', () => {
    setCloudBannerDismissed(false);
    syncCloudBannerVisibility();
    setBanner('Cloud mode reminder banner re-enabled.');
  });
}
els.messagesScroll.addEventListener(
  'scroll',
  () => {
    state.userDetachedScroll = !isNearBottom(64);
    saveCurrentScroll();
    updateJumpLatestVisibility();
  },
  { passive: true },
);
els.jumpLatestBtn.addEventListener('click', () => {
  scrollToBottom({ force: true });
  saveCurrentScroll();
});
els.attachBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', async () => {
  if (els.fileInput.files?.length) {
    await uploadFiles(els.fileInput.files);
    els.fileInput.value = '';
  }
});
function clearDragActive() {
  els.mainPane.classList.remove('drag-active');
}
function hasDraggedFiles(dt) {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  if (types.some((tp) => tp === 'Files' || tp === 'public.file-url' || tp === 'text/uri-list' || tp === 'public.png' || tp === 'public.jpeg' || tp === 'public.tiff' || tp.startsWith('com.apple.pasteboard.promised-file'))) return true;
  return Array.from(dt.items || []).some((it) => it.kind === 'file');
}
function handleFileDragEnterOver(e) {
  if (!hasDraggedFiles(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  els.mainPane.classList.add('drag-active');
}
window.addEventListener('dragenter', handleFileDragEnterOver);
window.addEventListener('dragover', handleFileDragEnterOver);
els.mainPane.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget || !els.mainPane.contains(e.relatedTarget)) clearDragActive();
});
window.addEventListener('drop', async (e) => {
  const direct = Array.from(e.dataTransfer?.files || []);
  const fromItems = direct.length ? [] : Array.from(e.dataTransfer?.items || []).filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean);
  const rawDropped = direct.length ? direct : fromItems;
  if (!hasDraggedFiles(e.dataTransfer) && !rawDropped.length) return;
  e.preventDefault();
  clearDragActive();
  if (!rawDropped.length) return;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const normalized = rawDropped.map((f, idx) => {
    if (f.name && !/^image\.(?:png|jpe?g|webp|gif)$/i.test(f.name)) return f;
    const ext = (f.type || '').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    return new File([f], `screenshot-${stamp}${rawDropped.length > 1 ? `-${idx + 1}` : ''}.${ext}`, { type: f.type || 'image/png' });
  });
  await uploadFiles(normalized);
});
document.addEventListener('paste', async (e) => {
  if (state.activeView !== 'chat') return;
  const activeTag = document.activeElement?.tagName || '';
  const activeInDialog = Boolean(document.activeElement?.closest?.('dialog[open]'));
  if (activeInDialog) return;
  if ((activeTag === 'INPUT' || activeTag === 'TEXTAREA') && document.activeElement !== els.composerInput) return;
  const items = Array.from(e.clipboardData?.items || []).filter((it) => it.kind === 'file');
  const rawFiles = items.map((it) => it.getAsFile()).filter(Boolean);
  const fallbackFiles = rawFiles.length > 0 ? rawFiles : Array.from(e.clipboardData?.files || []);
  if (fallbackFiles.length === 0) return;
  const clipTxt = String(e.clipboardData?.getData?.('text/plain') || '');
  e.preventDefault();
  if (clipTxt.trim() && !fallbackFiles.some((f) => f?.name === clipTxt.trim()) && els.composerInput) {
    const inp = els.composerInput, s = inp.selectionStart ?? inp.value.length, end = inp.selectionEnd ?? inp.value.length;
    inp.value = `${inp.value.slice(0, s)}${clipTxt}${inp.value.slice(end)}`;
    inp.selectionStart = inp.selectionEnd = s + clipTxt.length;
    autoResizeComposer();
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const normalized = fallbackFiles.map((f, idx) => {
    if (f.name && !/^image\.(?:png|jpe?g|webp|gif)$/i.test(f.name)) return f;
    const ext = (f.type || '').split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    return new File([f], `screenshot-${stamp}${fallbackFiles.length > 1 ? `-${idx + 1}` : ''}.${ext}`, { type: f.type || 'image/png' });
  });
  await uploadFiles(normalized);
});
window.addEventListener('dragend', clearDragActive);
window.addEventListener('blur', clearDragActive);
document.addEventListener('pointerdown', clearDragActive);
els.toolsToggle.addEventListener('change', async () => {
  if (!state.activeChatId || isChatRunning(state.activeChatId)) return;
  await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ tools_enabled: els.toolsToggle.checked }),
  });
  await syncActiveChat();
});
els.webToggle.addEventListener('change', async () => {
  if (!state.activeChatId || isChatRunning(state.activeChatId)) return;
  await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ web_enabled: els.webToggle.checked }),
  });
  await syncActiveChat();
});
els.providerSelect.addEventListener('change', async () => {
  const rawSel = els.providerSelect.value;
  if (!state.activeChatId) await loadChats().catch(() => {});
  const targetChatId = state.activeChatId;
  if (!targetChatId || isChatRunning(targetChatId)) return;
  if (rawSel === 'vool_hybrid') {
    await Promise.all([refreshModels(false, 'ollama'), refreshModels(false, 'local_openai')]).catch(() => {});
    const ollamaAvail = (state.providerModels.ollama || []).filter((m) => !m.is_embedding);
    const localSrvAvail = (state.providerModels.local_openai || []).filter((m) => !m.is_embedding);
    const localProv = ollamaAvail.length > 0 ? 'ollama' : localSrvAvail.length > 0 ? 'local_openai' : 'ollama';
    const localAvail = localProv === 'ollama' ? ollamaAvail : localSrvAvail;
    const gearTag = state.hardwareAdvice?.gear?.champion?.tag || null;
    const chosenLocal = (gearTag && localAvail.find((m) => m.name === gearTag || m.name.startsWith(`${gearTag}`)))?.name || localAvail[0]?.name || null;
    await api(`/api/chats/${encodeURIComponent(targetChatId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ routing_mode: 'vool_hybrid', provider: localProv, selected_model: chosenLocal }),
    });
    if (state.activeChatId === targetChatId) await syncActiveChat();
    if (!isVoolSparkUsable()) openCloudPassDialog();
    return;
  }
  const nextProv = rawSel;
  if (state.activeChat?.id === targetChatId && state.activeChat?.routing_mode !== 'vool_hybrid' && state.activeChat?.provider === nextProv && state.activeChat?.selected_model) return;
  const prevModelSnap = state.activeChat?.selected_model || null;
  await refreshModels(false, nextProv);
  if (state.activeChatId !== targetChatId || isChatRunning(targetChatId)) return;
  if (state.activeChat?.id === targetChatId && state.activeChat?.routing_mode !== 'vool_hybrid' && state.activeChat?.provider === nextProv && state.activeChat?.selected_model && state.activeChat.selected_model !== prevModelSnap) return;
  const avail = (state.providerModels[nextProv] || []).filter((m) => !m.is_embedding);
  const hasModel = (id) => Boolean(id && avail.some((m) => m.name === id));
  const savedDef = state.settings?.default_provider === nextProv && hasModel(state.settings?.default_model) ? state.settings.default_model : null;
  const orPref = nextProv === 'openrouter'
    ? (['deepseek/deepseek-v4.1-flash-1214', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-chat', 'google/gemini-3.5-flash-lite', 'anthropic/claude-haiku-5.5'].find(hasModel) || avail.find((m) => String(m.name || '').startsWith('deepseek/deepseek-v4.1-flash'))?.name || null)
    : null;
  const chosenModel = nextProv === 'vool_cloud' ? (savedDef && savedDef !== 'vool/auto' ? savedDef : 'vool/mind') : (savedDef || orPref || avail[0]?.name || null);
  if (chosenModel && (nextProv !== 'vool_cloud' || isVoolSparkUsable())) {
    persistDefaultProviderAndModel(nextProv, chosenModel);
  }
  await api(`/api/chats/${encodeURIComponent(targetChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ routing_mode: 'pinned', provider: nextProv, selected_model: chosenModel }),
  });
  if (state.activeChatId === targetChatId) await syncActiveChat();
  if (nextProv === 'ollama' && isZeroModelSetupState() && !state.setupScanResult) {
    runInteractiveLocalScan({ silentFocus: true });
  }
  if (nextProv === 'vool_cloud' && !isVoolSparkUsable()) {
    openCloudPassDialog();
  } else if ((nextProv === 'openrouter' || nextProv === 'vool_cloud' || isDirectProvider(nextProv)) && Array.isArray(state.runningModels) && state.runningModels.length > 0) {
    const label = state.runningModels.map((m) => m?.name || m?.model).filter(Boolean).slice(0, 2).join(', ') || 'local model';
    setBanner(`Local model (${label}) is still resident in memory/VRAM while using cloud.`, {
      tone: 'info', actionLabel: 'Free Local GPU VRAM',
      onAction: async () => {
        try {
          const r = await api('/api/ollama/unload', { method: 'POST', body: '{}' });
          state.runningModels = []; updateProviderStatusPill();
          const cnt = Array.isArray(r?.unloaded) ? r.unloaded.length : 1;
          setBanner(`Unloaded ${cnt} local model${cnt === 1 ? '' : 's'} from GPU/RAM.`, { tone: 'info', autoClearMs: 4000 });
        } catch (err) { setBanner(`Could not unload local model: ${err?.message || 'error'}`); }
      },
    });
  }
});
els.modelSelect.addEventListener('change', async () => {
  const nextModel = els.modelSelect.value;
  els.modelMetaPill.textContent = formatModelMeta(nextModel);
  if (!state.activeChatId || !nextModel) return;
  persistDefaultProviderAndModel(activeProvider(), nextModel);
  await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ selected_model: nextModel }),
  });
  await syncActiveChat();
});
if (els.providerStatusPill) {
  els.providerStatusPill.addEventListener('click', () => {
    const prov = activeProvider();
    if (prov === 'vool_cloud') { openCloudPassDialog(); return; }
    if (isDirectProvider(prov) && !isDirectProviderConfigured(prov, state)) { focusDirectProviderSettingsInput(prov); return; }
    if (prov === 'openrouter' && !state.openRouterConfigured) {
      state.activeSettingsTab = 'model';
      setActiveView('settings');
      setTimeout(() => els.openRouterKeyInput?.focus(), 60);
      return;
    }
    refreshModels(true, prov);
  });
}
els.secretProviderSelect?.addEventListener('change', () => syncSelectedSecretProviderUi());
els.refreshKeychainSecretsBtn?.addEventListener('click', async () => {
  if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = 'Refreshing OS Keychain / Blind Skill Vault…';
  try {
    const r = await api('/api/secrets/refresh', { method: 'POST', body: '{}' });
    if (r?.secrets_status) {
      state.secretsStatus = r.secrets_status;
      state.voolCloudConfigured = Boolean(r.secrets_status.vool_cloud_token);
    }
    if (Array.isArray(r?.extensions)) state.extensions = r.extensions;
    if (r?.active_summary) state.extensionsSummary = r.active_summary;
    updateSecretsStatusUi();
    renderExtensionsPanel();
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✓ Reloaded secrets from ${state.secretsStatus?.storage || 'OS Keychain'}.`;
  } catch (err) {
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✗ ${err?.message || 'Keychain refresh failed.'}`;
  }
});
els.verifySelectedKeyBtn?.addEventListener('click', async () => {
  const key = getSelectedSettingsSecretKey();
  const val = els.openRouterKeyInput.value.trim();
  if (!key) {
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = 'Enter ext:skill-id:ENV_VAR first.';
    return;
  }
  if (!val && !isSecretConfiguredInStatus(key)) {
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = 'Paste a key first (nothing saved yet for this provider).';
    return;
  }
  if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = 'Testing solely against selected provider…';
  try {
    const vRes = await api('/api/secrets/verify', {
      method: 'POST',
      body: JSON.stringify({ key, value: val, use_saved: !val }),
    });
    if (els.secretVerifyFeedback) {
      els.secretVerifyFeedback.textContent = `${vRes.status_label}${vRes.used_saved ? ' (tested saved Keychain key)' : ''}`;
    }
  } catch (err) {
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✗ ${err?.message || 'Verification failed'}`;
  }
});
async function savePendingSettingsApiKeyInput() {
  const key = getSelectedSettingsSecretKey();
  const val = els.openRouterKeyInput?.value.trim() || '';
  if (!val || !key) return false;
  if (key === 'vool_cloud_token') {
    const res = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'vool_cloud_token', value: val }) });
    state.secretsStatus = res.secrets_status;
    state.voolCloudConfigured = Boolean(res.secrets_status?.vool_cloud_token);
    els.openRouterKeyInput.value = '';
    updateSecretsStatusUi();
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✓ Saved VOOL Spark token in ${res.storage || 'OS Keychain'}`;
    await refreshVoolCloudFuelStatus().catch(() => {});
    renderModelSelector();
    updateComposerState();
    return true;
  }
  if (key === 'openrouter_api_key') {
    const res = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'openrouter_api_key', value: val }) });
    state.secretsStatus = res.secrets_status;
    els.openRouterKeyInput.value = '';
    updateSecretsStatusUi();
    if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✓ Saved OpenRouter key in ${res.storage || 'OS Keychain'}`;
    await refreshModels(true, 'openrouter');
    return true;
  }
  const ok = await verifyAndSaveExplicitSecret({ secretKey: key, rawValue: val, statusNode: els.secretVerifyFeedback });
  if (ok) els.openRouterKeyInput.value = '';
  return Boolean(ok);
}
const reportApiKeySaveErr = (err) => { if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `✗ ${err?.message || 'Failed to save key'}`; };
els.saveOpenRouterKeyBtn.addEventListener('click', () => { savePendingSettingsApiKeyInput().catch(reportApiKeySaveErr); });
els.openRouterKeyInput?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); savePendingSettingsApiKeyInput().catch(reportApiKeySaveErr); } });
els.clearOpenRouterKeyBtn.addEventListener('click', async () => {
  const key = getSelectedSettingsSecretKey();
  if (!key) return;
  let pinPayload = {};
  if (key.startsWith('ext:') && isSecretConfiguredInStatus(key) && (state.actionPinConfigured || PROTECTED_WALLET_KEY_RE.test(key))) {
    const pinRes = await promptActionPinModal({
      titleText: `Action PIN required to delete ${key}`,
      descText: 'Enter your 4–6 digit Action PIN to remove this Blind Skill Vault secret.',
      setPinMode: !state.actionPinConfigured,
    });
    if (!pinRes?.pin) return;
    pinPayload = { action_pin: pinRes.pin, ...(pinRes.setActionPin ? { set_action_pin: true } : {}) };
  }
  const res = await api(`/api/secrets/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    body: Object.keys(pinPayload).length > 0 ? JSON.stringify(pinPayload) : undefined,
  });
  state.secretsStatus = res.secrets_status;
  updateSecretsStatusUi();
  if (els.secretVerifyFeedback) els.secretVerifyFeedback.textContent = `Cleared ${key} from Keychain.`;
  if (key === 'vool_cloud_token') {
    state.voolCloudConfigured = false;
    state.voolCloudPass = null;
    renderVoolCloudFuelPill();
    renderModelSelector();
    updateComposerState();
  }
  if (key === 'openrouter_api_key') {
    state.providerModels.openrouter = [];
    renderModelSelector();
    updateComposerState();
  }
});
const { openHelpSupportDialog } = mountHelpAndBugReportUi({ els, state, api, t, copyTextSafe, writeClipboardText, setBanner });
els.topbarLangSelect?.addEventListener('change', () => persistQuickUiLanguage(els.topbarLangSelect.value));
els.settingsTopLangSelect?.addEventListener('change', () => persistQuickUiLanguage(els.settingsTopLangSelect.value));
async function savePendingSettingsSearchKeyInput() {
  const val = els.searchKeyInput?.value.trim() || '';
  if (!val) return false;
  const selAdp = els.settingSearchAdapter.value;
  const keyName = selAdp === 'exa' ? 'exa_api_key' : selAdp === 'tavily' ? 'tavily_api_key' : 'brave_search_api_key';
  const res = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: keyName, value: val }) });
  state.secretsStatus = res.secrets_status;
  els.searchKeyInput.value = '';
  setBanner(`Saved ${keyName} securely (${res.storage}).`);
  return true;
}
els.saveSearchKeyBtn.addEventListener('click', () => { savePendingSettingsSearchKeyInput().catch((err) => setBanner(err?.message || 'Failed to save search key.')); });
els.searchKeyInput?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); savePendingSettingsSearchKeyInput().catch((err) => setBanner(err?.message || 'Failed to save search key.')); } });
els.exportDiagBtn.addEventListener('click', async () => {
  try {
    const bundle = await api('/api/diagnostics/bundle');
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const ver = (state.provenance?.version || '0.7.0').replace(/[^a-zA-Z0-9.-]/g, '_');
    a.download = `goblin-${ver}-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    setBanner(`Diagnostic export failed: ${err.message}`);
  }
});
els.settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const maxOutRaw = els.settingMaxOutput.value.trim();
  const patch = {
    default_provider: els.settingDefaultProvider.value || 'ollama',
    default_model: els.settingDefaultModel.value || null,
    default_tools_enabled: els.settingDefaultTools.checked,
    web_access_enabled: els.settingWebAccess.checked,
    web_search_adapter: els.settingSearchAdapter.value || 'public_default',
    web_search_endpoint: els.settingSearchEndpoint.value.trim(),
    max_tool_steps: Number(els.settingMaxToolSteps.value) || 12,
    ...(els.settingCloudConcurrency && els.settingCloudConcurrency.value
      ? { cloud_max_concurrency: Number(els.settingCloudConcurrency.value) }
      : {}),
    ...(els.settingDefaultWorkspace
      ? { default_workspace_dir: els.settingDefaultWorkspace.value.trim() }
      : {}),
    ...(els.settingPermissionMode
      ? { default_permission_mode: els.settingPermissionMode.value || 'standard' }
      : {}),
    ...(els.settingLocalOpenAiUrl
      ? { local_openai_base_url: els.settingLocalOpenAiUrl.value.trim() || 'http://127.0.0.1:1234/v1' }
      : {}),
    openrouter_base_url: els.settingOpenRouterUrl.value.trim() || 'https://openrouter.ai/api/v1',
    ...(els.settingProviderPromptCaching
      ? { provider_prompt_caching: els.settingProviderPromptCaching.value || 'auto' }
      : {}),
    ...(els.settingSoundAlerts
      ? { sound_alerts_enabled: Boolean(els.settingSoundAlerts.checked) }
      : {}),
    ...(els.settingPhonePushMode
      ? { phone_push_mode: els.settingPhonePushMode.value || 'off' }
      : {}),
    ...(els.settingPhoneNtfyServer
      ? { phone_ntfy_server: els.settingPhoneNtfyServer.value.trim() || 'https://ntfy.sh' }
      : {}),
    ...(els.settingPhonePushApprovals
      ? { phone_push_approvals: Boolean(els.settingPhonePushApprovals.checked) }
      : {}),
    ...(els.settingCheckUpdates
      ? { check_updates: Boolean(els.settingCheckUpdates.checked) }
      : {}),
    temperature: Number(els.settingTemperature.value),
    max_output_tokens: maxOutRaw ? Number(maxOutRaw) : null,
    ...(els.settingUiLanguage
      ? {
          ui_language: els.settingUiLanguage.value || 'en',
          ui_language_prompted: true,
        }
      : {}),
    theme: els.settingTheme.value,
    appearance_accent: els.settingAppearanceAccent?.value || 'amber',
    appearance_density: els.settingAppearanceDensity?.value || 'comfortable',
    appearance_font_scale: Number(els.settingAppearanceFontScale?.value || 100),
    system_prompt: els.settingSystemPrompt.value,
    show_thinking: els.settingShowThinking.checked,
    think_mode: els.settingThinkMode.value,
    context_cap_override: els.settingCtxOverride.value ? Number(els.settingCtxOverride.value) : null,
    keep_alive: els.settingKeepAlive.value.trim() || null,
  };
  try {
    const validCustom = customPaletteUi.readValidatedCustomColors();
    if (!validCustom.ok) throw new Error(validCustom.error);
    patch.appearance_custom_colors = validCustom.value;
    if (els.openRouterKeyInput?.value.trim()) await savePendingSettingsApiKeyInput();
    if (els.searchKeyInput?.value.trim()) await savePendingSettingsSearchKeyInput();
    const data = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) });
    state.settings = data.settings;
    state.actionPinConfigured = Boolean(data.action_pin_configured);
    state.secretsStatus = data.secrets_status;
    applyAppearance(state.settings);
    if (els.langDetectBanner && state.settings?.ui_language_prompted) {
      els.langDetectBanner.classList.add('hidden');
    }
    updatePermissionStatusUi();
    setActiveView('chat');
    renderToolsHeader();
    renderTranscript({ preserveScroll: true });
  } catch (err) {
    setBanner(err?.message || 'Failed to save settings.');
  }
});
if (els.resetAppearanceBtn) {
  els.resetAppearanceBtn.addEventListener('click', async () => {
    const data = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        theme: 'system',
        appearance_accent: 'amber',
        appearance_custom_colors: null,
        appearance_density: 'comfortable',
        appearance_font_scale: 100,
      }),
    });
    state.settings = data.settings;
  state.actionPinConfigured = Boolean(data.action_pin_configured);
    applyAppearance(state.settings);
    if (els.settingTheme) els.settingTheme.value = 'system';
    if (els.settingAppearanceAccent) els.settingAppearanceAccent.value = 'amber';
    if (els.settingAppearanceDensity) els.settingAppearanceDensity.value = 'comfortable';
    if (els.settingAppearanceFontScale) els.settingAppearanceFontScale.value = '100';
    customPaletteUi.clearDraft();
    setBanner('Appearance reset to Forge Bench defaults.');
  });
}
els.composerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});
els.stopBtn.addEventListener('click', stopGeneration);
if (els.stopAndSendBtn) {
  els.stopAndSendBtn.addEventListener('click', () => stopAndSendReplacement());
}
let lastShortcutExpansion = null;
function tryExpandComposerShortcut(trailingSpace = false) {
  const map = state.settings?.text_shortcuts;
  if (!map || typeof map !== 'object' || !els.composerInput) return false;
  const startPos = els.composerInput.selectionStart;
  if (startPos !== els.composerInput.selectionEnd || startPos <= 0) return false;
  const val = els.composerInput.value;
  const m = val.slice(0, startPos).match(/(^|\s)(\S+)$/);
  if (!m) return false;
  const rawToken = m[2];
  const hitEntry = Object.entries(map).find(([k]) => k.toLowerCase() === rawToken.toLowerCase());
  if (!hitEntry) return false;
  const replacement = String(hitEntry[1]);
  const tokStart = startPos - rawToken.length;
  const suffix = trailingSpace ? ' ' : '';
  els.composerInput.value = `${val.slice(0, tokStart)}${replacement}${suffix}${val.slice(startPos)}`;
  const nextCursor = tokStart + replacement.length + suffix.length;
  els.composerInput.setSelectionRange(nextCursor, nextCursor);
  lastShortcutExpansion = {
    start: tokStart,
    endWithSuffix: nextCursor,
    endRaw: tokStart + replacement.length,
    rawToken,
  };
  saveCurrentDraft();
  autoResizeComposer();
  updateComposerState();
  return true;
}
({ renderActionPinSettingsUi, renderShortcutsSettingsUi } = mountPinShortcutsAndAuditUi({
  els,
  state,
  api,
  makeEl,
  setBanner,
  isWindowsUi: IS_WINDOWS_UI,
}));
els.composerInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Backspace' && lastShortcutExpansion) {
    const pos = els.composerInput.selectionStart;
    if (pos === els.composerInput.selectionEnd && (pos === lastShortcutExpansion.endWithSuffix || pos === lastShortcutExpansion.endRaw)) {
      e.preventDefault();
      const val = els.composerInput.value;
      els.composerInput.value = `${val.slice(0, lastShortcutExpansion.start)}${lastShortcutExpansion.rawToken}${val.slice(pos)}`;
      const nextPos = lastShortcutExpansion.start + lastShortcutExpansion.rawToken.length;
      els.composerInput.setSelectionRange(nextPos, nextPos);
      lastShortcutExpansion = null;
      saveCurrentDraft();
      autoResizeComposer();
      updateComposerState();
      return;
    }
  }
  if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (tryExpandComposerShortcut(true)) {
      e.preventDefault();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    tryExpandComposerShortcut(false);
    lastShortcutExpansion = null;
    sendMessage();
    return;
  }
  lastShortcutExpansion = null;
});
els.composerInput.addEventListener('input', () => {
  state.draftRevision += 1;
  saveCurrentDraft();
  autoResizeComposer();
  updateComposerState();
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openCommandPalette();
  } else if ((e.metaKey || e.ctrlKey) && e.key === ',') {
    e.preventDefault();
    setActiveView('settings');
  } else if (e.key === 'Escape') {
    if (state.mobileDrawerOpen || state.mobileInspectorOpen) {
      state.mobileDrawerOpen = false;
      state.mobileInspectorOpen = false;
      applyShellLayout();
    }
  }
});
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
  updateThemeRailIcon();
});
function ensureDemoQueueForF18(chatId) {
  if (chatId !== 'chat_f18_streaming_cancel_queue') return;
  const existing = getChatQueue(chatId);
  if (existing.length > 0) return;
  state.queueByChat[chatId] = [
    {
      id: 'q_f18_demo_1',
      text: 'Verify foreign-key ON DELETE CASCADE across operation_plans and tool_calls',
      attachmentIds: [],
      attachmentNames: [],
      createdAt: '2026-12-17T17:55:01.000Z',
    },
    {
      id: 'q_f18_demo_2',
      text: 'Generate an index selectivity table for continuity_token_index',
      attachmentIds: [],
      attachmentNames: [],
      createdAt: '2026-12-17T17:55:08.000Z',
    },
    {
      id: 'q_f18_demo_3',
      text: 'Summarize WAL checkpoint size bounds before final sign-off',
      attachmentIds: [],
      attachmentNames: [],
      createdAt: '2026-12-17T17:55:15.000Z',
    },
  ];
  state.queuePausedByChat[chatId] = true;
}
window.addEventListener('message', async (e) => {
  if (e.origin !== window.location.origin) return;
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'goblin-gallery-sync') {
    let needsRerender = false;
    if (msg.design && VALID_DESIGNS.has(msg.design) && msg.design !== state.design) {
      state.design = msg.design;
      applyDesignUi();
      needsRerender = true;
    }
    if (msg.theme && ['dark', 'light', 'system'].includes(msg.theme)) {
      state.appearanceOverrides.theme = msg.theme;
      applyAppearance(state.settings);
    }
    if (msg.accent && ['amber', 'steel', 'emerald', 'violet', 'baby_pink'].includes(msg.accent)) {
      state.appearanceOverrides.accent = msg.accent;
      applyAppearance(state.settings);
    }
    if (msg.fontScale && [95, 100, 110].includes(Number(msg.fontScale))) {
      state.appearanceOverrides.fontScale = Number(msg.fontScale);
      applyAppearance(state.settings);
    }
    if (msg.disclosure && ['everyday', 'detailed', 'forensic'].includes(msg.disclosure) && msg.disclosure !== state.disclosure) {
      state.disclosure = msg.disclosure;
      applyDisclosureDialUi();
      needsRerender = true;
    }
    if (msg.inspector === 'open' || msg.inspector === 'closed') {
      const wantOpen = msg.inspector === 'open';
      const isCompact =
        state.design === 'technical'
          ? window.innerWidth <= 959
          : window.innerWidth <= 1120;
      if (isCompact) {
        state.mobileInspectorOpen = wantOpen;
      } else {
        state.inspectorOpen = wantOpen;
      }
      applyShellLayout();
    } else if (msg.inspector === 'auto') {
      state.inspectorOpen = state.design === 'technical' || state.design === 'baseline';
      state.mobileInspectorOpen = false;
      applyShellLayout();
    }
    if (typeof msg.explorerCollapsed === 'boolean') {
      state.explorerCollapsed = msg.explorerCollapsed;
      applyShellLayout();
    }
    if (msg.chatId && msg.chatId !== state.activeChatId && state.chats.some((c) => c.id === msg.chatId)) {
      state.inspectedTurnId = null;
      ensureDemoQueueForF18(msg.chatId);
      await selectChat(msg.chatId);
      if (msg.scrollToTop && els.messagesScroll) {
        els.messagesScroll.scrollTop = 0;
        state.userDetachedScroll = !isNearBottom(64);
        updateJumpLatestVisibility();
      }
      return;
    }
    if (msg.scrollToTop && els.messagesScroll) {
      els.messagesScroll.scrollTop = 0;
      state.userDetachedScroll = !isNearBottom(64);
      updateJumpLatestVisibility();
    }
    if (needsRerender) {
      applyShellLayout();
      renderModelSelector();
      renderStatusBar();
      renderTranscript({ preserveScroll: true });
      renderInspector();
    }
  } else if (msg.type === 'goblin-gallery-scroll' && typeof msg.ratio === 'number') {
    const sc = els.messagesScroll;
    if (!sc) return;
    const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
    state.__suppressScrollBroadcast = true;
    sc.scrollTop = Math.round(max * Math.max(0, Math.min(1, msg.ratio)));
    setTimeout(() => {
      state.__suppressScrollBroadcast = false;
    }, 30);
  } else if (msg.type === 'goblin-demo-cooking') {
    runEverydayCookingReplayDemo();
  }
});
document.addEventListener('click', () => {
  if (state.everydayOpenMenuTurnId) {
    state.everydayOpenMenuTurnId = null;
    renderTranscript({ preserveScroll: true });
  }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.everydayOpenMenuTurnId) {
    state.everydayOpenMenuTurnId = null;
    renderTranscript({ preserveScroll: true });
  }
});
function runEverydayCookingReplayDemo() {
  if (!state.turns.length) return;
  if (state.cookingDemoTimer) {
    clearInterval(state.cookingDemoTimer);
    state.cookingDemoTimer = null;
  }
  const target = state.turns[0];
  const origStatus = target.status || 'completed';
  const origAns = String(target.assistant_text || '');
  const origThink =
    String(
      target.thinking_text ||
        target.disposition?.thinking_segments?.[0]?.text ||
        'Inspecting local runtime build, context budget (24,576 effective / 262,144 native), and mounted storage volumes…',
    );
  const origDispSegments = target.disposition?.thinking_segments;
  state.everydayOpenMenuTurnId = null;
  if (els.messagesScroll) els.messagesScroll.scrollTop = 0;
  let step = 0;
  const cookSteps = 7;
  const ansSteps = 8;
  target.status = 'streaming';
  target.assistant_text = '';
  target.thinking_text = origThink.slice(0, Math.max(24, Math.floor(origThink.length / cookSteps)));
  if (target.disposition) {
    target.disposition = { ...target.disposition, thinking_segments: [] };
  }
  renderTranscript({ preserveScroll: true });
  state.cookingDemoTimer = setInterval(() => {
    step += 1;
    if (step <= cookSteps) {
      const len = Math.ceil((origThink.length * step) / cookSteps);
      target.thinking_text = origThink.slice(0, len);
      target.assistant_text = '';
      renderTranscript({ preserveScroll: true });
    } else if (step <= cookSteps + ansSteps) {
      const aStep = step - cookSteps;
      const aLen = Math.ceil((origAns.length * aStep) / ansSteps);
      target.thinking_text = origThink;
      target.assistant_text = origAns.slice(0, aLen);
      renderTranscript({ preserveScroll: true });
    } else {
      clearInterval(state.cookingDemoTimer);
      state.cookingDemoTimer = null;
      target.status = origStatus;
      target.assistant_text = origAns;
      target.thinking_text = origThink;
      if (target.disposition && origDispSegments) {
        target.disposition = { ...target.disposition, thinking_segments: origDispSegments };
      }
      renderTranscript({ preserveScroll: true });
    }
  }, 210);
}
if (IS_EMBED) {
  els.messagesScroll.addEventListener(
    'scroll',
    () => {
      if (state.__suppressScrollBroadcast) return;
      const sc = els.messagesScroll;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const ratio = max > 0 ? sc.scrollTop / max : 0;
      window.parent?.postMessage({ type: 'goblin-frame-scrolled', ratio }, window.location.origin);
    },
    { passive: true },
  );
}
window.__goblinMeasureRenderPerf = (iterations = 15) => {
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    renderTranscript({ preserveScroll: true });
    renderInspector();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)] || 0;
  const p95Ms = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] || 0;
  const domNodes = document.querySelectorAll('*').length;
  const transcriptNodes = els.messagesInner ? els.messagesInner.querySelectorAll('*').length : 0;
  const memHeapBytes = performance.memory?.usedJSHeapSize ?? null;
  return {
    design: state.design,
    activeChatId: state.activeChatId,
    turnsCount: state.turns.length,
    iterations,
    medianMs: Number(medianMs.toFixed(3)),
    p95Ms: Number(p95Ms.toFixed(3)),
    domNodes,
    transcriptNodes,
    memHeapBytes,
  };
};
async function markOnboardingComplete(extraPatch = {}) {
  try {
    const res = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({ onboarding_completed: true, ...extraPatch }),
    });
    if (res?.settings) state.settings = res.settings;
  } catch {
  }
}
async function openOnboardingDialog() {
  if (!els.onboardingDialog || !els.onboardingDialogContent) return;
  if (state.providerModelsInFlight?.ollama) await state.providerModelsInFlight.ollama;
  else if (!state.providerModelsFetched?.ollama && (state.settings?.default_provider || 'ollama') === 'ollama') await refreshModels(false, 'ollama');
  const content = els.onboardingDialogContent;
  content.textContent = '';
  content.appendChild(
    makeEl(
      'p',
      { className: 'onboarding-lead' },
      'VOOL runs locally on your machine with zero hidden background inference. Pick your model and optional default folder below — or skip straight to chat.',
    ),
  );
  const stepModel = makeEl('section', { className: 'onboarding-step' });
  stepModel.appendChild(makeEl('h2', { className: 'onboarding-step-title' }, '1. Local Model or Cloud Provider'));
  const ollamaModels = (state.providerModels?.ollama || []).filter((m) => !m.is_embedding);
  const ollamaOk = Boolean(state.ollamaOk && ollamaModels.length > 0);
  stepModel.appendChild(
    makeEl(
      'div',
      { className: `onboarding-status-pill ${ollamaOk ? 'is-ok' : 'is-warn'}` },
      ollamaOk
        ? `Local Ollama ready · ${ollamaModels.length} model(s) detected`
        : state.ollamaOk
          ? 'Local Ollama running on 127.0.0.1:11434 · 0 local models installed yet (click Get started for 1-click RAM-matched download, or enter an OpenRouter key below)'
          : 'Local Ollama not running on 127.0.0.1:11434 (start/install Ollama for $0 offline mode, or enter an OpenRouter key below)',
    ),
  );
  const modelSelect = makeEl('select', { className: 'ctl-select mono', id: 'onboarding-model-select', 'aria-label': 'Default local model' });
  if (ollamaOk) {
    const preferred =
      state.settings?.default_model ||
      ollamaModels.find((m) => /qwen3\.5:9b/i.test(m.name))?.name ||
      ollamaModels[0].name;
    for (const m of ollamaModels) {
      const opt = makeEl('option', { value: m.name }, m.name);
      if (m.name === preferred) opt.selected = true;
      modelSelect.appendChild(opt);
    }
    const modelField = makeEl('label', { className: 'field' });
    modelField.append(makeEl('span', { className: 'field-label' }, 'Default local model'), modelSelect);
    stepModel.appendChild(modelField);
  }
  const orKeyInput = makeEl('input', {
    type: 'password',
    id: 'onboarding-openrouter-key',
    className: 'text-input mono',
    autocomplete: 'off',
    placeholder: state.openRouterConfigured
      ? 'OpenRouter key already configured (leave blank to keep)'
      : 'Optional: sk-or-v1-… (stored in OS Keychain / 0600 file)',
  });
  const orField = makeEl('label', { className: 'field' });
  orField.append(makeEl('span', { className: 'field-label' }, 'Optional OpenRouter API key'), orKeyInput);
  stepModel.appendChild(orField);
  content.appendChild(stepModel);
  const stepFolder = makeEl('section', { className: 'onboarding-step' });
  stepFolder.appendChild(makeEl('h2', { className: 'onboarding-step-title' }, '2. Default Working Folder (Optional)'));
  stepFolder.appendChild(
    makeEl(
      'p',
      { className: 'folder-access-note' },
      'Leave blank to give each chat its own private scratch folder. Whenever you mention another folder in chat (like ~/Downloads or an external drive), VOOL will pause and show an Approve/Deny card before reading anything.',
    ),
  );
  const folderRow = makeEl('div', { className: 'folder-picker-row' });
  const folderInput = makeEl('input', {
    type: 'text',
    id: 'onboarding-folder-input',
    className: 'text-input mono',
    value: state.settings?.default_workspace_dir || '',
    placeholder: 'Private scratch folder per chat (default)',
  });
  folderRow.appendChild(folderInput);
  if (isDesktopApp()) {
    const pickBtn = makeEl('button', { type: 'button', className: 'btn-sm', id: 'onboarding-browse-btn' }, 'Choose Folder…');
    pickBtn.addEventListener('click', async () => {
      const picked = await pickNativeFolder({
        defaultPath: folderInput.value.trim() || null,
        title: 'Choose default working folder for VOOL',
      });
      if (picked) folderInput.value = picked;
    });
    folderRow.appendChild(pickBtn);
  }
  const clearFolderBtn = makeEl('button', { type: 'button', className: 'btn-sm' }, 'Private per chat');
  clearFolderBtn.addEventListener('click', () => {
    folderInput.value = '';
  });
  folderRow.appendChild(clearFolderBtn);
  stepFolder.appendChild(folderRow);
  content.appendChild(stepFolder);
  const errBox = makeEl('div', { className: 'plan-result-error hidden', id: 'onboarding-error' });
  content.appendChild(errBox);
  const actions = makeEl('div', { className: 'modal-actions' });
  const skipBtn = makeEl('button', { type: 'button', className: 'btn-sm', id: 'onboarding-skip-btn' }, 'Skip for now');
  skipBtn.addEventListener('click', async () => {
    await markOnboardingComplete();
    els.onboardingDialog.close('skip');
  });
  const startBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm', id: 'onboarding-start-btn' }, 'Get started');
  startBtn.autofocus = true;
  startBtn.addEventListener('click', async () => {
    errBox.classList.add('hidden');
    errBox.textContent = '';
    const chosenFolder = folderInput.value.trim();
    const orKey = orKeyInput.value.trim();
    try {
      if (orKey) {
        await api('/api/secrets', {
          method: 'POST',
          body: JSON.stringify({ key: 'openrouter_api_key', value: orKey }),
        });
        state.openRouterConfigured = true;
      }
      const cloudAutoSwitch = !ollamaOk && Boolean(orKey);
      let chosenCloudModel = 'deepseek/deepseek-v4.1-flash';
      if (cloudAutoSwitch) {
        await loadProviderModels('openrouter', { refresh: true }).catch(() => {});
        const orList = Array.isArray(state.providerModels?.openrouter) ? state.providerModels.openrouter : [];
        const preferredCloud = [
          'deepseek/deepseek-v4.1-flash',
          'deepseek/deepseek-chat',
          'google/gemini-3.5-flash-lite',
          'anthropic/claude-haiku-5.5',
          'openai/gpt-6-luna',
        ];
        const hit = preferredCloud.find((id) => orList.some((m) => (m.name || m.id) === id)) || orList[0]?.name || orList[0]?.id;
        if (hit) chosenCloudModel = hit;
      }
      const patch = {
        onboarding_completed: true,
        default_workspace_dir: chosenFolder,
        ...(ollamaOk && modelSelect.value
          ? { default_provider: 'ollama', default_model: modelSelect.value }
          : cloudAutoSwitch
            ? { default_provider: 'openrouter', default_model: chosenCloudModel }
            : {}),
      };
      await markOnboardingComplete(patch);
      if (cloudAutoSwitch) {
        if (state.activeChat) {
          const updatedChatRes = await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              provider: 'openrouter',
              selected_model: chosenCloudModel,
            }),
          });
          if (updatedChatRes?.chat) state.activeChat = updatedChatRes.chat;
        }
        await syncActiveChat();
      }
      if (chosenFolder && state.activeChat) {
        await api(`/api/chats/${encodeURIComponent(state.activeChat.id)}/workspace`, {
          method: 'POST',
          body: JSON.stringify({ path: chosenFolder, create: false }),
        });
        await syncActiveChat();
      }
      els.onboardingDialog.close('start');
    } catch (err) {
      errBox.textContent = err?.message || String(err);
      errBox.classList.remove('hidden');
    }
  });
  actions.append(skipBtn, startBtn);
  content.appendChild(actions);
  els.onboardingDialog.returnValue = '';
  if (!els.onboardingDialog.open) {
    els.onboardingDialog.showModal();
  }
}
if (els.onboardingCloseX) {
  els.onboardingCloseX.addEventListener('click', async () => {
    await markOnboardingComplete();
    els.onboardingDialog?.close('close');
  });
}
if (els.onboardingDialog) {
  els.onboardingDialog.addEventListener('close', () => {
    const val = els.onboardingDialog.returnValue;
    els.onboardingDialog.returnValue = '';
    if (!val && state.settings && !state.settings.onboarding_completed) {
      markOnboardingComplete();
    }
  });
}
if (els.openOnboardingBtn) {
  els.openOnboardingBtn.addEventListener('click', () => {
    openOnboardingDialog();
  });
}
if (els.settingDefaultWsBrowse) {
  els.settingDefaultWsBrowse.addEventListener('click', async () => {
    const picked = await pickNativeFolder({
      defaultPath: els.settingDefaultWorkspace?.value?.trim() || null,
      title: 'Choose default working folder for new chats',
    });
    if (picked && els.settingDefaultWorkspace) {
      els.settingDefaultWorkspace.value = picked;
    }
  });
}
if (els.settingDefaultWsClear) {
  els.settingDefaultWsClear.addEventListener('click', () => {
    if (els.settingDefaultWorkspace) els.settingDefaultWorkspace.value = '';
  });
}
async function revealDownloadedUpdate() {
  const dl = state.updateDownloaded;
  if (!dl?.file_path) return;
  try {
    if (isDesktopApp() && (typeof window.__TAURI__?.core?.invoke === 'function' || typeof window.__TAURI_INTERNALS__?.invoke === 'function')) {
      const invokeFn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__.invoke;
      await invokeFn('reveal_in_file_manager', { targetPath: dl.file_path });
    } else {
      await api('/api/updates/reveal', {
        method: 'POST',
        body: JSON.stringify({ filename: dl.filename }),
      });
    }
  } catch (err) {
    state.updateError = `Could not reveal installer: ${err?.message || 'open failed'}`;
    renderUpdateDialogContent();
  }
}
const updateNotifier = createUpdateNotifierController({
  state,
  els,
  makeEl,
  t,
  api,
  isEmbed: IS_EMBED,
  dmgMountLabel: 'Open Verified Installer (.dmg)',
  revealDownloadedUpdate,
  syncDockAndBellBadge,
});
function renderUpdatePillUi() { updateNotifier.renderUpdatePillUi(); }
function renderUpdateDialogContent() { updateNotifier.renderUpdateDialogContent(); }
function openUpdateDialog() { updateNotifier.openUpdateDialog(); }
function hasUnreadUpdateNotification() { return updateNotifier.hasUnreadUpdateNotification(); }
function buildUpdateNotificationPopoverItem(opts) { return updateNotifier.buildUpdateNotificationPopoverItem(opts); }
if (els.updatePill) {
  els.updatePill.addEventListener('click', () => openUpdateDialog());
}
if (els.brandVersionPill) {
  els.brandVersionPill.addEventListener('click', () => {
    if (state.updateInfo?.update_available) openUpdateDialog();
  });
}
if (els.updateDialogCloseX) {
  els.updateDialogCloseX.addEventListener('click', () => els.updateDialog?.close());
}
if (els.checkUpdatesNowBtn) {
  els.checkUpdatesNowBtn.addEventListener('click', () => {
    if (els.updateCheckStatus) els.updateCheckStatus.textContent = 'Checking signed update manifest…';
    updateNotifier.runUpdateCheck({ silent: false });
  });
}
if (els.verifyPqBtn && els.pqProofBox) {
  els.verifyPqBtn.addEventListener('click', async () => {
    els.verifyPqBtn.disabled = true;
    els.pqProofBox.classList.remove('hidden', 'is-warn');
    els.pqProofBox.textContent = 'Probing OpenSSL 3.5+ X25519MLKEM768 TLS 1.3 handshake…';
    try {
      const pqData = await api('/api/diagnostics/pq-tls?probe_remote=1');
      const lc = pqData.local_capabilities || {};
      if (lc.pq_tls_supported) state.postQuantum = lc;
      const rp = pqData.remote_probe || null;
      const ossl = lc.openssl_version || '3.5+';
      const art = lc.sha3_512_supported ? 'SHA-256 + SHA3-512 (FIPS 202)' : 'SHA-256';
      if (rp?.reachable && rp.is_post_quantum_kex) {
        els.pqProofBox.textContent = `✓ Post-Quantum Transport Verified · OpenSSL ${ossl} · ${rp.tls_version || 'TLSv1.3'} · kex=${rp.negotiated_kex} (NIST FIPS 203) · Artifacts: ${art}`;
      } else if (lc.pq_tls_supported) {
        const remoteNote = rp?.reachable
          ? `${rp.tls_version || 'TLS'} · kex=${rp.negotiated_kex || 'classical'}`
          : `Local OpenSSL ${ossl} X25519MLKEM768 verified (remote probe offline)`;
        els.pqProofBox.textContent = `✓ Post-Quantum Transport Ready · OpenSSL ${ossl} · curve=X25519MLKEM768 (NIST FIPS 203) · ${remoteNote} · Artifacts: ${art}`;
      } else {
        els.pqProofBox.classList.add('is-warn');
        els.pqProofBox.textContent = `Post-Quantum TLS unavailable on current OpenSSL (${ossl}) · Artifacts: ${art}`;
      }
      updateProviderStatusPill();
    } catch (err) {
      els.pqProofBox.classList.add('is-warn');
      els.pqProofBox.textContent = `PQ-TLS diagnostic probe failed: ${err?.message || 'error'}`;
    } finally {
      els.verifyPqBtn.disabled = false;
    }
  });
}
window.addEventListener('focus', () => {
  if (!isZeroModelSetupState() || state.setupPullInFlight || state.setupScanInFlight) return;
  const now = Date.now();
  if (now - state.setupLastFocusScanAt < 2500) return;
  state.setupLastFocusScanAt = now;
  runInteractiveLocalScan({ includeDownloads: false, silentFocus: true }).catch(() => {});
});
function maybeShowBilingualLanguagePrompt() {
  if (!els.langDetectBanner || !state.settings) return;
  if (state.settings.ui_language_prompted || (state.settings.ui_language || 'en') !== 'en') {
    els.langDetectBanner.classList.add('hidden');
    return;
  }
  const serverLang = normalizeUiLanguage(state.localePreferences?.suggested_ui_language || 'en');
  const browserLang =
    typeof navigator !== 'undefined' ? normalizeUiLanguage(navigator.language || '') : 'en';
  const detectedLang = serverLang !== 'en' ? serverLang : browserLang;
  if (!detectedLang || detectedLang === 'en') {
    els.langDetectBanner.classList.add('hidden');
    return;
  }
  const prompt = getBilingualDetectPrompt(detectedLang);
  if (!prompt) {
    els.langDetectBanner.classList.add('hidden');
    return;
  }
  state.detectedBannerLang = detectedLang;
  if (els.langDetectNative) {
    els.langDetectNative.lang = detectedLang;
    els.langDetectNative.textContent = prompt.nativeLine;
  }
  if (els.langDetectEnglish) {
    els.langDetectEnglish.textContent = prompt.englishLine;
  }
  if (els.langDetectAcceptBtn) {
    els.langDetectAcceptBtn.textContent = prompt.acceptLabel;
  }
  if (els.langDetectDeclineBtn) {
    els.langDetectDeclineBtn.textContent = prompt.declineLabel;
  }
  els.langDetectBanner.classList.remove('hidden');
}
async function resolveBilingualLanguagePrompt(acceptDetected) {
  const targetLang = acceptDetected && state.detectedBannerLang ? state.detectedBannerLang : 'en';
  if (els.langDetectBanner) els.langDetectBanner.classList.add('hidden');
  try {
    const data = await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        ui_language: targetLang,
        ui_language_prompted: true,
      }),
    });
    state.settings = data.settings;
  state.actionPinConfigured = Boolean(data.action_pin_configured);
    if (els.settingUiLanguage) {
      els.settingUiLanguage.value = state.settings.ui_language || 'en';
    }
    applyAppearance(state.settings);
  } catch (err) {
    setBanner(`Could not save language preference: ${err?.message || 'error'}`);
  }
}
if (els.langDetectAcceptBtn) {
  els.langDetectAcceptBtn.addEventListener('click', () => resolveBilingualLanguagePrompt(true));
}
if (els.langDetectDeclineBtn) {
  els.langDetectDeclineBtn.addEventListener('click', () => resolveBilingualLanguagePrompt(false));
}
function truncateChainId(str, head = 6, tail = 5) {
  const s = String(str || '').trim();
  return s.length <= head + tail + 2 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;
}
function collectToolJsonObjects(turnToolCalls = []) {
  const out = [];
  const pushObj = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return;
    out.push(o);
    for (const sub of [o.result, o.data, o.tx_info, o.receipt]) {
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) out.push(sub);
    }
  };
  for (const tc of turnToolCalls || []) {
    if (!tc || typeof tc !== 'object') continue;
    const tn = String(tc.tool_name || '');
    if (tn !== 'ext_skill_run' && tn !== 'shell_run' && !tn.startsWith('mcp__')) continue;
    const obs = tc.observation;
    if (!obs || typeof obs !== 'object') continue;
    pushObj(obs);
    if (typeof obs.stdout === 'string' && obs.stdout.trim()) {
      const trimmed = obs.stdout.trim();
      try { pushObj(JSON.parse(trimmed)); } catch {
        for (const line of trimmed.split('\n')) {
          const ln = line.trim();
          if (ln.startsWith('{') && ln.endsWith('}')) {
            try { pushObj(JSON.parse(ln)); } catch {}
          }
        }
      }
    }
  }
  return out;
}
function buildTurnOnChainContextText(turn, turnToolCalls = []) {
  const parts = [turn?.user_text || '', turn?.assistant_text || ''];
  for (const tc of turnToolCalls || []) {
    if (tc?.args_redacted) parts.push(JSON.stringify(tc.args_redacted));
    if (typeof tc?.observation?.stdout === 'string') parts.push(tc.observation.stdout.slice(0, 4000));
  }
  return parts.join('\n');
}
function detectTurnSolanaCluster(turn, turnToolCalls = []) {
  const ctx = buildTurnOnChainContextText(turn, turnToolCalls);
  if (!(/\b(?:solana|devnet|mainnet(?:-beta)?|testnet|lamports|slot|solscan|helius)\b/i.test(ctx) || /\bSOL\b/.test(ctx))) {
    return null;
  }
  if (/\bdevnet\b/i.test(ctx)) return 'devnet';
  if (/\btestnet\b/i.test(ctx)) return 'testnet';
  return 'mainnet';
}
function extractTurnTransactions(turn, turnToolCalls = []) {
  if (!turn || turn.status === 'streaming') return [];
  const ctxText = buildTurnOnChainContextText(turn, turnToolCalls);
  const asstText = String(turn.assistant_text || '');
  const jsonObjs = collectToolJsonObjects(turnToolCalls);
  const hasSolContext = Boolean(detectTurnSolanaCluster(turn, turnToolCalls));
  const hasEvmContext = /\b(?:tx|hash|transaction|etherscan|basescan|arbiscan|sepolia|eth|ethereum|base|arbitrum)\b/i.test(ctxText);
  const defaultSolCluster = /\bdevnet\b/i.test(ctxText) ? 'devnet' : /\btestnet\b/i.test(ctxText) ? 'testnet' : 'mainnet';
  const byId = new Map();
  const formatAmount = (obj, isSol) => {
    for (const k of ['amount_sol', 'transfer_sol', 'sent_sol', 'paid_sol']) {
      if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') return `${obj[k]} SOL`;
    }
    if (isSol && obj.transfer_lamports !== undefined && Number.isFinite(Number(obj.transfer_lamports)) && Number(obj.transfer_lamports) > 0) {
      return `${Number((Number(obj.transfer_lamports) / 1e9).toFixed(6))} SOL`;
    }
    const keys = Object.keys(obj);
    const hasPeerOrTx = keys.some((k) => /^(?:to|recipient|destination|txid|signature|tx)$/.test(k) && obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '');
    const hasBalanceKey = keys.some((k) => /^(?:balance|post_balance|pre_balance|remaining)/i.test(k));
    if (hasPeerOrTx && !hasBalanceKey) {
      if (obj.sol !== undefined && obj.sol !== null && String(obj.sol).trim() !== '') return `${obj.sol} SOL`;
      if (obj.amount !== undefined && obj.amount !== null && String(obj.amount).trim() !== '') {
        const sym = String(obj.symbol || obj.token || (isSol ? 'SOL' : 'ETH')).trim().toUpperCase();
        return `${obj.amount} ${sym}`;
      }
      if (isSol && obj.lamports !== undefined && Number.isFinite(Number(obj.lamports)) && Number(obj.lamports) > 0) {
        return `${Number((Number(obj.lamports) / 1e9).toFixed(6))} SOL`;
      }
    }
    return null;
  };
  const formatFee = (obj, isSol) => {
    if (obj.fee_sol !== undefined && obj.fee_sol !== null) return `${obj.fee_sol} SOL`;
    if (obj.fee !== undefined && obj.fee !== null && String(obj.fee).trim() !== '') {
      const n = Number(obj.fee);
      if (isSol && Number.isFinite(n) && n >= 100) return `${Number((n / 1e9).toFixed(6))} SOL`;
      return isSol && Number.isFinite(n) ? `${n} SOL` : String(obj.fee);
    }
    return null;
  };
  const upsertCandidate = (rawId, kind, meta = {}) => {
    const clean = String(rawId || '').trim();
    if (!clean) return;
    const key = kind === 'evm' ? clean.toLowerCase() : clean;
    const prev = byId.get(key) || { id: clean, kind };
    byId.set(key, {
      ...prev,
      cluster: meta.cluster || prev.cluster || null,
      amount: prev.amount || meta.amount || null,
      slot: prev.slot ?? meta.slot ?? null,
      fee: prev.fee || meta.fee || null,
      from: prev.from || meta.from || null,
      to: prev.to || meta.to || null,
    });
  };
  for (const obj of jsonObjs) {
    const rawClust = String(obj.cluster || obj.network || obj.chain || '').toLowerCase();
    const clust = rawClust.includes('devnet') ? 'devnet' : rawClust.includes('testnet') ? 'testnet' : rawClust ? rawClust : null;
    for (const k of ['signature', 'txSignature', 'tx_signature', 'tx', 'txid', 'tx_id', 'tx_hash', 'txHash', 'transactionHash', 'hash']) {
      const v = typeof obj[k] === 'string' ? obj[k].trim() : '';
      if (/^[1-9A-HJ-NP-Za-km-z]{86,88}$/.test(v)) {
        upsertCandidate(v, 'solana', {
          cluster: clust || defaultSolCluster,
          amount: formatAmount(obj, true),
          slot: obj.slot ?? null,
          fee: formatFee(obj, true),
          from: obj.from || obj.sender || obj.payer || obj.wallet || null,
          to: obj.to || obj.recipient || obj.destination || null,
        });
      } else if (/^0x[a-fA-F0-9]{64}$/.test(v)) {
        upsertCandidate(v, 'evm', {
          cluster: clust,
          amount: formatAmount(obj, false),
          slot: obj.blockNumber ?? obj.block_number ?? obj.slot ?? null,
          fee: formatFee(obj, false),
          from: obj.from || obj.sender || null,
          to: obj.to || obj.recipient || null,
        });
      }
    }
  }
  for (const m of asstText.matchAll(/https?:\/\/solscan\.io\/tx\/([1-9A-HJ-NP-Za-km-z]{86,88})(?:\?cluster=(devnet|testnet))?/gi)) {
    upsertCandidate(m[1], 'solana', { cluster: m[2] ? m[2].toLowerCase() : defaultSolCluster });
  }
  if (hasSolContext) {
    for (const m of asstText.matchAll(/(?<![A-Za-z0-9/=:_-])([1-9A-HJ-NP-Za-km-z]{86,88})(?![A-Za-z0-9])/g)) {
      upsertCandidate(m[1], 'solana', { cluster: defaultSolCluster });
    }
  }
  if (hasEvmContext) {
    for (const m of asstText.matchAll(/\b(0x[a-fA-F0-9]{64})\b/g)) {
      upsertCandidate(m[1], 'evm', {});
    }
  }
  let proseAmt = null;
  for (const m of asstText.matchAll(/(?:sent|transfer(?:red)?|paid|payment\s+of|airdrop(?:ped)?)\s*\**`?(\d+(?:\.\d+)?)\s*(SOL|USDC|USDT|ETH)\b/gi)) {
    const pre = asstText.slice(Math.max(0, (m.index || 0) - 20), m.index || 0);
    if (!/\b(?:balance|remaining)\b/i.test(pre)) {
      proseAmt = `${m[1]} ${m[2].toUpperCase()}`;
      break;
    }
  }
  const proseSlotM = asstText.match(/\bslot[:\s#*`]*(\d{5,12})\b/i);
  const proseFromM = asstText.match(/\b(?:from|sender)[:\s*`]*([1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40})\b/i);
  const proseToM = asstText.match(/\b(?:to|recipient)[:\s*`]*([1-9A-HJ-NP-Za-km-z]{32,44}|0x[a-fA-F0-9]{40})\b/i);
  const rawTs = turn.completed_at || turn.created_at || new Date().toISOString();
  const parsedDate = new Date(rawTs);
  const utcTimestamp = Number.isNaN(parsedDate.getTime())
    ? rawTs
    : `${parsedDate.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
  const results = [];
  for (const cand of [...byId.values()].slice(0, 4)) {
    const shortId = truncateChainId(cand.id, 6, 5);
    const shortIdWide = truncateChainId(cand.id, 12, 10);
    let explorerUrl, explorerLabel, networkLabel, footerDomain;
    if (cand.kind === 'solana') {
      const cl = cand.cluster === 'devnet' ? 'devnet' : cand.cluster === 'testnet' ? 'testnet' : 'mainnet';
      const q = cl === 'mainnet' ? '' : `?cluster=${cl}`;
      explorerUrl = `https://solscan.io/tx/${cand.id}${q}`;
      explorerLabel = 'View on Solscan ↗';
      networkLabel = cl === 'devnet' ? 'SOLANA DEVNET' : cl === 'testnet' ? 'SOLANA TESTNET' : 'SOLANA MAINNET';
      footerDomain = `solscan.io/tx/${shortId}${q}`;
    } else {
      const cLow = `${cand.cluster || ''} ${ctxText}`.toLowerCase();
      if (/\bbasescan\b|\bbase\s+(?:mainnet|sepolia|chain|network)\b/.test(cLow)) {
        explorerUrl = `https://basescan.org/tx/${cand.id}`;
        explorerLabel = 'View on Basescan ↗';
        networkLabel = 'BASE';
        footerDomain = `basescan.org/tx/${shortId}`;
      } else if (/\barbiscan\b|\barbitrum\b/.test(cLow)) {
        explorerUrl = `https://arbiscan.io/tx/${cand.id}`;
        explorerLabel = 'View on Arbiscan ↗';
        networkLabel = 'ARBITRUM';
        footerDomain = `arbiscan.io/tx/${shortId}`;
      } else if (/\bsepolia\b/.test(cLow)) {
        explorerUrl = `https://sepolia.etherscan.io/tx/${cand.id}`;
        explorerLabel = 'View on Etherscan ↗';
        networkLabel = 'ETHEREUM SEPOLIA';
        footerDomain = `sepolia.etherscan.io/tx/${shortId}`;
      } else {
        explorerUrl = `https://etherscan.io/tx/${cand.id}`;
        explorerLabel = 'View on Etherscan ↗';
        networkLabel = 'ETHEREUM MAINNET';
        footerDomain = `etherscan.io/tx/${shortId}`;
      }
    }
    results.push({
      id: cand.id,
      kind: cand.kind,
      shortId,
      shortIdWide,
      networkLabel,
      explorerUrl,
      explorerLabel,
      footerDomain,
      amount: cand.amount || proseAmt || null,
      slot: cand.slot ?? (proseSlotM ? proseSlotM[1] : null),
      fee: cand.fee || null,
      from: cand.from || (proseFromM ? proseFromM[1] : null),
      to: cand.to || (proseToM ? proseToM[1] : null),
      utcTimestamp,
    });
  }
  return results;
}
if (typeof window !== 'undefined') window.__voolExtractTurnTransactions = extractTurnTransactions;
function buildTxReceiptStrip(tx) {
  const strip = makeEl('div', { className: 'tx-receipt-strip' });
  strip.dataset.txId = tx.id;
  strip.dataset.txNetwork = tx.networkLabel;
  const badge = makeEl('span', { className: 'tx-receipt-badge mono' }, `⛓ ${tx.networkLabel} · ${tx.shortId}`);
  const actions = makeEl('div', { className: 'tx-receipt-actions' });
  const viewLink = makeEl('a', {
    className: 'btn-sm tx-explorer-link',
    href: tx.explorerUrl,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: tx.explorerUrl,
  }, tx.explorerLabel);
  const copyBtn = makeEl('button', { type: 'button', className: 'btn-sm tx-copy-id-btn' }, 'Copy Tx ID');
  copyBtn.addEventListener('click', () => copyTextSafe(tx.id, copyBtn));
  const shareBtn = makeEl('button', { type: 'button', className: 'btn-primary-sm tx-share-card-btn' }, 'Share Receipt Card');
  shareBtn.addEventListener('click', () => openTxReceiptDialog(tx));
  actions.append(viewLink, copyBtn, shareBtn);
  strip.append(badge, actions);
  return strip;
}
function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function drawTxReceiptCard(canvas, tx) {
  if (!canvas) return;
  const W = 560, H = 310;
  canvas.width = W * 2;
  canvas.height = H * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(2, 2);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#12100e');
  bg.addColorStop(1, '#1a1613');
  drawRoundedRect(ctx, 2, 2, W - 4, H - 4, 14);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#332c25';
  ctx.stroke();
  const barGrad = ctx.createLinearGradient(20, 0, W - 20, 0);
  barGrad.addColorStop(0, '#f59e0b');
  barGrad.addColorStop(1, '#10b981');
  drawRoundedRect(ctx, 20, 14, W - 40, 3, 1.5);
  ctx.fillStyle = barGrad;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(28, 38, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = '#10b981';
  ctx.fill();
  ctx.font = '700 11.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  ctx.fillStyle = '#e7e2d8';
  ctx.textBaseline = 'middle';
  ctx.fillText('VOOL · VERIFIED ON-CHAIN RECEIPT', 40, 38);
  const pqLabel = 'PQ-TLS · 0 NPM DEPS';
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  const pqW = ctx.measureText(pqLabel).width + 18;
  drawRoundedRect(ctx, W - 22 - pqW, 27, pqW, 22, 11);
  ctx.fillStyle = '#15251e';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#10b981';
  ctx.stroke();
  ctx.fillStyle = '#34d399';
  ctx.fillText(pqLabel, W - 22 - pqW + 9, 38);
  const heroText = String(tx.amount || 'ON-CHAIN TX VERIFIED').slice(0, 28);
  ctx.font = '700 27px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(heroText, 22, 86);
  ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  const netW = ctx.measureText(tx.networkLabel).width + 22;
  drawRoundedRect(ctx, W - 22 - netW, 73, netW, 24, 12);
  ctx.fillStyle = '#291f12';
  ctx.fill();
  ctx.strokeStyle = '#d97706';
  ctx.stroke();
  ctx.fillStyle = '#fbbf24';
  ctx.fillText(tx.networkLabel, W - 22 - netW + 11, 85);
  ctx.beginPath();
  ctx.moveTo(22, 116);
  ctx.lineTo(W - 22, 116);
  ctx.strokeStyle = '#2b251f';
  ctx.lineWidth = 1;
  ctx.stroke();
  const routeVal =
    tx.from && tx.to
      ? `${truncateChainId(tx.from, 4, 4)} → ${truncateChainId(tx.to, 4, 4)}`
      : tx.to
        ? `Burner Keychain → ${truncateChainId(tx.to, 4, 4)}`
        : tx.from
          ? `${truncateChainId(tx.from, 4, 4)} → Program`
          : 'Blind Keychain Signer → Verified';
  const slotFeeParts = [];
  if (tx.slot) slotFeeParts.push(`Slot ${tx.slot}`);
  if (tx.fee) slotFeeParts.push(`Fee ${tx.fee}`);
  const slotFeeVal = slotFeeParts.length > 0 ? slotFeeParts.join(' · ') : 'Confirmed · Finalized';
  const drawKv = (x, y, label, val) => {
    ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    ctx.fillStyle = '#9c9284';
    ctx.fillText(label, x, y);
    ctx.font = '600 12.5px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    ctx.fillStyle = '#f3efe6';
    ctx.fillText(val, x, y + 19);
  };
  drawKv(22, 138, 'FROM → TO', routeVal);
  drawKv(304, 138, 'CONSENSUS / FEE', slotFeeVal);
  drawKv(22, 194, 'TRANSACTION ID', tx.shortIdWide);
  drawKv(304, 194, 'TIMESTAMP (UTC)', tx.utcTimestamp);
  drawRoundedRect(ctx, 18, 248, W - 36, 42, 9);
  ctx.fillStyle = '#0e0c0a';
  ctx.fill();
  ctx.strokeStyle = '#27221c';
  ctx.stroke();
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  ctx.fillStyle = '#fbbf24';
  ctx.fillText(`⛓ ${tx.footerDomain}`, 30, 269);
  const curVer = typeof state !== 'undefined' && state.provenance?.version ? state.provenance.version : '1.1.6';
  const rightFoot = `VOOL v${curVer} · BLIND KEYCHAIN`;
  const rfW = ctx.measureText(rightFoot).width;
  ctx.fillStyle = '#8e8578';
  ctx.fillText(rightFoot, W - 30 - rfW, 269);
  ctx.restore();
}
function buildTxShareSnippet(tx) {
  const curVer = typeof state !== 'undefined' && state.provenance?.version ? state.provenance.version : '1.1.6';
  const headline = tx.amount ? `${tx.amount} settled on ${tx.networkLabel}` : `ON-CHAIN TX VERIFIED on ${tx.networkLabel}`;
  return `⛓ ${headline} via VOOL Goblin (v${curVer} · Blind Keychain · PQ-TLS · 0 npm deps)\nTx: ${tx.shortId}\n${tx.explorerUrl}`;
}
function openTxReceiptDialog(tx) {
  if (!els.txReceiptDialog || !els.txReceiptCanvas) return;
  state.activeTxReceipt = tx;
  drawTxReceiptCard(els.txReceiptCanvas, tx);
  if (els.txReceiptStatus) {
    els.txReceiptStatus.textContent = `${tx.networkLabel} · ${tx.shortIdWide} · Zero private keys or local paths included.`;
  }
  if (!els.txReceiptDialog.open) {
    els.txReceiptDialog.showModal();
  }
}
if (els.txReceiptCloseX) {
  els.txReceiptCloseX.addEventListener('click', () => els.txReceiptDialog?.close());
}
if (els.txReceiptDialog) {
  els.txReceiptDialog.addEventListener('click', (e) => {
    if (e.target === els.txReceiptDialog) els.txReceiptDialog.close();
  });
}
if (els.txDownloadPngBtn) {
  els.txDownloadPngBtn.addEventListener('click', () => {
    const tx = state.activeTxReceipt;
    if (!tx || !els.txReceiptCanvas) return;
    const dataUrl = els.txReceiptCanvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `vool-tx-${tx.id.slice(0, 8)}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (els.txReceiptStatus) els.txReceiptStatus.textContent = `Downloaded vool-tx-${tx.id.slice(0, 8)}.png`;
  });
}
if (els.txCopyImageBtn) {
  els.txCopyImageBtn.addEventListener('click', () => {
    const tx = state.activeTxReceipt;
    if (!tx || !els.txReceiptCanvas) return;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      if (els.txReceiptStatus) els.txReceiptStatus.textContent = 'Image clipboard unsupported here — use Download PNG.';
      return;
    }
    els.txReceiptCanvas.toBlob(async (blob) => {
      if (!blob) return;
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        if (els.txReceiptStatus) els.txReceiptStatus.textContent = 'Copied 2x Retina PNG card to clipboard ✓';
      } catch {
        if (els.txReceiptStatus) els.txReceiptStatus.textContent = 'Clipboard write blocked — use Download PNG.';
      }
    }, 'image/png');
  });
}
if (els.txCopyShareBtn) {
  els.txCopyShareBtn.addEventListener('click', () => {
    const tx = state.activeTxReceipt;
    if (!tx) return;
    copyTextSafe(buildTxShareSnippet(tx), els.txCopyShareBtn);
  });
}
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.altKey) return;
  if (!Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__)) return;
  const anchor = e.target?.closest?.('a[href]');
  if (!anchor || anchor.hasAttribute('download')) return;
  const rawHref = anchor.href || anchor.getAttribute('href') || '';
  let parsed;
  try { parsed = new URL(rawHref, window.location.href); } catch { return; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  if (parsed.origin === window.location.origin) return;
  e.preventDefault();
  api('/api/system/open-url', {
    method: 'POST',
    body: JSON.stringify({ url: parsed.href, ...(window.__VOOL_OPEN_URL_DRY_RUN__ ? { dry_run: true } : {}) }),
  }).catch((err) => {
    setBanner(`Could not open external link: ${err?.message || 'error'}`);
  });
});
initDirectProvidersUi({ state, els, makeEl, api, t, setBanner, refreshModels, syncActiveChat, setActiveView, activeProvider, persistDefaultProviderAndModel, renderModelSelector, updateComposerState, updateSecretsStatusUi, secretCatalog: SECRET_PROVIDER_CATALOG });
async function boot() {
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.has('boot')) {
      u.searchParams.delete('boot');
      window.history.replaceState({}, '', `${u.pathname}${u.search}${u.hash}`);
    }
  } catch {
  }
  applyDesignUi();
  mountStaticIcons();
  mountStaticHelpTopics();
  applyDisclosureDialUi();
  applyShellLayout();
  try {
    const sData = await api('/api/settings');
    state.settings = sData.settings;
    state.actionPinConfigured = Boolean(sData.action_pin_configured);
    state.localePreferences = sData.locale_preferences || null;
    state.postQuantum = sData.post_quantum || null;
    state.secretsStatus = sData.secrets_status;
    state.openRouterConfigured = Boolean(sData.openrouter_configured ?? sData.secrets_status?.openrouter_api_key);
    state.voolCloudConfigured = Boolean(sData.vool_cloud_configured ?? sData.secrets_status?.vool_cloud_token);
    state.paths = sData.paths;
    state.provenance = sData.provenance;
    if (state.provenance?.version) {
      updateNotifier.hydrateFromCacheOnBoot(state.provenance.version);
    }
    state.milestoneBEnabled = Boolean(sData.milestone_b_enabled);
    if (sData.lab_flags) state.labFlags = sData.lab_flags;
    state.cloudPricingReference = sData.cloud_pricing_reference || null;
    applyAppearance(state.settings);
    syncLiveSettingsControls(state.settings);
    maybeShowBilingualLanguagePrompt();
    updatePermissionStatusUi();
    updateSecretsStatusUi();
  } catch (err) {
    applyAppearance({});
    updatePermissionStatusUi();
    updateProviderStatusPill();
    // Every other request would fail the same way without the session cookie.
    if (err.errorCode === 'unauthorized') { showSignedOutBanner(); return; }
  }
  const liveUrlParams = new URLSearchParams(window.location.search);
  const requestedChatId = liveUrlParams.get('chat') || loadSelectedChatId();
  ensureDemoQueueForF18('chat_f18_streaming_cancel_queue');
  connectEventStream();
  updateNotifier.scheduleBackgroundUpdateChecks();
  refreshNotifications().catch(() => {});
  loadExtensionsPanel().catch(() => {});
  await loadChats({ selectId: requestedChatId || null });
  const bootDefaultProv = state.settings?.default_provider || 'ollama';
  const hasActiveHybridChat = (state.chats || []).some((c) => !c.archived && c.routing_mode === 'vool_hybrid');
  const needsOllamaOnBoot = bootDefaultProv === 'ollama' || hasActiveHybridChat;
  if (needsOllamaOnBoot) {
    if (state.providerModelsInFlight.ollama) await state.providerModelsInFlight.ollama;
    else if (!state.providerModelsFetched.ollama) await refreshModels(false, 'ollama');
  }
  if (bootDefaultProv === 'local_openai' && !state.providerModelsFetched.local_openai) {
    await refreshModels(false, 'local_openai').catch(() => {});
  } else if (
    needsOllamaOnBoot &&
    (!state.ollamaOk || (state.providerModels.ollama || []).filter((m) => !m.is_embedding).length === 0) &&
    !state.providerModelsFetched.local_openai
  ) {
    refreshModels(false, 'local_openai').catch(() => {});
  }
  if (bootDefaultProv === 'vool_cloud' && !state.providerModelsFetched.vool_cloud) {
    refreshModels(false, 'vool_cloud').catch(() => {});
  }
  if ((bootDefaultProv === 'openrouter' || state.openRouterConfigured) && !state.providerModelsFetched.openrouter) {
    refreshModels(false, 'openrouter').catch(() => {});
  }
  state.bootCompleted = true;
  window.addEventListener('focus', () => syncDockAndBellBadge({ bounce: false }));
  els.settingPhonePushMode?.addEventListener('change', () => syncPhonePushFieldVisibility());
  els.thinkModeBtn?.addEventListener('click', async () => {
    const cur = normalizeThinkModeUi(state.settings?.think_mode);
    const nextMode = cur === 'auto' ? 'fast' : cur === 'fast' ? 'off' : 'auto';
    syncThinkModeButton(nextMode);
    try {
      const data = await api('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ think_mode: nextMode }),
      });
      if (data?.settings) {
        state.settings = data.settings;
        syncLiveSettingsControls(state.settings);
      }
    } catch {
      syncThinkModeButton(state.settings?.think_mode);
    }
  });
  els.notifClearAllBtn?.addEventListener('click', async () => {
    try {
      updateNotifier.dismissUpdateNotification({ resync: false });
      const r = await api('/api/notifications/ack', { method: 'POST', body: JSON.stringify({ action: 'clear_all' }) });
      state.notifications = r.notifications || [];
      state.unreadNotificationsCount = Number(r.unread_count || 0);
      syncDockAndBellBadge();
    } catch {}
  });
  els.savePhoneNtfyTopicBtn?.addEventListener('click', async () => {
    const val = els.phoneNtfyTopicInput?.value.trim() || '';
    if (!val) return;
    const r = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'phone_ntfy_topic', value: val }) });
    state.secretsStatus = r.secrets_status;
    if (els.phoneNtfyTopicInput) els.phoneNtfyTopicInput.value = '';
    updateSecretsStatusUi();
  });
  els.clearPhoneNtfyTopicBtn?.addEventListener('click', async () => {
    const r = await api('/api/secrets/phone_ntfy_topic', { method: 'DELETE' });
    state.secretsStatus = r.secrets_status;
    updateSecretsStatusUi();
  });
  els.savePhoneTgBtn?.addEventListener('click', async () => {
    const tok = els.phoneTgTokenInput?.value.trim() || '';
    const cid = els.phoneTgChatInput?.value.trim() || '';
    if (tok) {
      const r1 = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'phone_telegram_bot_token', value: tok }) });
      state.secretsStatus = r1.secrets_status;
      if (els.phoneTgTokenInput) els.phoneTgTokenInput.value = '';
    }
    if (cid) {
      const r2 = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'phone_telegram_chat_id', value: cid }) });
      state.secretsStatus = r2.secrets_status;
      if (els.phoneTgChatInput) els.phoneTgChatInput.value = '';
    }
    updateSecretsStatusUi();
  });
  els.clearPhoneTgBtn?.addEventListener('click', async () => {
    await api('/api/secrets/phone_telegram_bot_token', { method: 'DELETE' });
    const r = await api('/api/secrets/phone_telegram_chat_id', { method: 'DELETE' });
    state.secretsStatus = r.secrets_status;
    updateSecretsStatusUi();
  });
  els.testPhonePushBtn?.addEventListener('click', async () => {
    try {
      const mode = els.settingPhonePushMode?.value || state.settings?.phone_push_mode || 'off';
      const srv = els.settingPhoneNtfyServer?.value.trim() || state.settings?.phone_ntfy_server || 'https://ntfy.sh';
      if (mode !== state.settings?.phone_push_mode || srv !== state.settings?.phone_ntfy_server) {
        const sRes = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ phone_push_mode: mode, phone_ntfy_server: srv }) });
        state.settings = sRes.settings;
      }
      const res = await api('/api/notifications/test-phone', { method: 'POST', body: JSON.stringify({}) });
      if (els.phonePushStatus) els.phonePushStatus.textContent = `Test push sent via ${res.mode} (HTTP ${res.status}).`;
    } catch (err) {
      if (els.phonePushStatus) els.phonePushStatus.textContent = err?.message || 'Phone test push failed.';
    }
  });
  if (els.statusUnfoldBtn && els.forgeStatusbar) {
    els.statusUnfoldBtn.replaceChildren(createIcon('chevronDown', 12));
    els.statusUnfoldBtn.addEventListener('click', () => {
      els.forgeStatusbar.classList.toggle('is-expanded');
      syncStatusbarOverflow();
    });
    if (typeof ResizeObserver !== 'undefined') {
      const sbObs = new ResizeObserver(() => syncStatusbarOverflow());
      sbObs.observe(els.forgeStatusbar);
    }
    syncStatusbarOverflow();
  }
  window.addEventListener('pagehide', () => {
    saveCurrentDraft();
    saveCurrentScroll();
  });
  if (URL_PARAMS.get('scroll') === 'top' && els.messagesScroll) {
    els.messagesScroll.scrollTop = 0;
    state.userDetachedScroll = !isNearBottom(64);
    updateJumpLatestVisibility();
  }
  const forceOnboarding = liveUrlParams.get('onboarding') === '1';
  if (forceOnboarding) {
    try {
      const cleanU = new URL(window.location.href);
      cleanU.searchParams.delete('onboarding');
      window.history.replaceState({}, '', `${cleanU.pathname}${cleanU.search}${cleanU.hash}`);
    } catch {
    }
    openOnboardingDialog();
  }
}
function initPaneResizers() {
  mountPaneResizers({ els, savePref });
}
function renderVoolCloudFuelPill() {
  const pill = els.voolCloudFuelPill, p = state.voolCloudPass, fs = getVoolSparkFactState();
  $id('rail-spark-dot')?.classList.toggle('hidden', fs !== 'active');
  if (!pill) return;
  const titleEl = $id('vs-foot-title'), subEl = $id('vs-foot-sub'), badgeEl = $id('vs-foot-badge');
  if (fs !== 'active') {
    pill.classList.remove('is-ready');
    const title = fs === 'paused_empty' ? 'VOOL Spark · 0 Credits' : fs === 'paused_daily' ? 'VOOL Spark · Paused' : fs === 'expired' ? 'VOOL Spark · Expired' : fs === 'error' ? 'VOOL Spark · Offline' : (p?.status === 'unfunded' ? 'Activate VOOL Spark' : 'Get VOOL Spark');
    const sub = p?.status === 'unfunded' ? 'Signed in · Add credits (+10% USDC)' : (fs === 'paused_empty' || fs === 'expired') ? 'Top up credits to resume' : 'Cloud AI · Zero Keys';
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;
    if (badgeEl) badgeEl.textContent = (fs === 'paused_empty' || fs === 'expired' || p?.status === 'unfunded') ? 'Top Up' : 'Open';
    pill.title = `${title} — ${sub}`;
    if (els.railSparkBtn) els.railSparkBtn.title = pill.title;
    return;
  }
  pill.classList.add('is-ready');
  const rawPct = p.tier === 'pro' ? (p.no_time_throttles ? (p.overall_pct_remaining ?? p.daily_fast_pct_remaining ?? 100) : (p.daily_fast_pct_remaining ?? p.overall_pct_remaining ?? 100)) : (p.starter_pct_remaining ?? p.overall_pct_remaining ?? 100);
  const pct = Math.round(Number(rawPct)), tierName = p.tier === 'pro' ? 'Pro' : p.tier === 'burst' ? 'Burst' : p.tier === 'custom' ? 'Custom' : 'Starter';
  const remFmt = Number(p.units_remaining || 0).toLocaleString('en-US'), totFmt = Number(p.units_total || 0).toLocaleString('en-US');
  if (titleEl) titleEl.textContent = `VOOL Spark · ${tierName}`;
  if (subEl) subEl.textContent = `${remFmt} / ${totFmt} Units · Active`;
  if (badgeEl) badgeEl.textContent = `${pct}%`;
  pill.title = `VOOL Spark ${tierName} · ${remFmt}/${totFmt} Units (${pct}%) — Click for subscription, usage & top-up`;
  if (els.railSparkBtn) els.railSparkBtn.title = pill.title;
}
function getActiveCloudChain() { return state.voolCloudChain === 'base' ? 'base' : 'solana'; }
function setSparkStatusMsg(msg) {
  if ($id('cp-checkout-status')) $id('cp-checkout-status').textContent = msg;
  if ($id('cp-power-status')) $id('cp-power-status').textContent = msg;
}
function hydrateCloudPassIntentBox(it) {
  const box = $id('cp-intent-box');
  if (!it) { box?.classList.add('hidden'); return; }
  const chain = String(it?.chain || getActiveCloudChain()).toLowerCase(), chainLbl = chain === 'base' ? 'Base' : 'Solana';
  const armor = $id('cp-token-armor');
  if (armor) {
    armor.textContent = chain === 'base'
      ? 'USDC only on Base — choose Base in your wallet (never send USDT, ETH, or Ethereum Mainnet).'
      : 'USDC only on Solana — do not send USDT, SOL, or Ethereum.';
  }
  const { amt, label } = getSelectedSparkPriceAndLabel(it?.tier || state.voolCloudSelectedTier || 'pro');
  const dispAmt = Number(it?.amount_usdc || amt).toFixed(2);
  if ($id('cp-intent-amt')) $id('cp-intent-amt').textContent = `${label} · ${dispAmt} USDC on ${chainLbl}`;
  if (!it?.deposit_address) {
    if ($id('cp-listen-text')) $id('cp-listen-text').textContent = `Preparing your ${chainLbl} deposit address…`;
    return;
  }
  box?.classList.remove('hidden');
  const uri = chain === 'base'
    ? `ethereum:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@8453/transfer?address=${it.deposit_address}&uint256=${Math.round(Number(dispAmt) * 1e6)}`
    : `solana:${it.deposit_address}?amount=${dispAmt}&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`;
  if ($id('cp-listen-text')) $id('cp-listen-text').textContent = `Waiting for ${dispAmt} USDC — unlocks automatically`;
  if ($id('cp-intent-addr')) $id('cp-intent-addr').textContent = it.deposit_address;
  if ($id('cp-intent-uri')) $id('cp-intent-uri').textContent = uri;
  renderCpQrSvg($id('cp-qr-svg'), uri);
}
function syncCloudPassLiveDialogStatus() {
  const box = $id('cp-live-status-box'), p = state.voolCloudPass, fs = getVoolSparkFactState(), hideBars = fs === 'not_active' || fs === 'error' || fs === 'checking', isEmail = p?.auth_mode === 'email';
  if (box) {
    box.classList.toggle('hidden', !p || p.status === 'revoked');
    if (p && p.status !== 'revoked') {
      const tUp = String(p.tier || 'starter').toUpperCase();
      $id('cp-live-tier-label').textContent = fs === 'active' ? `VOOL Spark ${tUp} · Active` : fs === 'paused_empty' ? `VOOL Spark ${tUp} · Paused (0 Credits)` : fs === 'paused_daily' ? `VOOL Spark ${tUp} · Paused (Usage Limit)` : fs === 'expired' ? `VOOL Spark ${tUp} · Expired` : 'Signed in · Not Active Yet (Choose a plan below)';
      const expTxt = p.expires_at ? ` · Valid until ${p.expires_at.slice(0, 10)}` : (p.tier === 'burst' ? ' · Never expires' : '');
      $id('cp-live-meta').textContent = hideBars ? 'Account ready' : `${Number(p.units_remaining || 0).toLocaleString('en-US')}/${Number(p.units_total || 0).toLocaleString('en-US')} Units${expTxt}`;
      $id('cp-live-bars-wrap')?.classList.toggle('hidden', hideBars);
      $id('cp-live-usage-strip')?.classList.toggle('hidden', hideBars);
      if (!hideBars) {
        const splitPro = p.tier === 'pro' && !p.no_time_throttles && p.daily_reset_at_utc !== null, pctA = Number(splitPro ? p.daily_fast_pct_remaining : (p.overall_pct_remaining ?? p.starter_pct_remaining ?? p.daily_fast_pct_remaining ?? 100));
        $id('cp-live-label-a').textContent = splitPro ? 'Daily Fast Credits' : 'Credits Remaining';
        $id('cp-live-pct-a').textContent = `${pctA}%`;
        $id('cp-live-bar-a').value = Math.min(100, Math.max(0, pctA));
        $id('cp-live-col-b')?.classList.toggle('hidden', !splitPro);
        if (splitPro) { const pctB = Number(p.frontier_bank_pct_remaining ?? 100); $id('cp-live-pct-b').textContent = `${pctB}%`; $id('cp-live-bar-b').value = Math.min(100, Math.max(0, pctB)); }
      }
      if (isEmail) $id('cp-email-auth-box')?.classList.add('hidden');
    }
  }
  $id('cp-checkout-subnote')?.classList.toggle('hidden', Boolean(isEmail));
  $id('cp-checkout-account-linked')?.classList.toggle('hidden', !isEmail);
  const accBtn = $id('cp-account-toggle-btn');
  if (accBtn) accBtn.textContent = isEmail ? 'Signed In ✓' : 'Sign In';
  const wSum = $id('cp-wallet-summary');
  if (wSum) {
    const w = (state.voolCloudWallets || [])[0];
    wSum.textContent = w ? `Blind Vault Wallet: ${w.chain.toUpperCase()} ${w.public_address || w.secret_key}` : 'No Blind Vault wallet created yet.';
  }
  if ($id('settings-spark-power')?.open && state.voolCloudIntent) hydrateCloudPassIntentBox(state.voolCloudIntent);
  updateCustomSparkPreview();
}
async function refreshVoolCloudFuelStatus() {
  const wasUsable = isVoolSparkUsable();
  const data = await api('/api/vool-cloud/status');
  state.voolCloudConfigured = Boolean(data.configured);
  state.voolCloudError = data.error || null;
  state.voolCloudPass = data.pass || null;
  state.voolCloudWallets = Array.isArray(data.wallets) ? data.wallets : [];
  if (!state.voolCloudIntentsByChain) state.voolCloudIntentsByChain = { solana: null, base: null };
  if (data.pending_intents) {
    if (data.pending_intents.solana) state.voolCloudIntentsByChain.solana = data.pending_intents.solana;
    if (data.pending_intents.base) state.voolCloudIntentsByChain.base = data.pending_intents.base;
  }
  const activeIt = state.voolCloudIntentsByChain[getActiveCloudChain()] || data.pending_intent || null;
  if (activeIt && !state.voolCloudIntent) state.voolCloudIntent = activeIt;
  if (!cpAutoClaimTimer) {
    const nowMs = Date.now();
    for (const ch of ['solana', 'base']) {
      const cand = state.voolCloudIntentsByChain?.[ch];
      if (cand?.intent_id && cand?.claim_secret && (!cand.expires_at || Date.parse(cand.expires_at) > nowMs)) {
        if (!state.voolCloudIntent) state.voolCloudIntent = cand;
        startAutoClaimPoller();
        break;
      }
    }
  }
  if (data.action_pin_configured !== undefined) state.actionPinConfigured = Boolean(data.action_pin_configured);
  if (!wasUsable && isVoolSparkUsable()) {
    setBanner('');
    if (cpPairTimer || cpAutoClaimTimer || cpUnfundedTimer) $id('cloud-pass-dialog')?.close();
  }
  syncUnfundedPassWatcher();
  renderVoolCloudFuelPill();
  syncCloudPassLiveDialogStatus();
  syncProviderSelectLabels();
  updateProviderStatusPill();
  syncCloudBannerVisibility();
  if (activeProvider() === 'vool_cloud') syncVoolSparkStateBanner();
  updateComposerState();
  return data;
}
let cpPairTimer = null, cpActivePairVerifyTag = '', cpAutoClaimTimer = null, cpUnfundedTimer = null, cpOtpChallengeId = null, cpSyncTimer = null, cpIntentFlight = null, cpIntentFlightChain = '', cpCliArmedKey = '', cpOtpSubmitting = false, cpWebCheckoutLaunching = false;
function syncUnfundedPassWatcher() {
  const needWatch = Boolean(state.voolCloudConfigured && state.voolCloudPass && !isVoolSparkUsable());
  if (!needWatch) {
    if (cpUnfundedTimer) { clearInterval(cpUnfundedTimer); cpUnfundedTimer = null; }
    return;
  }
  if (!cpUnfundedTimer) {
    cpUnfundedTimer = setInterval(() => { refreshVoolCloudFuelStatus().catch(() => {}); }, 3500);
  }
}
function stopCloudPassTimers() {
  if (cpPairTimer) { clearInterval(cpPairTimer); cpPairTimer = null; }
  if (cpAutoClaimTimer) { clearInterval(cpAutoClaimTimer); cpAutoClaimTimer = null; }
}
function startAutoClaimPoller() {
  if (cpAutoClaimTimer) clearInterval(cpAutoClaimTimer);
  cpAutoClaimTimer = setInterval(async () => {
    const it = state.voolCloudIntent;
    if (!it?.intent_id || !it?.claim_secret) { clearInterval(cpAutoClaimTimer); cpAutoClaimTimer = null; return; }
    try {
      const txHash = ($id('cp-tx-hash-input')?.value || '').trim() || undefined;
      const r = await api('/api/vool-cloud/checkout/claim', { method: 'POST', body: JSON.stringify({ intent_id: it.intent_id, claim_secret: it.claim_secret, tx_hash: txHash }) });
      if (r?.ok && r?.claimed) {
        clearInterval(cpAutoClaimTimer); cpAutoClaimTimer = null; state.voolCloudIntent = null;
        await activateClaimedVoolCloudPass(r);
        setSparkStatusMsg(`✓ VOOL Spark ${String(r.tier || '').toUpperCase()} unlocked & saved securely on this device!`);
        $id('cloud-pass-dialog')?.close();
        popCloudPassOnChainReceipt({ txHash: r.tx_hash || txHash, chain: it.chain, amountUsdc: r.paid_usdc || it.amount_usdc, tier: r.tier, toAddr: it.deposit_address });
      }
    } catch {}
  }, 3500);
}
async function refreshCloudPassUsageTable() {
  if (!state.voolCloudConfigured) return;
  const tbody = $id('cp-usage-tbody'), sumEl = $id('cp-usage-summary');
  try {
    const r = await api('/api/vool-cloud/usage');
    if (!r?.ok) return;
    const s = r.summary || {}, tp = s.tier_picks || {};
    if ($id('cp-stat-turns')) $id('cp-stat-turns').textContent = Number(s.requests || 0).toLocaleString('en-US');
    if ($id('cp-stat-units')) $id('cp-stat-units').textContent = Number(s.spark_units_used ?? 0).toLocaleString('en-US');
    if ($id('cp-stat-mix')) $id('cp-stat-mix').textContent = `${tp.fast || 0} / ${tp.mid || 0} / ${tp.frontier || 0}`;
    if ($id('cp-stat-cache')) $id('cp-stat-cache').textContent = `${s.kv_cache_hit_pct ?? 0}%`;
    if (sumEl) sumEl.textContent = `30-Day Usage: ${s.requests || 0} turns · ${s.spark_units_used ?? 0} Units · Fast ${tp.fast || 0} / Mid ${tp.mid || 0} / Frontier ${tp.frontier || 0} · KV Cache ${s.kv_cache_hit_pct ?? 0}%`;
    if (!tbody) return;
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    const days = Array.isArray(r.days) ? r.days : [];
    for (const d of days.length ? days : [{ empty: true }]) {
      const tr = document.createElement('tr');
      if (d.empty) { const td = document.createElement('td'); td.colSpan = 5; td.textContent = 'No cloud turns recorded yet (0 chat prompts stored).'; tr.appendChild(td); }
      else for (const v of [d.utc_day, String(d.requests || 0), `${d.tier_picks?.fast || 0}/${d.tier_picks?.mid || 0}/${d.tier_picks?.frontier || 0}`, String(d.spark_units_used ?? 0), `${d.kv_cache_hit_pct ?? 0}%`]) { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); }
      tbody.appendChild(tr);
    }
  } catch {}
}
const DEFAULT_CUSTOM_SPARK_CFG = { min_usdc: 5, max_usdc: 250, default_usdc: 25, units_per_usdc_standard: 100, units_per_usdc_wave1: 125, wave1_bonus_active: true, auto_pro_threshold_usdc: 15 };
function getSelectedSparkPriceAndLabel(tier = state.voolCloudSelectedTier || 'pro') {
  if (tier === 'starter') return { amt: 5, label: 'VOOL Spark Starter ($5)' };
  if (tier === 'burst') return { amt: 10, label: 'VOOL Spark Burst ($10)' };
  if (tier === 'custom') {
    const amt = state.voolCloudCustomAmountUsdc || 25;
    return { amt, label: `Custom Top-Up ($${amt})` };
  }
  return { amt: 15, label: 'VOOL Spark Pro ($15)' };
}
function syncCliWalletBoxVisibility() {
  const box = $id('cp-cli-wallet-box'), sel = $id('cp-cli-wallet-select');
  if (!box || !sel) return;
  const { amt } = getSelectedSparkPriceAndLabel();
  const funded = (state.voolCloudCliWallets || []).filter((w) => w.can_direct_pay && w.gas_ok && Number(w.usdc_balance || 0) >= amt);
  box.classList.toggle('hidden', funded.length === 0);
  while (sel.firstChild) sel.removeChild(sel.firstChild);
  for (const w of funded) {
    const opt = document.createElement('option'); opt.value = w.wallet_id;
    opt.textContent = `${w.label} · ${w.public_address.slice(0, 5)}…${w.public_address.slice(-4)} (${w.usdc_balance} USDC)`;
    sel.appendChild(opt);
  }
  cpCliArmedKey = '';
}
function syncCheckoutActionLabels() {
  const { amt, label } = getSelectedSparkPriceAndLabel();
  const fmtAmt = Number.isInteger(amt) ? String(amt) : Number(amt).toFixed(2).replace(/\.?0+$/, '');
  if ($id('cp-pay-heading')) $id('cp-pay-heading').textContent = `Checkout · ${label}`;
  if ($id('cp-pay-card-btn')) $id('cp-pay-card-btn').textContent = `Continue to Checkout ($${fmtAmt}) ↗`;
  const cliBtn = $id('cp-pay-cli-btn');
  if (cliBtn) cliBtn.textContent = `⌘ Pay ${fmtAmt} USDC via CLI Wallet`;
  syncCliWalletBoxVisibility();
}
function updateCustomSparkPreview({ clampInput = false } = {}) {
  const inp = $id('cp-custom-usdc-input'), prev = $id('cp-custom-units-preview'), btn = $id('cp-select-custom-btn');
  if (!inp || !prev || !btn) return DEFAULT_CUSTOM_SPARK_CFG.default_usdc;
  const cfg = { ...DEFAULT_CUSTOM_SPARK_CFG, ...(state.voolCloudCustomConfig || {}) };
  const min = Number(cfg.min_usdc) || 5, max = Number(cfg.max_usdc) || 250, autoPro = Number(cfg.auto_pro_threshold_usdc) || 15;
  const raw = String(inp.value ?? '').trim();
  let num = raw === '' ? NaN : Math.round(Number(raw) * 100) / 100;
  const fmt = (n) => Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('en-US');
  const fmtAmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
  const clamped = Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : (state.voolCloudCustomAmountUsdc || cfg.default_usdc || 25);
  if (clampInput && (!Number.isFinite(num) || num < min || num > max)) { num = clamped; inp.value = fmtAmt(num); }
  if (!Number.isFinite(num) || num < min || num > max) {
    prev.classList.add('is-invalid');
    prev.textContent = `Enter $${min} – $${max}.`;
    btn.textContent = state.voolCloudSelectedTier === 'custom' ? `✓ Selected · $${fmtAmt(clamped)}` : `Select · $${fmtAmt(clamped)}`;
    return null;
  }
  prev.classList.remove('is-invalid');
  state.voolCloudCustomAmountUsdc = num;
  const wave1 = cfg.wave1_bonus_active !== false, rate = wave1 ? (Number(cfg.units_per_usdc_wave1) || 125) : (Number(cfg.units_per_usdc_standard) || 100), bp = Number(state.voolCloudCryptoBonusPct ?? 10), sfx = (u) => bp > 0 ? ` · ${fmt(Math.round(u * (1 + bp / 100)))} w/ +${bp}% USDC` : '';
  const amtTxt = fmtAmt(num), hasActivePass = Boolean(state.voolCloudConfigured && state.voolCloudPass && state.voolCloudPass.status === 'active');
  if (hasActivePass) {
    const bu = Math.floor(num * rate); prev.textContent = `$${amtTxt} → +${fmt(bu)} Never-Expiring VOOL Spark Burst Units${sfx(bu)}`;
  } else if (num >= autoPro) {
    const rem = Number((num - autoPro).toFixed(2)), units = (wave1 ? 1875 : 1500) + Math.floor(rem * rate);
    prev.textContent = (rem > 0 ? `$${amtTxt} → ${fmt(units)} Units (VOOL Spark Pro + $${fmtAmt(rem)} extra reserve)` : `$${amtTxt} → ${fmt(units)} Units (VOOL Spark Pro)`) + sfx(units);
  } else {
    const rem = Number((num - 5).toFixed(2)), units = (wave1 ? 500 : 400) + Math.floor(rem * rate);
    prev.textContent = (rem > 0 ? `$${amtTxt} → ${fmt(units)} Units (VOOL Spark Starter + $${fmtAmt(rem)} extra reserve)` : `$${amtTxt} → ${fmt(units)} Units (VOOL Spark Starter)`) + sfx(units);
  }
  btn.textContent = state.voolCloudSelectedTier === 'custom' ? `✓ Selected · $${amtTxt}` : `Select · $${amtTxt}`;
  syncCheckoutActionLabels();
  return num;
}
async function refreshVoolCloudEstimatorConfig() {
  const r = await api('/api/vool-cloud/estimator-config');
  state.voolCloudCardEnabled = Boolean(r?.card_checkout_enabled); state.voolCloudCryptoBonusPct = Number(r?.direct_crypto_bonus_pct ?? 10);
  if (r?.custom_topup) {
    state.voolCloudCustomConfig = r.custom_topup;
    const inp = $id('cp-custom-usdc-input');
    if (inp) { inp.min = String(r.custom_topup.min_usdc || 5); inp.max = String(r.custom_topup.max_usdc || 250); }
    updateCustomSparkPreview();
  }
}
function requirePowerSparkConsent() {
  const chk = $id('cp-power-consent-check');
  if (chk?.checked) return true;
  chk?.focus();
  setSparkStatusMsg('Tick the Terms, Refund Policy & immediate digital delivery consent box above first.');
  return false;
}
function buildCloudPassCheckoutPayload(chain = getActiveCloudChain()) {
  const tier = state.voolCloudSelectedTier || 'pro', consent_accepted = Boolean($id('cp-power-consent-check')?.checked), terms_version = '2026-12-29';
  if (tier !== 'custom') return { tier, chain, consent_accepted, terms_version };
  const validAmt = updateCustomSparkPreview({ clampInput: false });
  if (validAmt === null) {
    $id('cp-custom-usdc-input')?.focus();
    throw new Error('Custom VOOL Spark amount must be between 5 and 250 USDC.');
  }
  return { tier: 'custom', amount_usdc: validAmt, chain, consent_accepted, terms_version };
}
async function ensureStickyCloudIntent({ forceSync = false } = {}) {
  if (!requirePowerSparkConsent()) return null;
  const chain = getActiveCloudChain();
  if (!state.voolCloudIntentsByChain) state.voolCloudIntentsByChain = { solana: null, base: null };
  let reqBody;
  try { reqBody = buildCloudPassCheckoutPayload(chain); } catch (err) { if ($id('cp-checkout-status')) $id('cp-checkout-status').textContent = `✗ ${err.message}`; return null; }
  const { amt } = getSelectedSparkPriceAndLabel(reqBody.tier);
  const cached = state.voolCloudIntentsByChain[chain];
  if (cached?.deposit_address) {
    state.voolCloudIntent = { ...cached, tier: reqBody.tier, amount_usdc: Number(amt).toFixed(2) };
    hydrateCloudPassIntentBox(state.voolCloudIntent);
    if (!forceSync && cached.tier === reqBody.tier && Math.abs(Number(cached.amount_usdc) - amt) < 0.005) {
      startAutoClaimPoller();
      return state.voolCloudIntent;
    }
  } else {
    hydrateCloudPassIntentBox(null);
  }
  if (cpIntentFlight && cpIntentFlightChain === chain) return cpIntentFlight;
  cpIntentFlightChain = chain;
  const flightPromise = (async () => {
    try {
      const r = await api('/api/vool-cloud/checkout/intent', { method: 'POST', body: JSON.stringify(reqBody) });
      if (r?.deposit_address) {
        state.voolCloudIntentsByChain[chain] = r;
        if (getActiveCloudChain() === chain) {
          state.voolCloudIntent = r; renderVoolCloudFuelPill(); hydrateCloudPassIntentBox(r); startAutoClaimPoller();
        }
      }
      return r;
    } catch (err) {
      if ($id('cp-checkout-status')) $id('cp-checkout-status').textContent = `✗ ${err.message}`;
      return null;
    } finally {
      if (cpIntentFlight === flightPromise) { cpIntentFlight = null; cpIntentFlightChain = ''; }
      if (getActiveCloudChain() !== chain && !state.voolCloudIntentsByChain?.[getActiveCloudChain()]?.deposit_address) {
        ensureStickyCloudIntent({ forceSync: false }).catch(() => {});
      }
    }
  })();
  cpIntentFlight = flightPromise;
  return flightPromise;
}
function scheduleStickyIntentSync() {
  if (!$id('settings-spark-power')?.open) return;
  if (cpSyncTimer) clearTimeout(cpSyncTimer);
  const chain = getActiveCloudChain(), cached = state.voolCloudIntentsByChain?.[chain];
  if (cached?.deposit_address) hydrateCloudPassIntentBox({ ...cached, amount_usdc: getSelectedSparkPriceAndLabel().amt.toFixed(2) });
  cpSyncTimer = setTimeout(() => { cpSyncTimer = null; ensureStickyCloudIntent({ forceSync: true }).catch(() => {}); }, 180);
}
function selectCloudPassChain(chain, { fetchIntent = true } = {}) {
  const next = chain === 'base' ? 'base' : 'solana';
  const changed = getActiveCloudChain() !== next;
  state.voolCloudChain = next;
  document.querySelectorAll('[data-cp-chain]').forEach((b) => {
    const on = b.getAttribute('data-cp-chain') === next;
    b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  if (!fetchIntent) return;
  if (!changed && state.voolCloudIntentsByChain?.[next]?.deposit_address) { hydrateCloudPassIntentBox(state.voolCloudIntentsByChain[next]); return; }
  state.voolCloudIntent = state.voolCloudIntentsByChain?.[next] || null;
  ensureStickyCloudIntent({ forceSync: false }).catch(() => {});
}
function selectCloudPassTier(tier, { syncIntent = false } = {}) {
  const prevTier = state.voolCloudSelectedTier;
  state.voolCloudSelectedTier = tier;
  const labels = { starter: ['Select · $5', '✓ Selected · $5'], pro: ['Select · $15', '✓ Selected · $15'], burst: ['Select · $10', '✓ Selected · $10'] };
  const btnMap = { starter: 'cp-select-starter', pro: 'cp-select-pro', burst: 'cp-select-burst', custom: 'cp-select-custom-btn' };
  for (const t of ['starter', 'pro', 'burst', 'custom']) {
    const sel = t === tier;
    $id(`cp-card-${t}`)?.classList.toggle('is-selected', sel);
    const b = $id(btnMap[t]);
    if (b) {
      b.classList.toggle('btn-primary-sm', sel); b.classList.toggle('btn-sm', !sel); b.setAttribute('aria-pressed', sel ? 'true' : 'false');
      if (labels[t]) b.textContent = labels[t][sel ? 1 : 0];
    }
  }
  document.querySelectorAll('[data-cp-power-tier]').forEach((b) => {
    const on = b.getAttribute('data-cp-power-tier') === tier;
    b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  $id('cp-power-custom-row')?.classList.toggle('hidden', tier !== 'custom');
  updateCustomSparkPreview();
  if ($id('cp-power-custom-usdc') && $id('cp-custom-usdc-input') && document.activeElement !== $id('cp-power-custom-usdc')) {
    $id('cp-power-custom-usdc').value = $id('cp-custom-usdc-input').value;
  }
  syncCheckoutActionLabels();
  if (syncIntent && (prevTier !== tier || tier === 'custom')) scheduleStickyIntentSync();
}
async function refreshDesktopCliWallets() {
  try {
    const r = await api('/api/vool-cloud/cli-wallets');
    state.voolCloudCliWallets = Array.isArray(r?.wallets) ? r.wallets : [];
  } catch { state.voolCloudCliWallets = []; }
  syncCliWalletBoxVisibility();
}
function resetDesktopPendingCryptoIntents() {
  state.voolCloudIntentsByChain = { solana: null, base: null };
  state.voolCloudIntent = null;
  if ($id('settings-spark-power')?.open) ensureStickyCloudIntent({ forceSync: true }).catch(() => {});
}
async function activateClaimedVoolCloudPass(resData) {
  state.voolCloudConfigured = true;
  if (resData.secrets_status) state.secretsStatus = resData.secrets_status;
  if (resData.pass) state.voolCloudPass = resData.pass;
  resetDesktopPendingCryptoIntents();
  updateSecretsStatusUi();
  await refreshModels(true, 'vool_cloud').catch(() => {});
  persistDefaultProviderAndModel('vool_cloud', 'vool/mind');
  const curChat = state.activeChat;
  const preserveChat =
    Boolean(curChat) &&
    ((Array.isArray(state.turns) && state.turns.length > 0) ||
      curChat.routing_mode === 'vool_hybrid' ||
      curChat.selected_model === 'vool/frontier');
  if (state.activeChatId && !isChatRunning(state.activeChatId) && !preserveChat) {
    await api(`/api/chats/${encodeURIComponent(state.activeChatId)}`, { method: 'PATCH', body: JSON.stringify({ provider: 'vool_cloud', selected_model: 'vool/mind' }) });
    await syncActiveChat();
  } else {
    syncVoolSparkStateBanner(); renderModelSelector(); updateProviderStatusPill(); updateComposerState();
  }
  renderVoolCloudFuelPill(); syncCloudPassLiveDialogStatus();
}
function popCloudPassOnChainReceipt({ txHash, chain, amountUsdc, tier, fromAddr, toAddr }) {
  const isBase = String(chain || '').toLowerCase() === 'base', cleanHash = String(txHash || 'verified_on_chain');
  openTxReceiptDialog({
    amount: `${amountUsdc} USDC · VOOL SPARK ${String(tier || 'pro').toUpperCase()}`, networkLabel: isBase ? 'BASE L2 · USDC' : 'SOLANA · USDC',
    from: fromAddr || null, to: toAddr || null, shortId: truncateChainId(cleanHash, 8, 6), shortIdWide: truncateChainId(cleanHash, 12, 10),
    utcTimestamp: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    footerDomain: isBase ? 'basescan.org · cloud.vool.dev' : 'solscan.io · cloud.vool.dev',
    explorerUrl: isBase ? `https://basescan.org/tx/${cleanHash}` : `https://solscan.io/tx/${cleanHash}`,
  });
}
function openCloudPassDialog() {
  const dlg = $id('cloud-pass-dialog'); if (!dlg) return;
  if (!state.voolCloudChain) state.voolCloudChain = 'solana';
  if ($id('cp-checkout-status')) $id('cp-checkout-status').textContent = '';
  if (cpPairTimer) {
    $id('cp-web-pair-live')?.classList.remove('hidden');
    if (cpActivePairVerifyTag && $id('cp-pair-tag-badge')) {
      $id('cp-pair-tag-badge').textContent = `Code: ${cpActivePairVerifyTag}`;
      $id('cp-pair-tag-badge').classList.remove('hidden');
    }
  } else {
    $id('cp-web-pair-live')?.classList.add('hidden');
    $id('cp-pair-tag-badge')?.classList.add('hidden');
  }
  updateCustomSparkPreview();
  selectCloudPassTier(state.voolCloudSelectedTier || 'pro', { syncIntent: false });
  refreshVoolCloudEstimatorConfig().catch(() => {});
  refreshVoolCloudFuelStatus().then(() => { if (state.voolCloudConfigured) refreshCloudPassUsageTable().catch(() => {}); }).catch(() => {});
  if (!dlg.open) dlg.showModal();
}
async function launchWebSparkCheckout() {
  if (cpWebCheckoutLaunching) return;
  const badge = $id('cp-pair-tag-badge'), liveBox = $id('cp-web-pair-live'), liveMsg = $id('cp-web-pair-msg'), payBtn = $id('cp-pay-card-btn'), dlg = $id('cloud-pass-dialog');
  let reqPayload;
  try { reqPayload = buildCloudPassCheckoutPayload('solana'); } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); return; }
  cpWebCheckoutLaunching = true;
  if (payBtn) payBtn.disabled = true;
  if ($id('cp-checkout-status')) $id('cp-checkout-status').textContent = '';
  liveBox?.classList.add('hidden'); badge?.classList.add('hidden');
  if (payBtn) payBtn.textContent = 'Opening Checkout in Browser…';
  try {
    const r = await api('/api/vool-cloud/pair/start', {
      method: 'POST',
      body: JSON.stringify({ tier: reqPayload.tier, ...(reqPayload.amount_usdc ? { amount_usdc: reqPayload.amount_usdc } : {}) }),
    });
    if (payBtn) { payBtn.disabled = false; payBtn.textContent = 'Opened in Browser — Waiting for Activation ↗'; }
    const startedAt = Date.now();
    const elapsedSec0 = Math.floor((Date.now() - startedAt) / 1000);
    cpActivePairVerifyTag = r?.verify_tag || '';
    if (elapsedSec0 >= 0 && liveBox) {
      liveBox.classList.remove('hidden');
      if (liveMsg) liveMsg.textContent = 'Finish checkout in your browser — VOOL unlocks automatically.';
      if (badge && cpActivePairVerifyTag) {
        badge.textContent = `Code: ${cpActivePairVerifyTag}`;
        badge.classList.remove('hidden');
      }
    }
    let overwritePrompted = false;
    if (cpPairTimer) clearInterval(cpPairTimer);
    cpPairTimer = setInterval(async () => {
      try {
        let p = await api('/api/vool-cloud/pair/poll', { method: 'POST', body: '{}' });
        if (p?.confirm_overwrite_required && !overwritePrompted) {
          overwritePrompted = true;
          const okOverwrite = window.confirm(`Replace the active funded VOOL Spark pass on this device (${p.existing_units_remaining || 0} Units remaining) with the newly paired browser account? (Your previous pass key is backed up locally.)`);
          p = await api('/api/vool-cloud/pair/poll', { method: 'POST', body: JSON.stringify(okOverwrite ? { confirm_overwrite: true } : { cancel_overwrite: true }) });
        }
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        if (p?.paired) {
          clearInterval(cpPairTimer); cpPairTimer = null; cpActivePairVerifyTag = '';
          badge?.classList.add('hidden'); liveBox?.classList.add('hidden'); syncCheckoutActionLabels();
          await activateClaimedVoolCloudPass(p);
          setSparkStatusMsg('✓ VOOL Spark activated & saved securely on this device!');
          if (!dlg?.open) setBanner('✓ VOOL Spark activated & saved securely on this device!', { tone: 'ok', autoClearMs: 6000 });
          dlg?.close();
        } else if (p?.active === false) {
          clearInterval(cpPairTimer); cpPairTimer = null; cpActivePairVerifyTag = '';
          badge?.classList.add('hidden'); liveBox?.classList.add('hidden'); syncCheckoutActionLabels();
          setSparkStatusMsg('Browser checkout pairing session expired after 15 minutes — click Continue to Checkout to start a fresh session.');
          if (!dlg?.open) {
            setBanner('VOOL Spark browser checkout session expired — reopen VOOL Spark to start a fresh checkout.', {
              tone: 'warn',
              actionLabel: 'Open VOOL Spark',
              onAction: () => openCloudPassDialog(),
            });
          }
        } else if (elapsedSec >= 0 && liveBox) {
          liveBox.classList.remove('hidden');
          if (liveMsg) {
            liveMsg.textContent =
              elapsedSec >= 15
                ? 'Still finishing in your browser — VOOL unlocks automatically.'
                : 'Finish checkout in your browser — VOOL unlocks automatically.';
          }
          if (badge && cpActivePairVerifyTag) {
            badge.textContent = `Code: ${cpActivePairVerifyTag}`;
            badge.classList.remove('hidden');
          }
        }
      } catch {}
    }, 1500);
  } catch (err) {
    if (payBtn) payBtn.disabled = false;
    syncCheckoutActionLabels();
    setSparkStatusMsg(`✗ ${err.message}`);
  } finally {
    cpWebCheckoutLaunching = false;
  }
}
function initVoolCloudPassUi() {
  const dlg = $id('cloud-pass-dialog'); if (!dlg) return;
  mountVoolSparkGiftUi({ api, onActivated: activateClaimedVoolCloudPass, setSparkStatusMsg });
  mountVoolMigrateUi({ api, copyTextSafe, openSettings: () => { state.activeSettingsTab = 'model'; setActiveView('settings'); applySettingsTabUi(); }, onApplied: (r) => { if (r?.settings) state.settings = r.settings; if (r?.secrets_status) { state.secretsStatus = r.secrets_status; state.openRouterConfigured = Boolean(r.secrets_status.openrouter_api_key); state.voolCloudConfigured = Boolean(r.secrets_status.vool_cloud_token); updateSecretsStatusUi(); syncProviderSelectLabels(); updateProviderStatusPill(); updateComposerState(); } if (r?.vaulted_global_keys?.length) refreshModels(true).catch(() => {}); loadExtensionsPanel().catch(() => {}); } });
  window.addEventListener('focus', () => {
    if (activeProvider() === 'vool_cloud' || state.voolCloudConfigured) refreshVoolCloudFuelStatus().catch(() => {});
  });
  els.voolCloudFuelPill?.addEventListener('click', () => openCloudPassDialog());
  els.railSparkBtn?.addEventListener('click', () => openCloudPassDialog());
  $id('cloud-pass-close-x')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { dlg.returnValue = ''; });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  $id('settings-spark-power')?.addEventListener('toggle', (e) => {
    if (e.target.open) {
      selectCloudPassTier(state.voolCloudSelectedTier || 'pro', { syncIntent: false });
      refreshDesktopCliWallets().catch(() => {});
      if (state.voolCloudConfigured) refreshCloudPassUsageTable();
      if ($id('cp-power-consent-check')?.checked) ensureStickyCloudIntent({ forceSync: false }).catch(() => {});
    }
  });
  $id('cp-power-consent-check')?.addEventListener('change', (e) => {
    if (e.target.checked && $id('settings-spark-power')?.open) {
      ensureStickyCloudIntent({ forceSync: false }).catch(() => {});
    }
  });
  $id('cp-usage-details')?.addEventListener('toggle', (e) => { if (e.target.open) refreshCloudPassUsageTable(); });
  $id('cp-email-start-btn')?.addEventListener('click', async () => {
    const email = ($id('cp-email-input')?.value || '').trim(), st = $id('cp-email-status');
    if (!email.includes('@')) { st.textContent = 'Enter a valid email address.'; $id('cp-email-input')?.focus(); return; }
    st.textContent = 'Sending 6-digit code…';
    try {
      const r = await api('/api/vool-cloud/auth/email/start', { method: 'POST', body: JSON.stringify({ email }) });
      cpOtpChallengeId = r.challenge_id; $id('cp-otp-row')?.classList.remove('hidden'); $id('cp-otp-input')?.focus();
      st.textContent = r.dev_otp_code ? `Test Code: ${r.dev_otp_code}` : '6-digit code sent to your email.';
    } catch (err) { st.textContent = `✗ ${err.message}`; }
  });
  const submitDesktopOtp = async () => {
    if (cpOtpSubmitting) return;
    const code = ($id('cp-otp-input')?.value || '').replace(/[\s-]/g, '').trim(), st = $id('cp-email-status');
    if (!cpOtpChallengeId || !/^[0-9]{6}$/.test(code)) { st.textContent = 'Enter the 6-digit code.'; return; }
    cpOtpSubmitting = true;
    st.textContent = 'Verifying…';
    try {
      const r = await api('/api/vool-cloud/auth/email/verify', { method: 'POST', body: JSON.stringify({ challenge_id: cpOtpChallengeId, otp_code: code }) });
      $id('cp-otp-input').value = ''; $id('cp-otp-row')?.classList.add('hidden');
      await activateClaimedVoolCloudPass(r);
      st.textContent = '✓ Signed in to your VOOL Spark account!';
    } catch (err) { st.textContent = `✗ ${err.message}`; }
    finally { cpOtpSubmitting = false; }
  };
  $id('cp-otp-verify-btn')?.addEventListener('click', submitDesktopOtp);
  $id('cp-otp-input')?.addEventListener('input', (e) => { if (/^[0-9]{6}$/.test(String(e.target.value || '').replace(/[\s-]/g, ''))) submitDesktopOtp(); });
  $id('cp-email-change-btn')?.addEventListener('click', () => { cpOtpChallengeId = null; $id('cp-otp-row')?.classList.add('hidden'); $id('cp-email-input')?.focus(); });
  $id('cp-pair-web-btn')?.addEventListener('click', launchWebSparkCheckout);
  $id('cp-rotate-key-btn')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/vool-cloud/rotate-key', { method: 'POST', body: '{}' });
      if (r.pass) state.voolCloudPass = r.pass;
      if (r.secrets_status) state.secretsStatus = r.secrets_status;
      updateSecretsStatusUi(); renderVoolCloudFuelPill(); syncCloudPassLiveDialogStatus();
      setSparkStatusMsg(`✓ Rotated VOOL Spark key & signed out ${r.revoked_credentials_count || 1} previous device/key(s).`);
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  });
  const performVoolCloudSignout = async () => {
    try {
      const r = await api('/api/vool-cloud/signout', { method: 'POST', body: JSON.stringify({ keep_backup_ring: true }) });
      state.voolCloudConfigured = false; state.voolCloudPass = null;
      if ($id('cp-power-consent-check')) $id('cp-power-consent-check').checked = false;
      resetDesktopPendingCryptoIntents();
      if (r.secrets_status) state.secretsStatus = r.secrets_status;
      updateSecretsStatusUi(); renderVoolCloudFuelPill(); syncCloudPassLiveDialogStatus();
      setSparkStatusMsg('Signed out on this device (local backup ring preserved).');
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  };
  const signoutConfirmDlg = $id('cp-signout-confirm-dialog');
  $id('cp-signout-link-email-btn')?.addEventListener('click', () => {
    signoutConfirmDlg?.close();
    const authBox = $id('cp-email-auth-box');
    if (authBox) {
      authBox.classList.remove('hidden');
      $id('cp-email-input')?.focus();
    }
  });
  $id('cp-signout-cancel-btn')?.addEventListener('click', () => signoutConfirmDlg?.close());
  $id('cp-signout-confirm-btn')?.addEventListener('click', async () => {
    signoutConfirmDlg?.close();
    await performVoolCloudSignout();
  });
  $id('cp-signout-btn')?.addEventListener('click', async () => {
    const p = state.voolCloudPass;
    const unitsRem = Number(p?.units_remaining || 0) + Number(p?.burst_units_remaining || 0);
    const isLinkedEmail = p?.auth_mode === 'email' || Boolean(p?.email_linked || p?.email);
    if (p && unitsRem > 0 && !isLinkedEmail && signoutConfirmDlg) {
      const bodyEl = $id('cp-signout-confirm-body');
      if (bodyEl) {
        bodyEl.textContent = `This anonymous VOOL Spark pass still has ${Number(p.units_remaining || 0).toLocaleString('en-US')} Units remaining and is not linked to an email address yet. Link an email first so you can sign back in on any device (an emergency backup is also preserved on this device).`;
      }
      if (!signoutConfirmDlg.open) signoutConfirmDlg.showModal();
      return;
    }
    await performVoolCloudSignout();
  });
  $id('cp-import-voolpass-btn')?.addEventListener('click', () => $id('cp-import-voolpass-file')?.click());
  $id('cp-import-voolpass-file')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    const raw = await f.text().catch(() => ''); let tok = raw.trim();
    try { const j = JSON.parse(raw); if (typeof j?.pass_token === 'string') tok = j.pass_token.trim(); } catch {}
    if ($id('cp-token-input')) { $id('cp-token-input').value = tok; $id('cp-save-token-btn')?.click(); }
  });
  $id('cp-account-toggle-btn')?.addEventListener('click', () => { const b = $id('cp-email-auth-box'); if (b) { b.classList.toggle('hidden'); if (!b.classList.contains('hidden')) $id('cp-email-input')?.focus(); } });
  document.querySelectorAll('[data-cp-chain]').forEach((b) => b.addEventListener('click', () => selectCloudPassChain(b.getAttribute('data-cp-chain') || 'solana')));
  document.querySelectorAll('[data-cp-power-tier]').forEach((b) => b.addEventListener('click', () => {
    const t = b.getAttribute('data-cp-power-tier') || 'pro';
    if (t === 'custom') updateCustomSparkPreview({ clampInput: true });
    selectCloudPassTier(t, { syncIntent: true });
  }));
  const syncPowerCustomInput = () => {
    const pInp = $id('cp-power-custom-usdc'), mInp = $id('cp-custom-usdc-input');
    if (pInp && mInp) mInp.value = pInp.value;
    selectCloudPassTier('custom', { syncIntent: false });
    if (updateCustomSparkPreview({ clampInput: false }) !== null) scheduleStickyIntentSync();
  };
  $id('cp-power-custom-usdc')?.addEventListener('input', syncPowerCustomInput);
  $id('cp-power-custom-usdc')?.addEventListener('change', syncPowerCustomInput);
  for (const t of ['starter', 'pro', 'burst', 'custom']) {
    const card = $id(`cp-card-${t}`);
    card?.addEventListener('click', (e) => {
      if (t === 'custom' && e.target.closest('#cp-custom-usdc-input')) { selectCloudPassTier('custom', { syncIntent: true }); return; }
      if (t === 'custom') updateCustomSparkPreview({ clampInput: true });
      selectCloudPassTier(t, { syncIntent: true });
    });
    card?.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('input,button')) { e.preventDefault(); selectCloudPassTier(t, { syncIntent: true }); } });
  }
  $id('cp-custom-usdc-input')?.addEventListener('input', () => { selectCloudPassTier('custom', { syncIntent: false }); if (updateCustomSparkPreview({ clampInput: false }) !== null) scheduleStickyIntentSync(); });
  $id('cp-custom-usdc-input')?.addEventListener('change', () => { if (updateCustomSparkPreview({ clampInput: false }) !== null) scheduleStickyIntentSync(); });
  $id('cp-copy-cli-cmd-btn')?.addEventListener('click', async () => {
    if (!requirePowerSparkConsent()) return;
    const it = state.voolCloudIntent?.deposit_address ? state.voolCloudIntent : await ensureStickyCloudIntent({ forceSync: false });
    if (!it?.deposit_address) { setSparkStatusMsg('Preparing deposit address — try again in a moment.'); return; }
    $id('cp-intent-box')?.classList.remove('hidden');
    const amt = getSelectedSparkPriceAndLabel().amt.toFixed(2);
    const cmd = getActiveCloudChain() === 'base' ? `cast send 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 "transfer(address,uint256)" ${it.deposit_address} ${Math.round(Number(amt) * 1e6)} --rpc-url https://mainnet.base.org` : `spl-token transfer EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v ${amt} ${it.deposit_address} --fund-recipient --allow-unfunded-recipient --url https://api.mainnet-beta.solana.com`;
    await navigator.clipboard?.writeText(cmd).catch(() => {});
    setSparkStatusMsg('✓ Copied Mainnet CLI USDC transfer command.');
  });
  $id('cp-pay-cli-btn')?.addEventListener('click', async () => {
    if (!requirePowerSparkConsent()) return;
    const wid = $id('cp-cli-wallet-select')?.value || '';
    const { amt } = getSelectedSparkPriceAndLabel(), armKey = `${wid}:${amt}`;
    const pin = ($id('cp-pin-input')?.value || '').trim();
    if (!state.actionPinConfigured && cpCliArmedKey !== armKey) {
      cpCliArmedKey = armKey;
      if ($id('cp-pay-cli-btn')) $id('cp-pay-cli-btn').textContent = `✓ Click Again to Send ${amt} USDC on Solana`;
      return;
    }
    cpCliArmedKey = ''; syncCheckoutActionLabels();
    let basePayload; try { basePayload = buildCloudPassCheckoutPayload('solana'); } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); return; }
    setSparkStatusMsg(`Sending ${amt} USDC on Solana Mainnet via CLI wallet…`);
    try {
      const it = state.voolCloudIntentsByChain?.solana, reuse = it && it.tier === basePayload.tier && (basePayload.tier !== 'custom' || Math.abs(Number(it.amount_usdc) - Number(basePayload.amount_usdc)) < 0.005);
      const r = await api('/api/vool-cloud/checkout/pay-cli-wallet', { method: 'POST', body: JSON.stringify({ ...basePayload, wallet_id: wid, confirm_pay: true, ...(pin ? { action_pin: pin } : {}), ...(reuse ? it : {}) }) });
      if (r.ok && r.claimed) {
        await activateClaimedVoolCloudPass(r); setSparkStatusMsg(`✓ Paid ${r.amount_usdc} USDC & unlocked VOOL Spark!`); dlg.close();
        popCloudPassOnChainReceipt({ txHash: r.tx_hash, chain: 'solana', amountUsdc: r.amount_usdc, tier: r.tier, fromAddr: r.payer_address, toAddr: r.deposit_address });
      } else {
        state.voolCloudIntent = r; hydrateCloudPassIntentBox(r); startAutoClaimPoller();
        if ($id('cp-tx-hash-input') && r.tx_hash) $id('cp-tx-hash-input').value = r.tx_hash;
        setSparkStatusMsg(`Submitted tx ${String(r.tx_hash || '').slice(0, 14)}… — unlocking automatically…`);
      }
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  });
  $id('cp-gen-wallet-btn')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/vool-cloud/wallet/ensure', { method: 'POST', body: '{}' });
      state.voolCloudWallets = r.wallets || []; syncCloudPassLiveDialogStatus();
      setSparkStatusMsg(`✓ Blind Vault Solana wallet ready: ${r.public_address}`);
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  });
  $id('cp-pay-card-btn')?.addEventListener('click', launchWebSparkCheckout);
  $id('cp-copy-addr-btn')?.addEventListener('click', async () => {
    const btn = $id('cp-copy-addr-btn');
    if (state.voolCloudIntent?.deposit_address && navigator.clipboard) {
      await navigator.clipboard.writeText(state.voolCloudIntent.deposit_address);
      const chainLbl = getActiveCloudChain() === 'base' ? 'Base' : 'Solana';
      if (btn) { btn.textContent = `✓ Copied · Send USDC on ${chainLbl} only`; setTimeout(() => { btn.textContent = 'Copy Address'; }, 2200); }
    }
  });
  $id('cp-claim-btn')?.addEventListener('click', async () => {
    const it = state.voolCloudIntent || await ensureStickyCloudIntent({ forceSync: false });
    if (!it?.intent_id) { setSparkStatusMsg('Preparing deposit address first…'); return; }
    setSparkStatusMsg('Checking payment confirmation…');
    try {
      const txHash = ($id('cp-tx-hash-input')?.value || '').trim() || undefined;
      const r = await api('/api/vool-cloud/checkout/claim', { method: 'POST', body: JSON.stringify({ intent_id: it.intent_id, claim_secret: it.claim_secret, tx_hash: txHash }) });
      if (r.ok && r.claimed) {
        await activateClaimedVoolCloudPass(r); setSparkStatusMsg(`✓ VOOL Spark ${String(r.tier || '').toUpperCase()} unlocked!`); dlg.close();
        popCloudPassOnChainReceipt({ txHash: r.tx_hash || txHash, chain: it.chain, amountUsdc: r.paid_usdc || it.amount_usdc, tier: r.tier, toAddr: it.deposit_address });
      } else { setSparkStatusMsg('Waiting for network confirmation…'); }
    } catch (err) { setSparkStatusMsg(`Waiting: ${err.message}`); }
  });
  $id('cp-pay-keychain-btn')?.addEventListener('click', async () => {
    if (!requirePowerSparkConsent()) return;
    const chain = getActiveCloudChain();
    let basePayload; try { basePayload = buildCloudPassCheckoutPayload(chain); } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); return; }
    const pin = ($id('cp-pin-input')?.value || '').trim();
    if (!/^[0-9]{4,6}$/.test(pin)) { setSparkStatusMsg('Enter your 4–6 digit Action PIN first.'); $id('cp-pin-input')?.focus(); return; }
    setSparkStatusMsg('Sending USDC from Blind Vault Wallet…');
    try {
      const it = state.voolCloudIntent, reuseIntent = it && it.chain === chain && it.tier === basePayload.tier && (basePayload.tier !== 'custom' || Math.abs(Number(it.amount_usdc) - Number(basePayload.amount_usdc)) < 0.005);
      const r = await api('/api/vool-cloud/checkout/pay-keychain', { method: 'POST', body: JSON.stringify({ ...basePayload, action_pin: pin, set_action_pin: !state.actionPinConfigured, ...(reuseIntent ? it : {}) }) });
      $id('cp-pin-input').value = ''; state.actionPinConfigured = true;
      if (r.ok && r.claimed) {
        await activateClaimedVoolCloudPass(r); setSparkStatusMsg(`✓ Paid ${r.amount_usdc} USDC & unlocked VOOL Spark!`); dlg.close();
        popCloudPassOnChainReceipt({ txHash: r.tx_hash, chain: r.chain, amountUsdc: r.amount_usdc, tier: r.tier, fromAddr: r.payer_address, toAddr: r.deposit_address });
      } else { state.voolCloudIntent = r; setSparkStatusMsg(`Submitted tx ${r.tx_hash || ''} — waiting for confirmation.`); }
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  });
  $id('cp-save-token-btn')?.addEventListener('click', async () => {
    const tok = ($id('cp-token-input')?.value || '').trim();
    if (!tok.startsWith('vool_cp_')) { setSparkStatusMsg('Paste a valid vool_cp_… VOOL Spark key.'); return; }
    try {
      const v = await api('/api/secrets/verify', { method: 'POST', body: JSON.stringify({ key: 'vool_cloud_token', value: tok }) });
      if (!v.valid) { setSparkStatusMsg(v.status_label || 'Invalid VOOL Spark key.'); return; }
      const saved = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ key: 'vool_cloud_token', value: tok }) });
      $id('cp-token-input').value = ''; const statusData = await refreshVoolCloudFuelStatus();
      await activateClaimedVoolCloudPass({ secrets_status: saved.secrets_status, pass: statusData.pass });
      setSparkStatusMsg(`✓ ${v.status_label}`); dlg.close();
    } catch (err) { setSparkStatusMsg(`✗ ${err.message}`); }
  });
}
initPaneResizers();
initVoolCloudPassUi();
boot();