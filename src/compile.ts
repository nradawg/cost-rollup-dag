import {
  fail,
  type ChargeId,
  type ChargeRef,
  type ChargeRole,
  type RollupOptions,
  type SpanGraph,
  type SpanId,
  type SpanInput,
} from './types.js';

/** One payment, after every reference to it across the graph has been reconciled. */
export interface ChargeRecord {
  readonly id: ChargeId;
  readonly amount: bigint;
  readonly unit: string;
  /** Null when no span in this graph paid, which is what `inherited` declares. */
  readonly payer: SpanId | null;
  readonly inherited: boolean;
  /** Sorted, so apportionment is deterministic regardless of input order. */
  readonly consumers: readonly SpanId[];
}

export interface CompiledSpan {
  readonly id: SpanId;
  readonly children: readonly SpanId[];
  readonly parents: readonly SpanId[];
  readonly weight: bigint;
  readonly chargeIds: readonly ChargeId[];
}

export interface CompiledGraph {
  readonly root: SpanId;
  /** Topological order, parents before children. Every entry is reachable from the root. */
  readonly order: readonly SpanId[];
  readonly spans: ReadonlyMap<SpanId, CompiledSpan>;
  readonly charges: ReadonlyMap<ChargeId, ChargeRecord>;
  readonly unit: string | null;
}

const ROLES: readonly ChargeRole[] = ['paid', 'reused', 'inherited'];

function checkId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail('INVALID_ID', `${label} is ${JSON.stringify(value)}, which is not a non-empty string. Ids are how this module tells one span or one payment from another, and an empty id silently merges unrelated work into a single node. Give every span and every charge a stable non-empty id.`);
  }
  return value;
}

function checkAmount(raw: unknown, chargeId: ChargeId, spanId: SpanId): bigint {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    fail('INVALID_AMOUNT', `Charge "${chargeId}" on span "${spanId}" has amount ${JSON.stringify(raw)}, which is not a non-negative integer. Fractional amounts round again at every level of the graph, and the rounding error grows with the number of spans that share a charge until the total no longer matches the invoice. Bill in the smallest unit you care about, for example micro dollars or tokens, and pass an integer.`, { spanId, chargeId });
  }
  return BigInt(raw);
}

function checkWeight(raw: unknown, spanId: SpanId): bigint {
  if (raw === undefined) return 1n;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    fail('INVALID_WEIGHT', `Span "${spanId}" has weight ${JSON.stringify(raw)}, which is not a non-negative integer. Weights are used as exact numerators when a charge is divided, so a fractional weight would reintroduce the rounding error the exact arithmetic exists to avoid. Scale your weights up until they are integers, for example use 3 and 1 instead of 0.75 and 0.25.`, { spanId });
  }
  return BigInt(raw);
}

/** Structural pass: ids, edges, cycles, reachability. */
function compileStructure(
  graph: SpanGraph,
): { root: SpanId; order: SpanId[]; children: Map<SpanId, SpanId[]>; parents: Map<SpanId, SpanId[]>; inputs: Map<SpanId, SpanInput> } {
  if (!Array.isArray(graph?.spans) || graph.spans.length === 0) {
    fail('EMPTY_GRAPH', 'The graph has no spans. There is nothing to roll up, and returning a total of zero would be indistinguishable from a trace that genuinely cost nothing. Pass at least the root span.');
  }
  const root = checkId(graph.root, 'The graph root id');

  const inputs = new Map<SpanId, SpanInput>();
  for (const span of graph.spans) {
    const id = checkId(span?.id, 'A span id');
    if (inputs.has(id)) {
      fail('DUPLICATE_SPAN', `Span "${id}" is declared twice. Only one of the two would survive into the rollup, so the charges on the other would vanish from the total without any error. Merge the two declarations, or give the second span its own id.`, { spanId: id });
    }
    inputs.set(id, span);
  }

  if (!inputs.has(root)) {
    fail('ROOT_NOT_FOUND', `Root "${root}" is not one of the spans in the graph. Every rollup number is defined relative to a root, so there is nothing to compute against. Pass the id of a span that is actually present.`, { spanId: root });
  }

  const children = new Map<SpanId, SpanId[]>();
  const parents = new Map<SpanId, SpanId[]>();
  for (const id of inputs.keys()) parents.set(id, []);

  for (const [id, span] of inputs) {
    const raw = span.children ?? [];
    if (!Array.isArray(raw)) {
      fail('UNKNOWN_SPAN', `Span "${id}" has a children field that is not an array. Edges define which work belongs under which span, so an unreadable edge list means the subtree totals underneath it are wrong rather than missing. Pass an array of span ids, or omit the field.`, { spanId: id });
    }
    const seen = new Set<SpanId>();
    const kids: SpanId[] = [];
    for (const childRaw of raw) {
      const child = checkId(childRaw, `A child id on span "${id}"`);
      if (!inputs.has(child)) {
        fail('UNKNOWN_SPAN', `Span "${id}" lists "${child}" as a child but no span with that id is in the graph. Its cost would be missing from every subtree number that ought to contain it, and nothing would report the gap. Add the span, or drop the edge.`, { spanId: id });
      }
      if (seen.has(child)) {
        fail('DUPLICATE_EDGE', `Span "${id}" lists "${child}" as a child twice. A shared span divides what it accumulated by the number of parents pointing at it, so a repeated edge would make this parent look like two parents and halve the share it receives. List the edge once.`, { spanId: id });
      }
      seen.add(child);
      kids.push(child);
      (parents.get(child) as SpanId[]).push(id);
    }
    children.set(id, kids);
  }

  // Iterative depth first search. Traces run deep enough that a recursive walk
  // can overflow the JavaScript stack, and the graph that triggers it is a
  // production trace rather than anything a test would produce.
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<SpanId, number>();
  const order: SpanId[] = [];
  const stack: { id: SpanId; i: number }[] = [{ id: root, i: 0 }];
  color.set(root, GRAY);

  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as { id: SpanId; i: number };
    const kids = children.get(frame.id) as SpanId[];
    if (frame.i < kids.length) {
      const child = kids[frame.i] as SpanId;
      frame.i += 1;
      const c = color.get(child) ?? WHITE;
      if (c === GRAY) {
        const from = stack.findIndex((f) => f.id === child);
        const cyclePath = [...stack.slice(from === -1 ? 0 : from).map((f) => f.id), child];
        fail('CYCLE', `Span "${child}" is its own ancestor through the path ${cyclePath.join(' -> ')}. A rollup walks children until it runs out, so a cycle either never terminates or quietly stops at an already visited span and undercounts everything below it. Break the cycle, usually by removing the edge that points back at a span the walk has already entered.`, { spanId: child, path: cyclePath });
      }
      if (c === WHITE) {
        color.set(child, GRAY);
        stack.push({ id: child, i: 0 });
      }
      continue;
    }
    color.set(frame.id, BLACK);
    order.push(frame.id);
    stack.pop();
  }

  for (const id of inputs.keys()) {
    if (color.get(id) !== BLACK) {
      fail('UNREACHABLE_SPAN', `Span "${id}" is not reachable from root "${root}". Its charges would be absent from the total and from every subtree number, which reads as a cheaper trace rather than as an incomplete one. Attach it to the graph, or roll up from a root that reaches it.`, { spanId: id });
    }
  }

  order.reverse();
  return { root, order, children, parents, inputs };
}

interface Declaration {
  readonly spanId: SpanId;
  readonly amount: bigint;
  readonly unit: string;
}

/** Charge pass: reconcile every reference to a charge id across the whole graph. */
function compileCharges(
  inputs: ReadonlyMap<SpanId, SpanInput>,
  order: readonly SpanId[],
  declaredUnit: string | undefined,
): { charges: Map<ChargeId, ChargeRecord>; perSpan: Map<SpanId, ChargeId[]>; unit: string | null } {
  const paidBy = new Map<ChargeId, Declaration>();
  const inheritedBy = new Map<ChargeId, Declaration>();
  const consumers = new Map<ChargeId, Set<SpanId>>();
  const perSpan = new Map<SpanId, ChargeId[]>();
  let unit: string | null = declaredUnit ?? null;

  // Walking in topological order rather than input order makes the error a
  // caller sees deterministic when a graph has more than one problem.
  for (const spanId of order) {
    const span = inputs.get(spanId) as SpanInput;
    const refs = span.charges ?? [];
    const local: ChargeId[] = [];
    const seen = new Set<ChargeId>();

    for (const ref of refs as readonly ChargeRef[]) {
      const chargeId = checkId(ref?.id, `A charge id on span "${spanId}"`);
      if (seen.has(chargeId)) {
        fail('DUPLICATE_CHARGE_REF', `Span "${spanId}" references charge "${chargeId}" twice. A charge id names one payment, so a repeated reference means either the span is being given credit for the same money twice or two different payments were given the same id. Reference it once, or give the second payment its own id.`, { spanId, chargeId });
      }
      seen.add(chargeId);

      const role = ref.role;
      if (!ROLES.includes(role)) {
        fail('INVALID_ROLE', `Charge "${chargeId}" on span "${spanId}" has role ${JSON.stringify(role)}, which is not "paid", "reused" or "inherited". The role is what tells this module whether the trace paid for the work, reused something it already paid for, or benefited from something an earlier trace paid for, and those three produce three different totals. Set the role explicitly.`, { spanId, chargeId });
      }

      if (role === 'reused') {
        if (ref.amount !== undefined || ref.unit !== undefined) {
          fail('UNEXPECTED_AMOUNT', `Charge "${chargeId}" on span "${spanId}" has role "reused" but also carries an amount. A reusing span did not pay, so an amount here is a second opinion about a price that is already stated by the span that did pay, and the two can disagree. Put the amount on the paying span only.`, { spanId, chargeId });
        }
      } else {
        if (ref.amount === undefined) {
          fail('MISSING_AMOUNT', `Charge "${chargeId}" on span "${spanId}" has role "${role}" but no amount. A charge with no amount contributes nothing to the total, which is indistinguishable from work that was genuinely free. Pass the amount, or use role "reused" if another span in this graph paid for it.`, { spanId, chargeId });
        }
        const amount = checkAmount(ref.amount, chargeId, spanId);
        const refUnit = ref.unit ?? declaredUnit;
        if (refUnit === undefined) {
          fail('MISSING_UNIT', `Charge "${chargeId}" on span "${spanId}" has no unit and no unit was given in the rollup options. A bare number is not a cost, and a report that mixes token counts with currency produces a total that means nothing. Set unit on the charge, or pass unit in the options.`, { spanId, chargeId });
        }
        if (unit === null) unit = refUnit;
        if (refUnit !== unit) {
          fail('MIXED_UNITS', `Charge "${chargeId}" on span "${spanId}" is in unit "${refUnit}" but this rollup is in unit "${unit}". Adding two units gives a number that is not a cost in either of them. Convert every charge to one unit before rolling up.`, { spanId, chargeId });
        }

        const table = role === 'paid' ? paidBy : inheritedBy;
        const prior = table.get(chargeId);
        if (prior !== undefined && role === 'paid') {
          fail('AMBIGUOUS_PAYER', `Charge "${chargeId}" is declared paid by span "${prior.spanId}" and again by span "${spanId}". A charge id names one payment, so two payers means either the id is being reused across two separate requests or one of the spans only benefited from the work. Give the second payment its own charge id, or change the span that only benefited to role "reused".`, { spanId, chargeId });
        }
        if (prior !== undefined && prior.amount !== amount) {
          fail('CONFLICTING_AMOUNT', `Charge "${chargeId}" is declared inherited with amount ${prior.amount} by span "${prior.spanId}" and with amount ${amount} by span "${spanId}". Picking either one silently changes what this trace reports having consumed. Make the two declarations agree, or give one of them its own charge id.`, { spanId, chargeId });
        }
        if (prior === undefined) table.set(chargeId, { spanId, amount, unit: refUnit });
      }

      let set = consumers.get(chargeId);
      if (set === undefined) {
        set = new Set<SpanId>();
        consumers.set(chargeId, set);
      }
      set.add(spanId);
      local.push(chargeId);
    }
    perSpan.set(spanId, local);
  }

  const charges = new Map<ChargeId, ChargeRecord>();
  for (const [chargeId, consumerSet] of consumers) {
    const paid = paidBy.get(chargeId);
    const inherited = inheritedBy.get(chargeId);

    if (paid !== undefined && inherited !== undefined) {
      fail('INHERITED_PAID_LOCALLY', `Charge "${chargeId}" is declared inherited by span "${inherited.spanId}" but span "${paid.spanId}" in this graph paid it. Inherited charges are held out of the trace total, so leaving both declarations in place would drop money this trace really spent. Change span "${inherited.spanId}" to role "reused".`, { spanId: inherited.spanId, chargeId });
    }

    if (paid === undefined && inherited === undefined) {
      const first = [...consumerSet].sort()[0] as SpanId;
      fail('ORPHAN_REUSE', `Span "${first}" reuses charge "${chargeId}" but no span in this graph paid for it. Reporting it as free would hide real money, and inventing a payer would put this trace's cost on a span that does not exist here. Either include the paying span in the graph with role "paid", or declare the reference with role "inherited" and the amount the earlier trace paid.`, { spanId: first, chargeId });
    }

    const decl = (paid ?? inherited) as Declaration;
    charges.set(chargeId, {
      id: chargeId,
      amount: decl.amount,
      unit: decl.unit,
      payer: paid === undefined ? null : paid.spanId,
      inherited: paid === undefined,
      consumers: [...consumerSet].sort(),
    });
  }

  return { charges, perSpan, unit };
}

export function compile(graph: SpanGraph, options: RollupOptions = {}): CompiledGraph {
  if (options.unit !== undefined && (typeof options.unit !== 'string' || options.unit.length === 0)) {
    fail('MISSING_UNIT', `The unit in the rollup options is ${JSON.stringify(options.unit)}, which is not a non-empty string. The unit is what every charge in the graph is checked against, and an empty one would accept a mixture. Pass a name such as "usd-micros", or omit the option and let the charges declare it.`);
  }
  const { root, order, children, parents, inputs } = compileStructure(graph);
  const { charges, perSpan, unit } = compileCharges(inputs, order, options.unit);

  const spans = new Map<SpanId, CompiledSpan>();
  for (const id of order) {
    const input = inputs.get(id) as SpanInput;
    spans.set(id, {
      id,
      children: children.get(id) as SpanId[],
      parents: parents.get(id) as SpanId[],
      weight: checkWeight(input.weight, id),
      chargeIds: perSpan.get(id) as ChargeId[],
    });
  }

  return { root, order, spans, charges, unit };
}
