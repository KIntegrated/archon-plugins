import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { MAX_PAGES, forgejoPagesWithTotal, location, parseRemote } from './api';
import type { Fetch } from './api';

const KEY = 'ARCHON_FORGE_PLAIN_HTTP_HOSTS';

afterEach(() => {
  delete process.env[KEY];
});

describe('forge host scheme', () => {
  test('an unlisted host is reached over https', () => {
    expect(location({ host: 'codeberg.org', path: 'alice/project' })).toMatchObject({
      root: 'https://codeberg.org/api/v1',
      webRoot: 'https://codeberg.org',
    });
  });

  test('a host the host process listed is reached over plain http, port included', () => {
    process.env[KEY] = 'nas.example:3864';
    expect(location({ host: 'nas.example:3864', path: 'alice/project' })).toMatchObject({
      root: 'http://nas.example:3864/api/v1',
      webRoot: 'http://nas.example:3864',
    });
    // A host the list does not name stays on https.
    process.env[KEY] = 'nas.example:3864';
    expect(location({ host: 'secure.example', path: 'alice/project' })).toMatchObject({
      root: 'https://secure.example/api/v1',
    });
  });

  test('the list is read again when the host process changes it', () => {
    expect(location({ host: 'nas.example', path: 'a/b' }).root).toBe('https://nas.example/api/v1');
    process.env[KEY] = 'nas.example';
    expect(location({ host: 'nas.example', path: 'a/b' }).root).toBe('http://nas.example/api/v1');
  });

  test('an ssh remote keeps its api host and drops the ssh port', () => {
    expect(parseRemote('ssh://git@forge.example:2222/alice/project.git')).toEqual({
      host: 'forge.example',
      path: 'alice/project',
    });
  });
});

describe('forgejoPagesWithTotal termination', () => {
  const readPage = (value: unknown) => z.array(z.object({ id: z.number().int() })).parse(value);
  const base = 'https://forge.example/api/v1/repos/alice/project/items';

  /** A list server whose per-page answer the test defines; records the pages asked for. */
  function listServer(
    answer: (
      page: number,
      limit: number
    ) => {
      ids: number[];
      totalHeader?: number;
      link?: string;
      nullBody?: boolean;
    }
  ): { fetchImpl: Fetch; pages: number[] } {
    const pages: number[] = [];
    const fetchImpl: Fetch = async input => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page') ?? '1');
      const limit = Number(url.searchParams.get('limit') ?? '50');
      pages.push(page);
      const { ids, totalHeader, link, nullBody } = answer(page, limit);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (totalHeader !== undefined) headers['x-total-count'] = String(totalHeader);
      if (link !== undefined) headers['link'] = link;
      return new Response(nullBody === true ? 'null' : JSON.stringify(ids.map(id => ({ id }))), {
        status: 200,
        headers,
      });
    };
    return { fetchImpl, pages };
  }

  /** A server that honors limit/page over `total` rows, with the header behavior named. */
  function honoring(total: number, header: 'true-total' | 'page-count' | 'none') {
    return (page: number, limit: number) => {
      const start = (page - 1) * limit;
      const ids = Array.from(
        { length: Math.max(0, Math.min(limit, total - start)) },
        (_, index) => start + index + 1
      );
      return {
        ids,
        totalHeader:
          header === 'true-total' ? total : header === 'page-count' ? ids.length : undefined,
        nullBody: ids.length === 0,
      };
    };
  }

  test('reads every page when the header reports the true total', async () => {
    const { fetchImpl, pages } = listServer(honoring(120, 'true-total'));
    const { values, totalCount } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values.map(value => value.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    expect(totalCount).toBe(120);
    expect(pages).toEqual([1, 2, 3]);
  });

  test('reads past a header that reports the page count, not the collection total', async () => {
    // Measured on Forgejo 17.0.4: the timeline endpoint reports its page count in
    // X-Total-Count, so a header-trusting stop truncates a long list at page 1.
    const { fetchImpl, pages } = listServer(honoring(120, 'page-count'));
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values).toHaveLength(120);
    expect(pages).toEqual([1, 2, 3]);
  });

  test('treats a null body beyond the last page as an empty page', async () => {
    // Forgejo answers an out-of-range timeline page with a null body.
    const { fetchImpl, pages } = listServer(honoring(100, 'page-count'));
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values).toHaveLength(100);
    expect(pages).toEqual([1, 2, 3]);
  });

  test('stops on a repeated page when the server ignores paging and answers the whole list', async () => {
    // Measured on Forgejo 17.0.4: the comments endpoint answers the whole list
    // regardless of limit/page, so every page after the first repeats it.
    const { fetchImpl, pages } = listServer(() => ({
      ids: Array.from({ length: 120 }, (_, i) => i + 1),
      totalHeader: 120,
    }));
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values.map(value => value.id)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    expect(pages).toEqual([1, 2]);
  });

  test('stops on a repeated first page instead of looping forever', async () => {
    // A server that ignores paging and returns only the first page every time is
    // indistinguishable from one answering the whole list; the read stops at the
    // repeat rather than looping until the host timeout.
    const { fetchImpl, pages } = listServer(() => ({
      ids: Array.from({ length: 50 }, (_, i) => i + 1),
      totalHeader: 50,
    }));
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values).toHaveLength(50);
    expect(pages).toEqual([1, 2]);
  });

  test('keeps reading a short page while the header claims rows remain', async () => {
    // A server that caps limit below the request without sending a Link header.
    const { fetchImpl, pages } = listServer((page, limit) => {
      const capped = Math.min(limit, 30);
      const start = (page - 1) * capped;
      const ids = Array.from(
        { length: Math.max(0, Math.min(capped, 120 - start)) },
        (_, index) => start + index + 1
      );
      return { ids, totalHeader: 120 };
    });
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values).toHaveLength(120);
    expect(pages).toEqual([1, 2, 3, 4]);
  });

  test('follows the Link header when the server sends one', async () => {
    const { fetchImpl, pages } = listServer((page, limit) => {
      const start = (page - 1) * limit;
      const ids = Array.from(
        { length: Math.max(0, Math.min(limit, 120 - start)) },
        (_, index) => start + index + 1
      );
      const more = start + ids.length < 120;
      return {
        ids,
        link: more
          ? `<${base}?limit=50&page=${String(page + 1)}>; rel="next"`
          : `<${base}?limit=50&page=1>; rel="prev"`,
      };
    });
    const { values } = await forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage);
    expect(values).toHaveLength(120);
    expect(pages).toEqual([1, 2, 3]);
  });

  test('fails loudly when pagination never terminates', async () => {
    const { fetchImpl, pages } = listServer(page => ({
      ids: Array.from({ length: 50 }, (_, index) => page * 1000 + index),
    }));
    await expect(forgejoPagesWithTotal(fetchImpl, 'tok', base, readPage)).rejects.toMatchObject({
      detail: { kind: 'forge_error' },
    });
    expect(pages).toHaveLength(MAX_PAGES);
  });
});
