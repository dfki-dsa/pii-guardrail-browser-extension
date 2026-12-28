import type {
  CancelDetectionRequest,
  DetectPiiRequest,
  DetectionCanceledResponse,
  ExtractPdfTextRequest,
  GetNerStatusRequest,
  Message,
  NerStatusResponse,
  OffscreenPongResponse,
  PdfTextResultResponse,
  PiiResultResponse,
} from '../shared/message-types';
import { debugLog, initDebugFlag } from './debug';
import { detectWithExternalNer, getNerStatus } from './detection';
import { extractPdfText } from './pdf-extract';

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

initDebugFlag();

const activeDetections = new Map<string, AbortController>();
const canceledDetections = new Set<string>();

function canceledResponse(requestId: string): DetectionCanceledResponse {
  return {
    type: 'DETECTION_CANCELED',
    payload: { requestId },
  };
}

/**
 * Offscreen document — receives DETECT_PII messages from the service worker,
 * runs the WASM detection pipeline, and returns results.
 */
chrome.runtime.onMessage.addListener(
  (message: Message, _sender, sendResponse) => {
    if (message.type === 'OFFSCREEN_PING') {
      const pong: OffscreenPongResponse = { type: 'OFFSCREEN_PONG' };
      sendResponse(pong);
      return false;
    }

    if (message.type === 'CANCEL_DETECTION') {
      const { requestId } = (message as CancelDetectionRequest).payload;
      const activeDetection = activeDetections.get(requestId);
      if (activeDetection) {
        activeDetection.abort();
        activeDetections.delete(requestId);
      } else {
        canceledDetections.add(requestId);
        window.setTimeout(() => canceledDetections.delete(requestId), 300000);
      }
      sendResponse(canceledResponse(requestId));
      return false;
    }

    if (message.type === 'GET_NER_STATUS') {
      const { config } = (message as GetNerStatusRequest).payload ?? {};
      const response: NerStatusResponse = {
        type: 'NER_STATUS',
        payload: getNerStatus(config),
      };
      sendResponse(response);
      return false;
    }

    if (message.type === 'EXTRACT_PDF_TEXT') {
      const { bytesBase64 } = (message as ExtractPdfTextRequest).payload;
      let bytes: Uint8Array;
      try {
        bytes = decodeBase64Bytes(bytesBase64);
      } catch {
        const failure: PdfTextResultResponse = {
          type: 'PDF_TEXT_RESULT',
          payload: { ok: false, reason: 'invalid-pdf' },
        };
        sendResponse(failure);
        return false;
      }
      extractPdfText(bytes)
        .then((result) => {
          const response: PdfTextResultResponse = { type: 'PDF_TEXT_RESULT', payload: result };
          sendResponse(response);
        })
        .catch(() => {
          const failure: PdfTextResultResponse = {
            type: 'PDF_TEXT_RESULT',
            payload: { ok: false, reason: 'invalid-pdf' },
          };
          sendResponse(failure);
        });
      return true;
    }

    if (message.type !== 'DETECT_PII') return false;

    const { text, requestId, config } = (message as DetectPiiRequest).payload;
    if (canceledDetections.delete(requestId)) {
      sendResponse(canceledResponse(requestId));
      return false;
    }

    debugLog('[PG:offscreen] DETECT_PII received', {
      requestId,
      textLength: text.length,
      config,
    });
    const startTime = performance.now();
    const abortController = new AbortController();
    activeDetections.set(requestId, abortController);

    detectWithExternalNer(text, config, abortController.signal)
      .then(({ spans, nerMs, nerParticipated }) => {
        activeDetections.delete(requestId);
        const totalMs = Math.round(performance.now() - startTime);
        const response: PiiResultResponse = {
          type: 'PII_RESULT',
          payload: { requestId, spans, timings: { totalMs, nerMs }, nerParticipated },
        };
        sendResponse(response);
      })
      .catch((err) => {
        activeDetections.delete(requestId);
        if (abortController.signal.aborted || err?.name === 'AbortError') {
          sendResponse(canceledResponse(requestId));
          return;
        }

        console.error('[PG:offscreen] Detection error:', err);
        // `spans: []` keeps the paste path as it was. `error` is what lets the
        // file flow tell a failed scan from a clean one.
        const failure: PiiResultResponse = {
          type: 'PII_RESULT',
          payload: {
            requestId,
            spans: [],
            timings: { totalMs: 0 },
            error: err instanceof Error ? err.message : String(err),
            nerParticipated: false,
          },
        };
        sendResponse(failure);
      });

    return true; // keep channel open for async response
  }
);

console.log('[PG:offscreen] Offscreen document ready');
