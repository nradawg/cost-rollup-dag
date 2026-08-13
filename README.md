# cost-rollup-dag

Roll token cost up through a trace where spans share work, so the total matches the invoice and no span shows a cache hit as free.

```ts
import { rollup } from 'cost-rollup-dag';

const report = rollup({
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
});

report.total;                              // 1050, the sum of the two payments
report.spans.get('retry')?.selfShare;      // 550, half of the shared call plus its own read
report.spans.get('search')?.paid;          // 1000, the money that actually left here
```

## Post order summing is four lines and wrong

The usual rollup is `cost(span) = own + sum(cost(child))`. It is correct for a tree and it stops being correct the moment two parents point at the same work:

```
root
├── plan ────┐
└── verify ──┴──> tool   (paid 600)
```

`tool` is one memoized call, and both callers reach it. The sum charges 600 twice, so the trace reports 1200 for a request the provider billed 600 for. Nothing errors. The number is plausible, it is in the right currency, and it is simply larger than what was paid.

The same failure arrives from the other direction with a prompt cache. A cache hit does not create a new payment, it points at the one that already happened. Two spans reference one payment, and a rollup that reads each reference as its own cost counts it twice.

## Charging the first requester is also wrong

The reflexive fix is to attribute a shared payment to whoever paid it first. That restores the total, and it breaks the per span numbers in a way that is harder to see:

- The second caller now shows a cache retrieval that cost nothing. Read as an engineering signal, that says the retrieval is free and worth doing more of. What actually happened is that an earlier span bought the result on its behalf, and a rollup that hides who benefited cannot tell you which spans a cache is actually paying for.
- If the producing span belongs to a different request, there is no first requester in this trace. The cost either lands on a parent that does not exist here or vanishes.

Both failures stay under a few percent until one hot cache entry is shared by hundreds of spans, and then the trace and the invoice disagree by an amount somebody has to explain.

## Charge identity, not span identity

This module does not give a span a cost. A span references **charges**, and a charge id names one payment. Two spans carrying the same charge id are pointing at the same money.

Every reference states a role, and there is no default:

| role | meaning |
| --- | --- |
| `paid` | the money left the account at this span |
| `reused` | this span benefited from a payment another span in this graph made |
| `inherited` | this span benefited from a payment made outside this graph |

The role is what a caller knows and the module does not. Guessing it is the whole bug, so a missing or unrecognised role is refused rather than assumed.

That gives four numbers per span, each with a stated guarantee:

- **`paid`**: charges whose money left here. Sums to the total across the graph.
- **`selfShare`**: this span's share of every charge it references, under the chosen split. Summing this over all spans gives exactly `report.total`. This is the additive view.
- **`subtreeUnique`**: distinct charges reachable from this span, each counted once. Equals `report.total` at the root and never exceeds it. This is the answer to "what did this subtree cost". Sibling values overlap when siblings share work, so they must not be added. `combinedCost(report, ids)` unions them for you.
- **`subtreeShare`**: `selfShare` rolled up through the graph, with a shared span dividing what it accumulated across the parents that point at it. Additive across siblings, exact at the root. This is the number a cost flamegraph wants.

`subtreeUnique` and `subtreeShare` answer two different questions and disagree on purpose. In the diamond above, `plan` and `verify` each have `subtreeUnique` covering the whole memoized subtree, because removing either caller would not make that work cheaper. Their `subtreeShare` splits it in half, because the two of them together account for all of it.

## Money paid by an earlier trace

An `inherited` charge is held in `report.inheritedTotal`, never in `report.total`. Adding the two gives the value this trace consumed, which is a real number but is not this trace's share of the invoice, so the module refuses to pre-add them for you.

The interesting case is the one just below that: a span that reuses a charge nobody in the graph paid for. That is ambiguous, because it could be a producing span that was dropped from the trace or a genuine cross-trace cache hit, and the two produce different totals. It is refused:

```
Span "a" reuses charge "prior-prompt" but no span in this graph paid for it.
Reporting it as free would hide real money, and inventing a payer would put
this trace's cost on a span that does not exist here. Either include the
paying span in the graph with role "paid", or declare the reference with
role "inherited" and the amount the earlier trace paid.
```

## Exact arithmetic, because the error is not random

A span with seven parents hands each of them a seventh of what it accumulated. In floating point, seven copies of `x / 7` do not add back to `x`, and the error does not cancel out across the graph: the same denominators round the same direction every time, so the drift grows with the number of shared nodes. That is the same population of spans that makes the problem visible in the first place.

So the rollup runs in exact rationals over bigint and is rounded once, at the end, for display. `subtreeShareExact` carries the unrounded value. Per charge shares are apportioned with the largest remainder method, so the pieces of a charge sum to the charge exactly, ties break on the span id, and two runs over the same graph produce the same answer.

Amounts must be non-negative integers in one unit. Fractional amounts are refused, because they round again at every level and are the reason totals stop matching invoices. Bill in micro dollars, nano dollars, or tokens.

## What else it refuses

Every one of these is a case where a rollup would otherwise return a believable wrong number:

- A cycle, which makes a post order walk either hang or silently truncate a subtree. The error names the path.
- A span the root cannot reach, whose charges would be missing from every number including the total.
- The same child listed twice, which would make one parent look like two and halve the share it receives.
- Two spans both claiming to have paid one charge id, which is either a reused id or a mislabelled beneficiary.
- Two `inherited` declarations of one charge that disagree on the amount.
- An `inherited` charge that a span in the graph actually paid.
- An amount on a `reused` reference, which is a second opinion about a price the paying span already stated.
- `NaN`, `Infinity`, a negative amount, or a fractional weight.
- Two units in one graph, or a charge whose unit disagrees with the declared one.
- A weighted split where every consumer of a charge weighs zero.

The rollup also checks its own output before returning it: per span shares must sum to the total, and the exact value at the root must equal the total. Every path is meant to conserve money, so a failure there is a bug in this module, and it is far better found in a test than in a dashboard three weeks later.

## Known limitations

**`subtreeShare` is rounded per span, so a parent can differ from the sum of its children by up to one unit per edge.** The exact values conserve, the rounded ones do not. `subtreeShareExact` is there when the difference matters, and `report.total` is always exact.

**Reachable charge sets are held per span**, which is what makes `subtreeUnique` and `combinedCost` possible. Memory is proportional to spans multiplied by distinct charges in the worst case. A trace with tens of thousands of spans and tens of thousands of distinct charges will notice.

**The report is not directly JSON serializable.** `subtreeShareExact` holds bigints, which `JSON.stringify` throws on. Drop the field or convert it first.

**Attribution across parents is uniform.** A span with three parents gives each a third, regardless of which parent triggered the work. If you know the real proportions, express them with the `weighted` split at the charge level; there is no per edge weight.

**Negative amounts are refused, so refunds and credits have no representation.** Model them outside the graph.

**One unit per rollup.** Mixing token counts and currency is refused rather than converted, since the conversion rate is not something this module can know.

## Test

```bash
npm install
npm test   # 109 tests: shared children, cache hits, inherited cost, exact splits, malformed input
```

## License

MIT
