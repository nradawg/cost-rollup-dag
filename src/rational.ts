/**
 * Exact rational arithmetic over bigint, plus integer apportionment.
 *
 * Cost rollup divides: a span with three parents hands each parent a third of
 * what it accumulated. Doing that in floating point is where the "few percent"
 * gap comes from, because the error is not random. Every division of a shared
 * node rounds the same direction for the same denominators, so the drift
 * compounds with the number of shared nodes instead of cancelling out. One hot
 * cache entry with hundreds of consumers is exactly the case where it stops
 * being invisible. Rationals over bigint remove the question entirely: the
 * rollup is exact until the single moment it is rounded for display.
 */

/** A fraction in lowest terms with a positive denominator. */
export interface Rational {
  readonly n: bigint;
  readonly d: bigint;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function rational(n: bigint, d: bigint = 1n): Rational {
  if (d === 0n) {
    throw new RangeError(
      'A rational cannot have a zero denominator. This is an internal error in cost-rollup-dag, not a problem with your graph. Please report the graph that produced it.',
    );
  }
  let num = n;
  let den = d;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const g = gcd(num, den);
  return { n: num / g, d: den / g };
}

export const ZERO: Rational = { n: 0n, d: 1n };

export function ratAdd(a: Rational, b: Rational): Rational {
  // Going through the gcd of the denominators keeps the common denominator at
  // the lcm rather than the product. Summing the children of a wide span
  // otherwise multiplies the denominator once per child, and the bigints grow
  // fast enough to dominate the runtime on real traces.
  const g = gcd(a.d, b.d);
  const lcm = (a.d / g) * b.d;
  return rational(a.n * (lcm / a.d) + b.n * (lcm / b.d), lcm);
}

export function ratDivInt(a: Rational, k: bigint): Rational {
  if (k === 0n) {
    throw new RangeError(
      'A rational cannot be divided by zero. This is an internal error in cost-rollup-dag, not a problem with your graph. Please report the graph that produced it.',
    );
  }
  return rational(a.n, a.d * k);
}

export function ratEqualsInt(a: Rational, k: bigint): boolean {
  return a.d === 1n && a.n === k;
}

function floorDiv(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d !== 0n && n < 0n !== d < 0n ? q - 1n : q;
}

/** Round to the nearest integer, halves away from zero. */
export function ratRound(a: Rational): bigint {
  if (a.n < 0n) return -floorDiv(2n * -a.n + a.d, 2n * a.d);
  return floorDiv(2n * a.n + a.d, 2n * a.d);
}

const SCALE = 1n << 53n;

/**
 * Convert to a double. Number(bigint) overflows to Infinity on the large
 * denominators that build up in deep graphs, so the integer part is converted
 * separately and the remainder is scaled into range before the division.
 */
export function ratToNumber(a: Rational): number {
  const q = floorDiv(a.n, a.d);
  const r = a.n - q * a.d;
  if (r === 0n) return Number(q);
  return Number(q) + Number((r * SCALE) / a.d) / Number(SCALE);
}

export interface Weighted {
  readonly key: string;
  readonly weight: bigint;
}

/**
 * Split `amount` into integer parts proportional to `weights` that sum to
 * exactly `amount`.
 *
 * Rounding each part on its own loses or invents units, which is how a total
 * ends up a few cents off the invoice for no visible reason. The largest
 * remainder method hands the leftover units to the parts that were cut the
 * hardest, and ties break on the key so two runs over the same graph produce
 * the same answer.
 */
export function apportion(amount: bigint, entries: readonly Weighted[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  let totalWeight = 0n;
  for (const e of entries) totalWeight += e.weight;
  if (totalWeight <= 0n) {
    throw new RangeError(
      'Cannot apportion a charge across consumers whose weights sum to zero. This is an internal error in cost-rollup-dag; the graph validator is supposed to reject that case first.',
    );
  }

  const remainders: { key: string; rem: bigint }[] = [];
  let assigned = 0n;
  for (const e of entries) {
    const scaled = amount * e.weight;
    const floor = scaled / totalWeight;
    out.set(e.key, floor);
    assigned += floor;
    if (e.weight > 0n) remainders.push({ key: e.key, rem: scaled % totalWeight });
  }

  let leftover = amount - assigned;
  if (leftover === 0n) return out;

  remainders.sort((x, y) => (x.rem === y.rem ? (x.key < y.key ? -1 : 1) : x.rem > y.rem ? -1 : 1));
  for (const r of remainders) {
    if (leftover === 0n) break;
    out.set(r.key, (out.get(r.key) ?? 0n) + 1n);
    leftover -= 1n;
  }
  return out;
}
