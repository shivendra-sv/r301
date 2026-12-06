import { env as testEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  buildInsertSql,
  buildRevokeSql,
  buildSetPathPrefixSql,
  countReturnedRows,
  parsePathPrefixArgs,
  PATH_PREFIX_USAGE,
  pathPrefixOutput,
} from "../../scripts/key-admin";
import { createApiApp } from "../../src/routes/api";
import { generateKey } from "../../src/services/keys";
import { authHeaders, testBindings } from "../helpers/auth";

// ADR D30: a key's path prefix is set by local script, like every other key
// change in v1 (D14 — no key-management endpoints).

const KEY_PREFIX = "r301_live_AbCdEf1234";

describe("set-path-prefix argument parsing", () => {
  it("accepts the invocation the ADR documents", () => {
    expect(
      parsePathPrefixArgs(["--env", "production", "--key-prefix", KEY_PREFIX, "--path-prefix", "CURSTX"]),
    ).toEqual({ ok: true, value: { target: "production", keyPrefix: KEY_PREFIX, pathPrefix: "CURSTX" } });
  });

  it("accepts --clear, as a flag with no value, in any position", () => {
    for (const argv of [
      ["--env", "staging", "--key-prefix", KEY_PREFIX, "--clear"],
      ["--clear", "--env", "staging", "--key-prefix", KEY_PREFIX],
    ]) {
      expect(parsePathPrefixArgs(argv)).toEqual({
        ok: true,
        value: { target: "staging", keyPrefix: KEY_PREFIX, pathPrefix: null },
      });
    }
  });

  it.each([
    ["no arguments at all", []],
    ["a missing --env", ["--key-prefix", KEY_PREFIX, "--path-prefix", "CURSTX"]],
    ["an unknown environment", ["--env", "dev", "--key-prefix", KEY_PREFIX, "--path-prefix", "CURSTX"]],
    ["a missing --key-prefix", ["--env", "local", "--path-prefix", "CURSTX"]],
    ["a malformed key prefix", ["--env", "local", "--key-prefix", "r301_live_short", "--path-prefix", "CURSTX"]],
    ["a whole key instead of its prefix", ["--env", "local", "--key-prefix", `${KEY_PREFIX}${"x".repeat(32)}`, "--path-prefix", "CURSTX"]],
    ["neither --path-prefix nor --clear", ["--env", "local", "--key-prefix", KEY_PREFIX]],
    ["both --path-prefix and --clear", ["--env", "local", "--key-prefix", KEY_PREFIX, "--path-prefix", "CURSTX", "--clear"]],
    ["--clear twice", ["--env", "local", "--key-prefix", KEY_PREFIX, "--clear", "--clear"]],
    ["an unknown flag", ["--env", "local", "--key-prefix", KEY_PREFIX, "--clear", "--force"]],
    ["the old --prefix spelling", ["--env", "local", "--prefix", KEY_PREFIX, "--clear"]],
  ])("rejects %s with the usage text", (_case, argv) => {
    const parsed = parsePathPrefixArgs(argv);

    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.message).toContain(PATH_PREFIX_USAGE);
  });

  it.each([
    ["too short", "CU"],
    ["a reserved word", "admin"],
    ["a non-alphanumeric", "CUR-STX"],
    ["the API's route segment", "v1"],
  ])("rejects a path prefix that is %s, saying why", (_case, value) => {
    const parsed = parsePathPrefixArgs(["--env", "local", "--key-prefix", KEY_PREFIX, "--path-prefix", value]);

    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.message).toMatch(/path prefix|reserved|route/);
  });

  // The brief requires the usage text to say this, because it is the one thing
  // an operator could reasonably assume the other way round.
  it("says in its usage that existing links are not rewritten", () => {
    expect(PATH_PREFIX_USAGE).toMatch(/existing links/i);
    expect(PATH_PREFIX_USAGE).toMatch(/not rewrit/i);
  });
});

describe("set-path-prefix SQL", () => {
  it("sets the prefix on a live key, by its lookup prefix, and returns the row", () => {
    expect(buildSetPathPrefixSql(KEY_PREFIX, "CURSTX")).toBe(
      "UPDATE api_keys SET path_prefix = 'CURSTX' "
      + `WHERE prefix = '${KEY_PREFIX}' AND revoked_at IS NULL RETURNING prefix, path_prefix`,
    );
  });

  it("clears it with NULL, not an empty string", () => {
    expect(buildSetPathPrefixSql(KEY_PREFIX, null)).toContain("SET path_prefix = NULL ");
  });

  // Values are inlined (wrangler takes no bind parameters), so the builder
  // refuses anything the parser would have — not just trusting its caller.
  it.each(["CUR'STX", "CU", "admin"])("refuses to build SQL for the invalid prefix %s", (value) => {
    expect(() => buildSetPathPrefixSql(KEY_PREFIX, value)).toThrow();
  });

  it("refuses to build SQL for a malformed key prefix", () => {
    expect(() => buildSetPathPrefixSql("r301_live_x' OR '1'='1", "CURSTX")).toThrow();
  });

  it("only touches links through new creates — it never names the links table", () => {
    expect(buildSetPathPrefixSql(KEY_PREFIX, "CURSTX")).not.toMatch(/links/);
  });
});

describe("set-path-prefix output", () => {
  it("names the key by its 20-char prefix and the new path prefix", () => {
    const out = pathPrefixOutput(KEY_PREFIX, "CURSTX");

    expect(out).toContain(KEY_PREFIX);
    expect(out).toContain("CURSTX");
    expect(out).toMatch(/existing links/i);
  });

  it("says when the prefix was cleared", () => {
    expect(pathPrefixOutput(KEY_PREFIX, null)).toMatch(/cleared/i);
  });

  it("never prints more of a key than its 20-char prefix", () => {
    for (const out of [pathPrefixOutput(KEY_PREFIX, "CURSTX"), pathPrefixOutput(KEY_PREFIX, null)]) {
      expect(out).not.toMatch(/r301_(live|test)_[0-9A-Za-z]{11}/);
    }
  });
});

// The SQL string is the contract between the script and the Worker, so run it
// against the real schema and create through the real API.
describe("set-path-prefix end to end against local D1", () => {
  async function mint(): Promise<{ key: string; prefix: string }> {
    const generated = await generateKey("live");
    await testEnv.DB.prepare(
      buildInsertSql({ prefix: generated.prefix, hash: generated.hash, name: "dlt", createdAt: 0 }),
    ).run();

    return { key: generated.key, prefix: generated.prefix };
  }

  /** wrangler --json shape: one result set per statement. */
  async function execute(sql: string): Promise<string> {
    const { results } = await testEnv.DB.prepare(sql).all();

    return JSON.stringify([{ results, success: true }]);
  }

  async function createShortUrl(key: string): Promise<string> {
    const res = await createApiApp().request(
      "https://api.r301.dev/v1/links",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders(key) },
        body: JSON.stringify({ destination: "https://www.curastax.com/" }),
      },
      testBindings(),
    );

    return ((await res.json()) as { short_url: string }).short_url;
  }

  it("makes the key's next link prefixed", async () => {
    const { key, prefix } = await mint();

    expect(countReturnedRows(await execute(buildSetPathPrefixSql(prefix, "CURSTX")))).toBe(1);
    expect(await createShortUrl(key)).toMatch(/^http:\/\/127\.0\.0\.1:8787\/CURSTX\/[0-9A-Za-z]{7}$/);
  });

  it("makes the key's next link bare again once cleared", async () => {
    const { key, prefix } = await mint();
    await execute(buildSetPathPrefixSql(prefix, "CURSTX"));

    await execute(buildSetPathPrefixSql(prefix, null));

    expect(await createShortUrl(key)).toMatch(/^http:\/\/127\.0\.0\.1:8787\/[0-9A-Za-z]{7}$/);
  });

  it("reports zero rows for a revoked key, and leaves it unchanged", async () => {
    const { prefix } = await mint();
    await testEnv.DB.prepare(buildRevokeSql(prefix, 1)).run();

    expect(countReturnedRows(await execute(buildSetPathPrefixSql(prefix, "CURSTX")))).toBe(0);
  });

  it("reports zero rows for a prefix that does not exist", async () => {
    expect(countReturnedRows(await execute(buildSetPathPrefixSql("r301_live_zzzzzzzzzz", "CURSTX")))).toBe(0);
  });
});
