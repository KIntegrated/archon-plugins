/**
 * `repo.overview`: one repository at a glance, read from the REST endpoints this plugin
 * already uses. Every reported count is either cross-checked against the unfiltered total or
 * counted client-side from the items themselves; a fact the forge cannot answer cheaply and
 * honestly is omitted, which the contract defines as "the plugin does not have it" rather
 * than zero.
 */

import { z } from 'zod';
import type { RepoRef } from '@archon/forge';
import {
  REPO_OVERVIEW_DEFAULT_LIMIT,
  type ForgeRequest,
  type ForgeResponse,
  type RepoOverview,
} from '@archon/forge/operations';
import {
  ForgejoError,
  PAGE_LIMIT,
  forgejoPages,
  forgejoRequest,
  forgejoResponseError,
  forgejoSend,
  location,
  type Fetch,
} from './api';
import { authorField, userSchema } from './actor';
import { issueSchema, itemRecord } from './workitems';

const timestamp = z.iso.datetime({ offset: true });

/** The repository facts the overview reports. Forgejo answers `description` as '' when none. */
const repoFactsSchema = z.object({
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  html_url: z.url(),
  stars_count: z.number().int().nonnegative().optional(),
  forks_count: z.number().int().nonnegative().optional(),
  default_branch: z.string().min(1).optional(),
  has_releases: z.boolean().optional(),
});

const releaseSchema = z.object({
  name: z.string(),
  tag_name: z.string().min(1),
  html_url: z.url(),
  draft: z.boolean(),
});

const labelSchema = z.object({ id: z.number().int(), name: z.string().min(1) });

/** The issues endpoint serves pull requests too; `updated_at` orders the overview's lists. */
const overviewItemSchema = issueSchema.extend({ updated_at: timestamp });
type OverviewItem = z.infer<typeof overviewItemSchema>;

/** The most items a count or list scan reads before the stat is omitted rather than guessed. */
const SCAN_CAP = 200;

function totalCount(response: Response): number | null {
  const header = response.headers.get('x-total-count');
  if (header === null) return null;
  const value = Number(header);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The open-item count one list reports, from its `X-Total-Count` header. The API's `type`
 * filter accepts only `pulls` and `issues` and silently ignores any other value
 * (routers/api/v1/repo/issue.go on the Forgejo line this plugin targets), so a kind count is
 * trusted only when the two kind counts add up to the unfiltered total; a host that ignores
 * the filter gets the stat omitted, never a guessed count. A missing header omits the stat.
 */
async function openCount(fetchImpl: Fetch, token: string, url: string): Promise<number | null> {
  const response = await forgejoSend(fetchImpl, token, url);
  if (!response.ok) throw forgejoResponseError(response);
  return totalCount(response);
}

/**
 * Count the open items matching a filter by reading the filtered list and counting the items
 * themselves. The API's `assigned_by` and `labels` params are honored on some builds and
 * ignored on others, so the header total alone cannot be trusted; the items are the evidence.
 * A list longer than the scan cap is not read through — the stat is omitted instead.
 */
async function countMatching(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  keep: (item: OverviewItem) => boolean
): Promise<number | null> {
  let count = 0;
  let scanned = 0;
  for (let page = 1; ; page++) {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const response = await forgejoSend(
      fetchImpl,
      token,
      `${baseUrl}${separator}limit=${String(PAGE_LIMIT)}&page=${String(page)}`
    );
    if (!response.ok) throw forgejoResponseError(response);
    const total = totalCount(response);
    const items = z.array(overviewItemSchema).parse(await response.json());
    for (const item of items) {
      scanned += 1;
      if (keep(item)) count += 1;
    }
    if (items.length < PAGE_LIMIT) return count;
    if (total !== null && scanned >= total) return count;
    if (scanned >= SCAN_CAP) return null;
  }
}

/**
 * The most recently updated open items of one kind, up to `limit`. The query names the kind
 * and the items are reclassified client-side, because the `type` filter is ignored on some
 * builds; scanning proceeds in the forge's own order, so a list cut short by the scan cap is
 * still the most recent items, just fewer of them.
 */
async function openItems(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  kind: 'issue' | 'pr',
  limit: number,
  repo: RepoRef
): Promise<NonNullable<RepoOverview['issues']>> {
  const items: NonNullable<RepoOverview['issues']> = [];
  for (let page = 1; items.length < limit; page++) {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const response = await forgejoSend(
      fetchImpl,
      token,
      `${baseUrl}${separator}sort=recentupdate&limit=${String(PAGE_LIMIT)}&page=${String(page)}`
    );
    if (!response.ok) throw forgejoResponseError(response);
    const rows = z.array(overviewItemSchema).parse(await response.json());
    for (const item of rows) {
      const itemKind = item.pull_request == null ? 'issue' : 'pr';
      if (itemKind !== kind || item.state !== 'open') continue;
      items.push({
        ...itemRecord(repo, item),
        title: item.title,
        updatedAt: item.updated_at,
        ...authorField(repo.host, item.user),
        ...(item.labels.length > 0 ? { labels: item.labels.map(label => label.name) } : {}),
      });
      if (items.length >= limit) break;
    }
    if (rows.length < PAGE_LIMIT) break;
    if ((page + 1) * PAGE_LIMIT > SCAN_CAP) break;
  }
  return items;
}

export async function handleForgejoRepoOverview(
  request: Extract<ForgeRequest, { op: 'repo.overview' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const repo = request.repo;
  const { root, webRoot, path } = location(repo);
  const limit = request.limit ?? REPO_OVERVIEW_DEFAULT_LIMIT;
  const issuesBase = `${root}/repos/${path}/issues?state=open`;

  const facts = repoFactsSchema.parse(
    await forgejoRequest(fetchImpl, token, `${root}/repos/${path}`)
  );

  // The account the credential acts as. A token that may not read /user omits `actor` and the
  // assigned-to-actor stat rather than failing the whole overview; any other error propagates.
  let login: string | undefined;
  let actorId: number | string | undefined;
  try {
    const user = userSchema.parse(await forgejoRequest(fetchImpl, token, `${root}/user`));
    login = user?.login ?? undefined;
    actorId = user?.id;
  } catch (cause) {
    if (!(cause instanceof ForgejoError) || cause.detail.kind !== 'authorization') throw cause;
  }

  // The first non-draft release; null when the forge has none, which the contract states
  // explicitly. A releases unit that answers 404 names no release the overview can report.
  let latestRelease: { name: string; url: string } | null = null;
  if (facts.has_releases !== false) {
    try {
      const releases = z
        .array(releaseSchema)
        .parse(
          await forgejoRequest(
            fetchImpl,
            token,
            `${root}/repos/${path}/releases?limit=${String(PAGE_LIMIT)}`
          )
        );
      const release = releases.find(candidate => !candidate.draft);
      if (release) {
        latestRelease = { name: release.name || release.tag_name, url: release.html_url };
      }
    } catch (cause) {
      if (!(cause instanceof ForgejoError) || cause.detail.status !== 404) throw cause;
    }
  }

  // The kind counts are trusted only when they add up to the unfiltered open total; a host
  // that ignores the `type` filter gets both stats omitted rather than a guessed split.
  const [openTotal, issuesTotal, pullsTotal] = await Promise.all([
    openCount(fetchImpl, token, `${issuesBase}&limit=1`),
    openCount(fetchImpl, token, `${issuesBase}&type=issues&limit=1`),
    openCount(fetchImpl, token, `${issuesBase}&type=pulls&limit=1`),
  ]);
  const stats: RepoOverview['stats'] = {};
  if (
    openTotal !== null &&
    issuesTotal !== null &&
    pullsTotal !== null &&
    issuesTotal + pullsTotal === openTotal
  ) {
    stats.issues_open = { count: issuesTotal, url: `${webRoot}/${path}/issues?state=open` };
    stats.prs_open = { count: pullsTotal, url: `${webRoot}/${path}/pulls?state=open` };
  }

  // The web page filters by numeric user id and label id, so the stat urls carry the ids the
  // /user and labels reads returned, while the API queries filter by login and label name.
  // The kind check belongs to the count, not only to the query: a build that ignores the
  // `type` filter would otherwise let pull requests into an issues stat.
  if (login !== undefined && actorId !== undefined) {
    const assigned = await countMatching(
      fetchImpl,
      token,
      `${issuesBase}&type=issues&assigned_by=${encodeURIComponent(login)}`,
      item =>
        item.pull_request == null && item.assignees.some(assignee => assignee?.login === login)
    );
    if (assigned !== null) {
      stats.issues_assigned_to_actor = {
        count: assigned,
        url: `${webRoot}/${path}/issues?state=open&assignee=${String(actorId)}`,
      };
    }
  }

  const labels = await forgejoPages(fetchImpl, token, `${root}/repos/${path}/labels`, raw =>
    z.array(labelSchema).parse(raw)
  );
  const bug = labels.find(label => label.name === 'bug');
  if (bug) {
    const bugs = await countMatching(
      fetchImpl,
      token,
      `${issuesBase}&type=issues&labels=${encodeURIComponent(bug.name)}`,
      item => item.pull_request == null && item.labels.some(label => label.name === 'bug')
    );
    if (bugs !== null) {
      stats.issues_bugs = {
        count: bugs,
        url: `${webRoot}/${path}/issues?state=open&labels=${String(bug.id)}`,
      };
    }
  }

  const value: RepoOverview = {
    repo,
    since: request.since,
    url: facts.html_url,
    name: facts.name,
    ...(facts.description === undefined
      ? {}
      : { description: facts.description === '' ? null : facts.description }),
    ...(facts.stars_count !== undefined ? { stars: facts.stars_count } : {}),
    ...(facts.forks_count !== undefined ? { forks: facts.forks_count } : {}),
    ...(facts.default_branch !== undefined ? { default_branch: facts.default_branch } : {}),
    latest_release: latestRelease,
    ...(login !== undefined ? { actor: { login } } : {}),
    stats,
    issues: await openItems(fetchImpl, token, `${issuesBase}&type=issues`, 'issue', limit, repo),
    pull_requests: await openItems(fetchImpl, token, `${issuesBase}&type=pulls`, 'pr', limit, repo),
  };
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: 'repo.overview', value },
  };
}
