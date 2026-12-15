/**
 * Globals the jsdom test environment does not provide and the code under test
 * expects from a browser. Import this first, before any module that touches
 * them at load time (`text-offsets.ts` builds a `TextEncoder` when imported).
 */
import { TextDecoder, TextEncoder } from 'node:util';

const target = globalThis as unknown as Record<string, unknown>;
if (typeof target.TextEncoder !== 'function') target.TextEncoder = TextEncoder;
if (typeof target.TextDecoder !== 'function') target.TextDecoder = TextDecoder;

export {};
