import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  loadProfile, parseCalendar, renderCards, request, streaks, summarize, updateProfile,
} from "./update-profile-stats.mjs";

const now = new Date("2026-12-04T10:00:00Z");
const contribution = (count, isPrivate = false) => ({
  repository: { isPrivate }, contributions: { totalCount: count },
});
const activity = {
  commitContributionsByRepository: [contribution(20), contribution(99, true)],
  issueContributionsByRepository: [],
  pullRequestContributionsByRepository: [contribution(3)],
};
const repository = (name, size, stars = 1) => ({
  stargazerCount: stars,
  languages: {
    pageInfo: { hasNextPage: false },
    edges: [{ size, node: { name, color: null } }],
  },
});
const json = (body) => new Response(JSON.stringify(body));
const calendarDays = Array.from({ length: 365 }, (_, index) => {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - 364 + index);
  return { date: date.toISOString().slice(0, 10), count: index % 4 };
});
const calendarHtml = (days = calendarDays) => days.map(({ date, count }, index) =>
  `<td data-date="${date}" id="day-${index}"></td>` +
  `<tool-tip for="day-${index}">${count === 0 ? "No" : count.toLocaleString("en-US")} contributions on December 4th.</tool-tip>`,
).reverse().join("\n");
const profile = summarize([repository("JavaScript", 100), repository("Go", 50)], activity);

test("paginates public repositories and only requests contributions on the first page", async () => {
  let calls = 0;
  const result = await loadProfile("example", "test-token", async (url, options) => {
    assert.equal(url, "https://api.github.com/graphql");
    const { query, variables } = JSON.parse(options.body);
    assert.match(query, /privacy: PUBLIC/);
    assert.match(query, /isFork: false/);
    assert.equal(variables.cursor, calls === 0 ? null : "page-2");
    assert.equal(variables.includeActivity, calls === 0);
    calls++;
    return json({
      data: { user: {
        repositories: {
          nodes: [repository("Go", calls * 100, calls)],
          pageInfo: { hasNextPage: calls === 1, endCursor: "page-2" },
        },
        ...(calls === 1 ? { contributionsCollection: activity } : {}),
      } },
    });
  });
  assert.equal(calls, 2);
  assert.equal(result.stars, 3);
  assert.deepEqual(result.languages, [{ name: "Go", size: 300 }]);
  assert.equal(result.commits, 20);
  assert.equal(result.pullRequests, 3);
  assert.equal(result.issues, 0);
});

test("rejects API error payloads even when partial data and HTTP 200 are returned", async () => {
  await assert.rejects(loadProfile("example", "test-token", async () =>
    json({ errors: [{ message: "API rate limit exceeded" }], data: { user: {} } }),
  ), /API rate limit exceeded/);
  await assert.rejects(loadProfile("example", ""), /GH_TOKEN is required/);
});

test("rejects truncated data instead of publishing undercounted metrics", async () => {
  const truncated = repository("Go", 1);
  truncated.languages.pageInfo.hasNextPage = true;
  assert.throws(() => summarize([truncated], activity), /truncated/);
  assert.throws(() => summarize([], {
    ...activity, commitContributionsByRepository: Array(100).fill(contribution(1)),
  }), /truncated/);
  await assert.rejects(loadProfile("example", "test-token", async () => json({
    data: { user: {
      contributionsCollection: activity,
      repositories: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } },
    } },
  })), /pagination cursor/);
});

test("retries transient upstream failures and surfaces exhausted HTTP failures", async () => {
  let calls = 0;
  assert.equal(await request("https://example.com", {}, async () => {
    calls++;
    return calls === 1 ? new Response("", { status: 503 }) : new Response("success");
  }), "success");
  assert.equal(calls, 2);
  await assert.rejects(request("https://example.com", {}, async () =>
    new Response("", { status: 429 }),
  ), /HTTP 429/);
});

test("parses a complete anonymous calendar in date order, including formatted counts", () => {
  const days = calendarDays.map((day) => ({ ...day }));
  days[10].count = 1234;
  assert.deepEqual(parseCalendar(calendarHtml(days), now), days);
  assert.throws(() => parseCalendar(calendarHtml(days.slice(1)), now), /incomplete/);
  assert.throws(() => parseCalendar(calendarHtml([...days.slice(1), days[1]]), now), /incomplete/);
  assert.throws(() => parseCalendar(calendarHtml().replace("No contributions", "Unknown activity"), now), /Missing public/);
  assert.throws(() => parseCalendar("<html>rate limited</html>", now), /incomplete/);
});

test("streaks allow an unfinished day, but not a gap yesterday", () => {
  const days = (counts) => counts.map((count) => ({ count }));
  assert.deepEqual(streaks(days([1, 1, 1, 0, 1, 0])), { current: 1, longest: 3 });
  assert.deepEqual(streaks(days([1, 1, 0, 0])), { current: 0, longest: 2 });
  assert.deepEqual(streaks(days([0, 1, 1])), { current: 2, longest: 2 });
  assert.deepEqual(streaks(days([0, 0])), { current: 0, longest: 0 });
});

test("renders four self-contained cards, escapes labels, and uses all language bytes", () => {
  const result = renderCards({
    ...profile,
    languages: Array.from({ length: 10 }, (_, index) => ({
      name: index === 0 ? "A&B<test>" : `Language ${index}`, size: 10,
    })),
  }, calendarDays, now);
  assert.deepEqual(Object.keys(result).sort(), [
    "activity-graph.svg", "contribution-streak.svg", "github-stats.svg", "top-languages.svg",
  ]);
  for (const svg of Object.values(result)) {
    assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.match(svg, /Updated 2026-12-04 UTC/);
    assert.doesNotMatch(svg, /NaN|Infinity|<script|<image|<foreignObject/);
  }
  assert.match(result["top-languages.svg"], /A&amp;B&lt;test&gt;/);
  assert.equal((result["top-languages.svg"].match(/10\.0%/g) ?? []).length, 8);
  assert.equal((result["activity-graph.svg"].match(/<circle /g) ?? []).length, 31);
  assert.match(result["activity-graph.svg"], /2026-11-04/);
  assert.match(result["activity-graph.svg"], /2026-12-04/);
  const empty = renderCards({ ...profile, languages: [] }, calendarDays.map((day) => ({
    ...day, count: 0,
  })), now);
  assert.match(empty["top-languages.svg"], /No language data/);
  assert.doesNotMatch(empty["activity-graph.svg"], /NaN|Infinity/);
});

test("publishes all cards only after validation; failed refresh preserves last good bytes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "profile-stats-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = pathToFileURL(`${directory}/`);
  const fetcher = async (url, options) => {
    if (url.startsWith("https://github.com/")) {
      assert.equal(options.headers?.Authorization, undefined);
      return new Response(calendarHtml());
    }
    return json({ data: { user: {
      contributionsCollection: activity,
      repositories: {
        nodes: [repository("Go", 100)],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    } } });
  };
  await updateProfile({ login: "example", token: "test-token", output, fetcher, now });
  const names = await readdir(directory);
  assert.equal(names.length, 4);
  for (const name of names) await writeFile(join(directory, name), "last-good-snapshot");
  await assert.rejects(updateProfile({
    login: "example", token: "test-token", output, now,
    fetcher: (url, options) => url.startsWith("https://github.com/")
      ? Promise.resolve(new Response("<html>error</html>"))
      : fetcher(url, options),
  }), /incomplete/);
  for (const name of names) assert.equal(await readFile(join(directory, name), "utf8"), "last-good-snapshot");
});
