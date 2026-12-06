// Set or clear an API key's path prefix (ADR D30). Every link the key creates
// afterwards is published as https://<redirect host>/<prefix>/<slug>; links it
// already made are untouched. The key is named by its 20-char lookup prefix —
// this script never sees, and never prints, a full key.
// pnpm --filter @r301/api set-path-prefix --env production --key-prefix r301_live_XXXXXXXXXX --path-prefix CURSTX

import { spawnSync } from "node:child_process";
import {
  buildSetPathPrefixSql,
  countReturnedRows,
  parsePathPrefixArgs,
  pathPrefixOutput,
  wranglerArgs,
} from "./key-admin";

const parsed = parsePathPrefixArgs(process.argv.slice(2));

if (!parsed.ok) {
  console.error(parsed.message);
  process.exit(1);
}

const { target, keyPrefix, pathPrefix } = parsed.value;
const result = spawnSync("wrangler", wranglerArgs(target, buildSetPathPrefixSql(keyPrefix, pathPrefix)), {
  encoding: "utf8",
});

if (result.error !== undefined || result.status !== 0) {
  console.error(`wrangler failed to run the update (exit ${String(result.status)})`);
  console.error(result.stderr ?? result.error?.message ?? "");
  process.exit(1);
}

const updated = countReturnedRows(result.stdout);

if (updated === null) {
  console.error("could not read the result of the update — check the key state manually");
  console.error(result.stdout);
  process.exit(1);
}

if (updated === 0) {
  console.error(`no live key with prefix ${keyPrefix} — not found, or revoked`);
  process.exit(1);
}

console.log(pathPrefixOutput(keyPrefix, pathPrefix));
