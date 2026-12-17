# RQL range operators: the swapped brackets and the switch that fixes them

## The defect

Solr's `[…]` is inclusive and `{…}` is exclusive. The RQL emitter, inherited from the
upstream `solrjs` module, had them **swapped**:

| RQL | means | legacy emits | legacy behaves as | strict emits |
|---|---|---|---|---|
| `gt(f,x)` / `f>x` / `f=gt=x` | f > x | `f:[x TO *]` | f ≥ x | `f:{x TO *}` |
| `ge(f,x)` / `f>=x` / `f=ge=x` | f ≥ x | `f:{x TO *}` | f > x | `f:[x TO *]` |
| `lt(f,x)` / `f<x` / `f=lt=x` | f < x | `f:[* TO x]` | f ≤ x | `f:{* TO x}` |
| `le(f,x)` / `f<=x` / `f=le=x` | f ≤ x | `f:{* TO x}` | f < x | `f:[* TO x]` |
| `between(f,a,b)` | a ≤ f ≤ b | `f:[a TO b]` | correct | unchanged |

The FIQL shorthand goes through the same handlers, so `contigs>=8` has meant *greater
than 8* all along.

Measured on alpha, Mycobacterium genomes, 92 of which have exactly 8 contigs:

| | legacy (alpha today) | strict (local, switch on) | truth |
|---|---|---|---|
| `gt(contigs,8)` | 47,221 | **47,129** | > 8 = 47,129 |
| `ge(contigs,8)` | 47,129 | **47,221** | ≥ 8 = 47,221 |
| `lt(contigs,8)` | 2,300 | **2,208** | < 8 = 2,208 |
| `le(contigs,8)` | 2,208 | **2,300** | ≤ 8 = 2,300 |

## Why it is behind a switch

Clients depend on the swap. The website uses only `gt`/`lt`, and most of its 93 uses
mean "at least"/"at most": the single-bound fallbacks in every search form, the variant
thresholds labelled "≥", and `gt(genomes,1)` meaning "has a genome". Fixing the API
first would break all of them at once. The full audit is in the website repo,
`PLAN-rql-range-operators.md`.

So the code ships both behaviours:

```json
"rql": { "strictRangeOperators": false }
```

- **`false` (default):** legacy, bit-for-bit what the API always emitted.
- **`true`:** mathematical meaning. `GET /capabilities` lists **`rql_strict_range`**.

It is read once at startup (`app.js`) and applies module-wide to every `toSolr()`
caller (RQLQueryParser, `internalQuery`, CrossCollectionSource), so no path disagrees.
Changing it needs `pm2 reload`.

## Order of rollout

1. **Clients move inclusive bounds to `between()`.** `between(f,x,*)` means ≥ x and
   `between(f,*,x)` means ≤ x, and both are **correct in either mode**. So this ships
   with no visible change and decouples the client from the API. Do **not** move to
   `ge`/`le`: they are wrong until the switch is on.
2. **Turn the switch on, on alpha.** Then run
   `node scripts/verify-range-operators.js https://alpha.bv-brc.org/api --expect=strict`.
   Sites that really mean strict (`gt(genomes,0)` in the taxonomy tree, and the year
   chart's `lt(completion_date, <next Jan 1>)`) become correct here.
3. **Production after #239,** once other consumers are checked: the CLI (`p3-*`),
   service scripts, copilot/MCP tooling. Announce the change in the release notes:
   external scripts will shift by one at every boundary.
4. **Later, once nothing depends on legacy:** make strict the default, then delete the
   switch.

## What in the API itself uses ranges

`routes/JBrowse.js`'s overlap clause and `scripts/replay-queries.js` used `lt`/`gt`; both
now emit `between()`, so the switch cannot move them. `routes/hpiSearch.js` writes Solr
ranges directly and is unaffected. `tests/test-util/test.rql-range.spec.js` fails if either
file reintroduces a bare comparison.

## Tests

- `tests/test-util/test.rql-range.spec.js`: both modes, FIQL forms, dates, `genome()`
  joins, `between()`, `/capabilities`. Offline.
- `scripts/verify-range-operators.js <base> [--expect=strict|legacy]`: live, against
  Solr-format truth on a boundary that rows actually sit on. Read-only.
- `lib/solrjs/rql.test.js` / `rql.test.genome.js` still pin the legacy strings. They are
  labelled as legacy; they pinned the swap as if it were intended, which is how it
  survived.
