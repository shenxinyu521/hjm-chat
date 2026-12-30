#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const changelogPath = resolve(rootDir, "CHANGELOG.md");
const defaultTargets = [
  resolve(rootDir, "apps/desktop/src/data/changelog.json"),
  resolve(rootDir, "apps/portal/src/data/changelog.json"),
];

export function parseChangelog(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const releases = [];
  let currentRelease = null;
  let currentSection = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const versionMatch = /^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]\s*-\s*(\d{4}-\d{2}-\d{2})$/.exec(line);
    if (versionMatch) {
      currentRelease = {
        version: versionMatch[1],
        date: versionMatch[2],
        sections: [],
      };
      releases.push(currentRelease);
      currentSection = null;
      continue;
    }

    const sectionMatch = /^### (.+)$/.exec(line);
    if (sectionMatch) {
      if (!currentRelease) {
        throw new Error(`Section "${sectionMatch[1]}" appeared before any version heading`);
      }
      currentSection = {
        title: sectionMatch[1].trim(),
        items: [],
      };
      currentRelease.sections.push(currentSection);
      continue;
    }

    const bulletMatch = /^- (.+)$/.exec(line);
    if (bulletMatch && currentSection) {
      currentSection.items.push(bulletMatch[1].trim());
    }
  }

  if (releases.length === 0) {
    throw new Error("CHANGELOG.md must contain at least one release heading like: ## [1.1.0] - 2026-12-30");
  }

  for (const release of releases) {
    if (release.sections.length === 0) {
      throw new Error(`Release ${release.version} must contain at least one ### section`);
    }
    for (const section of release.sections) {
      if (section.items.length === 0) {
        throw new Error(`Release ${release.version} section "${section.title}" has no bullet items`);
      }
    }
  }

  return {
    latest: releases[0].version,
    releases,
  };
}

export function formatReleaseNotes(data, version) {
  const release = data.releases.find((entry) => entry.version === version);
  if (!release) {
    throw new Error(`Version ${version} not found in CHANGELOG.md`);
  }
  return release.sections
    .map((section) => `### ${section.title}\n${section.items.map((item) => `- ${item}`).join("\n")}`)
    .join("\n\n");
}

function main() {
  const args = process.argv.slice(2);
  const checkMode = args.includes("--check");
  const notesIndex = args.indexOf("--notes");
  const outIndex = args.indexOf("--out");

  const markdown = readFileSync(changelogPath, "utf8");
  const parsed = parseChangelog(markdown);
  const serialized = JSON.stringify(parsed, null, 2) + "\n";

  if (notesIndex !== -1) {
    const version = args[notesIndex + 1];
    if (!version) {
      throw new Error("--notes requires a version argument (e.g. 1.1.0)");
    }
    process.stdout.write(formatReleaseNotes(parsed, version) + "\n");
    return;
  }

  if (outIndex !== -1) {
    const outPath = args[outIndex + 1];
    if (!outPath) {
      throw new Error("--out requires a destination file path");
    }
    const resolved = resolve(outPath);
    mkdirSync(dirname(resolved), { recursive: true });
    writeFileSync(resolved, serialized, "utf8");
    return;
  }

  if (checkMode) {
    const drifted = [];
    for (const target of defaultTargets) {
      let existing = "";
      try {
        existing = readFileSync(target, "utf8");
      } catch {
        drifted.push(target);
        continue;
      }
      if (existing !== serialized) drifted.push(target);
    }
    if (drifted.length > 0) {
      console.error("Changelog JSON is out of sync with CHANGELOG.md:");
      for (const file of drifted) console.error("  - " + file);
      console.error("Run: node scripts/build-changelog.mjs");
      process.exit(1);
    }
    return;
  }

  for (const target of defaultTargets) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, serialized, "utf8");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
