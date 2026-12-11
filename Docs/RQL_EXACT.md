# `exact()`: whole-value equality

```
exact(field,value)        case-sensitive (the default)
exact(field,value,cs)     the same, explicitly
exact(field,value,ci)     case-insensitive
```

`GET /capabilities` lists **`rql_exact`** when the server supports it. Quote and encode the
value as for `eq()` (`Docs/RQL_VALUES.md`: `exact(product,%22DNA-binding%20protein%22)`).

**Status:** on alpha since 2026-12-10 (PR #302); production after the alpha → master merge.
`scripts/verify-rql-exact.js` passed every check against alpha on 2026-12-10: the counts below,
eq vs exact, `genome(exact(genome_name,…))` as a real cross-collection join, and the 400s.

## Why it exists

On a `string_ci` field (`product`, `gene`, `genome_name`, …), `eq()` is a **phrase**
match: a word-delimiter analyzer splits the value into word parts, so the query matches
any value containing those words in order. Measured on three genomes (H37Rv, K-12, PAO1):

| value | `eq()` | `exact(…,ci)` | `exact(…)` (cs) |
|---|---|---|---|
| `DNA-binding protein` | 43 | 1 | 1 |
| `Transcriptional regulator` | 1,087 | 138 | **26** |
| `transcriptional regulator` | 1,087 | 138 | **112** |
| `hypothetical protein` | 6,276 | 6,070 | 6,070 |

All counts match a client-side whole-value count over every candidate row.

## How it works: entirely inside Solr

There is no API-side post-filter, so `numFound`, paging, facets, cursors, streaming
downloads and `genome()` joins are all correct. The emitted query depends on the field type
(read from the collection's schema; see `lib/fieldTypes.js`):

| field type | `ci` | `cs` |
|---|---|---|
| `string_ci` | `{!term}` on the lowercased value | the same term **AND** a check of the original value in docValues |
| `string` | refused: a `string` field has no case-insensitive form | `{!term}` on the value |
| anything else | refused, use `eq()` | refused, use `eq()` |

- **`string_ci` indexes the whole lowercased value as one term.** Its analyzer is
  KeywordTokenizer → LowerCase → WordDelimiter with `preserveOriginal=1`, so alongside the
  word parts the entire value survives as a single token. A term query on it bypasses
  analysis: exact apart from case, at any length (a 517-character product is one term).
- **The case-sensitive check reads docValues.** A `SortableTextField` keeps the original,
  unanalysed value in docValues, and the function `eq(field,'Value')` compares strings
  exactly:
  `{!frange l=1 u=1 cache=false}if(eq(product,'Value'),1,0)`. It is ANDed with the term
  query, so it only examines rows that already match apart from case.
- **docValues hold at most `maxCharsForDocValues` characters** (1,024 by default). For a
  longer value the term still matches the whole value case-insensitively, and case is
  checked on the first 1,024 characters.
- **Both clauses are nested `_query_:"…"` queries,** so `exact()` composes inside `and()`,
  `or()`, `not()` and `genome()` like any other operator.

## Refusals (HTTP 400)

| query | why |
|---|---|
| `exact(feature_type,CDS,ci)` | `feature_type` is a case-sensitive `string`; `ci` is not available |
| `exact(aa_length,100)`, `exact(text,…)` | not a string field; use `eq()` / `keyword()` |
| `exact(go,…)` on a multi-valued `string_ci` | `cs` needs single-valued docValues; `ci` works |
| `exact(f,…)` where `f` has no docValues | `cs` unavailable; `ci` works |
| `exact(f,%22%22)` | empty value; use `not(exists(f))` |
| unknown field, wrong arity, mode other than `cs`/`ci` | as stated in the message |

## Field types at conversion time

RQL → Solr conversion is synchronous, but `exact()` must know each field's type. So each
conversion path (`RQLQueryParser`, `internalQuery`, `CrossCollectionSource`) first calls
`FieldTypes.ensureForQuery(rql, collection)`. It loads the schema of the target collection,
and of `genome` when the query has a `genome()` clause (its fields are genome fields). Only
queries containing `exact()` pay for this. Schemas are cached per collection for 6 hours, and a
failed refresh keeps the previous copy.

## Lowercasing

Solr's LowerCaseFilter lowercases one code point at a time with Java's
`Character.toLowerCase`. JavaScript's `toLowerCase` applies full Unicode mappings (U+0130 `İ`
becomes two code points). The converter maps per code point and keeps the first code
point of any expansion, which matches Java's simple mappings.

## Tests

- `tests/test-util/test.rql-exact.spec.js`: offline; emitted Lucene for every type and
  mode, escaping, composition (`and`/`or`/`not`/`genome()`), refusals.
- `scripts/verify-rql-exact.js <base>`: live; `exact()` counts against client-side
  whole-value counts, eq-vs-exact, `genome(exact(…))`, and the 400s. Needs `rql_exact`.
  **All OK on alpha, 2026-12-10**, including values with an apostrophe, `&`, `+`, `/`, `:`
  and `=>`.

## Related: long values in `eq()`

`eq()` on a long `string_ci` value is a hazard. The word-delimiter filter (with
`catenateAll` and `preserveOriginal`) turns a 517-character phrase into a very large query
graph, and on alpha it did not finish within 120 s even scoped to one genome. `exact()` does
not have this problem (one term lookup). Fixing `eq()` itself is separate work.
