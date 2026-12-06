import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Migration 0002 (ADR D30): a nullable `path_prefix` on api_keys and links.
// The whole chain is applied from zero before every test (test/setup.ts).

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

async function column(table: string, name: string): Promise<ColumnInfo | undefined> {
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<ColumnInfo>();

  return results.find((c) => c.name === name);
}

describe("migration 0002 — path_prefix (D30)", () => {
  it.each(["api_keys", "links"])("adds a nullable TEXT path_prefix to %s, defaulting to NULL", async (table) => {
    expect(await column(table, "path_prefix")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
  });

  // D11's 20-char lookup prefix keeps its name and meaning.
  it("leaves api_keys.prefix as the key-lookup prefix", async () => {
    expect(await column("api_keys", "prefix")).toMatchObject({ type: "TEXT", notnull: 1 });
  });
});

// PRD §14's promotion invariant: N−1 code must run correctly on N schema. These
// are the statements v0.2.0 ships, copied verbatim — not today's code, which is
// free to change. If one of them fails here, a rollback onto this schema breaks.
describe("N−1: v0.2.0 statements on the 0002 schema (PRD §14)", () => {
  const MINT_V020 =
    "INSERT INTO api_keys (prefix, key_hash, name, environment, created_at) VALUES ("
    + "'r301_live_aaaaaaaaaa', 'sha256hex', 'ci-smoke', 'live', 1756600000000)";

  const AUTH_V020 = `SELECT id, key_hash, environment, revoked_at, last_used_at
       FROM api_keys WHERE prefix = ?1`;

  const INSERT_LINK_V020 = `INSERT INTO links
         (slug, destination, redirect_type, expires_at, external_id,
          created_by_key_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       RETURNING *`;

  it("mints and authenticates a key with the v0.2.0 SQL", async () => {
    await env.DB.prepare(MINT_V020).run();

    const row = await env.DB.prepare(AUTH_V020).bind("r301_live_aaaaaaaaaa").first();

    expect(row).toMatchObject({ key_hash: "sha256hex", environment: "live", revoked_at: null });
  });

  it("creates a link with the v0.2.0 SQL, and that link has no prefix", async () => {
    await env.DB.prepare(MINT_V020).run();
    const key = await env.DB.prepare(AUTH_V020).bind("r301_live_aaaaaaaaaa").first<{ id: number }>();

    const link = await env.DB.prepare(INSERT_LINK_V020)
      .bind("oldcode", "https://example.com/", 302, null, null, key?.id, 1_756_600_000_000)
      .first<Record<string, unknown>>();

    expect(link).toMatchObject({ slug: "oldcode", is_active: 1, click_count: 0, path_prefix: null });
  });
});
