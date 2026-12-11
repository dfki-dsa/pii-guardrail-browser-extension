import type { StoredEntityMap } from '../shared/storage';

/**
 * The tab ledger: replacement tokens this page session emitted into a
 * composer, each with the original it stood for when it was emitted.
 *
 * The in-memory entity map keeps one token per original. When the vault
 * moves an identity to another token — a second tab had issued the same
 * token to someone else, and the saved record was renumbered — the next
 * paste of that identity replaces the map's entry. The token already on the
 * page would then be left to resolve through the vault, to the other tab's
 * identity. What a token meant when this page emitted it is therefore kept
 * here, where a later paste cannot erase it.
 */
export class TabLedger {
  private readonly emitted = new Map<string, string | undefined>();

  get size(): number {
    return this.emitted.size;
  }

  has(token: string): boolean {
    return this.emitted.has(token);
  }

  /** The tokens this session emitted. */
  tokens(): string[] {
    return [...this.emitted.keys()];
  }

  /**
   * What `token` stood for when this session last put it into the page;
   * undefined for a token it has not emitted, or emitted without knowing.
   */
  original(token: string): string | undefined {
    return this.emitted.get(token);
  }

  /**
   * Record that `token` went into the page standing for `original`. Noting a
   * token again without an original keeps the one already on record.
   */
  note(token: string, original: string | undefined): void {
    if (original === undefined && this.emitted.has(token)) return;
    this.emitted.set(token, original);
  }

  clear(): void {
    this.emitted.clear();
  }

  /**
   * The ledger as `token -> original` pairs. The map answers for every token
   * it still holds; a token it has dropped keeps the original it was emitted
   * with. Entries of the map this session did not emit are left out: they
   * can belong to another tab's draft.
   */
  entries(map: StoredEntityMap): StoredEntityMap {
    const result: StoredEntityMap = {};
    for (const [token, original] of this.emitted) {
      const value = map[token] ?? original;
      if (value !== undefined) result[token] = value;
    }
    return result;
  }
}
