import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { APP_VERSION } from "./version";

export type ChangelogEdition = "functional" | "technical";

export interface ChangelogItem {
  text: string;
  subItems: string[];
}

export interface ChangelogCategory {
  name: string;
  items: ChangelogItem[];
}

export interface ChangelogRelease {
  version: string;
  date: string | null;
  categories: ChangelogCategory[];
  totalChanges: number;
}

export interface ChangelogEditionData {
  edition: ChangelogEdition;
  filename: string;
  available: boolean;
  rawMarkdown: string;
  releases: ChangelogRelease[];
  categories: string[];
  totalReleases: number;
  totalChanges: number;
}

export interface ChangelogPayload {
  activeVersion: string;
  commitHash: string | null;
  defaultEdition: ChangelogEdition;
  editions: Record<ChangelogEdition, ChangelogEditionData>;
  rawMarkdown: string;
  releases: ChangelogRelease[];
  categories: string[];
  totalReleases: number;
  totalChanges: number;
}

let cachedCommitHash: string | null | undefined;

function getGitShortCommitHash(): string | null {
  if (cachedCommitHash !== undefined) {
    return cachedCommitHash;
  }

  const envCommit = process.env.RPI_STAT_COMMIT_HASH?.trim();
  if (envCommit && /^[0-9a-fA-F]{7,40}$/.test(envCommit)) {
    cachedCommitHash = envCommit.slice(0, 8);
    return cachedCommitHash;
  }

  try {
    const releaseCommitPath = path.join(process.cwd(), ".release-commit");
    const fileCommit = fs.readFileSync(releaseCommitPath, "utf8").trim();
    if (fileCommit && /^[0-9a-fA-F]{7,40}$/.test(fileCommit)) {
      cachedCommitHash = fileCommit.slice(0, 8);
      return cachedCommitHash;
    }
  } catch {
    // No .release-commit marker; fall back to git
  }

  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    cachedCommitHash = out || null;
  } catch {
    cachedCommitHash = null;
  }
  return cachedCommitHash;
}

export function parseChangelogMarkdown(markdown: string): {
  releases: ChangelogRelease[];
  categories: string[];
  totalReleases: number;
  totalChanges: number;
} {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const releases: ChangelogRelease[] = [];
  const categorySet = new Set<string>();

  let currentRelease: ChangelogRelease | null = null;
  let currentCategory: ChangelogCategory | null = null;

  const ensureCategory = (name: string): ChangelogCategory => {
    if (!currentRelease) {
      throw new Error("Category encountered before release header");
    }
    const existing = currentRelease.categories.find(
      (cat) => cat.name.toLowerCase() === name.toLowerCase()
    );
    if (existing) return existing;
    const created: ChangelogCategory = { name, items: [] };
    currentRelease.categories.push(created);
    categorySet.add(name);
    return created;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Release heading: ## [1.10.0] - 2026-12-01  or  ## v1.10.0 — 2026-12-01
    const releaseMatch = trimmed.match(
      /^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—]\s*(\d{4}-\d{2}-\d{2}))?/
    );
    if (releaseMatch) {
      currentRelease = {
        version: releaseMatch[1],
        date: releaseMatch[2] ?? null,
        categories: [],
        totalChanges: 0,
      };
      releases.push(currentRelease);
      currentCategory = null;
      continue;
    }

    if (!currentRelease) continue;

    // Category heading: ### Added / ### Fixed / ### Security / etc.
    const categoryMatch = trimmed.match(/^###\s+(.+)$/);
    if (categoryMatch) {
      const categoryName = categoryMatch[1].trim();
      currentCategory = ensureCategory(categoryName);
      continue;
    }

    // Nested bullet item (indented by 2+ spaces or a tab)
    const subBulletMatch = rawLine.match(/^(?:\s{2,}|\t+)[-*+]\s+(.+)$/);
    if (subBulletMatch && currentCategory && currentCategory.items.length > 0) {
      const parent = currentCategory.items[currentCategory.items.length - 1];
      parent.subItems.push(subBulletMatch[1].trim());
      continue;
    }

    // Top-level bullet item
    const bulletMatch = rawLine.match(/^[-*+]\s+(.+)$/);
    if (bulletMatch) {
      if (!currentCategory) {
        currentCategory = ensureCategory("Changes");
      }
      currentCategory.items.push({
        text: bulletMatch[1].trim(),
        subItems: [],
      });
      currentRelease.totalChanges += 1;
    }
  }

  const totalChanges = releases.reduce((acc, rel) => acc + rel.totalChanges, 0);

  return {
    releases,
    categories: Array.from(categorySet),
    totalReleases: releases.length,
    totalChanges,
  };
}

function loadChangelogEdition(
  edition: ChangelogEdition,
  filename: string,
  fallbackTitle: string
): ChangelogEditionData {
  const cwd = /*turbopackIgnore: true*/ process.cwd();
  const filePath = path.join(cwd, filename);
  let rawMarkdown = "";
  let available = false;

  try {
    rawMarkdown = fs.readFileSync(filePath, "utf8");
    available = rawMarkdown.trim().length > 0;
  } catch {
    available = false;
  }

  if (!available) {
    rawMarkdown = `# ${fallbackTitle}\n\n## [${APP_VERSION}]\n\n### Changes\n- Release notes file (${filename}) not found.\n`;
  }

  const parsed = parseChangelogMarkdown(rawMarkdown);
  return {
    edition,
    filename,
    available,
    rawMarkdown,
    ...parsed,
  };
}

export function getChangelogData(): ChangelogPayload {
  const technical = loadChangelogEdition(
    "technical",
    "CHANGELOG.md",
    "Technical Changelog"
  );
  const functional = loadChangelogEdition(
    "functional",
    "CHANGELOG.functional.md",
    "Functional Changelog"
  );
  const defaultEdition: ChangelogEdition = functional.available
    ? "functional"
    : "technical";

  return {
    activeVersion: APP_VERSION,
    commitHash: getGitShortCommitHash(),
    defaultEdition,
    editions: {
      functional,
      technical,
    },
    rawMarkdown: technical.rawMarkdown,
    releases: technical.releases,
    categories: technical.categories,
    totalReleases: technical.totalReleases,
    totalChanges: technical.totalChanges,
  };
}
