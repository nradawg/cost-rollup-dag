import type { Rational } from './rational.js';

export type SpanId = string;
export type ChargeId = string;

/**
 * Why a span appears on a charge.
 *
 * There is deliberately no default. A caller who cannot say which of these
 * applies does not know whether this trace paid for the work, and picking one
 * on their behalf is the exact failure this module exists to prevent.
 *
 * - `paid`     the money left the account at this span
 * - `reused`   this span benefited from a charge another span in this graph paid
 * - `inherited` this span benefited from a charge paid outside this graph
 */
export type ChargeRole = 'paid' | 'reused' | 'inherited';

export interface ChargeRef {
  /**
   * Identity of the money, not of the span. Two spans that carry the same
   * charge id are pointing at one payment, so the rollup counts it once.
   * Use whatever the provider gives you: a request id, a cache entry id, a
   * memo key.
   */
  readonly id: ChargeId;
  readonly role: ChargeRole;
  /** Required for `paid` and `inherited`, forbidden for `reused`. Integer, smallest billing unit. */
  readonly amount?: number;
  /** Defaults to `RollupOptions.unit` when that is set. */
  readonly unit?: string;
}

export interface SpanInput {
  readonly id: SpanId;
  /** Edges to child spans. A span listed by two parents is shared work. */
  readonly children?: readonly SpanId[];
  readonly charges?: readonly ChargeRef[];
  /** Non-negative integer, used only by the `weighted` split. Defaults to 1. */
  readonly weight?: number;
}

export interface SpanGraph {
  readonly root: SpanId;
  readonly spans: readonly SpanInput[];
}

/**
 * How one charge is divided among the spans that reference it.
 *
 * - `equal`    every consumer bears the same share, payer included
 * - `payer`    the paying span bears all of it, which reconciles against an
 *              invoice but reports a cache hit as free work
 * - `weighted` shares are proportional to `SpanInput.weight`
 *
 * An inherited charge has no payer in this graph, so under `payer` its
 * consumers bear it equally. That is a stated rule rather than a fallback:
 * dropping it would leave the inherited column disagreeing with the per span
 * numbers underneath it.
 */
export type SplitPolicy = 'equal' | 'payer' | 'weighted';

export interface RollupOptions {
  /** Defaults to `equal`. */
  readonly split?: SplitPolicy;
  /** Declared unit for the whole report. Every charge must match it. */
  readonly unit?: string;
}

export type CostErrorCode =
  | 'EMPTY_GRAPH'
  | 'INVALID_ID'
  | 'DUPLICATE_SPAN'
  | 'UNKNOWN_SPAN'
  | 'ROOT_NOT_FOUND'
  | 'DUPLICATE_EDGE'
  | 'CYCLE'
  | 'UNREACHABLE_SPAN'
  | 'INVALID_ROLE'
  | 'DUPLICATE_CHARGE_REF'
  | 'MISSING_AMOUNT'
  | 'UNEXPECTED_AMOUNT'
  | 'INVALID_AMOUNT'
  | 'MISSING_UNIT'
  | 'MIXED_UNITS'
  | 'AMBIGUOUS_PAYER'
  | 'CONFLICTING_AMOUNT'
  | 'ORPHAN_REUSE'
  | 'INHERITED_PAID_LOCALLY'
  | 'INVALID_WEIGHT'
  | 'ZERO_WEIGHT_SET'
  | 'INVALID_POLICY'
  | 'TOTAL_TOO_LARGE'
  | 'INVARIANT';

export interface CostErrorDetail {
  readonly spanId?: SpanId;
  readonly chargeId?: ChargeId;
  readonly path?: readonly SpanId[];
}

export class CostGraphError extends Error {
  readonly code: CostErrorCode;
  readonly spanId: SpanId | undefined;
  readonly chargeId: ChargeId | undefined;
  readonly path: readonly SpanId[] | undefined;

  constructor(code: CostErrorCode, message: string, detail: CostErrorDetail = {}) {
    super(message);
    this.name = 'CostGraphError';
    this.code = code;
    this.spanId = detail.spanId;
    this.chargeId = detail.chargeId;
    this.path = detail.path;
  }
}

/** Throwing through a `never` helper keeps the guard and its explanation on one line. */
export function fail(code: CostErrorCode, message: string, detail?: CostErrorDetail): never {
  throw new CostGraphError(code, message, detail);
}

export interface SpanCost {
  readonly id: SpanId;
  /** Charges whose money left the account at this span. */
  readonly paid: number;
  /**
   * This span's share of every charge it references, under the chosen split.
   * Summing this over all spans gives exactly `CostReport.total`.
   */
  readonly selfShare: number;
  /**
   * Distinct charges reachable from this span, each counted once. Equals
   * `CostReport.total` at the root and never exceeds it. Sibling values
   * overlap when they share work, so they must not be added together.
   */
  readonly subtreeUnique: number;
  /**
   * `selfShare` rolled up through the graph, splitting a shared span's
   * contribution across the parents that point at it. Additive across
   * siblings. Rounded from `subtreeShareExact`.
   */
  readonly subtreeShare: number;
  /** The unrounded value of `subtreeShare`. */
  readonly subtreeShareExact: Rational;
  /** As `selfShare`, for charges paid outside this graph. */
  readonly inheritedSelfShare: number;
  /** As `subtreeUnique`, for charges paid outside this graph. */
  readonly subtreeInherited: number;
  /** Every charge id reachable from this span, sorted. */
  readonly reachableCharges: readonly ChargeId[];
}

export interface ChargeCost {
  readonly id: ChargeId;
  readonly amount: number;
  readonly unit: string;
  /** The span that paid, or null when the charge was inherited. */
  readonly payer: SpanId | null;
  readonly inherited: boolean;
  /** Every span referencing this charge, sorted. More than one means shared work. */
  readonly consumers: readonly SpanId[];
  /** Integer parts summing to exactly `amount`. */
  readonly shares: ReadonlyMap<SpanId, number>;
}

export interface CostReport {
  readonly root: SpanId;
  /** Null only when the graph carries no charges at all. */
  readonly unit: string | null;
  readonly split: SplitPolicy;
  /** What this trace spent. Every charge counted once, cache sharing included. */
  readonly total: number;
  /**
   * Value this trace consumed but an earlier trace paid for. Reported beside
   * `total` and never inside it, because adding the two produces a number that
   * exceeds this trace's share of the invoice.
   */
  readonly inheritedTotal: number;
  readonly spans: ReadonlyMap<SpanId, SpanCost>;
  readonly charges: ReadonlyMap<ChargeId, ChargeCost>;
}
