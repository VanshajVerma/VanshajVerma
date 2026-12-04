import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const query = `
  query Profile($login: String!, $cursor: String, $includeActivity: Boolean!) {
    user(login: $login) {
      repositories(first: 100, after: $cursor, privacy: PUBLIC,
        ownerAffiliations: OWNER, isFork: false) {
        pageInfo { hasNextPage endCursor }
        nodes {
          stargazerCount
          languages(first: 100) {
            pageInfo { hasNextPage }
            edges { size node { name color } }
          }
        }
      }
      contributionsCollection @include(if: $includeActivity) {
        commitContributionsByRepository(maxRepositories: 100) {
          repository { isPrivate }
          contributions { totalCount }
        }
        issueContributionsByRepository(maxRepositories: 100) {
          repository { isPrivate }
          contributions { totalCount }
        }
        pullRequestContributionsByRepository(maxRepositories: 100) {
          repository { isPrivate }
          contributions { totalCount }
        }
      }
    }
  }
`;

export async function request(url, options = {}, fetcher = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher(url, {
        ...options,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
      }
      return await response.text();
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

export async function loadProfile(login, token, fetcher = fetch) {
  if (!token) throw new Error("GH_TOKEN is required to query GitHub's API.");
  const repositories = [];
  let cursor = null;
  let activity;
  do {
    const body = JSON.parse(await request("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        variables: { login, cursor, includeActivity: cursor === null },
      }),
    }, fetcher));
    if (body.errors?.length) {
      throw new Error(`GitHub GraphQL: ${body.errors.map((error) => error.message).join("; ")}`);
    }
    const user = body.data?.user;
    if (!user) throw new Error(`GitHub user not found: ${login}`);
    if (cursor === null) activity = user.contributionsCollection;
    repositories.push(...user.repositories.nodes);
    const page = user.repositories.pageInfo;
    if (page.hasNextPage && (!page.endCursor || page.endCursor === cursor)) {
      throw new Error("GitHub returned an invalid repository pagination cursor.");
    }
    cursor = page.hasNextPage ? page.endCursor : null;
  } while (cursor);
  return summarize(repositories, activity);
}

export function summarize(repositories, activity) {
  const languages = new Map();
  for (const repository of repositories) {
    if (repository.languages.pageInfo.hasNextPage) {
      throw new Error("Repository language data was truncated.");
    }
    for (const { size, node } of repository.languages.edges) {
      const language = languages.get(node.name) ?? { name: node.name, size: 0 };
      language.size += size;
      languages.set(node.name, language);
    }
  }
  const publicCount = (groups) => {
    if (!Array.isArray(groups) || groups.length >= 100) {
      throw new Error("Missing or potentially truncated contribution data.");
    }
    return groups.filter(({ repository }) => !repository.isPrivate)
      .reduce((sum, { contributions }) => sum + contributions.totalCount, 0);
  };
  return {
    stars: repositories.reduce((sum, repository) => sum + repository.stargazerCount, 0),
    commits: publicCount(activity?.commitContributionsByRepository),
    issues: publicCount(activity?.issueContributionsByRepository),
    pullRequests: publicCount(activity?.pullRequestContributionsByRepository),
    languages: [...languages.values()].sort((a, b) => b.size - a.size || a.name.localeCompare(b.name)),
  };
}

// Use the anonymous calendar so a locally supplied owner token cannot expose private activity.
export function parseCalendar(html, now = new Date()) {
  const attributes = (tag) => Object.fromEntries(
    [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((match) => [match[1], match[2]]),
  );
  const counts = new Map();
  for (const [, tag, text] of html.matchAll(/<tool-tip\b([^>]*)>([^<]*)<\/tool-tip>/g)) {
    const count = text.match(/^(No|[\d,]+) contributions? on /);
    if (count) counts.set(attributes(tag).for, count[1] === "No" ? 0 : Number(count[1].replaceAll(",", "")));
  }
  const today = now.toISOString().slice(0, 10);
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 364);
  const firstDate = start.toISOString().slice(0, 10);
  const days = [];
  for (const [tag] of html.matchAll(/<td\b[^>]*>/g)) {
    const attrs = attributes(tag);
    const date = attrs["data-date"];
    if (!date || date < firstDate || date > today) continue;
    const count = counts.get(attrs.id);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Missing public contribution count for ${date}`);
    }
    days.push({ date, count });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  if (days.length !== 365 || days.some((day, index) => {
    const expected = new Date(start);
    expected.setUTCDate(expected.getUTCDate() + index);
    return day.date !== expected.toISOString().slice(0, 10);
  })) {
    throw new Error("Public contribution calendar is incomplete or its HTML format has changed.");
  }
  return days;
}

export function streaks(days) {
  let longest = 0;
  let run = 0;
  for (const day of days) {
    run = day.count > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let index = days.length - 1;
  // An unfinished day does not end yesterday's streak.
  if (days[index]?.count === 0) index--;
  let current = 0;
  while (index >= 0 && days[index--].count > 0) current++;
  return { current, longest };
}

const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
})[char]);
const text = (x, y, value, extra = "") =>
  `<text x="${x}" y="${y}" ${extra}>${escape(value)}</text>`;

function card(width, height, title, date, content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title description">
<title id="title">${escape(title)}</title>
<desc id="description">GitHub profile snapshot updated ${date} UTC. ${escape(title)}.</desc>
<style>text{font-family:Arial,sans-serif;fill:#c9d1d9;font-size:14px}.title{fill:#38bdf8;font-size:18px;font-weight:600}.muted{fill:#9ca3af;font-size:11px}.value{fill:#f0f6fc;font-weight:600}</style>
<rect width="100%" height="100%" rx="8" fill="#0d1117"/>
${text(24, 32, title, 'class="title"')}
${content}
${text(24, height - 14, `Updated ${date} UTC`, 'class="muted"')}
</svg>
`;
}

export function renderCards(profile, days, now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  const stats = [
    ["Stars earned", profile.stars],
    ["Commits (past year)", profile.commits],
    ["Pull requests (past year)", profile.pullRequests],
    ["Issues opened (past year)", profile.issues],
  ].map(([label, count], index) =>
    text(24, 67 + index * 29, label) + text(370, 67 + index * 29, count, 'text-anchor="end" class="value"'),
  ).join("\n");
  const totalBytes = profile.languages.reduce((sum, language) => sum + language.size, 0);
  const languages = profile.languages.slice(0, 8).map((language, index) => {
    const percent = language.size / totalBytes * 100;
    const x = 24 + index % 2 * 186;
    const y = 64 + Math.floor(index / 2) * 32;
    return text(x, y, language.name.length > 16 ? `${language.name.slice(0, 15)}...` : language.name) +
      text(x, y + 13, `${percent.toFixed(1)}%`, 'class="muted"');
  }).join("\n") || text(24, 76, "No language data in public repositories.");
  const { current, longest } = streaks(days);
  const dayLabel = (count) => `${count} ${count === 1 ? "day" : "days"}`;
  const streak = [
    ["Contributions", days.reduce((sum, day) => sum + day.count, 0)],
    ["Current streak", dayLabel(current)],
    ["Longest streak", dayLabel(longest)],
  ].map(([label, value], index) =>
    text(90 + index * 180, 90, value, 'text-anchor="middle" class="value" style="font-size:26px"') +
    text(90 + index * 180, 120, label, 'text-anchor="middle"'),
  ).join("\n");
  const recent = days.slice(-31);
  const max = Math.max(1, ...recent.map((day) => day.count));
  const points = recent.map((day, index) =>
    `${48 + index * 25},${170 - day.count / max * 105}`,
  ).join(" ");
  const graph = `<path d="M48 60V170H798" fill="none" stroke="#30363d"/>
${text(36, 69, max, 'text-anchor="end" class="muted"')}
${text(36, 174, 0, 'text-anchor="end" class="muted"')}
<polyline points="${points}" fill="none" stroke="#38bdf8" stroke-width="2"/>
${recent.map((day, index) => `<circle cx="${48 + index * 25}" cy="${170 - day.count / max * 105}" r="3" fill="#38bdf8"><title>${day.date}: ${day.count} contributions</title></circle>`).join("\n")}
${text(48, 193, recent[0].date, 'class="muted"')}
${text(798, 193, recent.at(-1).date, 'text-anchor="end" class="muted"')}`;
  return {
    "github-stats.svg": card(400, 210, "Public GitHub statistics", date, stats),
    "top-languages.svg": card(400, 210, "Most used languages", date, languages),
    "contribution-streak.svg": card(540, 180, "Contribution streaks - past year", date, streak),
    "activity-graph.svg": card(840, 230, "Contribution activity - past 31 days", date, graph),
  };
}

export async function updateProfile({
  login = "VanshajVerma",
  token = process.env.GH_TOKEN,
  output = new URL("../assets/stats/", import.meta.url),
  fetcher = fetch,
  now = new Date(),
} = {}) {
  const [profile, calendar] = await Promise.all([
    loadProfile(login, token, fetcher),
    request(`https://github.com/users/${encodeURIComponent(login)}/contributions`, {}, fetcher),
  ]);
  const cards = renderCards(profile, parseCalendar(calendar, now), now);
  // Fetch and validate every input before touching the last successful snapshot.
  await mkdir(output, { recursive: true });
  for (const [name, svg] of Object.entries(cards)) {
    await writeFile(new URL(name, output), svg);
  }
  console.log(`Updated ${Object.keys(cards).length} profile cards for ${login}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await updateProfile();
}
