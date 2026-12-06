import { env as testEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { RedirectEntry } from "../../src/kv/redirects-cache";
import { createApiApp } from "../../src/routes/api";
import { authHeaders, seedApiKey, testBindings, type SeededApiKey } from "../helpers/auth";

// ADR D30: a key's path prefix is copied onto every link it creates, and the
// Link resource renders it — on every endpoint that returns a link.

const LOCAL = "http://127.0.0.1:8787";

interface LinkBody {
  slug: string;
  short_url: string;
  path_prefix: string | null;
  is_active: boolean;
  destination: string;
}

interface ErrorBody {
  error: { code: string; field?: string };
}

let prefixed: SeededApiKey;
let bare: SeededApiKey;

async function setKeyPathPrefix(key: SeededApiKey, pathPrefix: string | null): Promise<void> {
  await testEnv.DB.prepare("UPDATE api_keys SET path_prefix = ?1 WHERE id = ?2")
    .bind(pathPrefix, key.id)
    .run();
}

beforeEach(async () => {
  prefixed = await seedApiKey();
  bare = await seedApiKey();
  await setKeyPathPrefix(prefixed, "CURSTX");
});

function call(key: SeededApiKey, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    createApiApp().request(
      `https://api.r301.dev${path}`,
      {
        method,
        headers: { "Content-Type": "application/json", ...authHeaders(key.key) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testBindings(),
    ),
  );
}

async function create(key: SeededApiKey, body: Record<string, unknown> = {}): Promise<LinkBody> {
  const res = await call(key, "POST", "/v1/links", { destination: "https://www.curastax.com/", ...body });

  expect(res.status).toBe(201);
  return (await res.json()) as LinkBody;
}

async function storedPrefix(slug: string): Promise<string | null | undefined> {
  const row = await testEnv.DB.prepare("SELECT path_prefix FROM links WHERE slug = ?1")
    .bind(slug)
    .first<{ path_prefix: string | null }>();

  return row?.path_prefix;
}

function kvEntry(slug: string): Promise<RedirectEntry | null> {
  return testEnv.REDIRECTS.get<RedirectEntry>(slug, "json");
}

describe("POST /v1/links with a prefixed key (D30)", () => {
  it("returns the prefixed short_url and path_prefix", async () => {
    const link = await create(prefixed);

    expect(link.path_prefix).toBe("CURSTX");
    expect(link.short_url).toBe(`${LOCAL}/CURSTX/${link.slug}`);
  });

  it("stores the key's prefix on the link row", async () => {
    const link = await create(prefixed);

    expect(await storedPrefix(link.slug)).toBe("CURSTX");
  });

  it("writes the prefix into the KV entry", async () => {
    const link = await create(prefixed, { slug: "dltsample" });

    expect(await kvEntry(link.slug)).toEqual({
      d: "https://www.curastax.com/",
      t: 302,
      x: null,
      a: 1,
      pathPrefix: "CURSTX",
    });
  });

  it("works with a custom slug too", async () => {
    const link = await create(prefixed, { slug: "appt-9182" });

    expect(link.short_url).toBe(`${LOCAL}/CURSTX/appt-9182`);
  });
});

describe("POST /v1/links with an unprefixed key", () => {
  it("returns the bare short_url and a null path_prefix", async () => {
    const link = await create(bare);

    expect(link.path_prefix).toBeNull();
    expect(link.short_url).toBe(`${LOCAL}/${link.slug}`);
    expect(await storedPrefix(link.slug)).toBeNull();
  });

  it("writes the v0.2.0 four-key KV entry, with no pathPrefix", async () => {
    const link = await create(bare);

    expect(Object.keys((await kvEntry(link.slug)) ?? {}).sort()).toEqual(["a", "d", "t", "x"]);
  });
});

describe("path_prefix is not a request field", () => {
  it("rejects it on create, naming the field", async () => {
    const res = await call(bare, "POST", "/v1/links", {
      destination: "https://www.curastax.com/",
      path_prefix: "CURSTX",
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error).toMatchObject({
      code: "invalid_request",
      field: "path_prefix",
    });
  });

  it("rejects it on PATCH, and leaves the stored prefix alone", async () => {
    const link = await create(prefixed);

    const res = await call(prefixed, "PATCH", `/v1/links/${link.slug}`, { path_prefix: "OTHER1" });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error).toMatchObject({ field: "path_prefix" });
    expect(await storedPrefix(link.slug)).toBe("CURSTX");
  });

  it("rejects it on a batch item, as that item's error", async () => {
    const res = await call(prefixed, "POST", "/v1/links/batch", {
      links: [{ destination: "https://www.curastax.com/", path_prefix: "OTHER1" }],
    });
    const body = (await res.json()) as { items: Array<{ status: string; error?: { field?: string } }> };

    expect(res.status).toBe(200);
    expect(body.items[0]).toMatchObject({ status: "error", error: { field: "path_prefix" } });
  });
});

describe("POST /v1/links/batch with a prefixed key (D30)", () => {
  it("prefixes every created item and its KV entry", async () => {
    const res = await call(prefixed, "POST", "/v1/links/batch", {
      links: [
        { destination: "https://www.curastax.com/a" },
        { destination: "https://www.curastax.com/b", slug: "batch-b" },
      ],
    });
    const body = (await res.json()) as { items: Array<{ link: LinkBody }> };

    expect(res.status).toBe(200);
    for (const { link } of body.items) {
      expect(link.path_prefix).toBe("CURSTX");
      expect(link.short_url).toBe(`${LOCAL}/CURSTX/${link.slug}`);
      expect((await kvEntry(link.slug))?.pathPrefix).toBe("CURSTX");
      expect(await storedPrefix(link.slug)).toBe("CURSTX");
    }
  });
});

describe("every read renders the stored prefix", () => {
  it("GET /v1/links/{slug}", async () => {
    const link = await create(prefixed);

    const body = (await (await call(bare, "GET", `/v1/links/${link.slug}`)).json()) as LinkBody;

    expect(body.short_url).toBe(`${LOCAL}/CURSTX/${link.slug}`);
    expect(body.path_prefix).toBe("CURSTX");
  });

  it("GET /v1/links, prefixed and bare links side by side", async () => {
    const one = await create(prefixed);
    const two = await create(bare);

    const body = (await (await call(bare, "GET", "/v1/links")).json()) as { links: LinkBody[] };
    const bySlug = new Map(body.links.map((l) => [l.slug, l]));

    expect(bySlug.get(one.slug)?.short_url).toBe(`${LOCAL}/CURSTX/${one.slug}`);
    expect(bySlug.get(two.slug)?.short_url).toBe(`${LOCAL}/${two.slug}`);
    expect(bySlug.get(two.slug)?.path_prefix).toBeNull();
  });
});

describe("PATCH keeps the prefix", () => {
  it("renders it in the response, whichever key patches", async () => {
    const link = await create(prefixed);

    const res = await call(bare, "PATCH", `/v1/links/${link.slug}`, {
      destination: "https://www.curastax.com/new",
    });
    const body = (await res.json()) as LinkBody;

    expect(res.status).toBe(200);
    expect(body.short_url).toBe(`${LOCAL}/CURSTX/${link.slug}`);
    expect(body.path_prefix).toBe("CURSTX");
  });

  it("rewrites the KV entry with the prefix still on it", async () => {
    const link = await create(prefixed);

    await call(prefixed, "PATCH", `/v1/links/${link.slug}`, { is_active: false });

    expect(await kvEntry(link.slug)).toMatchObject({ a: 0, pathPrefix: "CURSTX" });
  });
});

// The prefix is copied at creation and frozen there: changing the key is not a
// migration of the links it already made.
describe("changing a key's prefix", () => {
  it("does not rewrite links that already exist", async () => {
    const before = await create(prefixed);

    await setKeyPathPrefix(prefixed, "OTHER1");
    const body = (await (await call(prefixed, "GET", `/v1/links/${before.slug}`)).json()) as LinkBody;

    expect(body.short_url).toBe(`${LOCAL}/CURSTX/${before.slug}`);
    expect((await kvEntry(before.slug))?.pathPrefix).toBe("CURSTX");
  });

  it("applies the new prefix to links created afterwards", async () => {
    await setKeyPathPrefix(prefixed, "OTHER1");

    expect((await create(prefixed)).short_url).toMatch(new RegExp(`^${LOCAL}/OTHER1/`));
  });

  it("creates bare links once the prefix is cleared", async () => {
    await setKeyPathPrefix(prefixed, null);

    expect((await create(prefixed)).path_prefix).toBeNull();
  });
});
