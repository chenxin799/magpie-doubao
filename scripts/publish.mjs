#!/usr/bin/env node
// Publish gate for a push to the repo (no git tags involved).
//
// Publishes the npm package only when package.json's version is not already on
// npm, so ordinary pushes to main are a no-op while a version bump goes out
// automatically. Idempotent by construction: the decision is made from the
// registry, never from local state.
//
// Exit codes:
//   0 — decision made; publish=true/false written to $GITHUB_OUTPUT (if set)
//   1 — could not query the registry. Never treat "unknown" as "not published":
//       that would make a transient network error turn into a duplicate publish.
import { readFileSync, appendFileSync } from "node:fs";

const pkgUrl = new URL("../magpie-doubao/package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgUrl, "utf8"));
const { name, version } = pkg;
if (!name || !version) {
  console.error(`package.json is missing name or version: ${pkgUrl.pathname}`);
  process.exit(1);
}

const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

let res;
try {
  res = await fetch(url, {
    headers: { "user-agent": "magpie-doubao-ci" },
    signal: AbortSignal.timeout(30_000),
  });
} catch (error) {
  console.error(`Could not query npm for ${name}@${version}: ${error?.message ?? error}`);
  process.exit(1);
}

// Only 200 (this exact version exists) and 404 (this version does not) are
// answers. Anything else — 5xx, 429, a captive proxy — is "unknown", and we
// refuse to guess.
if (res.status !== 200 && res.status !== 404) {
  const body = await res.text().catch(() => "");
  console.error(
    `Unexpected status ${res.status} from ${url}` +
      (body ? `: ${body.slice(0, 200)}` : "") +
      " — refusing to decide from an unclear answer.",
  );
  process.exit(1);
}

const exists = res.status === 200;
const publish = !exists;
console.log(
  `${name}@${version} is ${exists ? "already on npm — nothing to publish" : "new — will publish"}.`,
);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
  console.log(`wrote publish=${publish} to $GITHUB_OUTPUT`);
} else {
  console.log(`GITHUB_OUTPUT not set (local run) — decision: publish=${publish}`);
}