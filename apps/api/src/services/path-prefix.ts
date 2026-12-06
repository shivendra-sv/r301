// Path prefixes (ADR D30, amending D17). A key may carry one; every link it
// creates copies it, and the link is then also served at
// `https://r301.dev/<prefix>/<slug>`. The prefix is not a namespace — slugs stay
// globally unique — so this module only decides which segments may be claimed.
// Pure and free of `node:*`: the key-admin script imports it too.

import { isReservedSlug } from "../reserved-slugs";

/** ASCII letters and digits only, so a prefix can never contain a path separator or dot. */
export const PATH_PREFIX_PATTERN = /^[A-Za-z0-9]{3,16}$/;

/**
 * The first path segment of every route the Worker serves, lowercased. A prefix
 * equal to one of these would shadow, or be shadowed by, a real route. Pinned
 * against both routers by test/services/path-prefix.test.ts.
 */
export const ROUTE_SEGMENTS: readonly string[] = ["v1", "robots.txt", "favicon.ico"];

export type PathPrefixCheck = { ok: true } | { ok: false; reason: string };

export function validatePathPrefix(value: string): PathPrefixCheck {
  if (!PATH_PREFIX_PATTERN.test(value)) {
    return { ok: false, reason: "a path prefix is 3–16 ASCII letters and digits" };
  }
  // D16's case-insensitive rule: `ADMIN` must not dodge the reservation on `admin`.
  if (isReservedSlug(value)) {
    return { ok: false, reason: `'${value}' is a reserved word` };
  }
  if (ROUTE_SEGMENTS.includes(value.toLowerCase())) {
    return { ok: false, reason: `'${value}' is a route the Worker serves` };
  }

  return { ok: true };
}
