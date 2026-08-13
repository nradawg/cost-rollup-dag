import { compile, type ChargeRecord, type CompiledGraph, type CompiledSpan } from './compile.js';
import {
  apportion,
  ratAdd,
  ratDivInt,
  ratEqualsInt,
  ratRound,
  ratToNumber,
  rational,
  type Rational,
  type Weighted,
} from './rational.js';
import {
  fail,
  type ChargeCost,
  type ChargeId,
  type CostReport,
  type RollupOptions,
  type SpanCost,
  type SpanGraph,
  type SpanId,
  type SplitPolicy,
} from './types.js';

const POLICIES: readonly SplitPolicy[] = ['equal', 'payer', 'weighted'];

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

// The label is passed in pieces rather than as a finished string because this
// runs several times per span, and building a message that is almost never
// thrown is measurable on a large trace.
function toSafeNumber(value: bigint, kind: string, where: string): number {
  if (value > MAX || value < -MAX) {
    fail('TOTAL_TOO_LARGE', `The ${kind} of "${where}" is ${value}, which is outside the range JavaScript numbers represent exactly. Past that point addition starts skipping integers, so the reported total would be wrong in a way no assertion in this module can catch. Use a coarser billing unit, for example micro dollars instead of nano dollars.`);
  }
  return Number(value);
}

/**
 * Decide how one charge is divided among the spans that reference it.
 *
 * The reflexive rule, charge whoever paid, is available as `payer` and it does
 * reconcile against an invoice. It is still the wrong default: a span that hit
 * a warm cache shows nothing, so the number says the retrieval was free when
 * what actually happened is that an earlier span bought the result on its
 * behalf. `equal` puts every consumer of the payment on the hook for a piece of
 * it, which is why a hot cache entry shared by hundreds of spans shows up on
 * all of them instead of as one enormous outlier.
 */
function weightsFor(charge: ChargeRecord, graph: CompiledGraph, split: SplitPolicy): Weighted[] {
  // An inherited charge has no payer in this graph, so `payer` has nobody to
  // charge and falls back to the consumers. Dropping it instead would leave the
  // inherited column disagreeing with the per span numbers underneath it.
  const effective = split === 'payer' && charge.payer === null ? 'equal' : split;

  if (effective === 'payer') {
    return charge.consumers.map((id) => ({ key: id, weight: id === charge.payer ? 1n : 0n }));
  }
  if (effective === 'equal') {
    return charge.consumers.map((id) => ({ key: id, weight: 1n }));
  }

  const weights = charge.consumers.map((id) => ({
    key: id,
    weight: (graph.spans.get(id) as CompiledSpan).weight,
  }));
  let total = 0n;
  for (const w of weights) total += w.weight;
  if (total === 0n) {
    fail(
      'ZERO_WEIGHT_SET',
      `Charge "${charge.id}" is referenced only by spans whose weights are all zero, so the weighted split has no one to divide it among. Silently dropping the charge would make the per span shares stop summing to the total. Give at least one of the spans ${charge.consumers.map((c) => `"${c}"`).join(', ')} a positive weight, or roll up with the "equal" split.`,
      { chargeId: charge.id },
    );
  }
  return weights;
}

/**
 * Distinct charges reachable from each span.
 *
 * This is the piece a post-order sum gets wrong. Summing children sums paths,
 * and in a graph where work is shared there are more paths to a charge than
 * there are charges. Taking the union of charge ids counts the payment once no
 * matter how many routes lead to it.
 */
function reachableCharges(graph: CompiledGraph): Map<SpanId, Set<ChargeId>> {
  const sets = new Map<SpanId, Set<ChargeId>>();
  for (let i = graph.order.length - 1; i >= 0; i -= 1) {
    const id = graph.order[i] as SpanId;
    const span = graph.spans.get(id) as CompiledSpan;

    // Cloning the largest child set and folding the rest in keeps the work
    // proportional to what is actually new at this level. Shared subtrees are
    // the common case here, and they are exactly what makes a naive clone of
    // every child expensive.
    let biggest: Set<ChargeId> | null = null;
    for (const child of span.children) {
      const s = sets.get(child) as Set<ChargeId>;
      if (biggest === null || s.size > biggest.size) biggest = s;
    }
    const own: Set<ChargeId> = biggest === null ? new Set() : new Set(biggest);
    for (const c of span.chargeIds) own.add(c);
    for (const child of span.children) {
      const s = sets.get(child) as Set<ChargeId>;
      if (s === biggest) continue;
      for (const c of s) own.add(c);
    }
    sets.set(id, own);
  }
  return sets;
}

export function rollup(graph: SpanGraph, options: RollupOptions = {}): CostReport {
  const split = options.split ?? 'equal';
  if (!POLICIES.includes(split)) {
    fail('INVALID_POLICY', `The split option is ${JSON.stringify(split)}, which is not "equal", "payer" or "weighted". These three attribute a shared charge to different spans and produce different per span numbers, so there is no safe choice to make on your behalf. Pass one of them, or omit the option to get "equal".`);
  }

  const compiled = compile(graph, options);

  let total = 0n;
  let inheritedTotal = 0n;
  for (const charge of compiled.charges.values()) {
    if (charge.inherited) inheritedTotal += charge.amount;
    else total += charge.amount;
  }

  // Per charge shares. Apportioning inside a charge rather than rounding each
  // span at the end is what makes the shares add back up to the amount exactly.
  const selfShare = new Map<SpanId, bigint>();
  const inheritedSelfShare = new Map<SpanId, bigint>();
  for (const id of compiled.order) {
    selfShare.set(id, 0n);
    inheritedSelfShare.set(id, 0n);
  }
  const chargeShares = new Map<ChargeId, Map<SpanId, bigint>>();

  for (const charge of compiled.charges.values()) {
    const parts = apportion(charge.amount, weightsFor(charge, compiled, split));
    chargeShares.set(charge.id, parts);
    const bucket = charge.inherited ? inheritedSelfShare : selfShare;
    for (const [spanId, part] of parts) {
      bucket.set(spanId, (bucket.get(spanId) ?? 0n) + part);
    }
  }

  const reachable = reachableCharges(compiled);

  // Rollup through the graph. A span with more than one parent hands each of
  // them an equal fraction of what it accumulated, which is what keeps sibling
  // subtree numbers addable: the fractions a span sends up always sum to one,
  // so nothing is created or lost on the way to the root.
  const subtreeShare = new Map<SpanId, Rational>();
  const subtreeInheritedShare = new Map<SpanId, Rational>();
  for (let i = compiled.order.length - 1; i >= 0; i -= 1) {
    const id = compiled.order[i] as SpanId;
    const span = compiled.spans.get(id) as CompiledSpan;
    let acc = rational(selfShare.get(id) as bigint);
    let accInherited = rational(inheritedSelfShare.get(id) as bigint);
    for (const child of span.children) {
      const childSpan = compiled.spans.get(child) as CompiledSpan;
      const divisor = BigInt(childSpan.parents.length);
      acc = ratAdd(acc, ratDivInt(subtreeShare.get(child) as Rational, divisor));
      accInherited = ratAdd(
        accInherited,
        ratDivInt(subtreeInheritedShare.get(child) as Rational, divisor),
      );
    }
    subtreeShare.set(id, acc);
    subtreeInheritedShare.set(id, accInherited);
  }

  const spans = new Map<SpanId, SpanCost>();
  let selfShareSum = 0n;
  let inheritedShareSum = 0n;

  for (const id of compiled.order) {
    const span = compiled.spans.get(id) as CompiledSpan;
    const charges = reachable.get(id) as Set<ChargeId>;

    let unique = 0n;
    let inherited = 0n;
    for (const chargeId of charges) {
      const charge = compiled.charges.get(chargeId) as ChargeRecord;
      if (charge.inherited) inherited += charge.amount;
      else unique += charge.amount;
    }

    let paid = 0n;
    for (const chargeId of span.chargeIds) {
      const charge = compiled.charges.get(chargeId) as ChargeRecord;
      if (charge.payer === id) paid += charge.amount;
    }

    const self = selfShare.get(id) as bigint;
    const selfInherited = inheritedSelfShare.get(id) as bigint;
    selfShareSum += self;
    inheritedShareSum += selfInherited;

    const exact = subtreeShare.get(id) as Rational;
    spans.set(id, {
      id,
      paid: toSafeNumber(paid, 'amount paid at span', id),
      selfShare: toSafeNumber(self, 'share of span', id),
      subtreeUnique: toSafeNumber(unique, 'subtree total of span', id),
      subtreeShare: toSafeNumber(ratRound(exact), 'rolled up share of span', id),
      subtreeShareExact: exact,
      inheritedSelfShare: toSafeNumber(selfInherited, 'inherited share of span', id),
      subtreeInherited: toSafeNumber(inherited, 'inherited subtree total of span', id),
      reachableCharges: [...charges].sort(),
    });
  }

  const chargeReport = new Map<ChargeId, ChargeCost>();
  for (const charge of compiled.charges.values()) {
    const parts = chargeShares.get(charge.id) as Map<SpanId, bigint>;
    const shares = new Map<SpanId, number>();
    for (const [spanId, part] of parts) {
      shares.set(spanId, toSafeNumber(part, `share on span "${spanId}" of charge`, charge.id));
    }
    chargeReport.set(charge.id, {
      id: charge.id,
      amount: toSafeNumber(charge.amount, 'amount of charge', charge.id),
      unit: charge.unit,
      payer: charge.payer,
      inherited: charge.inherited,
      consumers: charge.consumers,
      shares,
    });
  }

  // Every path here is meant to conserve money. Checking it is cheap, and a
  // rollup that quietly loses a fraction of a percent is the failure this
  // module exists to prevent, so it is worth finding here rather than in a
  // dashboard three weeks later.
  assert(selfShareSum === total, `per span shares sum to ${selfShareSum} but the trace total is ${total}`);
  assert(
    inheritedShareSum === inheritedTotal,
    `per span inherited shares sum to ${inheritedShareSum} but the inherited total is ${inheritedTotal}`,
  );
  const rootExact = subtreeShare.get(compiled.root) as Rational;
  assert(
    ratEqualsInt(rootExact, total),
    `the rolled up share at the root is ${ratToNumber(rootExact)} but the trace total is ${total}`,
  );
  const rootUnique = spans.get(compiled.root) as SpanCost;
  assert(
    BigInt(rootUnique.subtreeUnique) === total,
    `the distinct charges reachable from the root sum to ${rootUnique.subtreeUnique} but the trace total is ${total}`,
  );

  return {
    root: compiled.root,
    unit: compiled.unit,
    split,
    total: toSafeNumber(total, 'trace total for root', compiled.root),
    inheritedTotal: toSafeNumber(inheritedTotal, 'inherited total for root', compiled.root),
    spans,
    charges: chargeReport,
  };
}

function assert(condition: boolean, detail: string): void {
  if (condition) return;
  fail('INVARIANT', `Internal check failed: ${detail}. This is a bug in cost-rollup-dag rather than a problem with your graph, because every rollup path is meant to conserve cost exactly. Please report the graph that produced it.`);
}

/**
 * Cost of a set of spans taken together, with shared work counted once.
 *
 * Adding `subtreeUnique` across spans is wrong whenever they share anything,
 * and it is wrong in the direction that looks plausible, so the answer has to
 * come from a union rather than a sum.
 */
export function combinedCost(
  report: CostReport,
  spanIds: Iterable<SpanId>,
): { total: number; inherited: number } {
  const union = new Set<ChargeId>();
  for (const id of spanIds) {
    const span = report.spans.get(id);
    if (span === undefined) {
      fail('UNKNOWN_SPAN', `Span "${id}" is not in this report. Skipping it would return a smaller number that looks like a valid answer to the question you asked. Pass span ids from the report you are combining over.`, { spanId: id });
    }
    for (const chargeId of span.reachableCharges) union.add(chargeId);
  }

  let total = 0;
  let inherited = 0;
  for (const chargeId of union) {
    const charge = report.charges.get(chargeId) as ChargeCost;
    if (charge.inherited) inherited += charge.amount;
    else total += charge.amount;
  }
  return { total, inherited };
}
