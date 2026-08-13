import type { SpanGraph, SpanId, SpanInput } from '../src/index.js';

/**
 * The implementation this module exists to replace: a post order sum where a
 * span's cost is its own charges plus the cost of everything under it, and a
 * span that only reused a charge contributes nothing.
 *
 * Both halves of that are wrong once work is shared, and the tests use this to
 * show it rather than describing it.
 */
export function naiveSubtreeTotals(graph: SpanGraph): Map<SpanId, number> {
  const byId = new Map<SpanId, SpanInput>(graph.spans.map((s) => [s.id, s]));
  const memo = new Map<SpanId, number>();

  const walk = (id: SpanId): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const span = byId.get(id) as SpanInput;
    let sum = 0;
    for (const charge of span.charges ?? []) sum += charge.amount ?? 0;
    for (const child of span.children ?? []) sum += walk(child);
    memo.set(id, sum);
    return sum;
  };

  for (const span of graph.spans) walk(span.id);
  return memo;
}

/** The same rollup this module performs, done in floating point. */
export function floatRollup(graph: SpanGraph, selfCost: ReadonlyMap<SpanId, number>): number {
  const byId = new Map<SpanId, SpanInput>(graph.spans.map((s) => [s.id, s]));
  const indegree = new Map<SpanId, number>(graph.spans.map((s) => [s.id, 0]));
  for (const span of graph.spans) {
    for (const child of span.children ?? []) indegree.set(child, (indegree.get(child) ?? 0) + 1);
  }

  const memo = new Map<SpanId, number>();
  const walk = (id: SpanId): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const span = byId.get(id) as SpanInput;
    let sum = selfCost.get(id) ?? 0;
    for (const child of span.children ?? []) sum += walk(child) / (indegree.get(child) ?? 1);
    memo.set(id, sum);
    return sum;
  };
  return walk(graph.root);
}

/** root -> search paid, retry reused the same payment and paid a small read of its own. */
export const cacheTrace: SpanGraph = {
  root: 'root',
  spans: [
    { id: 'root', children: ['search', 'retry'] },
    { id: 'search', charges: [{ id: 'req-1', role: 'paid', amount: 1000, unit: 'usd-micros' }] },
    {
      id: 'retry',
      charges: [
        { id: 'req-1', role: 'reused' },
        { id: 'req-2', role: 'paid', amount: 50, unit: 'usd-micros' },
      ],
    },
  ],
};

/** Two branches whose child span is literally the same node. */
export function diamond(sharedAmount = 100): SpanGraph {
  return {
    root: 'root',
    spans: [
      { id: 'root', children: ['a', 'b'], charges: [{ id: 'r0', role: 'paid', amount: 1, unit: 'u' }] },
      { id: 'a', children: ['c'], charges: [{ id: 'ra', role: 'paid', amount: 10, unit: 'u' }] },
      { id: 'b', children: ['c'], charges: [{ id: 'rb', role: 'paid', amount: 20, unit: 'u' }] },
      { id: 'c', charges: [{ id: 'rc', role: 'paid', amount: sharedAmount, unit: 'u' }] },
    ],
  };
}

/** One payment consumed by `n` sibling spans, which is the hot cache entry case. */
export function hotCache(n: number, amount: number): SpanGraph {
  const spans: SpanInput[] = [
    { id: 'root', children: Array.from({ length: n }, (_, i) => `s${i}`) },
    {
      id: 's0',
      charges: [{ id: 'hot', role: 'paid', amount, unit: 'u' }],
    },
  ];
  for (let i = 1; i < n; i += 1) {
    spans.push({ id: `s${i}`, charges: [{ id: 'hot', role: 'reused' }] });
  }
  return { root: 'root', spans };
}

/**
 * `levels` stacked joins, each one a span shared by `width` parents. Every
 * shared node divides by `width` on the way up, which is where a floating point
 * rollup starts losing money.
 */
export function sharedLadder(width: number, levels: number, amount: number): SpanGraph {
  const spans: SpanInput[] = [];
  const fan = (prefix: string): string[] =>
    Array.from({ length: width }, (_, j) => `${prefix}_${j}`);

  spans.push({ id: 'root', children: fan('p0') });
  for (let i = 0; i < levels; i += 1) {
    for (const p of fan(`p${i}`)) spans.push({ id: p, children: [`s${i}`] });
    const last = i === levels - 1;
    spans.push({
      id: `s${i}`,
      children: last ? [] : fan(`p${i + 1}`),
      charges: last ? [{ id: 'deep', role: 'paid', amount, unit: 'u' }] : [],
    });
  }
  return { root: 'root', spans };
}
