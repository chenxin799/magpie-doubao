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
//   - the docs the READMEs and the listing name must all exist: root README,
//     INSTALL.md, gateway/README.md, and the plugin's README / CHANGELOG /
//     CREDITS / LICENSE
//   - every relative link in those docs (plus DELIVERY.md) must point at a file
//     that exists in this repository (six dead `../AUDIT.md` links shipped this
//     way)
//
// Once npm says the version is new, both test suites must pass before the
// decision is allowed out:
//   - magpie-doubao/test/*.test.mjs and gateway/test/*.test.mjs, each run with
//     `node --test` through spawnSync; a failure prints the suite name and the
//     tail of its output and exits non-zero
//   - the tests run only when the version is new. When it is already on npm the
//     gate stays a pure registry lookup, so re-pushing main costs nothing.
//
// Exit codes:
//   0 — decision made; publish=true/false written to $GITHUB_OUTPUT (if set)
//   1 — could not query the registry, or a guard failed. Never treat "unknown"
//       as "not published": that turns a network blip into a duplicate publish,
//       and a broken bump into a published broken version.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgUrl = new URL("../magpie-doubao/package.json", import.meta.url);
const changelogUrl = new URL("../magpie-doubao/CHANGELOG.md", import.meta.url);
const readmeUrl = new URL("../magpie-doubao/README.md", import.meta.url);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const docsToCheck = [
  "README.md",
  "INSTALL.md",
  "gateway/README.md",
  "magpie-doubao/README.md",
  "magpie-doubao/CHANGELOG.md",
  "DELIVERY.md",
];
// Docs the listing and the repo point people at by name. Each must exist; a
// rename or a deleted guide otherwise ships a dead reference (the six
// `../AUDIT.md` links were exactly that). Their own relative links are then
// followed by the doc-link pass below.
const requiredDocs = [
  "README.md",
  "INSTALL.md",
  "gateway/README.md",
  "magpie-doubao/README.md",
  "magpie-doubao/CHANGELOG.md",
  "magpie-doubao/CREDITS.md",
  "magpie-doubao/LICENSE",
];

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

// ------------------------------------------------------ required docs exist
// The docs the READMEs and the listing name must all be present. This is
// separate from the link pass below, which only follows links a doc actually
// contains — a doc that is supposed to exist but was deleted links nothing.
for (const rel of requiredDocs) {
  if (!existsSync(resolve(repoRoot, rel))) {
    problems.push(`required doc is missing: ${rel}`);
  }
}

// ------------------------------------------------------------ doc links
// Every relative link in the shipped docs must resolve to a real file. Six
// `../AUDIT.md` links shipped because nothing checked this.
const LINK = /\]\(([^)]+)\)/g;
const isRelative = (href) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href);
const cleanHref = (href) => href.split("#")[0].split("?")[0];
for (const rel of docsToCheck) {
  const abs = resolve(repoRoot, rel);
  if (!existsSync(abs)) continue; // a doc that isn't there has nothing to link
  const text = readFileSync(abs, "utf8");
  for (const match of text.matchAll(LINK)) {
    const href = match[1].trim();
    if (!isRelative(href)) continue;
    const target = cleanHref(href);
    if (!target) continue; // pure "#anchor" after stripping is already filtered
    const resolved = resolve(dirname(abs), decodeURI(target));
    if (!existsSync(resolved)) {
      problems.push(`${rel}: links to ${href}, which does not exist`);
    }
  }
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

// ---------------------------------------------------------------- tests
// Only when a release is actually going out: an already-published version
// stays a pure registry lookup, so an ordinary re-push of main is cheap.
// Any failure exits before $GITHUB_OUTPUT is touched, so a failed run can
// never leave publish=true behind for the next step to act on.
if (publish) {
  const suites = [
    ["plugin", resolve(repoRoot, "magpie-doubao/test")],
    ["gateway", resolve(repoRoot, "gateway/test")],
  ];
  for (const [label, dir] of suites) {
    if (!existsSync(dir)) fail(`test suite missing: ${label} (${dir})`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".test.mjs")).map((f) => resolve(dir, f));
    if (!files.length) fail(`test suite ${label} has no *.test.mjs files in ${dir}`);
    console.log(`running ${label} suite (${files.length} files)…`);
    const run = spawnSync(process.execPath, ["--test", ...files], { encoding: "utf8", cwd: repoRoot });
    if (run.status !== 0) {
      // Print every failing case, not just the tail: the TAP summary (`1..N`,
      // pass/fail counts) comes last, but the `not ok …` lines that say WHICH
      // test failed are near the top, and `slice(-25)` used to cut them off —
      // which is exactly why a CI failure could not be diagnosed from the log.
      const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
      const failing = output.split("\n").filter((line) => /^not ok\b/.test(line) || /^\s*# Subtest:/.test(line) || /error:|AssertionError|expected:|actual:/.test(line));
      const header = output.split("\n").filter((line) => /^# (tests|pass|fail|cancelled|skipped)\b/.test(line));
      console.error(`test suite ${label} FAILED (exit ${run.status ?? run.signal}):`);
      if (failing.length) console.error(failing.join("\n"));
      if (header.length) console.error(header.join("\n"));
      // Also keep a tail as a catch-all for anything the filters missed.
      console.error("— tail —");
      console.error(output.trim().split("\n").slice(-40).join("\n"));
      fail(`${label} tests failed — refusing to publish ${name}@${version}.`);
    }
    console.log(`${label} suite passed.`);
  }
}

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