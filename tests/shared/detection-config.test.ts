import { detectionOptionsFromSettings, fallbackNerStatus } from '../../src/shared/detection-config';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import { minResolvedThreshold } from '../../src/shared/sensitivity-resolver';

describe('detection config from settings', () => {
  test('maps persisted NER provider and detector thresholds into request config', () => {
    const overrides = {
      ...DEFAULT_SETTINGS,
      minConfidence: 0.72,
      contextBoost: 0.2,
      contextWindow: 9,
      nerProvider: 'fixture' as const,
      nerModel: 'hikmaai' as const,
      nerWebGpuDtype: 'q4f16' as const,
    };
    const config = detectionOptionsFromSettings(overrides);

    expect(config).toEqual(
      expect.objectContaining({
        // min_confidence is the lowest resolved threshold across all entity types so WASM
        // never pre-filters a span that the per-entity resolver wants to keep.
        min_confidence: minResolvedThreshold(overrides),
        context_boost: 0.2,
        context_window: 9,
        ner_provider: 'fixture',
        ner_model: 'hikmaai',
        ner_webgpu_dtype: 'q4f16',
        ner_enabled: true,
      })
    );
  });

  test('defaults the WebGPU dtype to the persisted low-memory preference', () => {
    const config = detectionOptionsFromSettings(DEFAULT_SETTINGS);

    expect(config.ner_webgpu_dtype).toBe('q4f16');
  });

  test('lets explicit request config override the persisted provider mode', () => {
    const config = detectionOptionsFromSettings(
      { ...DEFAULT_SETTINGS, nerProvider: 'fixture' },
      { ner_provider: 'off', ner_enabled: true }
    );

    expect(config).toEqual(
      expect.objectContaining({
        ner_provider: 'off',
        ner_enabled: false,
      })
    );
  });

  test('populates enabled entity types from enabled groups', () => {
    const config = detectionOptionsFromSettings({
      ...DEFAULT_SETTINGS,
      groupsEnabled: { ...DEFAULT_SETTINGS.groupsEnabled, 'Low-signal': false },
    });

    expect(config.enabled_types).toEqual(expect.arrayContaining(['PERSON', 'EMAIL', 'IBAN']));
    expect(config.enabled_types).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(URL|DATE|MISC)$/)])
    );
  });

  test('lets explicit request config override enabled entity types', () => {
    const config = detectionOptionsFromSettings(DEFAULT_SETTINGS, { enabled_types: ['DATE'] });

    expect(config.enabled_types).toEqual(['DATE']);
  });

  test('builds a failed fallback status for active providers', () => {
    expect(fallbackNerStatus('fixture', 'status check failed')).toEqual({
      mode: 'fixture',
      state: 'failed',
      message: 'status check failed',
    });
  });
});
