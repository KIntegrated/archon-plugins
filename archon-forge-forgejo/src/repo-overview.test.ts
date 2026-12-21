/**
 * `repo.overview` tests. The fake Forgejo emulates the semantics validated against the
 * production LAN instance (Forgejo 17.0.4): the `type` filter honors only `pulls`/`issues`
 * and silently ignores other values, `labels` filters by name, `assigned_by` by login, lists
 * carry an `x-total-count` header, and `sort=recentupdate` orders by updated_at descending.
 * A second fake variant ignores the filters entirely, the way other builds behave, so the
 * handler's cross-checks and client-side counts are exercised rather than assumed.
 */

import { describe, expect, test } from 'bun:test';
import { runForgeOverviewConformance } from '@archon/forge/conformance';
import type { ForgeRequest } from '@archon/forge/operations';
import type { Fetch } from './api';
import { forgejoPluginMetadata, handleForgejoOperation } from './operations';

const repo = { host: 'codeberg.org', path: 'alice/project' };
const since = '2026-11-20T00:00:00Z';

interface FakeItem {
  number: number;
  title: string;
  kind: 'issue' | 'pr';
  state: 'open' | 'closed';
  labels: string[];
  assignees: string[];
  updated_at: string;
  /** Login of the author; omit the key entirely to report no author field at all. */
  author?: string | null;
}

interface FakeForge {
  description?: string | null;
  releases: Array<{ name: string; tag_name: string; draft: boolean }>;
  labels: Array<{ id: number; name: string }>;
  items: FakeItem[];
  /** The /user answer; 'denied' answers 403, as a token without the user scope would. */
  user?: { id: number; login: string } | 'denied';
  /** Emulate a build that ignores the type/labels/assigned_by filters entirely. */
  ignoreFilters?: boolean;
  /** Emulate a proxy that strips the x-total-count header. */
  noTotalHeader?: boolean;
}

function itemJson(repoPath: string, item: FakeItem): Record<string, unknown> {
  const subject = item.kind === 'pr' ? 'pulls' : 'issues';
  return {
    number: item.number,
    title: item.title,
    body: null,
    state: item.state,
    html_url: `https://codeberg.org/${repoPath}/${subject}/${String(item.number)}`,
    labels: item.labels.map((name, index) => ({ id: 100 + index, name })),
    assignees: item.assignees.map(login => ({ id: 900, login })),
    pull_request:
      item.kind === 'pr'
        ? { html_url: `https://codeberg.org/${repoPath}/pulls/${String(item.number)}` }
        : null,
    repository: { full_name: repoPath },
    ...(item.author === undefined
      ? {}
      : { user: item.author === null ? null : { id: 42, login: item.author } }),
    updated_at: item.updated_at,
  };
}

function fakeForge(path: string, forge: FakeForge): Fetch {
  return async input => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    const query = url.searchParams;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });

    if (pathname === '/api/v1/user') {
      if (forge.user === 'denied' || forge.user === undefined) {
        return json({ message: 'forbidden' }, 403);
      }
      return json(forge.user);
    }
    if (pathname === `/api/v1/repos/${path}`) {
      return json({
        name: 'project',
        description: forge.description ?? '',
        html_url: `https://codeberg.org/${path}`,
        stars_count: 12,
        forks_count: 3,
        default_branch: 'main',
        has_releases: true,
      });
    }
    if (pathname === `/api/v1/repos/${path}/releases`) {
      return json(
        forge.releases.map(release => ({
          name: release.name,
          tag_name: release.tag_name,
          html_url: `https://codeberg.org/${path}/releases/tag/${release.tag_name}`,
          draft: release.draft,
        }))
      );
    }
    if (pathname === `/api/v1/repos/${path}/labels`) {
      const limit = Number(query.get('limit') ?? '50');
      const page = Number(query.get('page') ?? '1');
      const rows = forge.labels.slice((page - 1) * limit, page * limit);
      return json(
        rows,
        200,
        forge.noTotalHeader ? {} : { 'x-total-count': String(forge.labels.length) }
      );
    }
    if (pathname === `/api/v1/repos/${path}/issues`) {
      const state = query.get('state') ?? 'all';
      const type = query.get('type');
      const labels = query.get('labels');
      const assignedBy = query.get('assigned_by');
      let items = forge.items.filter(item => state === 'all' || item.state === state);
      if (!forge.ignoreFilters) {
        // The honored-build semantics: only `pulls`/`issues` filter; other values are ignored.
        if (type === 'issues') items = items.filter(item => item.kind === 'issue');
        else if (type === 'pulls') items = items.filter(item => item.kind === 'pr');
        if (labels) {
          const names = labels.split(',');
          items = items.filter(item => names.some(name => item.labels.includes(name)));
        }
        if (assignedBy) {
          items = items.filter(item => item.assignees.includes(assignedBy));
        }
      }
      if (query.get('sort') === 'recentupdate') {
        items = [...items].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      }
      const total = items.length;
      const limit = Number(query.get('limit') ?? '50');
      const page = Number(query.get('page') ?? '1');
      const rows = items.slice((page - 1) * limit, page * limit).map(item => itemJson(path, item));
      return json(rows, 200, forge.noTotalHeader ? {} : { 'x-total-count': String(total) });
    }
    return json({ message: 'not found' }, 404);
  };
}

function overviewRequest(
  operationId: string,
  limit?: number
): Extract<ForgeRequest, { op: 'repo.overview' }> {
  return {
    operationId,
    op: 'repo.overview',
    repo,
    since,
    ...(limit === undefined ? {} : { limit }),
  };
}

const UNFILTERABLE = [
  'issues_unlabeled',
  'prs_draft',
  'prs_review_requested_from_actor',
  'prs_merged_since',
  'issues_closed_since',
] as const;

/** The honoring-build fixture: 3 open issues, 1 open PR, 1 closed issue, a bug label, a release. */
const honoringForge: FakeForge = {
  releases: [
    { name: 'wip draft', tag_name: 'wip', draft: true },
    { name: '', tag_name: 'v1.2.0', draft: false },
  ],
  labels: [
    { id: 5, name: 'bug' },
    { id: 6, name: 'feature' },
  ],
  user: { id: 7, login: 'alice' },
  items: [
    {
      number: 11,
      title: 'a bug',
      kind: 'issue',
      state: 'open',
      labels: ['bug'],
      assignees: ['alice'],
      updated_at: '2026-12-01T10:00:00+01:00',
      author: 'bob',
    },
    {
      number: 12,
      title: 'a feature',
      kind: 'issue',
      state: 'open',
      labels: ['feature'],
      assignees: [],
      updated_at: '2026-12-03T10:00:00+01:00',
      author: 'carol',
    },
    {
      number: 13,
      title: 'a pull request',
      kind: 'pr',
      state: 'open',
      labels: [],
      assignees: ['alice'],
      updated_at: '2026-12-02T10:00:00+01:00',
      author: 'alice',
    },
    {
      number: 14,
      title: 'an older bug',
      kind: 'issue',
      state: 'open',
      labels: ['bug'],
      assignees: [],
      updated_at: '2026-11-30T10:00:00+01:00',
      author: null,
    },
    {
      number: 15,
      title: 'closed',
      kind: 'issue',
      state: 'closed',
      labels: ['bug'],
      assignees: ['alice'],
      updated_at: '2026-12-04T10:00:00+01:00',
      author: 'bob',
    },
  ],
};

describe('repo.overview conformance', () => {
  test('answers counts, lists and omissions from a host that honors the filters', async () => {
    const failures = await runForgeOverviewConformance(
      request =>
        handleForgejoOperation(request, {
          token: 'tok',
          fetch: fakeForge('alice/project', honoringForge),
        }),
      forgejoPluginMetadata,
      [
        {
          name: 'default limit',
          request: overviewRequest('ov-1'),
          expected: {
            counts: { issues_open: 3, prs_open: 1, issues_assigned_to_actor: 1, issues_bugs: 2 },
            absent: [...UNFILTERABLE],
            pullRequests: [13],
            issues: [12, 11, 14],
          },
        },
        {
          name: 'explicit limit bounds the lists',
          request: overviewRequest('ov-2', 2),
          expected: {
            counts: { issues_open: 3, prs_open: 1, issues_assigned_to_actor: 1, issues_bugs: 2 },
            absent: [...UNFILTERABLE],
            pullRequests: [13],
            issues: [12, 11],
          },
        },
      ]
    );
    expect(failures).toEqual([]);
  });

  test('omits the kind split on a host that ignores the type filter, and still counts client-side', async () => {
    const ignoringForge: FakeForge = { ...honoringForge, ignoreFilters: true };
    const failures = await runForgeOverviewConformance(
      request =>
        handleForgejoOperation(request, {
          token: 'tok',
          fetch: fakeForge('alice/project', ignoringForge),
        }),
      forgejoPluginMetadata,
      [
        {
          name: 'filters ignored',
          request: overviewRequest('ov-3'),
          expected: {
            counts: { issues_assigned_to_actor: 1, issues_bugs: 2 },
            absent: ['issues_open', 'prs_open', ...UNFILTERABLE],
            // The lists are reclassified client-side, so they stay correct on this build too.
            pullRequests: [13],
            issues: [12, 11, 14],
          },
        },
      ]
    );
    expect(failures).toEqual([]);
  });

  test('omits the kind split when the total header is missing', async () => {
    const noHeaderForge: FakeForge = { ...honoringForge, noTotalHeader: true };
    const failures = await runForgeOverviewConformance(
      request =>
        handleForgejoOperation(request, {
          token: 'tok',
          fetch: fakeForge('alice/project', noHeaderForge),
        }),
      forgejoPluginMetadata,
      [
        {
          name: 'no total header',
          request: overviewRequest('ov-4'),
          expected: {
            counts: { issues_assigned_to_actor: 1, issues_bugs: 2 },
            absent: ['issues_open', 'prs_open', ...UNFILTERABLE],
            pullRequests: [13],
            issues: [12, 11, 14],
          },
        },
      ]
    );
    expect(failures).toEqual([]);
  });

  test('a repository with no releases, no bug label and no pull requests', async () => {
    const sparseForge: FakeForge = {
      description: 'A project',
      releases: [],
      labels: [{ id: 6, name: 'feature' }],
      user: { id: 7, login: 'alice' },
      items: [
        {
          number: 21,
          title: 'one',
          kind: 'issue',
          state: 'open',
          labels: ['feature'],
          assignees: [],
          updated_at: '2026-12-01T10:00:00+01:00',
          author: 'bob',
        },
        {
          number: 22,
          title: 'two',
          kind: 'issue',
          state: 'open',
          labels: [],
          assignees: ['alice'],
          updated_at: '2026-12-02T10:00:00+01:00',
          author: 'alice',
        },
      ],
    };
    const failures = await runForgeOverviewConformance(
      request =>
        handleForgejoOperation(request, {
          token: 'tok',
          fetch: fakeForge('alice/project', sparseForge),
        }),
      forgejoPluginMetadata,
      [
        {
          name: 'sparse repository',
          request: overviewRequest('ov-5'),
          expected: {
            counts: { issues_open: 2, prs_open: 0, issues_assigned_to_actor: 1 },
            absent: ['issues_bugs', ...UNFILTERABLE],
            pullRequests: [],
            issues: [22, 21],
          },
        },
      ]
    );
    expect(failures).toEqual([]);
  });
});

describe('repo.overview answer shape', () => {
  async function overview(forge: FakeForge, limit?: number) {
    const response = await handleForgejoOperation(overviewRequest('ov-x', limit), {
      token: 'tok',
      fetch: fakeForge('alice/project', forge),
    });
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('overview failed');
    return response.result.value as Record<string, unknown> & {
      stats: Record<string, { count: number; url: string }>;
      issues: Array<Record<string, unknown>>;
      pull_requests: Array<Record<string, unknown>>;
    };
  }

  test('reports facts, the first non-draft release by tag name, and the acting account', async () => {
    const value = await overview(honoringForge);
    expect(value).toMatchObject({
      repo,
      since,
      url: 'https://codeberg.org/alice/project',
      name: 'project',
      description: null,
      stars: 12,
      forks: 3,
      default_branch: 'main',
      latest_release: {
        name: 'v1.2.0',
        url: 'https://codeberg.org/alice/project/releases/tag/v1.2.0',
      },
      actor: { login: 'alice' },
    });
    expect(value.stats.issues_open).toEqual({
      count: 3,
      url: 'https://codeberg.org/alice/project/issues?state=open',
    });
    expect(value.stats.prs_open).toEqual({
      count: 1,
      url: 'https://codeberg.org/alice/project/pulls?state=open',
    });
    expect(value.stats.issues_assigned_to_actor).toEqual({
      count: 1,
      url: 'https://codeberg.org/alice/project/issues?state=open&assignee=7',
    });
    expect(value.stats.issues_bugs).toEqual({
      count: 2,
      url: 'https://codeberg.org/alice/project/issues?state=open&labels=5',
    });
  });

  test('answers null for a repository with no release and passes a description through', async () => {
    const value = await overview({
      description: 'A project',
      releases: [],
      labels: [],
      user: { id: 7, login: 'alice' },
      items: [],
    });
    expect(value.latest_release).toBeNull();
    expect(value.description).toBe('A project');
    expect(value.issues).toEqual([]);
    expect(value.pull_requests).toEqual([]);
  });

  test('omits actor and the assigned stat when the token may not read /user', async () => {
    const value = await overview({ ...honoringForge, user: 'denied' });
    expect('actor' in value).toBe(false);
    expect('issues_assigned_to_actor' in value.stats).toBe(false);
    expect(value.stats.issues_open?.count).toBe(3);
  });

  test('reports an author only when the item carries one, and null when the forge has none', async () => {
    const value = await overview(honoringForge);
    const byNumber = new Map(value.issues.map(item => [item.ref as { number: number }, item]));
    const withAuthor =
      byNumber.get({ number: 12 } as never) ??
      value.issues.find(item => (item.ref as { number: number }).number === 12);
    const nullAuthor = value.issues.find(item => (item.ref as { number: number }).number === 14);
    expect(withAuthor?.author).toMatchObject({ host: 'codeberg.org', login: 'carol' });
    expect(nullAuthor?.author).toBeNull();
  });

  test('carries title, updatedAt, url, state and labels on each listed item', async () => {
    const value = await overview(honoringForge);
    const first = value.issues[0];
    expect(first).toMatchObject({
      ref: { repo, number: 12 },
      kind: 'issue',
      state: 'open',
      title: 'a feature',
      updatedAt: '2026-12-03T10:00:00+01:00',
      url: 'https://codeberg.org/alice/project/issues/12',
      labels: ['feature'],
    });
    expect('is_draft' in first).toBe(false);
  });
});
