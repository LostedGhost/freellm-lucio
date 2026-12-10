// The router-picked model ids, in one place.
//
// `auto` (or no model at all) walks the active chain; `auto:<axis>` and
// `auto:<chain>` pick a global sort or a named chain (services/router.ts
// resolveRoutingChain). `auto_free` is the same family restricted to
// providers whose published data policy says they neither train on API
// traffic nor (at the strict level) keep it — see services/data-policy.ts.
// It composes with the other forms: `auto_free:fast`, `auto_free:<chain>`.
//
// Every surface used to carry its own copy of the `auto` test; a copy that
// missed `auto_free` would treat it as a pinned catalog id and answer 404, so
// they all read it from here.

export const AUTO_MODEL_ID = 'auto';
export const AUTO_FREE_MODEL_ID = 'auto_free';

export interface ParsedAutoModel {
  /** True for `auto_free` and `auto_free:<suffix>`. */
  privateOnly: boolean;
  /** The `auto` form the chain resolves from: `auto` or `auto:<suffix>`. */
  base: string;
}

/**
 * Parse a client model string. Returns null for a pinned (non-auto) id.
 * Missing/blank means auto, as everywhere else in the gateway.
 */
export function parseAutoModel(modelId: string | null | undefined): ParsedAutoModel | null {
  const lower = modelId?.trim().toLowerCase() ?? '';
  if (!lower || lower === AUTO_MODEL_ID) return { privateOnly: false, base: AUTO_MODEL_ID };
  if (lower.startsWith(`${AUTO_MODEL_ID}:`)) return { privateOnly: false, base: lower };
  if (lower === AUTO_FREE_MODEL_ID) return { privateOnly: true, base: AUTO_MODEL_ID };
  if (lower.startsWith(`${AUTO_FREE_MODEL_ID}:`)) {
    const suffix = lower.slice(AUTO_FREE_MODEL_ID.length + 1).trim();
    return { privateOnly: true, base: suffix ? `${AUTO_MODEL_ID}:${suffix}` : AUTO_MODEL_ID };
  }
  return null;
}

/** True when the router picks the model (any `auto` / `auto_free` form). */
export function isAutoModel(modelId: string | null | undefined): boolean {
  return parseAutoModel(modelId) !== null;
}

/** True for the privacy-restricted forms (`auto_free`, `auto_free:<suffix>`). */
export function isPrivateAutoModel(modelId: string | null | undefined): boolean {
  return parseAutoModel(modelId)?.privateOnly === true;
}
