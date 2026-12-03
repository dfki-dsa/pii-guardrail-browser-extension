import { writable, type Writable } from 'svelte/store';
import type {
  AllowlistEntry,
  BlocklistEntry,
  CancelDetectionBehavior,
  EntityType,
  GroupName,
  LocalAiUnloadTimeoutMs,
  ReplacementModeSetting,
  Settings,
  NerStatusResponse,
  ReRunSystemCheckResponse,
  SettingsUpdatedMessage,
  SystemCompatibilityStatus,
  SystemCompatibilityStatusResponse,
  UnsupportedFileBehavior,
} from '../shared/message-types';
import { GROUP_NAMES } from '../shared/category-groups';
import { findConflictingPattern } from '../shared/list-conflicts';
import {
  type IdentityRecord,
  type IdentityVaultData,
  type VaultTransactionResult,
  type VaultTransactionStep,
  deleteRecord,
  emptyVaultData,
  loadIdentityVault,
  recordsByRecency,
  transactIdentityVault,
  updateRecord,
} from '../shared/identity-vault';
import { parseNerModelChoice, runtimeNerModelKey } from '../shared/constants';
import { loadSettings, saveSettings } from '../shared/storage';
import {
  buildSystemCheckResult,
  loadSystemCheckResult,
  saveSystemCheckResult,
  SYSTEM_CHECK_STORAGE_KEY,
  type SystemCheckResult,
} from '../shared/system-check-storage';

export type ListError = string | null;

export type OptionsModel = {
  settings: Writable<Settings | null>;
  vaultData: Writable<IdentityVaultData>;
  vaultRecords: Writable<IdentityRecord[]>;
  allowlistError: Writable<ListError>;
  blocklistError: Writable<ListError>;
  systemCompatibility: Writable<SystemCompatibilityStatus | null>;
  localAiWarmupState: Writable<'idle' | 'loading' | 'ready' | 'failed'>;
  groupNames: readonly GroupName[];

  setLocalAiDetection: (enabled: boolean) => Promise<void>;
  retryLocalAi: () => Promise<void>;
  rerunSystemCheck: () => Promise<void>;
  setNerModelChoice: (value: string) => Promise<void>;
  setLocalAiUnloadTimeoutMs: (value: LocalAiUnloadTimeoutMs) => Promise<void>;
  setKeepLocalAiLoadedWhileActive: (enabled: boolean) => Promise<void>;
  setAutoWarmLocalAiOnActiveSupportedPage: (enabled: boolean) => Promise<void>;
  setSensitivityMode: (mode: Settings['sensitivityMode']) => Promise<void>;
  setGlobalThreshold: (value: number) => Promise<void>;
  setGroupThreshold: (group: GroupName, value: number) => Promise<void>;

  addAllowlistEntry: (pattern: string) => Promise<boolean>;
  removeAllowlistEntry: (index: number) => Promise<void>;
  clearAllowlistError: () => void;

  addBlocklistEntry: (pattern: string, scope: EntityType) => Promise<boolean>;
  removeBlocklistEntry: (index: number) => Promise<void>;
  updateBlocklistCategory: (index: number, scope: EntityType) => Promise<void>;
  clearBlocklistError: () => void;

  setVaultEnabled: (enabled: boolean) => Promise<void>;
  setDefaultReplacementMode: (mode: ReplacementModeSetting) => Promise<void>;
  updateVaultRecord: (id: string, patch: Parameters<typeof updateRecord>[2]) => Promise<void>;
  deleteVaultRecord: (id: string) => Promise<void>;
  exportVault: () => void;
  importVault: (file: File) => Promise<{ imported: number } | { error: string }>;
  clearUnpinned: () => Promise<number>;

  setCancelDetectionBehavior: (value: CancelDetectionBehavior) => Promise<void>;
  setSkipCodeBlocks: (value: boolean) => Promise<void>;

  setFileUploadGuardEnabled: (value: boolean) => Promise<void>;
  setUnsupportedFileBehavior: (value: UnsupportedFileBehavior) => Promise<void>;
  setUnsupportedImageBehavior: (value: UnsupportedFileBehavior) => Promise<void>;
  /**
   * Change the vault as it is in storage now, and write it back only if
   * nobody else wrote in between; `apply` is run again on the newer vault
   * when somebody did. Every vault edit on this page goes through here, so a
   * page left open never writes its older copy over what a chat tab saved.
   */
  transactVault: <T>(
    apply: (latest: IdentityVaultData) => VaultTransactionStep<T>,
  ) => Promise<VaultTransactionResult<T>>;

  setDebug: (value: boolean) => Promise<void>;
  applyDebugSystemCheckScenario: (scenario: DebugSystemCheckScenario) => Promise<void>;
  clearDebugSystemCheck: () => Promise<void>;
};

export type DebugSystemCheckScenario =
  | 'ok-enabled'
  | 'warning-enabled'
  | 'unknown-enabled'
  | 'critical-auto-disabled'
  | 'critical-override'
  | 'cpu-fallback'
  | 'load-failure'
  | 'user-off';

async function broadcastSettings(settings: Settings): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
  const message: SettingsUpdatedMessage = { type: 'SETTINGS_UPDATED', payload: settings };
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map((tab) => (tab.id ? chrome.tabs.sendMessage(tab.id, message).catch(() => undefined) : undefined)),
  );
}

export function createOptionsModel(): OptionsModel {
  const settings = writable<Settings | null>(null);
  const vaultData = writable<IdentityVaultData>(emptyVaultData());
  const vaultRecords = writable<IdentityRecord[]>([]);
  const allowlistError = writable<ListError>(null);
  const blocklistError = writable<ListError>(null);
  const systemCompatibility = writable<SystemCompatibilityStatus | null>(null);
  const localAiWarmupState = writable<'idle' | 'loading' | 'ready' | 'failed'>('idle');

  let currentSettings: Settings | null = null;
  let currentSystemCompatibility: SystemCompatibilityStatus | null = null;
  let currentVault: IdentityVaultData = emptyVaultData();

  function applySettings(next: Settings): void {
    currentSettings = next;
    settings.set(next);
  }

  function applyVault(next: IdentityVaultData): void {
    currentVault = next;
    vaultData.set(next);
    vaultRecords.set(recordsByRecency(next));
  }

  async function saveAndBroadcast(partial: Partial<Settings>): Promise<void> {
    await saveSettings(partial);
    const updated = await loadSettings();
    applySettings(updated);
    await broadcastSettings(updated);
  }

  async function transactVault<T>(
    apply: (latest: IdentityVaultData) => VaultTransactionStep<T>,
  ): Promise<VaultTransactionResult<T>> {
    const result = await transactIdentityVault(apply);
    // Show what storage holds either way: the vault just written, or — when
    // nothing was — whatever made the change unnecessary or impossible.
    applyVault(result.committed && result.vault ? result.vault : await loadIdentityVault());
    return result;
  }

  async function loadSystemCompatibility(): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    const response: SystemCompatibilityStatusResponse = await chrome.runtime.sendMessage({ type: 'GET_SYSTEM_COMPATIBILITY_STATUS' });
    if (response?.type === 'SYSTEM_COMPATIBILITY_STATUS') {
      currentSystemCompatibility = response.payload;
      systemCompatibility.set(response.payload);
    }
  }

  async function warmUpLocalAi(): Promise<void> {
    if (!currentSettings || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    localAiWarmupState.set('loading');
    try {
      const response: NerStatusResponse = await chrome.runtime.sendMessage({
        type: 'WARM_UP_LOCAL_AI',
        payload: { config: { ner_provider: 'transformers', ner_model: currentSettings.nerModel } },
      });
      const failed = response?.payload?.state === 'failed' || response?.payload?.state === 'unavailable';
      localAiWarmupState.set(failed ? 'failed' : 'ready');
    } catch {
      localAiWarmupState.set('failed');
    }
    // Background may have flipped nerProvider to 'off' and recorded a load
    // failure; reflect that here so the retry path becomes visible.
    await loadSystemCompatibility();
    const updated = await loadSettings();
    applySettings(updated);
  }

  async function setLocalAiDetection(enabled: boolean): Promise<void> {
    if (enabled && currentSystemCompatibility?.tier === 'critical') {
      const confirmed = window.confirm(
        'Local AI detection can consume substantial memory on systems with critical browser-reported memory. Re-enable it only if you accept the risk of browser slowdown or instability.',
      );
      if (!confirmed) return;
    }

    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      const response: SystemCompatibilityStatusResponse = await chrome.runtime.sendMessage({
        type: 'SET_LOCAL_AI_DETECTION',
        payload: { enabled },
      });
      if (response?.type === 'SYSTEM_COMPATIBILITY_STATUS') {
        currentSystemCompatibility = response.payload;
        systemCompatibility.set(response.payload);
      }
      const updated = await loadSettings();
      applySettings(updated);
      await broadcastSettings(updated);
    } else {
      await saveAndBroadcast({ nerProvider: enabled ? 'transformers' : 'off' });
    }

    localAiWarmupState.set('idle');
    if (enabled) await warmUpLocalAi();
  }

  async function retryLocalAi(): Promise<void> {
    await setLocalAiDetection(true);
  }

  async function rerunSystemCheck(): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
    const response: ReRunSystemCheckResponse = await chrome.runtime.sendMessage({ type: 'RE_RUN_SYSTEM_CHECK' });
    if (response?.type !== 'SYSTEM_COMPATIBILITY_STATUS') return;
    currentSystemCompatibility = response.payload;
    systemCompatibility.set(response.payload);

    if (response.pendingCriticalRecommendation) {
      const confirmed = window.confirm(
        'The system check now reports critical browser-reported memory. Turning Local AI detection off keeps pattern detection active and avoids exhausting browser resources. Disable Local AI now?',
      );
      const applied: SystemCompatibilityStatusResponse = await chrome.runtime.sendMessage({
        type: 'APPLY_CRITICAL_RECOMMENDATION',
        payload: { accepted: confirmed },
      });
      if (applied?.type === 'SYSTEM_COMPATIBILITY_STATUS') {
        currentSystemCompatibility = applied.payload;
        systemCompatibility.set(applied.payload);
      }
      if (confirmed) {
        const updated = await loadSettings();
        applySettings(updated);
        await broadcastSettings(updated);
      }
    }
  }

  async function init(): Promise<void> {
    const [loaded, vault] = await Promise.all([loadSettings(), loadIdentityVault()]);
    applySettings(loaded);
    applyVault(vault);
    await loadSystemCompatibility();
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes['pg_settings']?.newValue) {
        applySettings(changes['pg_settings'].newValue as Settings);
      }
      if (changes['pg_identity_vault']?.newValue) {
        const next = changes['pg_identity_vault'].newValue as IdentityVaultData;
        if (next && Array.isArray(next.records)) applyVault(next);
      }
    });
  }

  void init();

  return {
    settings,
    vaultData,
    vaultRecords,
    allowlistError,
    blocklistError,
    systemCompatibility,
    localAiWarmupState,
    groupNames: GROUP_NAMES,

    setLocalAiDetection,
    retryLocalAi,
    rerunSystemCheck,
    setNerModelChoice: async (value) => {
      const parsed = parseNerModelChoice(value);
      const patch: Partial<Settings> = { nerModel: runtimeNerModelKey(parsed.nerModel) };
      if (parsed.nerWebGpuDtype) patch.nerWebGpuDtype = parsed.nerWebGpuDtype;
      await saveAndBroadcast(patch);
      // Match the popup: switching the artifact reloads the model right away
      // so load progress and failures surface here, not on the next paste.
      if (currentSettings?.nerProvider !== 'off') await warmUpLocalAi();
    },
    setLocalAiUnloadTimeoutMs: (value) => saveAndBroadcast({ localAiUnloadTimeoutMs: value }),
    setKeepLocalAiLoadedWhileActive: (enabled) => saveAndBroadcast({ keepLocalAiLoadedWhileActive: enabled }),
    setAutoWarmLocalAiOnActiveSupportedPage: (enabled) => saveAndBroadcast({ autoWarmLocalAiOnActiveSupportedPage: enabled }),
    setSensitivityMode: (mode) => saveAndBroadcast({ sensitivityMode: mode }),
    setGlobalThreshold: (value) => saveAndBroadcast({ minConfidence: value }),
    setGroupThreshold: async (group, value) => {
      const base = currentSettings?.groupThresholds ?? {};
      await saveAndBroadcast({ groupThresholds: { ...base, [group]: value } });
    },

    addAllowlistEntry: async (raw) => {
      const pattern = raw.trim();
      if (!pattern || !currentSettings) return false;
      const conflict = findConflictingPattern(pattern, currentSettings.blocklist);
      if (conflict) {
        allowlistError.set(`"${conflict}" is already on the blocklist. Remove it there before adding it to the allowlist.`);
        return false;
      }
      const entry: AllowlistEntry = { pattern, scope: 'any', addedAt: Date.now(), source: 'manual' };
      await saveAndBroadcast({ allowlist: [...currentSettings.allowlist, entry] });
      allowlistError.set(null);
      return true;
    },
    removeAllowlistEntry: async (index) => {
      if (!currentSettings) return;
      const next = currentSettings.allowlist.filter((_, i) => i !== index);
      await saveAndBroadcast({ allowlist: next });
    },
    clearAllowlistError: () => allowlistError.set(null),

    addBlocklistEntry: async (raw, scope) => {
      const pattern = raw.trim();
      if (!pattern || !currentSettings) return false;
      const conflict = findConflictingPattern(pattern, currentSettings.allowlist);
      if (conflict) {
        blocklistError.set(`"${conflict}" is already on the allowlist. Remove it there before adding it to the blocklist.`);
        return false;
      }
      const entry: BlocklistEntry = { pattern, scope, addedAt: Date.now(), source: 'manual' };
      await saveAndBroadcast({ blocklist: [...currentSettings.blocklist, entry] });
      blocklistError.set(null);
      return true;
    },
    removeBlocklistEntry: async (index) => {
      if (!currentSettings) return;
      const next = currentSettings.blocklist.filter((_, i) => i !== index);
      await saveAndBroadcast({ blocklist: next });
    },
    updateBlocklistCategory: async (index, scope) => {
      if (!currentSettings) return;
      const next = currentSettings.blocklist.map((entry, i) =>
        i === index ? { ...entry, scope } : entry,
      );
      await saveAndBroadcast({ blocklist: next });
    },
    clearBlocklistError: () => blocklistError.set(null),

    setVaultEnabled: (enabled) => saveAndBroadcast({ identityVaultEnabled: enabled }),
    setDefaultReplacementMode: (mode) => saveAndBroadcast({ defaultReplacementMode: mode }),
    updateVaultRecord: async (id, patch) => {
      await transactVault<void>((latest) =>
        updateRecord(latest, id, patch)
          ? { ok: true, vault: latest, value: undefined }
          : { ok: false, value: undefined },
      );
    },
    deleteVaultRecord: async (id) => {
      await transactVault<void>((latest) =>
        deleteRecord(latest, id)
          ? { ok: true, vault: latest, value: undefined }
          : { ok: false, value: undefined },
      );
    },
    exportVault: () => {
      const blob = new Blob([JSON.stringify(currentVault, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `privacy-guardrail-vault-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
    importVault: async (file) => {
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || !Array.isArray(parsed.records)) {
          return { error: 'Invalid vault file: missing records array.' };
        }
        // Merged into the vault as it is in storage at the moment of writing,
        // and merged again if a chat tab saves in the meantime.
        const result = await transactVault<number>((latest) => {
          const existingKeys = new Set(latest.records.map((r) => `${r.entityType}::${r.normalizedKey}`));
          let imported = 0;
          for (const r of parsed.records) {
            const key = `${r.entityType}::${r.normalizedKey}`;
            if (!existingKeys.has(key)) {
              latest.records.push(r);
              existingKeys.add(key);
              imported += 1;
            }
          }
          if (parsed.counters && typeof parsed.counters === 'object') {
            for (const [type, count] of Object.entries(parsed.counters)) {
              if (typeof count === 'number') {
                const current = latest.counters[type as EntityType] ?? 0;
                if (count > current) latest.counters[type as EntityType] = count;
              }
            }
          }
          return { ok: true, vault: latest, value: imported };
        });
        if (!result.committed) {
          return { error: 'The vault kept changing while the import was being saved. Nothing was imported; try again.' };
        }
        return { imported: result.value };
      } catch (error) {
        return { error: `Failed to import vault: ${error}` };
      }
    },
    clearUnpinned: async () => {
      const result = await transactVault<number>((latest) => {
        const unpinned = latest.records.filter((r) => !r.pinned).length;
        if (unpinned === 0) return { ok: false, value: 0 };
        latest.records = latest.records.filter((r) => r.pinned);
        return { ok: true, vault: latest, value: unpinned };
      });
      return result.committed ? result.value : 0;
    },

    setCancelDetectionBehavior: (value) => saveAndBroadcast({ cancelDetectionBehavior: value }),
    setSkipCodeBlocks: (value) => saveAndBroadcast({ skipCodeBlocks: value }),

    setFileUploadGuardEnabled: (value) => saveAndBroadcast({ fileUploadGuardEnabled: value }),
    setUnsupportedFileBehavior: (value) => saveAndBroadcast({ unsupportedFileBehavior: value }),
    setUnsupportedImageBehavior: (value) => saveAndBroadcast({ unsupportedImageBehavior: value }),
    transactVault,

    setDebug: (value) => saveAndBroadcast({ debug: value }),
    applyDebugSystemCheckScenario: async (scenario) => {
      const result = buildDebugSystemCheckResult(scenario, await loadSystemCheckResult());
      await saveSystemCheckResult(result);
      currentSystemCompatibility = result;
      systemCompatibility.set(result);
      const partial = debugScenarioSettingsPatch(scenario);
      if (partial) {
        await saveSettings(partial);
        const updated = await loadSettings();
        applySettings(updated);
        await broadcastSettings(updated);
      }
    },
    clearDebugSystemCheck: async () => {
      if (typeof chrome === 'undefined' || !chrome.storage?.local?.remove) return;
      await chrome.storage.local.remove(SYSTEM_CHECK_STORAGE_KEY);
      currentSystemCompatibility = null;
      systemCompatibility.set(null);
      await loadSystemCompatibility();
    },
  };
}

function buildDebugSystemCheckResult(
  scenario: DebugSystemCheckScenario,
  previous: SystemCheckResult | null,
): SystemCheckResult {
  const now = Date.now();
  switch (scenario) {
    case 'ok-enabled':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 32, webGpu: 'available' }, now, previous),
        localAiState: 'enabled',
        runtimeState: previous?.runtimeState ?? 'not-loaded',
        criticalModal: 'none',
        lowMemoryOverride: false,
        recommendationDeclinedAt: undefined,
        loadFailure: undefined,
      };
    case 'warning-enabled':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 4, webGpu: 'available' }, now, previous),
        localAiState: 'enabled',
        criticalModal: 'none',
        lowMemoryOverride: false,
        recommendationDeclinedAt: undefined,
        loadFailure: undefined,
      };
    case 'unknown-enabled':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: undefined, webGpu: 'unknown' }, now, previous),
        localAiState: 'enabled',
        criticalModal: 'none',
        lowMemoryOverride: false,
        recommendationDeclinedAt: undefined,
        loadFailure: undefined,
      };
    case 'critical-auto-disabled':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 2, webGpu: 'available' }, now, previous),
        localAiState: 'off-low-memory-auto',
        criticalModal: 'pending',
        lowMemoryOverride: false,
        loadFailure: undefined,
      };
    case 'critical-override':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 2, webGpu: 'available' }, now, previous),
        localAiState: 'enabled-low-memory-override',
        criticalModal: 'dismissed',
        lowMemoryOverride: true,
        loadFailure: undefined,
      };
    case 'cpu-fallback':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 32, webGpu: 'unavailable' }, now, previous),
        localAiState: 'enabled',
        criticalModal: 'none',
        lowMemoryOverride: false,
        loadFailure: undefined,
      };
    case 'load-failure':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 32, webGpu: 'available' }, now, previous),
        localAiState: 'off-load-failure',
        runtimeState: 'failed',
        criticalModal: 'none',
        lowMemoryOverride: false,
        loadFailure: { message: 'Debug-injected load failure', at: now },
      };
    case 'user-off':
      return {
        ...buildSystemCheckResult({ browserMemoryGb: 32, webGpu: 'available' }, now, previous),
        localAiState: 'off-user-choice',
        criticalModal: 'none',
        lowMemoryOverride: false,
        loadFailure: undefined,
      };
  }
}

function debugScenarioSettingsPatch(scenario: DebugSystemCheckScenario): Partial<Settings> | null {
  switch (scenario) {
    case 'critical-auto-disabled':
    case 'load-failure':
    case 'user-off':
      return { nerProvider: 'off' };
    case 'ok-enabled':
    case 'warning-enabled':
    case 'unknown-enabled':
    case 'critical-override':
    case 'cpu-fallback':
      return { nerProvider: 'transformers' };
    default:
      return null;
  }
}
