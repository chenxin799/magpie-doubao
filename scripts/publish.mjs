#!/usr/bin/env node
// Publish gate for a push to the repo (no git tags involved).
//
// Publishes the npm package only when package.json's version is not already on
// npm, so ordinary pushes to main are a no-op while a version bump goes out
// automatically. Idempotent by construction: the decision is made from the
// registry, never from local state.
//
// Before spending a network call it also guards what a version bump silently
// gets wrong — the fields every user of the registry listing sees, and the
// files the package's own README links to:
//   - description / magpie.name / magpie.summary must be present, and English
//     metadata must not carry CJK characters (a half-translated field is
//     exactly what shipped in 0.2.0)
//   - the changelog's newest heading must name this version
//   - every relative link in the README must be inside `files`, or the tarball
//     ships a link to a file it does not contain
//
// Exit codes:
//   0 — decision made; publish=true/false written to $GITHUB_OUTPUT (if set)
//   1 — could not query the registry, or a guard failed. Never treat "unknown"
//       as "not published": that turns a network blip into a duplicate publish,
//       and a broken bump into a published broken version.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const pkgUrl = new URL("../magpie-doubao/package.json", import.meta.url);
const changelogUrl = new URL("../magpie-doubao/CHANGELOG.md", import.meta.url);
const readmeUrl = new URL("../magpie-doubao/README.md", import.meta.url);

const pkg = JSON.parse(readFileSync(pkgUrl, "utf8"));
const { name, version } = pkg;
if (!name || !version) fail(`package.json is missing name or version: ${pkgUrl.pathname}`);

const problems = [];
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
const need = (field, ok, why) => {
  if (!ok) problems.push(`${field}: ${why}`);
};

// ---------------------------------------------------------------- metadata
const magpie = pkg.magpie ?? {};
need("description", nonEmpty(pkg.description), "is missing");
need("description", !CJK.test(pkg.description ?? ""), "contains CJK — this project writes its metadata in English");
need("magpie.name", nonEmpty(magpie.name), "is missing");
need("magpie.name", !CJK.test(magpie.name ?? ""), "contains CJK");
for (const lang of ["en", "zh"]) need(`magpie.summary.${lang}`, nonEmpty(magpie.summary?.[lang]), "is missing");
need("magpie.summary.en", !CJK.test(magpie.summary?.en ?? ""), "contains CJK");
need("magpie.icon", nonEmpty(magpie.icon), "is missing");
need("magpie.icon", /^data:image\/(?:png|svg\+xml);base64,/.test(magpie.icon ?? ""), "is not an inline data:image icon");
need("repository.url", nonEmpty(pkg.repository?.url), "is missing");

// ------------------------------------------------------------------- files
const files = Array.isArray(pkg.files) ? pkg.files.map((f) => f.replace(/^\.\//, "")) : [];
const shipped = (href) => files.some((entry) => href === entry || href.startsWith(`${entry.replace(/\/$/, "")}/`));
if (existsSync(readmeUrl)) {
  const links = [...readFileSync(readmeUrl, "utf8").matchAll(/\]\(([^)]+)\)/g)]
    .map((m) => m[1])
    .filter((href) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href))
    .map((href) => href.replace(/^\.\//, "").split("#")[0].split("?")[0])
    .filter(Boolean);
  for (const href of [...new Set(links)]) {
    if (!shipped(href)) problems.push(`files: README links to ${href}, which the tarball would not contain`);
  }
} else {
  problems.push("README.md: is missing");
}

// --------------------------------------------------------------- changelog
if (existsSync(changelogUrl)) {
  const heading = readFileSync(changelogUrl, "utf8").match(/^##\s+(\S+)/m)?.[1] ?? null;
  need("CHANGELOG.md", heading === version, `newest heading is ${JSON.stringify(heading)}, package.json says ${JSON.stringify(version)}`);
} else {
  problems.push("CHANGELOG.md: is missing");
}

if (problems.length) {
  console.error(`${name}@${version} cannot be published — ${problems.length} guard(s) failed:`);
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  process.exit(1);
}
console.log(`${name}@${version}: metadata, files and changelog guards passed.`);

// ---------------------------------------------------------------- registry
const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

let res;
try {
  res = await fetch(url, {
    headers: { "user-agent": "magpie-doubao-ci" },
    signal: AbortSignal.timeout(30_000),
  });
} catch (error) {
  fail(`Could not query npm for ${name}@${version}: ${error?.message ?? error}`);
}

// Only 200 (this exact version exists) and 404 (this version does not) are
// answers. Anything else — 5xx, 429, a captive proxy — is "unknown", and we
// refuse to guess.
if (res.status !== 200 && res.status !== 404) {
  const body = await res.text().catch(() => "");
  fail(
    `Unexpected status ${res.status} from ${url}` +
      (body ? `: ${body.slice(0, 200)}` : "") +
      " — refusing to decide from an unclear answer.",
  );
}

const exists = res.status === 200;
const publish = !exists;
console.log(`${name}@${version} is ${exists ? "already on npm — nothing to publish" : "new — will publish"}.`);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `publish=${publish}\n`);
  console.log(`wrote publish=${publish} to $GITHUB_OUTPUT`);
} else {
  console.log(`GITHUB_OUTPUT not set (local run) — decision: publish=${publish}`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}