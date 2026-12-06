import { describe, expect, it } from "vitest";
import { createApiApp } from "../../src/routes/api";
import { createRedirectApp } from "../../src/routes/redirect";
import {
  PATH_PREFIX_PATTERN,
  ROUTE_SEGMENTS,
  validatePathPrefix,
} from "../../src/services/path-prefix";

describe("path prefix validation (ADR D30)", () => {
  it.each(["CURSTX", "abc", "A1b2C3", "a".repeat(16), "123"])("accepts %s", (value) => {
    expect(validatePathPrefix(value)).toEqual({ ok: true });
  });

  it.each([
    ["two characters", "ab"],
    ["seventeen characters", "a".repeat(17)],
    ["an underscore", "CUR_STX"],
    ["a dash", "CUR-STX"],
    ["a dot", "CUR.STX"],
    ["a slash", "CUR/STX"],
    ["a space", "CUR STX"],
    ["a non-ASCII letter", "CURSTÄ"],
    ["the empty string", ""],
  ])("rejects %s", (_name, value) => {
    expect(validatePathPrefix(value).ok).toBe(false);
  });

  // D16's rule for slugs, applied to the segment in front of them: a prefix
  // must not be able to impersonate a reserved word by changing case.
  it.each(["admin", "ADMIN", "Docs", "www", "status", "abuse"])("rejects the reserved word %s", (value) => {
    const result = validatePathPrefix(value);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(/reserved/);
  });

  it.each(["v1", "V1"])("rejects %s", (value) => {
    expect(validatePathPrefix(value).ok).toBe(false);
  });

  it.each([...ROUTE_SEGMENTS])("rejects the route segment %s", (segment) => {
    expect(validatePathPrefix(segment).ok).toBe(false);
  });

  it("is the pattern the brief fixes: 3–16 ASCII letters and digits", () => {
    expect(PATH_PREFIX_PATTERN.source).toBe("^[A-Za-z0-9]{3,16}$");
  });
});

// The route-segment rule is only as good as its list. Derived from the live
// routers, so a route added later without updating ROUTE_SEGMENTS fails here
// rather than letting a key claim a prefix that shadows it.
describe("ROUTE_SEGMENTS covers every route the Worker serves", () => {
  const firstStaticSegments = [createApiApp(), createRedirectApp()]
    .flatMap((app) => app.routes.map((r) => r.path.split("/")[1] ?? ""))
    .filter((segment) => segment !== "" && !segment.startsWith(":") && !segment.startsWith("*"));

  it("finds the segments it is checking", () => {
    expect(firstStaticSegments).toContain("v1");
  });

  it.each([...new Set(firstStaticSegments)])("lists %s", (segment) => {
    expect(ROUTE_SEGMENTS).toContain(segment.toLowerCase());
  });
});
