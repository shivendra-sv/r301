import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { RedirectEntry } from "../../src/kv/redirects-cache";
import { createRedirectApp } from "../../src/routes/redirect";
import type { Env } from "../../src/types";
import { seedApiKey } from "../helpers/auth";

// ADR D30 (amends D17): `/<prefix>/<slug>` serves a link only when the link's
// stored prefix is exactly <prefix>. Every other rule is the bare path's.

const DEST = "https://www.curastax.com/appt/9182?t=abc123&sig=xyz";
const PAST = 1_700_000_000_000;
const FUTURE = 4_000_000_000_000;
const BROWSER_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

let keyId: number;

beforeEach(async () => {
  keyId = (await seedApiKey()).id;
});

function bindings(overrides: Partial<Env> = {}): Env {
  return { DB: testEnv.DB, REDIRECTS: testEnv.REDIRECTS, ENVIRONMENT: "local", ...overrides } as Env;
}

/** Drives one request and flushes whatever the handler deferred (backfill, count). */
async function hit(path: string, init: RequestInit = {}, env: Env = bindings()): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await createRedirectApp().request(`https://r301.dev${path}`, init, env, ctx);
  await waitOnExecutionContext(ctx);

  return res;
}

interface LinkState {
  slug?: string;
  pathPrefix?: string | null;
  redirectType?: number;
  isActive?: number;
  expiresAt?: number | null;
  deletedAt?: number | null;
}

async function seedD1(s: LinkState = {}): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO links (slug, destination, redirect_type, is_active, expires_at, deleted_at,
       created_by_key_id, created_at, updated_at, path_prefix)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, ?8)`,
  )
    .bind(
      s.slug ?? "abc123",
      DEST,
      s.redirectType ?? 302,
      s.isActive ?? 1,
      s.expiresAt ?? null,
      s.deletedAt ?? null,
      keyId,
      s.pathPrefix === undefined ? "CURSTX" : s.pathPrefix,
    )
    .run();
}

/** Seeds KV the way the code writes it: `pathPrefix` absent when there is none. */
async function seedKv(s: LinkState = {}): Promise<void> {
  const prefix = s.pathPrefix === undefined ? "CURSTX" : s.pathPrefix;
  const entry: RedirectEntry = {
    d: DEST,
    t: s.redirectType ?? 302,
    x: s.expiresAt ?? null,
    a: s.isActive ?? 1,
    ...(prefix === null ? {} : { pathPrefix: prefix }),
  };

  await testEnv.REDIRECTS.put(s.slug ?? "abc123", JSON.stringify(entry));
}

function clicks(slug = "abc123"): Promise<number | undefined> {
  return testEnv.DB.prepare("SELECT click_count FROM links WHERE slug = ?1")
    .bind(slug)
    .first<{ click_count: number }>()
    .then((row) => row?.click_count);
}

/** The bare path's matrix (redirect-path.test.ts), which the prefixed path must reproduce. */
const MATRIX: Array<{
  name: string;
  state: LinkState;
  status: number;
  location: string | null;
  cacheControl: string;
}> = [
  { name: "active, default 302", state: { redirectType: 302 }, status: 302, location: DEST, cacheControl: "no-store" },
  { name: "active, 307", state: { redirectType: 307 }, status: 307, location: DEST, cacheControl: "no-store" },
  { name: "active, 301", state: { redirectType: 301 }, status: 301, location: DEST, cacheControl: "public, max-age=3600" },
  { name: "active, 308", state: { redirectType: 308 }, status: 308, location: DEST, cacheControl: "public, max-age=3600" },
  { name: "expired", state: { expiresAt: PAST }, status: 410, location: null, cacheControl: "no-store" },
  { name: "not yet expired", state: { expiresAt: FUTURE }, status: 302, location: DEST, cacheControl: "no-store" },
  { name: "deactivated", state: { isActive: 0 }, status: 404, location: null, cacheControl: "no-store" },
  { name: "deactivated AND expired", state: { isActive: 0, expiresAt: PAST }, status: 404, location: null, cacheControl: "no-store" },
];

const SOURCES = [
  ["KV hit", seedKv],
  ["D1 fallthrough", seedD1],
] as const;

// A prefixed link answers identically at both of its URLs: the prefixed one
// the API hands out, and the bare one every link has always had.
describe.each(SOURCES)("a prefixed link's matrix via %s", (_source, seed) => {
  describe.each(["/CURSTX/abc123", "/abc123"])("at %s", (path) => {
    it.each(MATRIX)("$name", async ({ state, status, location, cacheControl }) => {
      await seed(state);

      const res = await hit(path);

      expect(res.status).toBe(status);
      expect(res.headers.get("Location")).toBe(location);
      expect(res.headers.get("Cache-Control")).toBe(cacheControl);
    });
  });
});

describe.each(SOURCES)("prefix mismatches 404 via %s", (_source, seed) => {
  it.each([
    ["a different prefix", "/XXXXXX/abc123"],
    ["the right prefix in the wrong case", "/curstx/abc123"],
    ["a one-letter case slip", "/CURSTx/abc123"],
  ])("rejects %s", async (_name, path) => {
    await seed();

    const res = await hit(path);

    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Location")).toBeNull();
  });

  it("rejects any prefix for a link that has none", async () => {
    await seed({ pathPrefix: null });

    expect((await hit("/CURSTX/abc123")).status).toBe(404);
    expect((await hit("/abc123")).status).toBe(302);
  });

  it("rejects a prefixed path to a tombstoned link", async () => {
    await seed({ deletedAt: PAST });
    // A tombstone never reaches KV (D15), so only the D1 source is a real case;
    // a KV-seeded "tombstone" is just an active entry, and must still need the prefix.
    const res = await hit("/XXXXXX/abc123");

    expect(res.status).toBe(404);
  });
});

describe("prefixed-path 404s that never reach a link", () => {
  it("answers an unknown slug under a valid prefix with 404", async () => {
    expect((await hit("/CURSTX/nosuch1")).status).toBe(404);
  });

  it("answers a tombstoned link under its own prefix with 404", async () => {
    await seedD1({ deletedAt: PAST });

    expect((await hit("/CURSTX/abc123")).status).toBe(404);
  });

  // The DLT CTA itself, and the shapes around it, are not links.
  it.each(["/CURSTX/", "/CURSTX", "/a/b/c", "/CURSTX/abc123/", "/CURSTX/abc123/x", "/CURSTX//abc123"])(
    "answers %s with 404",
    async (path) => {
      await seedKv();

      const res = await hit(path);

      expect(res.status).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
    },
  );

  it.each([
    ["a two-letter prefix", "/CU/abc123"],
    ["a seventeen-letter prefix", `/${"C".repeat(17)}/abc123`],
    ["a prefix with an underscore", "/CUR_STX/abc123"],
    ["a too-short slug", "/CURSTX/ab"],
  ])("answers %s with 404 without touching storage", async (_name, path) => {
    const touched: string[] = [];
    const kv = {
      get(...args: unknown[]) {
        touched.push(`kv.get ${String(args[0])}`);
        return (testEnv.REDIRECTS.get as (...a: unknown[]) => unknown)(...args);
      },
    } as unknown as KVNamespace;
    const db = {
      prepare(sql: string) {
        touched.push(sql);
        return testEnv.DB.prepare(sql);
      },
    } as unknown as D1Database;

    const res = await hit(path, {}, bindings({ REDIRECTS: kv, DB: db }));

    expect(res.status).toBe(404);
    expect(touched).toEqual([]);
  });
});

describe("the prefixed path keeps the bare path's rules", () => {
  it("drops a query string", async () => {
    await seedKv();

    const res = await hit("/CURSTX/abc123?utm_source=sms&t=forged");

    expect(res.headers.get("Location")).toBe(DEST);
  });

  it("says an expired link expired", async () => {
    await seedKv({ expiresAt: PAST });

    const res = await hit("/CURSTX/abc123");

    expect(res.status).toBe(410);
    expect((await res.text()).toLowerCase()).toContain("expired");
  });

  it("serves HEAD with the same status and headers as GET, and no body", async () => {
    await seedKv({ redirectType: 301 });

    const get = await hit("/CURSTX/abc123");
    const head = await hit("/CURSTX/abc123", { method: "HEAD" });

    expect(head.status).toBe(get.status);
    expect(head.headers.get("Location")).toBe(get.headers.get("Location"));
    expect(head.headers.get("Cache-Control")).toBe(get.headers.get("Cache-Control"));
    expect(await head.text()).toBe("");
  });

  it("serves HEAD on a prefix mismatch as an empty 404", async () => {
    await seedKv();

    const head = await hit("/XXXXXX/abc123", { method: "HEAD" });

    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("answers %s with 405 plain text", async (method) => {
    await seedKv();

    const res = await hit("/CURSTX/abc123", { method });

    expect(res.status).toBe(405);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
  });

  it.each(["/CURSTX/abc123", "/XXXXXX/abc123", "/CURSTX/nosuch1"])("stamps X-Request-Id on %s", async (path) => {
    await seedKv();

    expect((await hit(path)).headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("KV/D1 contract on the prefixed path (D20)", () => {
  it("backfills KV from D1 with the prefix on the entry", async () => {
    await seedD1({ redirectType: 301, expiresAt: FUTURE });

    await hit("/CURSTX/abc123");

    expect(await testEnv.REDIRECTS.get("abc123", "json")).toEqual({
      d: DEST,
      t: 301,
      x: FUTURE,
      a: 1,
      pathPrefix: "CURSTX",
    });
  });

  // Whichever URL fills the cache, the entry must serve the other one next.
  it("backfills the prefix from the bare path too", async () => {
    await seedD1();

    await hit("/abc123");
    await testEnv.DB.prepare("DELETE FROM links").run();

    expect((await hit("/CURSTX/abc123")).status).toBe(302);
  });

  it.each([
    ["a wrong prefix on a live link", "/XXXXXX/abc123", {}],
    ["a wrong-case prefix on a live link", "/curstx/abc123", {}],
    ["any prefix on an unprefixed link", "/CURSTX/abc123", { pathPrefix: null }],
    ["a tombstoned link under its prefix", "/CURSTX/abc123", { deletedAt: PAST }],
  ] as const)("writes nothing to KV for %s", async (_name, path, state) => {
    await seedD1(state);

    const res = await hit(path);

    expect(res.status).toBe(404);
    expect(await testEnv.REDIRECTS.get("abc123")).toBeNull();
  });

  it("writes nothing to KV for an unknown slug under a valid prefix", async () => {
    await hit("/CURSTX/nosuch1");

    expect(await testEnv.REDIRECTS.get("nosuch1")).toBeNull();
  });
});

describe("click counting across both paths (PRD §7.4, D21)", () => {
  it("counts a prefixed GET once", async () => {
    await seedD1();

    await hit("/CURSTX/abc123", { headers: { "User-Agent": BROWSER_UA } });

    expect(await clicks()).toBe(1);
  });

  it("counts one click per request, whichever path it used", async () => {
    await seedD1();

    await hit("/CURSTX/abc123", { headers: { "User-Agent": BROWSER_UA } });
    await hit("/abc123", { headers: { "User-Agent": BROWSER_UA } });
    await hit("/CURSTX/abc123", { headers: { "User-Agent": BROWSER_UA } });

    expect(await clicks()).toBe(3);
  });

  it.each([
    ["HEAD", "/CURSTX/abc123", { method: "HEAD", headers: { "User-Agent": BROWSER_UA } }],
    ["a wrong prefix", "/XXXXXX/abc123", { headers: { "User-Agent": BROWSER_UA } }],
    ["a wrong-case prefix", "/curstx/abc123", { headers: { "User-Agent": BROWSER_UA } }],
    ["a denylisted UA", "/CURSTX/abc123", { headers: { "User-Agent": "WhatsApp/2.23.20.0" } }],
  ] as const)("does not count %s", async (_name, path, init) => {
    await seedD1();

    await hit(path, init);

    expect(await clicks()).toBe(0);
  });

  it("does not count an expired link under its prefix", async () => {
    await seedD1({ expiresAt: PAST });

    await hit("/CURSTX/abc123", { headers: { "User-Agent": BROWSER_UA } });

    expect(await clicks()).toBe(0);
  });
});

// Through the Worker entry, on the production redirect host: index.ts must
// route a two-segment path to the redirect surface, not the API.
describe("the Worker entry", () => {
  it("serves a prefixed link on r301.dev", async () => {
    await seedKv();

    const res = await exports.default.fetch(
      new Request("https://r301.dev/CURSTX/abc123", { redirect: "manual" }),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(DEST);
  });
});
