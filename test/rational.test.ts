import { describe, expect, it } from 'vitest';
import { apportion, ratToNumber, rational } from '../src/index.js';
import { ratAdd, ratDivInt, ratRound } from '../src/rational.js';

describe('rational', () => {
  it('reduces to lowest terms', () => {
    expect(rational(6n, 8n)).toEqual({ n: 3n, d: 4n });
  });

  it('moves a negative denominator onto the numerator', () => {
    expect(rational(3n, -4n)).toEqual({ n: -3n, d: 4n });
  });

  it('normalises zero to a denominator of one', () => {
    expect(rational(0n, 17n)).toEqual({ n: 0n, d: 1n });
  });

  it('refuses a zero denominator', () => {
    expect(() => rational(1n, 0n)).toThrow(/zero denominator/);
  });

  it('adds thirds back to exactly one', () => {
    const third = rational(1n, 3n);
    expect(ratAdd(ratAdd(third, third), third)).toEqual({ n: 1n, d: 1n });
  });

  it('uses the lcm of the denominators rather than the product', () => {
    expect(ratAdd(rational(1n, 2n), rational(1n, 4n))).toEqual({ n: 3n, d: 4n });
  });

  it('divides by an integer', () => {
    expect(ratDivInt(rational(1n, 2n), 3n)).toEqual({ n: 1n, d: 6n });
  });

  it('refuses division by zero', () => {
    expect(() => ratDivInt(rational(1n), 0n)).toThrow(/divided by zero/);
  });

  it('rounds halves away from zero', () => {
    expect(ratRound(rational(1n, 2n))).toBe(1n);
    expect(ratRound(rational(3n, 2n))).toBe(2n);
    expect(ratRound(rational(5n, 2n))).toBe(3n);
    expect(ratRound(rational(-1n, 2n))).toBe(-1n);
  });

  it('rounds toward the nearer integer', () => {
    expect(ratRound(rational(7n, 3n))).toBe(2n);
    expect(ratRound(rational(8n, 3n))).toBe(3n);
  });

  it('converts denominators too large for Number without producing NaN', () => {
    const huge = rational(3n * 10n ** 400n + 1n, 10n ** 400n);
    const value = ratToNumber(huge);
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeCloseTo(3, 10);
  });
});

describe('apportion', () => {
  it('splits an indivisible amount so the parts still sum to it', () => {
    const parts = apportion(10n, [
      { key: 'a', weight: 1n },
      { key: 'b', weight: 1n },
      { key: 'c', weight: 1n },
    ]);
    expect([...parts.values()].reduce((a, b) => a + b, 0n)).toBe(10n);
    expect([...parts.values()].sort()).toEqual([3n, 3n, 4n]);
  });

  it('breaks ties on the key so two runs agree', () => {
    const entries = [
      { key: 'b', weight: 1n },
      { key: 'a', weight: 1n },
      { key: 'c', weight: 1n },
    ];
    const first = apportion(10n, entries);
    const second = apportion(10n, [...entries].reverse());
    expect(first.get('a')).toBe(4n);
    expect(second.get('a')).toBe(4n);
  });

  it('splits in proportion to the weights', () => {
    const parts = apportion(100n, [
      { key: 'a', weight: 3n },
      { key: 'b', weight: 1n },
    ]);
    expect(parts.get('a')).toBe(75n);
    expect(parts.get('b')).toBe(25n);
  });

  it('gives nothing to a zero weight and never hands it a leftover unit', () => {
    const parts = apportion(7n, [
      { key: 'a', weight: 1n },
      { key: 'z', weight: 0n },
    ]);
    expect(parts.get('a')).toBe(7n);
    expect(parts.get('z')).toBe(0n);
  });

  it('refuses a consumer set whose weights all vanish', () => {
    expect(() => apportion(5n, [{ key: 'a', weight: 0n }])).toThrow(/sum to zero/);
  });

  it('handles a zero amount', () => {
    const parts = apportion(0n, [
      { key: 'a', weight: 1n },
      { key: 'b', weight: 2n },
    ]);
    expect(parts.get('a')).toBe(0n);
    expect(parts.get('b')).toBe(0n);
  });

  it('conserves an awkward amount across many consumers', () => {
    const entries = Array.from({ length: 997 }, (_, i) => ({ key: `s${i}`, weight: BigInt(i % 7) }));
    entries.push({ key: 'anchor', weight: 1n });
    const parts = apportion(1_000_003n, entries);
    let sum = 0n;
    for (const v of parts.values()) sum += v;
    expect(sum).toBe(1_000_003n);
  });
});
