import {
  detectWithExternalNer,
  resetNerProviderStateForTests,
  setNerProviderFactoryForTests,
} from '../../src/offscreen/detection';
import type { NerProvider } from '../../src/offscreen/ner-provider';

jest.mock('../../src/offscreen/wasm-bridge', () => ({
  detectPii: jest.fn().mockResolvedValue([]),
}));

describe('nerParticipated on the detection result', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetNerProviderStateForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetNerProviderStateForTests();
  });

  test('is true when a provider ran and returned spans', async () => {
    const result = await detectWithExternalNer('My name is Ada Lovelace.', {
      ner_provider: 'fixture',
    });

    expect(result.nerParticipated).toBe(true);
  });

  test('is true when a provider ran and found nothing', async () => {
    const provider: NerProvider = {
      mode: 'transformers',
      model: 'bardsai',
      modelLabel: 'BardsAI EU multilingual',
      detect: jest.fn().mockResolvedValue([]),
    };
    setNerProviderFactoryForTests(() => provider);

    const result = await detectWithExternalNer('nothing to see', {
      ner_provider: 'transformers',
      ner_enabled: true,
    });

    expect(provider.detect).toHaveBeenCalled();
    expect(result.nerParticipated).toBe(true);
  });

  test('is false when Local AI is off', async () => {
    const result = await detectWithExternalNer('My name is Ada Lovelace.', {
      ner_provider: 'off',
    });

    expect(result.nerParticipated).toBe(false);
  });

  test('is false when the provider fails and detection falls back to regex only', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    setNerProviderFactoryForTests(() => ({
      mode: 'fixture',
      detect: jest.fn().mockRejectedValue(new Error('fixture failure')),
    }));

    const result = await detectWithExternalNer('Ada Lovelace works at Acme Corp.', {
      ner_provider: 'fixture',
      ner_enabled: true,
    });

    expect(result.spans).toEqual([]);
    expect(result.nerParticipated).toBe(false);
  });

  test('is false when no provider is available', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    setNerProviderFactoryForTests(() => null);

    const fixture = await detectWithExternalNer('Ada Lovelace', { ner_provider: 'fixture' });
    const transformers = await detectWithExternalNer('Ada Lovelace', {
      ner_provider: 'transformers',
    });

    expect(fixture.nerParticipated).toBe(false);
    expect(transformers.nerParticipated).toBe(false);
  });
});
