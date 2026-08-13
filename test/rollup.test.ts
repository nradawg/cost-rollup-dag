import { describe, expect, it } from 'vitest';
import { CostGraphError, combinedCost, rollup, type SpanGraph } from '../src/index.js';
import { cacheTrace, diamond } from './helpers.js';

const paid = (id: string, amount: number) => ({ id, role: 'paid' as const, amount, unit: 'u' });

describe('report basics', () => {
  it('reports a single span that paid once', () => {
    const report = rollup({ root: 'root', spans: [{ id: 'root', charges: [paid('r', 42)] }] });
    expect(report.total).toBe(42);
    expect(report.inheritedTotal).toBe(0);
    expect(report.unit).toBe('u');
    expect(report.split).toBe('equal');
    expect(report.spans.get('root')?.paid).toBe(42);
    expect(report.spans.get('root')?.subtreeUnique).toBe(42);
  });

  it('leaves the unit null when nothing was charged', () => {
    const report = rollup({ root: 'root', spans: [{ id: 'root' }] });
    expect(report.unit).toBeNull();
    expect(report.total).toBe(0);
  });

  it('lets the options supply a unit the charges omit', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [{ id: 'root', charges: [{ id: 'r', role: 'paid', amount: 5 }] }],
    };
    expect(rollup(graph, { unit: 'tokens' }).unit).toBe('tokens');
  });

  it('matches a plain post order sum when no work is shared', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a', 'b'], charges: [paid('r0', 5)] },
        { id: 'a', charges: [paid('ra', 10)] },
        { id: 'b', charges: [paid('rb', 20)] },
      ],
    };
    const report = rollup(graph);
    expect(report.total).toBe(35);
    expect(report.spans.get('root')?.subtreeUnique).toBe(35);
    expect(report.spans.get('a')?.subtreeUnique).toBe(10);
    expect(report.spans.get('b')?.subtreeUnique).toBe(20);
  });

  it('keeps the per span shares summing to the total', () => {
    const report = rollup(diamond(101));
    let sum = 0;
    for (const span of report.spans.values()) sum += span.selfShare;
    expect(sum).toBe(report.total);
  });

  it('lands the rolled up share at the root exactly on the total', () => {
    const report = rollup(diamond(101));
    const root = report.spans.get('root');
    expect(root?.subtreeShareExact.d).toBe(1n);
    expect(root?.subtreeShareExact.n).toBe(BigInt(report.total));
    expect(root?.subtreeShare).toBe(report.total);
  });

  it('sorts consumers and reachable charges so two runs agree', () => {
    const report = rollup(cacheTrace);
    expect(report.charges.get('req-1')?.consumers).toEqual(['retry', 'search']);
    expect(report.spans.get('root')?.reachableCharges).toEqual(['req-1', 'req-2']);
  });

  it('names the payer on every charge it can', () => {
    const report = rollup(cacheTrace);
    expect(report.charges.get('req-1')?.payer).toBe('search');
    expect(report.charges.get('req-1')?.inherited).toBe(false);
  });

  it('makes each charge shares map sum to the charge amount', () => {
    const report = rollup(cacheTrace);
    for (const charge of report.charges.values()) {
      let sum = 0;
      for (const part of charge.shares.values()) sum += part;
      expect(sum).toBe(charge.amount);
    }
  });
});

describe('split policies', () => {
  it('splits a shared charge evenly by default', () => {
    const report = rollup(cacheTrace);
    expect(report.charges.get('req-1')?.shares.get('search')).toBe(500);
    expect(report.charges.get('req-1')?.shares.get('retry')).toBe(500);
  });

  it('gives the payer everything under the payer split', () => {
    const report = rollup(cacheTrace, { split: 'payer' });
    expect(report.charges.get('req-1')?.shares.get('search')).toBe(1000);
    expect(report.charges.get('req-1')?.shares.get('retry')).toBe(0);
    expect(report.total).toBe(1050);
  });

  it('splits by weight when asked', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', weight: 3, children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', weight: 1, charges: [{ id: 'r', role: 'reused' }] },
      ],
    };
    const report = rollup(graph, { split: 'weighted' });
    expect(report.charges.get('r')?.shares.get('root')).toBe(75);
    expect(report.charges.get('r')?.shares.get('a')).toBe(25);
  });

  it('treats a missing weight as one', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', charges: [{ id: 'r', role: 'reused' }] },
      ],
    };
    expect(rollup(graph, { split: 'weighted' }).charges.get('r')?.shares.get('a')).toBe(50);
  });

  it('leaves the total alone whichever split is chosen', () => {
    const totals = (['equal', 'payer', 'weighted'] as const).map((split) => rollup(diamond(101), { split }).total);
    expect(new Set(totals).size).toBe(1);
  });
});

describe('inherited charges', () => {
  const graph: SpanGraph = {
    root: 'root',
    spans: [
      { id: 'root', children: ['warm'] },
      {
        id: 'warm',
        charges: [
          { id: 'prior-write', role: 'inherited', amount: 800, unit: 'u' },
          paid('read', 50),
        ],
      },
    ],
  };

  it('keeps an inherited charge out of the trace total', () => {
    const report = rollup(graph);
    expect(report.total).toBe(50);
  });

  it('reports the inherited amount beside the total rather than inside it', () => {
    const report = rollup(graph);
    expect(report.inheritedTotal).toBe(800);
    expect(report.spans.get('warm')?.subtreeInherited).toBe(800);
    expect(report.spans.get('root')?.subtreeInherited).toBe(800);
  });

  it('records no payer for an inherited charge', () => {
    const report = rollup(graph);
    expect(report.charges.get('prior-write')?.payer).toBeNull();
    expect(report.charges.get('prior-write')?.inherited).toBe(true);
    expect(report.spans.get('warm')?.paid).toBe(50);
  });

  it('still attributes an inherited charge under the payer split, which has no payer to use', () => {
    const report = rollup(graph, { split: 'payer' });
    expect(report.spans.get('warm')?.inheritedSelfShare).toBe(800);
    expect(report.inheritedTotal).toBe(800);
  });

  it('lets two spans share one inherited charge without counting it twice', () => {
    const shared: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a', 'b'] },
        { id: 'a', charges: [{ id: 'prior', role: 'inherited', amount: 300, unit: 'u' }] },
        { id: 'b', charges: [{ id: 'prior', role: 'inherited', amount: 300, unit: 'u' }] },
      ],
    };
    const report = rollup(shared);
    expect(report.inheritedTotal).toBe(300);
    expect(report.spans.get('a')?.inheritedSelfShare).toBe(150);
    expect(report.spans.get('b')?.inheritedSelfShare).toBe(150);
  });
});

describe('combinedCost', () => {
  it('counts work two subtrees share exactly once', () => {
    const report = rollup(diamond(100));
    const a = report.spans.get('a')?.subtreeUnique ?? 0;
    const b = report.spans.get('b')?.subtreeUnique ?? 0;
    expect(a + b).toBe(230);
    expect(combinedCost(report, ['a', 'b']).total).toBe(130);
  });

  it('separates inherited from paid in a combined figure', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'] },
        {
          id: 'a',
          charges: [paid('r', 10), { id: 'prior', role: 'inherited', amount: 90, unit: 'u' }],
        },
      ],
    };
    expect(combinedCost(rollup(graph), ['a'])).toEqual({ total: 10, inherited: 90 });
  });

  it('refuses a span id that is not in the report', () => {
    const report = rollup(diamond());
    expect(() => combinedCost(report, ['nope'])).toThrow(CostGraphError);
  });

  it('returns zero for an empty selection', () => {
    expect(combinedCost(rollup(diamond()), [])).toEqual({ total: 0, inherited: 0 });
  });
});
