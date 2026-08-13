import { describe, expect, it } from 'vitest';
import { CostGraphError, rollup, type SpanGraph } from '../src/index.js';

function expectCode(graph: SpanGraph, code: string, options?: Parameters<typeof rollup>[1]): CostGraphError {
  try {
    rollup(graph, options);
  } catch (err) {
    expect(err).toBeInstanceOf(CostGraphError);
    const e = err as CostGraphError;
    expect(e.code).toBe(code);
    // Every message is meant to say what to do next, not just what broke.
    expect(e.message.length).toBeGreaterThan(80);
    return e;
  }
  throw new Error(`expected ${code} but the rollup succeeded`);
}

const paid = (id: string, amount: number) => ({ id, role: 'paid' as const, amount, unit: 'u' });

describe('structural refusals', () => {
  it('refuses a graph with no spans', () => {
    expectCode({ root: 'root', spans: [] }, 'EMPTY_GRAPH');
  });

  it('refuses a root that is not in the graph', () => {
    expectCode({ root: 'missing', spans: [{ id: 'root' }] }, 'ROOT_NOT_FOUND');
  });

  it('refuses a root id that is not a string', () => {
    expectCode({ root: 7 as unknown as string, spans: [{ id: 'root' }] }, 'INVALID_ID');
  });

  it('refuses an empty span id', () => {
    expectCode({ root: 'root', spans: [{ id: 'root' }, { id: '' }] }, 'INVALID_ID');
  });

  it('refuses a duplicate span id', () => {
    expectCode({ root: 'root', spans: [{ id: 'root' }, { id: 'root' }] }, 'DUPLICATE_SPAN');
  });

  it('refuses an edge to a span that does not exist', () => {
    expectCode({ root: 'root', spans: [{ id: 'root', children: ['ghost'] }] }, 'UNKNOWN_SPAN');
  });

  it('refuses a children field that is not an array', () => {
    const graph = { root: 'root', spans: [{ id: 'root', children: 'a' as unknown as string[] }] };
    expectCode(graph, 'UNKNOWN_SPAN');
  });

  it('refuses the same edge listed twice, because it would halve the parent share', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [{ id: 'root', children: ['a', 'a'] }, { id: 'a' }],
    };
    expectCode(graph, 'DUPLICATE_EDGE');
  });

  it('refuses a cycle and names the path', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'] },
        { id: 'a', children: ['b'] },
        { id: 'b', children: ['a'] },
      ],
    };
    const err = expectCode(graph, 'CYCLE');
    expect(err.path).toEqual(['a', 'b', 'a']);
  });

  it('refuses a self loop', () => {
    const graph: SpanGraph = { root: 'root', spans: [{ id: 'root', children: ['root'] }] };
    const err = expectCode(graph, 'CYCLE');
    expect(err.path).toEqual(['root', 'root']);
  });

  it('refuses a span that the root cannot reach', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [{ id: 'root' }, { id: 'orphan', charges: [paid('r', 500)] }],
    };
    const err = expectCode(graph, 'UNREACHABLE_SPAN');
    expect(err.spanId).toBe('orphan');
  });

  it('accepts a diamond, which is a shared child rather than a cycle', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a', 'b'] },
        { id: 'a', children: ['c'] },
        { id: 'b', children: ['c'] },
        { id: 'c' },
      ],
    };
    expect(rollup(graph).total).toBe(0);
  });

  it('survives a chain deep enough to overflow a recursive walk', () => {
    const depth = 60_000;
    const spans = Array.from({ length: depth }, (_, i) => ({
      id: `s${i}`,
      children: i === depth - 1 ? [] : [`s${i + 1}`],
    }));
    expect(rollup({ root: 's0', spans }).total).toBe(0);
  });
});

describe('charge refusals', () => {
  const wrap = (charges: unknown[]): SpanGraph => ({
    root: 'root',
    spans: [{ id: 'root', charges: charges as never }],
  });

  it('refuses an empty charge id', () => {
    expectCode(wrap([{ id: '', role: 'paid', amount: 1, unit: 'u' }]), 'INVALID_ID');
  });

  it('refuses a role it does not recognise', () => {
    expectCode(wrap([{ id: 'r', role: 'free', amount: 1, unit: 'u' }]), 'INVALID_ROLE');
  });

  it('refuses a missing role rather than assuming the span paid', () => {
    expectCode(wrap([{ id: 'r', amount: 1, unit: 'u' }]), 'INVALID_ROLE');
  });

  it('refuses the same charge referenced twice by one span', () => {
    expectCode(wrap([paid('r', 1), { id: 'r', role: 'reused' }]), 'DUPLICATE_CHARGE_REF');
  });

  it('refuses a paid charge with no amount', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', unit: 'u' }]), 'MISSING_AMOUNT');
  });

  it('refuses an inherited charge with no amount', () => {
    expectCode(wrap([{ id: 'r', role: 'inherited', unit: 'u' }]), 'MISSING_AMOUNT');
  });

  it('refuses an amount on a reusing span, which would be a second opinion on the price', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', charges: [{ id: 'r', role: 'reused', amount: 100, unit: 'u' }] },
      ],
    };
    expectCode(graph, 'UNEXPECTED_AMOUNT');
  });

  it('refuses a fractional amount', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', amount: 12.5, unit: 'u' }]), 'INVALID_AMOUNT');
  });

  it('refuses a negative amount', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', amount: -1, unit: 'u' }]), 'INVALID_AMOUNT');
  });

  it('refuses NaN, which would otherwise poison every comparison downstream', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', amount: Number.NaN, unit: 'u' }]), 'INVALID_AMOUNT');
  });

  it('refuses Infinity', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', amount: Infinity, unit: 'u' }]), 'INVALID_AMOUNT');
  });

  it('refuses a charge with no unit anywhere', () => {
    expectCode(wrap([{ id: 'r', role: 'paid', amount: 1 }]), 'MISSING_UNIT');
  });

  it('refuses two units in one graph', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [paid('r', 1)] },
        { id: 'a', charges: [{ id: 'r2', role: 'paid', amount: 1, unit: 'tokens' }] },
      ],
    };
    expectCode(graph, 'MIXED_UNITS');
  });

  it('refuses a charge whose unit disagrees with the declared unit', () => {
    expectCode(wrap([paid('r', 1)]), 'MIXED_UNITS', { unit: 'tokens' });
  });

  it('refuses an empty declared unit', () => {
    expectCode(wrap([paid('r', 1)]), 'MISSING_UNIT', { unit: '' });
  });

  it('refuses two spans claiming to have paid the same charge', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', charges: [paid('r', 100)] },
      ],
    };
    const err = expectCode(graph, 'AMBIGUOUS_PAYER');
    expect(err.chargeId).toBe('r');
  });

  it('refuses two inherited declarations that disagree on the amount', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [{ id: 'r', role: 'inherited', amount: 100, unit: 'u' }] },
        { id: 'a', charges: [{ id: 'r', role: 'inherited', amount: 250, unit: 'u' }] },
      ],
    };
    expectCode(graph, 'CONFLICTING_AMOUNT');
  });

  it('refuses a reuse with no payer in the graph', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'] },
        { id: 'a', charges: [{ id: 'r', role: 'reused' }] },
      ],
    };
    const err = expectCode(graph, 'ORPHAN_REUSE');
    expect(err.message).toMatch(/inherited/);
  });

  it('refuses an inherited charge that a span in the graph actually paid', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', charges: [{ id: 'r', role: 'inherited', amount: 100, unit: 'u' }] },
      ],
    };
    expectCode(graph, 'INHERITED_PAID_LOCALLY');
  });
});

describe('option refusals', () => {
  it('refuses a split policy it does not recognise', () => {
    const graph: SpanGraph = { root: 'root', spans: [{ id: 'root' }] };
    expectCode(graph, 'INVALID_POLICY', { split: 'first' as never });
  });

  it('refuses a fractional weight', () => {
    const graph: SpanGraph = { root: 'root', spans: [{ id: 'root', weight: 0.75 }] };
    expectCode(graph, 'INVALID_WEIGHT');
  });

  it('refuses a negative weight', () => {
    const graph: SpanGraph = { root: 'root', spans: [{ id: 'root', weight: -2 }] };
    expectCode(graph, 'INVALID_WEIGHT');
  });

  it('refuses a weighted split where every consumer weighs zero', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [{ id: 'root', weight: 0, charges: [paid('r', 100)] }],
    };
    expectCode(graph, 'ZERO_WEIGHT_SET', { split: 'weighted' });
  });

  it('accepts a zero weight when some other consumer carries a positive one', () => {
    const graph: SpanGraph = {
      root: 'root',
      spans: [
        { id: 'root', weight: 0, children: ['a'], charges: [paid('r', 100)] },
        { id: 'a', weight: 1, charges: [{ id: 'r', role: 'reused' }] },
      ],
    };
    const report = rollup(graph, { split: 'weighted' });
    expect(report.spans.get('a')?.selfShare).toBe(100);
    expect(report.spans.get('root')?.selfShare).toBe(0);
  });
});
