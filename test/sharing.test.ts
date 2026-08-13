import { describe, expect, it } from 'vitest';
import { CostGraphError, combinedCost, rollup, type CostReport, type SpanGraph } from '../src/index.js';
import { cacheTrace, diamond, floatRollup, hotCache, naiveSubtreeTotals, sharedLadder } from './helpers.js';

/** The invoice: every distinct payment in the graph, added up once each. */
function invoice(report: CostReport): number {
  let sum = 0;
  for (const charge of report.charges.values()) if (!charge.inherited) sum += charge.amount;
  return sum;
}

describe('a shared child is not two children', () => {
  it('makes a post order sum exceed the invoice', () => {
    const graph = diamond(100);
    const naive = naiveSubtreeTotals(graph);
    const report = rollup(graph);

    expect(naive.get('root')).toBe(231);
    expect(report.total).toBe(131);
    expect(naive.get('root')).toBeGreaterThan(report.total);
  });

  it('counts the shared payment once no matter how many routes reach it', () => {
    const report = rollup(diamond(100));
    expect(report.spans.get('root')?.subtreeUnique).toBe(131);
    expect(report.total).toBe(invoice(report));
  });

  it('reports the overlap instead of hiding it inside the sibling numbers', () => {
    const report = rollup(diamond(100));
    const a = report.spans.get('a')?.subtreeUnique ?? 0;
    const b = report.spans.get('b')?.subtreeUnique ?? 0;
    const together = combinedCost(report, ['a', 'b']).total;
    expect(a + b - together).toBe(100);
  });

  it('splits a shared span across its parents so sibling subtrees still add up', () => {
    const report = rollup(diamond(100));
    const a = report.spans.get('a')?.subtreeShare ?? 0;
    const b = report.spans.get('b')?.subtreeShare ?? 0;
    const root = report.spans.get('root');
    expect(a).toBe(60);
    expect(b).toBe(70);
    expect((root?.selfShare ?? 0) + a + b).toBe(report.total);
  });

  it('keeps an odd split exact rather than rounding it away', () => {
    const report = rollup(diamond(101));
    expect(report.spans.get('a')?.subtreeShareExact).toEqual({ n: 121n, d: 2n });
    expect(report.spans.get('b')?.subtreeShareExact).toEqual({ n: 141n, d: 2n });
    expect(report.spans.get('root')?.subtreeShareExact).toEqual({ n: 132n, d: 1n });
    expect(report.total).toBe(132);
  });

  it('scales the double count with the number of parents', () => {
    const fanout = 300;
    const spans = [
      { id: 'root', children: Array.from({ length: fanout }, (_, i) => `p${i}`) },
      { id: 'shared', charges: [{ id: 'memo', role: 'paid' as const, amount: 999_997, unit: 'u' }] },
      ...Array.from({ length: fanout }, (_, i) => ({ id: `p${i}`, children: ['shared'] })),
    ];
    const graph: SpanGraph = { root: 'root', spans };

    expect(naiveSubtreeTotals(graph).get('root')).toBe(999_997 * fanout);
    const report = rollup(graph);
    expect(report.total).toBe(999_997);
    expect(report.spans.get('root')?.subtreeShare).toBe(999_997);
  });
});

describe('a cache hit is not free work', () => {
  it('shows the reusing span nothing under a post order sum', () => {
    const naive = naiveSubtreeTotals(cacheTrace);
    expect(naive.get('retry')).toBe(50);
    expect(naive.get('search')).toBe(1000);
  });

  it('puts the reusing span on the hook for its share of what it consumed', () => {
    const report = rollup(cacheTrace);
    expect(report.spans.get('search')?.selfShare).toBe(500);
    expect(report.spans.get('retry')?.selfShare).toBe(550);
    expect(report.total).toBe(1050);
  });

  it('never lets the trace total exceed what was actually paid', () => {
    const report = rollup(cacheTrace);
    expect(report.total).toBe(invoice(report));
  });

  it('offers the charge-the-payer rule as a named choice rather than a default', () => {
    const byPayer = rollup(cacheTrace, { split: 'payer' });
    expect(byPayer.split).toBe('payer');
    expect(byPayer.spans.get('retry')?.selfShare).toBe(50);
    expect(rollup(cacheTrace).spans.get('retry')?.selfShare).toBe(550);
  });

  it('still records who paid, whichever split is in use', () => {
    for (const split of ['equal', 'payer', 'weighted'] as const) {
      const report = rollup(cacheTrace, { split });
      expect(report.spans.get('search')?.paid).toBe(1000);
      expect(report.spans.get('retry')?.paid).toBe(50);
    }
  });

  it('refuses a tracer that books the same payment on both spans', () => {
    const doubleBooked: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['search', 'retry'] },
        { id: 'search', charges: [{ id: 'req-1', role: 'paid', amount: 1000, unit: 'u' }] },
        { id: 'retry', charges: [{ id: 'req-1', role: 'paid', amount: 1000, unit: 'u' }] },
      ],
    };
    expect(() => rollup(doubleBooked)).toThrow(CostGraphError);
    expect(() => rollup(doubleBooked)).toThrow(/two payers/);
  });
});

describe('one hot entry shared by hundreds of spans', () => {
  const consumers = 337;
  const amount = 1_000_003;
  const graph = hotCache(consumers, amount);

  it('holds the total at the amount that was actually paid', () => {
    expect(rollup(graph).total).toBe(amount);
  });

  it('keeps the shares summing to the payment with no drift', () => {
    const report = rollup(graph);
    let sum = 0;
    for (const span of report.spans.values()) sum += span.selfShare;
    expect(sum).toBe(amount);
  });

  it('gives every consumer a share instead of leaving all but one at zero', () => {
    const report = rollup(graph);
    const shares = [...(report.charges.get('hot')?.shares.values() ?? [])];
    expect(shares).toHaveLength(consumers);
    expect(shares.every((s) => s > 0)).toBe(true);
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
  });

  it('leaves the naive view with a single outlier and hundreds of free spans', () => {
    const naive = naiveSubtreeTotals(graph);
    expect(naive.get('s0')).toBe(amount);
    expect(naive.get('s1')).toBe(0);
    expect(naive.get('s336')).toBe(0);
  });

  it('agrees between the rolled up share and the total at the root', () => {
    const report = rollup(graph);
    expect(report.spans.get('root')?.subtreeShareExact).toEqual({ n: BigInt(amount), d: 1n });
  });
});

describe('exact arithmetic through repeated division', () => {
  const width = 7;
  const levels = 9;
  const amount = 1_000_003;
  const graph = sharedLadder(width, levels, amount);

  it('lands the root exactly on the total after nine seven way splits', () => {
    const report = rollup(graph);
    expect(report.total).toBe(amount);
    expect(report.spans.get('root')?.subtreeShareExact).toEqual({ n: BigInt(amount), d: 1n });
  });

  it('loses money when the same rollup is done in floating point', () => {
    const report = rollup(graph);
    const selfCost = new Map<string, number>();
    for (const span of report.spans.values()) selfCost.set(span.id, span.selfShare);
    const drifted = floatRollup(graph, selfCost);
    expect(drifted).not.toBe(amount);
    expect(Math.abs(drifted - amount)).toBeLessThan(1);
  });

  it('carries the fraction down to the leaf without rounding on the way', () => {
    const report = rollup(graph);
    const leaf = report.spans.get(`s${levels - 1}`);
    expect(leaf?.subtreeShareExact).toEqual({ n: BigInt(amount), d: 1n });
    const above = report.spans.get(`p${levels - 1}_0`);
    expect(above?.subtreeShareExact.d).toBe(BigInt(width));
  });

  it('keeps the distinct reachable charge at the paid amount everywhere it appears', () => {
    const report = rollup(graph);
    for (const span of report.spans.values()) {
      expect(span.subtreeUnique).toBe(amount);
    }
  });
});

describe('a producer that belongs to another trace', () => {
  const graph: SpanGraph = {
    root: 'root',
    spans: [
      { id: 'root', children: ['a', 'b'] },
      {
        id: 'a',
        charges: [
          { id: 'prior-prompt', role: 'inherited', amount: 40_000, unit: 'u' },
          { id: 'a-read', role: 'paid', amount: 400, unit: 'u' },
        ],
      },
      {
        id: 'b',
        charges: [
          { id: 'prior-prompt', role: 'inherited', amount: 40_000, unit: 'u' },
          { id: 'b-read', role: 'paid', amount: 400, unit: 'u' },
        ],
      },
    ],
  };

  it('keeps money an earlier trace paid out of this trace total', () => {
    const report = rollup(graph);
    expect(report.total).toBe(800);
    expect(report.inheritedTotal).toBe(40_000);
  });

  it('would have been counted as spend by a post order sum', () => {
    expect(naiveSubtreeTotals(graph).get('root')).toBe(80_800);
  });

  it('does not report the consuming spans as free either', () => {
    const report = rollup(graph);
    expect(report.spans.get('a')?.inheritedSelfShare).toBe(20_000);
    expect(report.spans.get('b')?.inheritedSelfShare).toBe(20_000);
  });

  it('refuses to guess when the producing span is simply missing', () => {
    const ambiguous: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'] },
        { id: 'a', charges: [{ id: 'prior-prompt', role: 'reused' }] },
      ],
    };
    expect(() => rollup(ambiguous)).toThrow(/no span in this graph paid for it/);
  });

  it('separates the two buckets in the rolled up numbers', () => {
    const report = rollup(graph);
    expect(report.spans.get('root')?.subtreeShare).toBe(800);
    expect(report.spans.get('root')?.subtreeInherited).toBe(40_000);
  });
});

describe('memoized subtree reached through two callers', () => {
  const graph: SpanGraph = {
    root: 'root',
    spans: [
      { id: 'root', children: ['plan', 'verify'], charges: [{ id: 'plan-call', role: 'paid', amount: 900, unit: 'u' }] },
      { id: 'plan', children: ['tool'] },
      { id: 'verify', children: ['tool'], charges: [{ id: 'verify-call', role: 'paid', amount: 300, unit: 'u' }] },
      { id: 'tool', children: ['embed'], charges: [{ id: 'tool-call', role: 'paid', amount: 600, unit: 'u' }] },
      { id: 'embed', charges: [{ id: 'embed-call', role: 'paid', amount: 60, unit: 'u' }] },
    ],
  };

  it('counts the memoized subtree once in the trace total', () => {
    expect(rollup(graph).total).toBe(1860);
  });

  it('would be reported as 2520 by a post order sum', () => {
    expect(naiveSubtreeTotals(graph).get('root')).toBe(2520);
  });

  it('splits the memoized subtree evenly between the two callers', () => {
    const report = rollup(graph);
    expect(report.spans.get('plan')?.subtreeShare).toBe(330);
    expect(report.spans.get('verify')?.subtreeShare).toBe(630);
  });

  it('reports the same subtree cost from either caller when asked what it cost', () => {
    const report = rollup(graph);
    expect(report.spans.get('plan')?.subtreeUnique).toBe(660);
    expect(combinedCost(report, ['plan', 'verify']).total).toBe(960);
  });

  it('leaves the deep shared leaf reachable from every ancestor', () => {
    const report = rollup(graph);
    expect(report.spans.get('plan')?.reachableCharges).toEqual(['embed-call', 'tool-call']);
    expect(report.spans.get('root')?.reachableCharges).toHaveLength(4);
  });
});
