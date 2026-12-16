import { useEffect, useState } from "react";
import { IconGitHub, IconStar } from "./Icons";

const DEFAULT_GITHUB_URL = "https://github.com/iamprecieee/wayfare";
const STAR_CACHE_KEY = "wayfare-github-stars-cache";

export const GITHUB_REPO_URL = (
  ((import.meta.env.VITE_GITHUB_REPO_URL as string | undefined) ?? "").trim() || DEFAULT_GITHUB_URL
).replace(/\/+$/, "");

interface OpenSourceCardProps {
  readonly isOnline: boolean;
}

export function OpenSourceCard({ isOnline }: OpenSourceCardProps) {
  const [starCount, setStarCount] = useState<number | null>(() => readCachedStars(GITHUB_REPO_URL));

  useEffect(() => {
    if (!isOnline || starCount !== null) {
      return;
    }
    const repoSlug = extractGithubRepoSlug(GITHUB_REPO_URL);
    if (!repoSlug) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3_000);
    void fetch(`https://api.github.com/repos/${repoSlug}`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = (await response.json()) as { stargazers_count?: unknown };
        if (typeof payload.stargazers_count === "number" && Number.isFinite(payload.stargazers_count)) {
          setStarCount(payload.stargazers_count);
          writeCachedStars(GITHUB_REPO_URL, payload.stargazers_count);
        }
      })
      .catch(() => undefined)
      .finally(() => window.clearTimeout(timer));

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isOnline, starCount]);

  return (
    <section className="oss-card" aria-labelledby="oss-heading" data-testid="open-source-card">
      <div className="oss-eyebrow">
        <span className="oss-eyebrow-dot" aria-hidden="true" />
        <span>Built in the open</span>
      </div>
      <h2 id="oss-heading" className="oss-heading">
        Inspect it. Run it. Improve it.
      </h2>
      <p className="oss-body">
        Our routing engine, offline PWA, and City Packs are MIT-licensed and open to contributions.
        Inspect the code, add your city, and help map real fares.
      </p>
      <div className="oss-actions">
        <a
          className="btn btn-primary oss-star-btn"
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="github-star-link"
        >
          <IconGitHub size={16} />
          <span>Star on GitHub</span>
          {starCount !== null && starCount > 0 ? (
            <span className="oss-star-pill tabular-nums">
              <IconStar size={11} />
              <span>{formatCompactStars(starCount)}</span>
            </span>
          ) : (
            <span className="oss-star-pill">MIT</span>
          )}
        </a>
      </div>
    </section>
  );
}

function extractGithubRepoSlug(repoUrl: string): string | null {
  try {
    const parsed = new URL(repoUrl);
    if (parsed.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) {
      return null;
    }
    return `${parts[0]}/${parts[1]}`;
  } catch {
    return null;
  }
}

function formatCompactStars(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(count);
}

function readCachedStars(repoUrl: string): number | null {
  try {
    const raw = window.sessionStorage.getItem(STAR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { url?: string; count?: number };
    return parsed.url === repoUrl && typeof parsed.count === "number" ? parsed.count : null;
  } catch {
    return null;
  }
}

function writeCachedStars(repoUrl: string, count: number): void {
  try {
    window.sessionStorage.setItem(STAR_CACHE_KEY, JSON.stringify({ url: repoUrl, count }));
  } catch {
    // Ignore storage quota errors
  }
}
