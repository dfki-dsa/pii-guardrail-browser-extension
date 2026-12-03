import type { PiiResultResponse, PiiSpan } from '../../src/shared/message-types';

jest.mock('../../src/offscreen/debug', () => ({
  initDebugFlag: jest.fn(),
  debugLog: jest.fn(),
  isDebugEnabled: jest.fn(() => false),
}));

const mockDetectWithExternalNer = jest.fn();
jest.mock('../../src/offscreen/detection', () => ({
  detectWithExternalNer: (...args: unknown[]) => mockDetectWithExternalNer(...args),
  getNerStatus: jest.fn(),
}));
const detectWithExternalNer = mockDetectWithExternalNer;

type Listener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean;

describe('offscreen PII_RESULT payload', () => {
  let listener: Listener;

  beforeAll(() => {
    const addListener = jest.fn();
    (chrome.runtime as unknown as { onMessage: unknown }).onMessage = { addListener };
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    // Importing the module is what registers the listener.
    require('../../src/offscreen/offscreen');
    listener = addListener.mock.calls[0][0] as Listener;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    detectWithExternalNer.mockReset();
  });

  function detect(requestId: string): Promise<PiiResultResponse> {
    return new Promise((resolve) => {
      const keepsChannelOpen = listener(
        { type: 'DETECT_PII', payload: { text: 'Ada Lovelace', requestId } },
        {},
        (response) => resolve(response as PiiResultResponse),
      );
      expect(keepsChannelOpen).toBe(true);
    });
  }

  test('carries nerParticipated alongside the spans', async () => {
    const span: PiiSpan = {
      start: 0,
      end: 12,
      entity_type: 'PERSON',
      score: 0.9,
      text: 'Ada Lovelace',
      source: 'ner',
    };
    detectWithExternalNer.mockResolvedValueOnce({ spans: [span], nerMs: 3, nerParticipated: true });

    const response = await detect('r1');

    expect(response.type).toBe('PII_RESULT');
    expect(response.payload.requestId).toBe('r1');
    expect(response.payload.spans).toEqual([span]);
    expect(response.payload.nerParticipated).toBe(true);
    expect(response.payload.error).toBeUndefined();
  });

  test('reports regex-only results as such', async () => {
    detectWithExternalNer.mockResolvedValueOnce({ spans: [], nerParticipated: false });

    const response = await detect('r2');

    expect(response.payload.nerParticipated).toBe(false);
    expect(response.payload.error).toBeUndefined();
  });

  test('a failed detection keeps spans empty and adds the error', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    detectWithExternalNer.mockRejectedValueOnce(new Error('wasm exploded'));

    const response = await detect('r3');

    // `spans: []` is what the paste path has always received and still reads.
    expect(response.type).toBe('PII_RESULT');
    expect(response.payload.spans).toEqual([]);
    expect(response.payload.error).toBe('wasm exploded');
    expect(response.payload.nerParticipated).toBe(false);
  });

  test('a non-Error rejection is reported as its string form', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    detectWithExternalNer.mockRejectedValueOnce('out of memory');

    const response = await detect('r4');

    expect(response.payload.error).toBe('out of memory');
  });

  test('a cancelled detection is still answered as a cancellation, not an error', async () => {
    detectWithExternalNer.mockRejectedValueOnce(new DOMException('Detection canceled', 'AbortError'));

    const response = (await detect('r5')) as unknown as { type: string };

    expect(response.type).toBe('DETECTION_CANCELED');
  });
});
