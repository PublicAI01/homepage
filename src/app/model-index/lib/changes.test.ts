import { describe, expect, it } from 'vitest';

import { benchmarks, scores } from '../data';
import type { Benchmark } from '../data/types';
import { sourceLabel } from './boards';
import { changesSince, enteredSince, snapshots } from './changes';
import {
  aliasResolver,
  appendEntry,
  backlogOf,
  coverageShift,
  diff,
  type HistoryEntry,
  lineage,
  massMoveCause,
  retireAliases,
} from './diff';
import { fallbackBadge } from './weights';

const entry = (
  date: string,
  models: Record<string, [number | null, number | null]>,
  sources = ['a', 'b'],
): HistoryEntry => ({
  date,
  generatedAt: `${date}T06:00:00.000Z`,
  sources,
  models: Object.fromEntries(
    Object.entries(models).map(([id, [rank, index]]) => [
      id,
      { name: id.toUpperCase(), org: 'o', rank, index, covered: 2 },
    ]),
  ),
});

describe('diff', () => {
  const from = entry('2026-09-01', {
    x: [1, 70],
    y: [2, 65],
    z: [null, null],
    w: [5, 60],
  });
  const to = entry(
    '2026-09-08',
    { x: [1, 71], y: [6, 60], z: [3, 64], v: [null, null] },
    ['a', 'b', 'c'],
  );

  it('reports entries, exits, rank gains and moves of at least minDelta', () => {
    const c = diff(from, to, '2026-09-01', 3, [from, to]);
    expect(c.newSources).toEqual(['c']);
    expect(c.models.map((m) => [m.id, m.kind])).toEqual([
      ['z', 'ranked'],
      ['y', 'moved'],
      ['v', 'entered'],
      ['w', 'left'],
    ]);
    const y = c.models.find((m) => m.id === 'y')!;
    expect(y).toMatchObject({ rank: 6, previousRank: 2, delta: -4 });
    expect(c.snapshots).toBe(1);
  });

  it('says so when there is nothing earlier to compare against', () => {
    const c = diff(to, to, '2026-09-08', 3, [to]);
    expect(c.models).toEqual([]);
    expect(c.note).toMatch(/History begins/);
  });
});

describe('diff: losing a rank', () => {
  it('reports a model that drops from ranked to provisional', () => {
    const from = entry('2026-09-01', { x: [4, 60] });
    const to = entry('2026-09-02', { x: [null, 55] });
    const c = diff(from, to, '2026-09-01', 3, [from, to]);
    expect(c.models).toEqual([
      expect.objectContaining({
        id: 'x',
        kind: 'unranked',
        previousRank: 4,
        index: 55,
      }),
    ]);
  });
});

describe('changesSince with an end date', () => {
  it('stops at the snapshot asked for, not at the latest one', () => {
    const dates = snapshots();
    if (dates.length < 3) return;
    const c = changesSince(dates[0], 3, dates[1]);
    expect(c.since).toBe(dates[0]);
    expect(c.until).toBe(dates[1]);
    expect(c.snapshots).toBe(1);
  });
});

describe('sourceLabel', () => {
  const bs = [
    {
      group: 'lmarena',
      source: 'LMArena Text',
      kind: 'board' as const,
    },
    {
      group: 'deepseek-v4-1-flash',
      source: 'DeepSeek — V4.1 Flash model card',
      kind: 'report' as const,
    },
  ] as Benchmark[];

  it('names the source the history file only has an id for', () => {
    // The weekly digest and the feed told readers a new source called
    // "deepseek-v4-1-flash" had appeared.
    expect(sourceLabel(bs, 'lmarena')).toBe('LMArena Text');
    expect(sourceLabel(bs, 'deepseek-v4-1-flash')).toBe(
      'DeepSeek — V4.1 Flash model card ✱',
    );
  });

  it('falls back to the id for a source no longer in the snapshot', () => {
    expect(sourceLabel(bs, 'retired-blog')).toBe('retired-blog');
  });
});

describe('renames and merges', () => {
  // Day 1: "qwen3" and a duplicate "grok-4-20-2" exist. Day 2: the naming
  // rules change — qwen3 is retitled qwen3-max, and grok-4-20-2's figures
  // fold into grok-4-20. Day 3: nothing happens.
  const d1 = entry('2026-09-01', {
    qwen3: [4, 62],
    'grok-4-20': [9, 55],
    'grok-4-20-2': [null, null],
    other: [1, 70],
  });
  const d2: HistoryEntry = {
    ...entry('2026-09-02', {
      'qwen3-max': [4, 62],
      'grok-4-20': [8, 56],
      other: [1, 70],
    }),
    aliases: { 'qwen3-max': ['qwen3'], 'grok-4-20': ['grok-4-20-2'] },
  };
  const d3 = entry('2026-09-03', {
    'qwen3-max': [2, 66],
    'grok-4-20': [8, 56],
    other: [1, 70],
  });
  const all = [d1, d2, d3];

  it('follows a model through its old names', () => {
    expect(lineage('qwen3-max', d1, d3, all)).toEqual(['qwen3-max', 'qwen3']);
    expect(lineage('grok-4-20', d1, d3, all)).toEqual([
      'grok-4-20',
      'grok-4-20-2',
    ]);
    expect(lineage('other', d1, d3, all)).toEqual(['other']);
  });

  it('reports a renamed model as itself, not as one leaving and one arriving', () => {
    const c = diff(d1, d3, '2026-09-01', 1, all);
    const kinds = Object.fromEntries(c.models.map((m) => [m.id, m.kind]));
    // Renamed, and it moved: the move is reported under the new name.
    expect(kinds['qwen3-max']).toBe('moved');
    expect(c.models.find((m) => m.id === 'qwen3-max')?.previousRank).toBe(4);
    // Neither old id "left", and nothing "entered".
    expect(kinds['qwen3']).toBeUndefined();
    expect(kinds['grok-4-20-2']).toBeUndefined();
    expect(c.models.filter((m) => m.kind === 'entered')).toEqual([]);
    expect(c.models.filter((m) => m.kind === 'left')).toEqual([]);
  });

  it('still reports a genuine arrival and a genuine exit', () => {
    const d4 = entry('2026-09-04', {
      'qwen3-max': [2, 66],
      newcomer: [null, null],
      other: [1, 70],
    });
    const c = diff(d1, d4, '2026-09-01', 1, [...all, d4]);
    expect(c.models.find((m) => m.id === 'newcomer')?.kind).toBe('entered');
    expect(c.models.find((m) => m.id === 'grok-4-20')?.kind).toBe('left');
  });

  it('reports a model renamed and then gone as one exit, under its last name', () => {
    // qwen3 became qwen3-max on day 2 and was gone by day 5. Across a window
    // spanning both, the old id was written off as "absorbed" and the new
    // one had never been in `from`, so neither was reported: 36 such exits
    // across 81 weekly windows of the real history (2026-12-26).
    const d5 = entry('2026-09-05', { 'grok-4-20': [8, 56], other: [1, 70] });
    const c = diff(d1, d5, '2026-09-01', 1, [...all, d5]);
    const left = c.models.filter((m) => m.kind === 'left');
    expect(left.map((m) => m.id)).toEqual(['qwen3-max']);
    expect(left[0].name).toBe('QWEN3-MAX');
    expect(c.models.find((m) => m.id === 'qwen3')).toBeUndefined();
    expect(c.models.find((m) => m.id === 'grok-4-20-2')).toBeUndefined();
  });
});

describe('a source arriving with its back catalogue', () => {
  // Day 1: two sources. Day 2: a safety board joins and lists three models,
  // two of which the index had never carried; a third model arrives on an
  // existing source the same day. Day 3: nothing happens.
  const d1 = entry('2026-09-14', { x: [1, 70], y: [2, 65] });
  const d2: HistoryEntry = {
    ...entry(
      '2026-09-15',
      { x: [1, 70], y: [2, 65], p: [null, null], q: [null, null], n: [3, 60] },
      ['a', 'b', 'safety'],
    ),
    broughtBy: { safety: ['p', 'q'] },
  };
  const d3 = entry(
    '2026-09-16',
    { x: [1, 70], y: [2, 65], p: [null, null], q: [null, null], n: [3, 60] },
    ['a', 'b', 'safety'],
  );
  const all = [d1, d2, d3];

  it('marks what the source brought, and leaves a genuine arrival unmarked', () => {
    const c = diff(d1, d3, '2026-09-14', 3, all);
    const via = Object.fromEntries(
      c.models.filter((m) => m.kind === 'entered').map((m) => [m.id, m.via]),
    );
    expect(via).toEqual({ p: 'safety', q: 'safety', n: undefined });
    expect(c.newSources).toEqual(['safety']);
  });

  it('does not count them as new models on the page', () => {
    // The page reads the data file; only the pure diff is exercised here.
    const c = diff(d1, d3, '2026-09-14', 3, all);
    expect(
      c.models.filter((m) => m.kind === 'entered' && !m.via).map((m) => m.id),
    ).toEqual(['n']);
  });

  it('treats rows the source adds later, with no via, as its backlog too', () => {
    // Day 3 again, but the safety board has since listed r on its own; r
    // has no figure anywhere else. n is on an older board as well.
    const later: HistoryEntry = {
      ...d3,
      models: { ...d3.models, r: d3.models.p },
    };
    const c = diff(d1, later, '2026-09-14', 3, all);
    const snapshot = {
      benchmarks: [
        { id: 'a', group: 'a' },
        { id: 'safety-harm', group: 'safety' },
        { id: 'safety-bias', group: 'safety' },
      ],
      scores: [
        { modelId: 'n', benchmarkId: 'a' },
        { modelId: 'n', benchmarkId: 'safety-harm' },
        { modelId: 'r', benchmarkId: 'safety-harm' },
        { modelId: 'r', benchmarkId: 'safety-bias' },
      ],
    };
    const backlog = backlogOf(
      c.newSources,
      snapshot.scores,
      snapshot.benchmarks,
    );
    expect([...backlog]).toEqual(['r']);
    expect(
      c.models
        .filter((m) => m.kind === 'entered' && !m.via && !backlog.has(m.id))
        .map((m) => m.id),
    ).toEqual(['n']);
    // Nothing new: nothing is backlog, whatever it is scored on.
    expect(backlogOf([], snapshot.scores, snapshot.benchmarks).size).toBe(0);
  });

  it('keeps the page’s "New this week" to models an older source also lists', () => {
    // Over the real snapshot: every model the page calls new has a figure
    // on a source that was there at the start of the week. On 2026-09-27
    // eleven of the twenty-two named had none.
    const { from, until, models } = enteredSince(7);
    const fresh = new Set(changesSince(from, 3, until).newSources);
    const groupOf = new Map(benchmarks.map((b) => [b.id, b.group]));
    for (const m of models) {
      const groups = scores
        .filter((s) => s.modelId === m.id)
        .map((s) => groupOf.get(s.benchmarkId));
      expect(
        groups.some((g) => g !== undefined && !fresh.has(g)),
        `${m.id} is only on ${[...new Set(groups)].join(', ')}`,
      ).toBe(true);
    }
  });

  it('keeps the record through a same-day rerun that saw no new source', () => {
    const rerun = entry(
      '2026-09-15',
      { x: [1, 70], y: [2, 65], p: [null, null], q: [null, null] },
      ['a', 'b', 'safety'],
    );
    const entries = appendEntry([d1, d2], rerun, 120);
    expect(entries[1].broughtBy).toEqual({ safety: ['p', 'q'] });
  });
});

describe('appendEntry: a rebuild on the same date', () => {
  // The renames each run computes are relative to the snapshot committed
  // before it. Run 1 of the day renamed a → b against yesterday; run 2 ran
  // against run 1's snapshot and saw b → c. The day's entry must carry both,
  // chained, or a → c reads as one model leaving and another arriving.
  const yesterday = entry('2026-09-14', { a: [1, 70], x: [2, 65] });
  const run1: HistoryEntry = {
    ...entry('2026-09-15', { b: [1, 70], x: [2, 65] }),
    aliases: { b: ['a'] },
  };
  const run2: HistoryEntry = {
    ...entry('2026-09-15', { c: [1, 70], x: [2, 65] }),
    aliases: { c: ['b'] },
  };

  it('keeps the earlier run’s renames and follows them through', () => {
    const entries = appendEntry([yesterday, run1], run2, 120);
    expect(entries.map((e) => e.date)).toEqual(['2026-09-14', '2026-09-15']);
    // One record, not two: `b` is dead on this snapshot, and a second key
    // saying "b ← a" beside "c ← b, a" read as a split of `a` (2026-10-14).
    expect(entries[1].aliases).toEqual({ c: ['b', 'a'] });
    const c = diff(yesterday, entries[1], '2026-09-14', 3, entries);
    expect(c.models).toEqual([]);
    const resolve = aliasResolver(entries);
    expect(resolve('a')).toBe('c');
    expect(resolve('b')).toBe('c');
  });

  it('keeps them when the rerun saw no renames of its own', () => {
    const rerun = entry('2026-09-15', { b: [1, 70], x: [2, 65] });
    const entries = appendEntry([yesterday, run1], rerun, 120);
    expect(entries[1].aliases).toEqual({ b: ['a'] });
    expect(entries[1].models).toBe(rerun.models);
  });

  it('orders by date and keeps only the last `limit` entries', () => {
    const entries = appendEntry([run1, yesterday], entry('2026-09-16', {}), 2);
    expect(entries.map((e) => e.date)).toEqual(['2026-09-15', '2026-09-16']);
  });
});

describe('retireAliases: a rename outlives the history window', () => {
  // Day 1 renamed a → b. The window keeps two snapshots, so day 3 drops
  // day 1 — and with it, until 2026-11-24, the only record that `a` was
  // ever `b`: a badge pasted under the old id read "not listed".
  const day1: HistoryEntry = {
    ...entry('2026-09-15', { b: [1, 70], x: [2, 65] }),
    aliases: { b: ['a'] },
  };
  const day2 = entry('2026-09-16', { b: [1, 70], x: [2, 65] });
  const day3 = entry('2026-09-17', { b: [1, 70], x: [2, 65] });

  it('keeps the dropped snapshot’s renames, and the resolver reads them', () => {
    const before = appendEntry([day1], day2, 2);
    const after = appendEntry(before, day3, 2);
    expect(after.map((e) => e.date)).toEqual(['2026-09-16', '2026-09-17']);
    // The window alone has forgotten the rename.
    expect(aliasResolver(after)('a')).toBe('a');
    const retired = retireAliases(before, after);
    expect(retired).toEqual([{ date: '2026-09-15', aliases: { b: ['a'] } }]);
    expect(aliasResolver([...retired, ...after])('a')).toBe('b');
  });

  it('follows a chain across the window’s edge', () => {
    // a → b fell out of the window; b → c is still in it.
    const renamed: HistoryEntry = {
      ...entry('2026-09-17', { c: [1, 70], x: [2, 65] }),
      aliases: { c: ['b'] },
    };
    const before = appendEntry([day1], day2, 2);
    const after = appendEntry(before, renamed, 2);
    const resolve = aliasResolver([...retireAliases(before, after), ...after]);
    expect(resolve('a')).toBe('c');
  });

  it('retires a date once, and never a same-date rebuild or a snapshot without renames', () => {
    const before = appendEntry([day1], day2, 2);
    const after = appendEntry(before, day3, 2);
    const once = retireAliases(before, after);
    // The next run drops day 2, which recorded no rename: nothing to add,
    // and day 1 is not recorded again.
    const later = appendEntry(after, entry('2026-09-18', {}), 2);
    expect(retireAliases(after, later, once)).toEqual(once);
    // A rebuild of day 3 replaces its entry; the date is still in the window.
    const rebuilt = appendEntry(after, day3, 2);
    expect(retireAliases(after, rebuilt, once)).toEqual(once);
  });
});

describe('fallbackBadge', () => {
  it('gives a board with no mark its initials, never a question mark', () => {
    expect(fallbackBadge('HELM Safety').code).toBe('HS');
    expect(fallbackBadge('Vectara Hallucination Leaderboard').code).toBe('VH');
    expect(fallbackBadge('Vectara').code).toBe('VE');
    expect(fallbackBadge('').code).not.toBe('?');
  });
});

describe('aliasResolver: a name changed and changed back', () => {
  const renamed = (date: string, aliases: Record<string, string[]>) => ({
    ...entry(date, {}),
    aliases,
  });

  it('resolves the short-lived id to the one listed now', () => {
    const resolve = aliasResolver([
      renamed('2026-09-27', { 'motif-3-beta': ['motif-3'] }),
      renamed('2026-09-30', { 'motif-3': ['motif-3-beta'] }),
    ]);
    expect(resolve('motif-3-beta')).toBe('motif-3');
    expect(resolve('motif-3')).toBe('motif-3');
  });

  it('does not forward an id that one snapshot split between two models', () => {
    // Merged on the 17th, split again on the 19th into two models.
    const resolve = aliasResolver([
      renamed('2026-09-17', { base: ['instruct'] }),
      renamed('2026-09-19', { thinking: ['base'], instruct: ['base'] }),
    ]);
    expect(resolve('base')).toBe('base');
  });

  it('follows an old id through a day whose record still lists the dead middle id', () => {
    // What appendEntry wrote before 2026-10-14 for a → b → c on one day,
    // and what a history file from then still holds: `b` is both a key
    // and an old. Read as "a went to b and to c", `a` was dropped as a
    // split and every link to it answered "not listed".
    const resolve = aliasResolver([
      renamed('2026-09-15', { c: ['b', 'a'], b: ['a'] }),
    ]);
    expect(resolve('a')).toBe('c');
    expect(resolve('b')).toBe('c');
  });

  it('still follows a model renamed twice', () => {
    const resolve = aliasResolver([
      renamed('2026-09-10', { b: ['a'] }),
      renamed('2026-09-12', { c: ['b'] }),
    ]);
    expect(resolve('a')).toBe('c');
    expect(resolve('unknown')).toBe('unknown');
  });
});

/**
 * Why a group of models all lost their rank at once. Two causes that look
 * the same in the rank column and read in opposite ways: the ranking rule
 * changed, or a board published a shorter list. The weekly mail asserted the
 * first whenever no source had disappeared, which is exactly wrong for the
 * second (2026-10-28, see massMoveCause).
 */
describe('a mass move in and out of the ranking', () => {
  /** `models` maps id to [rank, boards that scored it]. */
  const snap = (
    date: string,
    models: Record<string, [number | null, number]>,
    sources = ['a', 'b'],
  ): HistoryEntry => ({
    date,
    generatedAt: `${date}T06:00:00.000Z`,
    sources,
    models: Object.fromEntries(
      Object.entries(models).map(([id, [rank, covered]]) => [
        id,
        { name: id.toUpperCase(), org: 'o', rank, index: 60, covered },
      ]),
    ),
  });
  const many = (
    n: number,
    rank: (i: number) => number | null,
    covered: number,
  ) =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`m${i}`, [rank(i), covered]]),
    ) as Record<string, [number | null, number]>;

  it('counts the models whose board coverage moved, and only those in both', () => {
    const from = snap('2026-10-25', { a: [1, 3], b: [2, 3], gone: [3, 3] });
    const to = snap('2026-10-28', { a: [1, 2], b: [2, 3], fresh: [3, 1] });
    expect(coverageShift(from, to)).toEqual({ lost: 1, gained: 0 });
    expect(coverageShift(to, from)).toEqual({ lost: 0, gained: 1 });
  });

  // The real shape of 2026-10-28: two boards published about half their rows,
  // 24 models lost their rank, 71 lost a board, nothing was removed.
  it('blames the boards when the boards shrank, not the rule', () => {
    const from = snap(
      '2026-10-25',
      many(30, (i) => i + 1, 3),
    );
    const to = snap(
      '2026-10-28',
      many(30, (i) => (i < 6 ? i + 1 : null), 2),
    );
    const shift = coverageShift(from, to);
    const why = massMoveCause('left', 24, shift.lost, []);
    expect(why).toContain('fewer boards');
    expect(why).toContain('shorter list');
    expect(why).not.toContain('a change to what ranking requires, not');
  });

  // And the real shape of 2026-09-11, when the two-publisher rule came in:
  // 111 models lost their rank with their coverage untouched.
  it('blames the rule when the boards held, which is what it used to always say', () => {
    const from = snap(
      '2026-09-10',
      many(30, (i) => i + 1, 3),
    );
    const to = snap(
      '2026-09-11',
      many(30, (i) => (i < 6 ? i + 1 : null), 3),
    );
    const shift = coverageShift(from, to);
    expect(shift).toEqual({ lost: 0, gained: 0 });
    expect(massMoveCause('left', 24, shift.lost, [])).toBe(
      'A whole group moving together is a change to what ranking requires, not to the models: the method is on the index page.',
    );
  });

  it('still names a board that stopped answering altogether', () => {
    expect(massMoveCause('left', 24, 0, ['terminal-bench'])).toContain(
      'which boards answered',
    );
  });

  it('reads a mass arrival the other way round', () => {
    const why = massMoveCause('entered', 12, 40, []);
    expect(why).toContain('more boards');
    expect(why).toContain('longer list');
  });
});
