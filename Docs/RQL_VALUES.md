# RQL values: quoting and encoding rules

**Status (re-verified 2026-12-17):** the rules below are the **contract** clients should
follow. The server defects that broke some characters even for clients following the rules (§7:
D1–D7, plus the `genome(keyword())` join and raw Solr error dumps) are fixed in the API:

| deployment | state | how verified |
|---|---|---|
| **alpha** (`a1bcc8c8`) | **fixed, deployed** | `verify-rql-values.js`: ALL OK; `/capabilities` lists `rql_strict_values` |
| **production** (master `6397c6cf`) | **not fixed** until the alpha → master merge (BV-BRC-API #239) | same script: 10 failures; `/capabilities` itself 404s |

**Detect it:** `GET /capabilities` lists `rql_strict_values` on a fixed API. A 404 from
`/capabilities` also means an unfixed API. Without the capability, §8 has the workarounds.
Evidence: §9. Worked examples: §6. Verify a deployment with
`node scripts/verify-rql-values.js <api-url>`.

**Clients:** the BV-BRC website's `alpha` branch follows these rules. It uses one encoder,
`public/js/p3/util/rqlValue.js`, at 584 call sites in 102 files, and its audit reports no flagged
sites left (BV-BRC-Web #1653, #1658). It carries no double-encoding workarounds (§8).

**Deployment order, website vs API merge: together, or the API first, never the website first.**
- Strictly encoded values hit D1 on an unfixed API: a value containing parentheses gets a 400
  or zero rows.
- The production website (`master`, 2026-11-11) does not use `rqlValue` and has no
  double-encoding workarounds, so the fixed API breaks no workaround of its own. What changes
  is D6: a bare `'` in one of its GET queries, which today silently returns every row, gets a
  400 instead.

Two related capabilities: **`rql_exact`** means the server has `exact()` for whole-value
equality (§4, `Docs/RQL_EXACT.md`; on alpha, verified live 2026-12-10). **`rql_strict_range`**
means `gt`/`ge`/`lt`/`le` have their mathematical meaning (§6.5, `Docs/RQL_RANGE_OPERATORS.md`).
Alpha runs with `rql.strictRangeOperators` on: `verify-range-operators.js --expect=strict`
passed 2026-12-17, and the website alpha uses `between()` for inclusive bounds (155 call
sites). Production keeps the legacy swapped brackets until the merge, and the switch stays off
there until the production website uses `between()`.

Read this before building RQL in any client: website, CLI, scripts, Copilot tooling. Most
"RQL quoting" problems come from mixing up the two independent levels below.

---

## 1. Two levels, always kept separate

| level | what it does | who does it |
|---|---|---|
| **A. Value level** | Turns one field value into a safe RQL token: quote it, percent-encode it. | The code that builds the RQL expression, value by value. |
| **B. Transport level** | Carries the finished RQL string to the server. Whether it is encoded again depends only on *where* it travels (§3). | The code that sends the request. |

Never encode a whole RQL expression at level A. Never skip level A because "the URL encodes it
anyway". `(`, `)`, `,` and `&` mean different things at each level.

## 2. Level A: encoding a value

**Rule A1. Quote every literal string value.** Wrap it in `%22` … `%22`, an encoded double quote.

Unquoted, a multi-word value is split into one term per word and ANDed:
`eq(product,hypothetical%20protein)` becomes `product:hypothetical AND product:protein`. On
exact-match fields (`string`, `string_ci`) that returns wrong rows, not an error. Quote even
when the value has no space today: data changes.

Not quoted: numbers, booleans and dates (`eq(genome_length,5000)`), and **wildcard patterns**,
which follow Rule A5 (`eq(gene,*)`, `eq(feature_type,%2ARNA)`). Quoting a pattern does not make it
a quoted pattern. It turns the wildcard into a literal character, or on `string_ci` fields drops it
silently (§6.9).

**Rule A2. Percent-encode every byte except `A–Z a–z 0–9 - _ . ~`.**

This is **stricter than JavaScript's `encodeURIComponent`**, which leaves `! ' ( ) *` unencoded.
`( )` and `'` are RQL syntax; an unencoded parenthesis in a value is read as the start of an
operator call. Python's `urllib.parse.quote(s, safe='-_.~')` is the reference behaviour.

```js
// JavaScript: the value encoder every BV-BRC client should use for LITERAL values
function rqlEncode (s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function rqlValue (s) {
  return '%22' + rqlEncode(s) + '%22'
}

const q = 'and(eq(genome_id,83332.12),eq(product,' + rqlValue('Enoyl-CoA hydratase (EC 4.2.1.17)') + '))'
// -> and(eq(genome_id,83332.12),eq(product,%22Enoyl-CoA%20hydratase%20%28EC%204.2.1.17%29%22))
```

```python
# Python: same output, byte for byte
from urllib.parse import quote
def rql_encode(s):
    return quote(str(s), safe='-_.~')
def rql_value(s):
    return '%22' + rql_encode(s) + '%22'
```

**Rule A3. Lists are built from encoded values.**
`in(field,(` + values.map(rqlValue).join(',') + `))`. The commas and parentheses of the list are
RQL syntax and stay unencoded. Every comma inside a value is `%2C` because of A2. A list may mix
literals and patterns: `in(feature_type,(%2ARNA,%22CDS%22))` (§6.9).

**Rule A4. Field names are not values.** Field names are plain identifiers
(`[A-Za-z0-9_.]`); never quote or encode them.

**Rule A5. Wildcard patterns are a separate kind of value, built on purpose.**
`*` matches any run of characters and `?` exactly one. A pattern is sent **unquoted**, with the
wildcards as `%2A` / `%3F` and every other byte encoded per A2. The limits come from Solr and the
field type, and none produces an error, only wrong rows:

- **A pattern is one token: no whitespace.** A multi-word prefix (`Histidine ammonia-lyase*`) can't
  be expressed. Unquoted it returns 0; quoted it returns the plain phrase match, with the `*`
  ignored (§6.9).
- **On `string_ci` fields** (`product`, `gene`, `genome_name`) a pattern matches **within one
  word part** of the analyzed value, so it must be letters, digits and wildcards only.
  `lyase*` matches; `ammonia-lyase*` matches nothing.
- **On `string` fields** (`feature_type`, `feature_id`, `patric_id`) the pattern is matched
  against the **whole value, case-sensitively**: `%2ARNA` finds tRNA and rRNA, and `%2Arna` finds nothing.
  Punctuation is fine: `PATRIC.83332.12.NC_000962.CDS.1%2A` works.
- **A literal `*` or `?`** is sent with `rqlValue()` (quoted). That matches literally on
  `string` fields. On `string_ci` fields a literal `*` **cannot be searched**: the analyzer
  strips it, so `"precorrin-5*"` and `"precorrin-5"` match the same rows.

Build patterns with a separate helper that refuses what can't work, instead of letting the
query silently match the wrong rows:

```js
function rqlPattern (s, { fieldType } = {}) {
  s = String(s)
  if (!/[*?]/.test(s)) throw new Error('rqlPattern: no * or ?; use rqlValue() for a literal value')
  if (/\s/.test(s)) throw new Error('rqlPattern: a pattern cannot contain whitespace')
  if (fieldType === 'string_ci' && /[^A-Za-z0-9*?]/.test(s)) {
    throw new Error('rqlPattern: on a string_ci field punctuation makes a pattern match nothing')
  }
  return s.split(/([*?])/).map((p) => p === '*' ? '%2A' : p === '?' ? '%3F' : rqlEncode(p)).join('')
}
// rqlPattern('*RNA') -> %2ARNA        rqlPattern('lyase*', { fieldType: 'string_ci' }) -> lyase%2A
```

```python
import re
def rql_pattern(s, field_type=None):
    s = str(s)
    if not re.search(r'[*?]', s): raise ValueError('no * or ?; use rql_value() for a literal value')
    if re.search(r'\s', s): raise ValueError('a pattern cannot contain whitespace')
    if field_type == 'string_ci' and re.search(r'[^A-Za-z0-9*?]', s):
        raise ValueError('on a string_ci field punctuation makes a pattern match nothing')
    return ''.join('%2A' if p == '*' else '%3F' if p == '?' else rql_encode(p)
                   for p in re.split(r'([*?])', s))
```

**Don't auto-detect wildcards in the general encoder.** Values that come from data (facet
buckets, grid cells, selections) contain literal asterisks (`Proposed precorrin-5*
(C1)-methyltransferase`); guessing "contains `*` → pattern" would silently turn them into
wildcards. Choose `rqlValue` or `rqlPattern` from what the user asked for. Interactive tools where
a person types the pattern, such as the CLI, may auto-detect *their input*, still applying
`rqlPattern`'s checks.

**Rule A6. Workspace group paths (`GenomeGroup()`, `FeatureGroup()`): encode strictly, never
quote.** The argument is a workspace path, not a field value. The API decodes it once and sends
it to the Workspace service, so quotes would become part of the path.

```js
'in(genome_id,GenomeGroup(' + rqlEncode(path) + '))'     // rqlEncode from §2, NOT rqlValue
'in(feature_id,FeatureGroup(' + rqlEncode(path) + '))'
```

- **Encode the slashes** (`%2F`). The parser turns bare slash-separated text into a list.
- **Use the strict encoder, not `encodeURIComponent`.** A bare `(` `)` mis-parses the path, and
  a bare `'` makes the server refuse the query.
- **Every mistake is silent.** A group lookup that fails yields an empty result by design, so
  a wrong encoding looks like an empty group, not an error.

Measured 2026-12-09 against real groups (219, 8, 3 and 1 members, with names containing a space,
`#`, leading and trailing spaces, and `|`):

| how the path is sent | result |
|---|---|
| `rqlEncode(path)`, unquoted | ✔ exact member count |
| `encodeURIComponent(path)`, unquoted | ✔ for these names; ✘ for names with `( ) '` (see below) |
| quoted `%22…%22` | ✘ 0 rows, HTTP 200 |
| slashes left bare | ✘ 0 rows, HTTP 200 |

With `encodeURIComponent`, a path containing `(` `)` gives 0 rows (the path is mis-parsed). One
containing `'` returned **every genome in the collection** (17,143,789) on an unfixed API. A
fixed API answers 400 instead (D6, §7).

## 3. Level B: carrying the RQL to the server

| where the RQL travels | what the client sends | server-side decoding |
|---|---|---|
| **URL query string**: `GET /genome_feature/?<rql>` | the RQL string **as-is** | none beyond the RQL parser |
| **POST body**, `Content-Type: application/rqlquery+x-www-form-urlencoded` | the RQL string **as-is** as the body | none beyond the RQL parser |
| **Inside a URL parameter**: `&http_target_filter=<rql>` | `encodeURIComponent(rql)` | one decode, then the RQL parser |
| **HTML form field** `rql=` (`application/x-www-form-urlencoded`; the website's hidden-form downloads) | field value `encodeURIComponent(rql)`; the browser then form-encodes the field again | form decode + one explicit decode (`routes/dataType.js`), then the RQL parser |

Same RQL string, four transports. The level-A encoding inside it is identical in every case.
Verified: the examples in §6 return identical counts as a URL query, an rqlquery body and a form
field.

Common mistakes. Both are a 400, and the message depends on what got doubled:

- **Copying a form request's wire bytes into `curl --data`** with the rqlquery content type sends
  the form's extra level along. A whole RQL string encoded twice gives `400 Query Syntax Error:
  unknown operator %2Ceq`. If only the value escapes are doubled (`%22` arriving as `%2522`), the
  query reaches Solr and fails as a raw Solr parse error. For curl, send the RQL string itself:
  `-H 'Content-Type: application/rqlquery+x-www-form-urlencoded' --data-binary '<rql>'`.
- **Encoding the RQL string again** for a URL query string fails the same way:
  `400 Query Syntax Error: unknown operator %2Ceq`.

## 4. What "equality" means depends on the field type

Encoding gets the value to Solr intact; the **field type** decides what matches. Check
`/<collection>/fields` (the `type` column) before promising exact matches:

| type | examples | `eq(f,"…")` matches |
|---|---|---|
| `string` | `feature_type`, `patric_id`, `genome_id` | the exact value, case-sensitively |
| `string_ci` | `product`, `gene`, `genome_name` | **a phrase, case-insensitively.** The index analyzer runs a word-delimiter filter, so the value is split into word parts and punctuation mostly ignored. A quoted value also matches **longer values containing that phrase**. |
| `text` / tokenized | free-text fields | individual words |

On `string_ci`, `eq(product,"FIG006045: Sigma factor, ECF subfamily")` returned the 8 exact
matches **and** `Sigma-70 factor FpvI (ECF subfamily), controling pyoverdin biosynthesis @
FIG006045: Sigma factor, ECF subfamily`, a multi-function product (`A @ B`) containing the
phrase. That is the schema working as defined, not an RQL defect. For true whole-value equality use
**`exact(field,value)`** (case-sensitive) or `exact(field,value,ci)` where `/capabilities` lists
`rql_exact`: see `Docs/RQL_EXACT.md`. On older servers, post-filter client-side.

**Do not send `eq()` with a long value on a `string_ci` field.** The word-delimiter analysis
that makes it a phrase match turns a long value into a very large query: a 517-character
product did not finish within 120 s on alpha, even scoped to one genome. `exact()` is a single
term lookup at any length; use it (or `keyword()`) for long values.

## 5. Character reference

What a client must send at level A, and whether the value reaches Solr intact on an API **with
the §7 fixes** (`rql_strict_values`). The last column names the defect that broke it before.
Verified against Solr-format ground truth on real `product` values (`string_ci`, so ✔ means
"correct phrase-match rows" as defined in §4).

| character in the value | encoded as | `eq(f,"…")` today | `in(f,("…"))` today | defect |
|---|---|---|---|---|
| space | `%20` | ✔ (quoted) | ✔ | |
| `,` comma | `%2C` | ✔ | ✔ | |
| `;` semicolon | `%3B` | ✔ | ✔ | |
| `/` slash | `%2F` | ✔ | ✔ | |
| `+` plus | `%2B` | ✔ | ✔ | |
| `:` colon | `%3A` | ✔ (9 rows = 8 exact + 1 containing the phrase, §4) | ✔ | |
| `(` `)` parentheses | `%28` `%29` | ✔ (was 400) | ✔ (was 0 rows) | D1 |
| `'` apostrophe | `%27` | ✔ (was 400) | ✔ (was 400) | D1; a **bare** `'` is D6 |
| `*` as a wildcard (unquoted pattern, A5) | `%2A` | ✔ | ✔ | |
| `?` as a wildcard (unquoted pattern, A5) | `%3F` | ✔ | ✔ | |
| literal `*` / `?`, `string` field (quoted) | `%2A` / `%3F` | ✔ matches literally | ✔ | |
| literal `*`, `string_ci` field | n/a | ✘ not searchable: the analyzer strips it | ✘ | schema (not a defect) |
| `!` | `%21` | ✔ (was 400 `Illegal character … !`) | ✔ | D1 |
| `&` ampersand | `%26` | ✔ (was 400) | ✔ (was 400) | D3 |
| `<` `>` | `%3C` `%3E` | ✔ (was turned into a comparison) | ✔ | D2 |
| `=` alone | `%3D` | untested: every real `=` value found also had parentheses | untested | |
| `"` double quote | `%22` inside the quotes | ✔ escaped as `\"` (offline tests) | ✔ | D3 |
| `%` percent | `%25` | ✔ (offline tests) | ✔ | D3 |
| non-ASCII (`ü`, `株`) | UTF-8 bytes, `%C3%BC` | untested; expected to work | untested | |

## 6. Worked examples

Every count here was measured on alpha (2026-12-09). Counts drift as data changes; the point is
the shape of each query and the relationships between the counts. All string values are built
with `rqlValue()` from §2.

### 6.1 One value with a space and a comma

```js
const rql = 'and(eq(genome_id,83332.12),eq(product,' + rqlValue('Transcriptional regulator, AcrR family') + '))'
// and(eq(genome_id,83332.12),eq(product,%22Transcriptional%20regulator%2C%20AcrR%20family%22))
```

`genome_feature`: **44 rows.** The same value unquoted,
`eq(product,Transcriptional%20regulator%2C%20AcrR%20family)`, returns **51**: it becomes one term
per word, ANDed, and matches products that merely contain all four words (Rule A1).

### 6.2 A list of values containing semicolons and spaces

```js
const segments = ['M; medium', 'S RNA', 'L; large']
const rql = 'in(segment,(' + segments.map(rqlValue).join(',') + '))'
// in(segment,(%22M%3B%20medium%22,%22S%20RNA%22,%22L%3B%20large%22))
```

`genome_sequence`: **268 rows**, exactly the sum of the three single-value queries
(`eq(segment,%22M%3B%20medium%22)` 105, `…%22S%20RNA%22` 63, `…%22L%3B%20large%22` 100). The list's
commas and parentheses are RQL syntax and stay bare; the `;` and spaces inside values are
encoded (Rule A3).

### 6.3 Several string conditions

```
and(eq(genome_id,511145.12),eq(feature_type,CDS),eq(annotation,PATRIC),eq(gene,%22lacZ%22))
```

`genome_feature`: **1 row**, lacZ in E. coli K-12. A single-word value doesn't need quotes today,
but quoting it costs nothing and keeps one code path for every value.

### 6.4 Punctuation that works today

```js
rqlValue('Arsenite/antimonite:H+ antiporter ArsB')
// %22Arsenite%2Fantimonite%3AH%2B%20antiporter%20ArsB%22
```

`and(eq(genome_id,511145.12),eq(product,%22Arsenite%2Fantimonite%3AH%2B%20antiporter%20ArsB%22))`:
**4 rows.** `/`, `:` and `+` are all fine when encoded. `+` in particular must be `%2B`: somewhere
between the client and Solr the value travels in a form-encoded request, where a bare `+` is
read as a space.

### 6.5 Numbers, ranges and wildcards are not quoted (wildcards in detail: §6.9)

```
and(eq(taxon_lineage_ids,1763),eq(genome_status,Complete),eq(contigs,1))     genome: 1,048
and(between(genome_length,4000000,4500000),eq(taxon_lineage_ids,1763))       genome: 43,441
and(eq(genome_id,83332.12),eq(feature_type,CDS),eq(annotation,PATRIC),eq(gene,*))
                                                                    genome_feature: 1,682 of 4,367 CDS
```

`eq(field,*)` means "has a value". `between(f,a,b)` is inclusive at both ends. **Use `between`
for range bounds, not `gt`/`lt`/`ge`/`le`.** Those four (and the FIQL forms `>`, `>=`, `<`,
`<=`) have historically had their inclusive and exclusive brackets swapped: `gt` behaves as ≥,
`ge` as >, `lt` as ≤, `le` as <. The fix is in the API behind the `rql.strictRangeOperators`
switch, off by default, because existing clients depend on the swap. When a server turns it
on, `GET /capabilities` lists `rql_strict_range` and the four operators take their
mathematical meaning. `between`, with `*` for an open end (`between(f,a,*)`), means the same
either way, so clients should move to it first. Details: `Docs/RQL_RANGE_OPERATORS.md`.

### 6.6 Phrase matching on `string_ci` (read §4 first)

```
eq(genome_name,%22Mycobacterium%20tuberculosis%20H37Rv%22)      genome: 7 rows
```

The 7 are the 3 genomes named exactly `Mycobacterium tuberculosis H37Rv`, **plus**
`… H37Rv-1`, `… H37Rv (Broad)`, `… H37Rv-ku` and `… H37Rv [PRJNA218189]`. The query is correctly
encoded; `genome_name` is phrase-matched. For an exact name use `exact(genome_name,…)` (`Docs/RQL_EXACT.md`; servers listing
`rql_exact`), or on older servers filter the returned rows client-side
(`row.genome_name === name`), or select by `genome_id` once you know it.

### 6.7 Parentheses (fixed API), and the workaround for older ones

```js
rqlValue('Ethanolamine ammonia-lyase heavy chain (EC 4.3.1.7)')
// %22Ethanolamine%20ammonia-lyase%20heavy%20chain%20%28EC%204.3.1.7%29%22
```

On an API with the §7 fixes (`rql_strict_values`), `eq(product,…)` and `in(product,(…))` return
the correct **2 rows**. On an older API both fail (400 or 0 rows; defect D1). Leaving the
parentheses bare, as `encodeURIComponent` does, mis-parses the value on any API. For an older
API, send a **Solr-format** query, which skips RQL:

```bash
curl -X POST 'https://www.bv-brc.org/api/genome_feature/' \
  -H 'Accept: application/json' \
  -H 'Content-Type: application/solrquery+x-www-form-urlencoded' \
  --data 'q=genome_id:(83332.12 OR 511145.12 OR 208964.12)&fq=product:%22Ethanolamine%20ammonia-lyase%20heavy%20chain%20%28EC%204.3.1.7%29%22&rows=25'
```

**2 rows**, correct. Inside a Solr phrase, only `"` and `\` need a backslash escape.

### 6.8 The same query over each transport

Using the RQL from 6.1 (`RQL='and(eq(genome_id,83332.12),eq(product,%22Transcriptional%20regulator%2C%20AcrR%20family%22))'`):

```bash
# URL query string: as-is
curl -H 'Accept: application/json' "https://www.bv-brc.org/api/genome_feature/?$RQL&limit(25)"

# rqlquery POST body: as-is
curl -X POST -H 'Accept: application/json' \
  -H 'Content-Type: application/rqlquery+x-www-form-urlencoded' \
  --data-binary "$RQL&limit(25)" 'https://www.bv-brc.org/api/genome_feature/'
```

```js
// HTML form field (the website's hidden-form downloads): encode the RQL once; the browser
// form-encodes the field again when it submits.
input.name = 'rql'
input.value = encodeURIComponent(rql)

// Inside a URL parameter (http_target_filter, once that ships): encode the RQL once
url += '&http_target_filter=' + encodeURIComponent(targetRql)
```

All three measured transports returned **44** for this query.

### 6.9 Wildcards

Measured on alpha 2026-12-10 against `genome_feature`; H37Rv (`83332.12`) scope unless noted.

| query | rows | what it shows |
|---|---|---|
| `eq(gene,%2A)` | 3,381 | `*` alone = "has a value" |
| `eq(gene,%22%2A%22)` | 0 | quoted, it is a literal asterisk |
| `eq(feature_type,%2ARNA)` | 98 | suffix pattern on a `string` field |
| `eq(feature_type,%2Arna)` | 0 | `string` fields are case-sensitive, patterns included |
| `eq(feature_type,%3FRNA)` | 95 | `?` = one character (tRNA, rRNA) |
| `eq(feature_type,%22%3FRNA%22)` | 0 | quoted, `?` is literal |
| `eq(feature_id,PATRIC.83332.12.NC_000962.CDS.1%2A)` | 1,075 | punctuation is fine in a `string`-field pattern |
| `in(feature_type,(%2ARNA,%22CDS%22))` | 8,454 | a pattern and a literal in one list (= 98 + 8,356) |
| `eq(product,lyase%2A)` | 25 | one word-part prefix on `string_ci` |
| `eq(product,ammonia-lyase%2A)` | 0 | punctuation in a `string_ci` pattern matches nothing |

The trap, collection-wide (`product`, no genome scope):

| value | unquoted | quoted |
|---|---|---|
| `Histidine*` | 42,048,341 | 42,048,197 |
| `Histidine ammonia-lyase*` | **0** | **1,087,947** |
| `Histidine ammonia-lyase` (no `*`) | 1,088,492 | 1,087,947 |

Quoted, `Histidine ammonia-lyase*` returns **exactly** the count of the plain phrase: the `*` is
stripped by the `string_ci` analyzer and does nothing. It looks like a working prefix search and
isn't, so don't offer it as one, and don't offer it as a workaround for anything. Unquoted, the
value has spaces, so it is not a pattern at all (A5).

## 7. Server-side defects (fixed 2026-12-11; deployed to alpha, not yet production)

**D1. `ExpandingQuery` re-encodes values with `encodeURIComponent`.**
`RQLQueryParser` passes every query through `ExpandingQuery.ResolveQuery`, which parses the RQL,
re-serializes it, and then the converter parses it again. The re-serializer (`LazyWalk` /
`Walk`) encodes string values with `encodeURIComponent`. That leaves `( ) ' ! *` bare (`*` is
harmless here, a wildcard either way; the other four are RQL syntax or illegal), so a
correctly sent `%28EC 4.3.1.7%29` reaches the second parse as `(EC 4.3.1.7)`, an operator call:
`400 unknown operator %22Ethanolamine…`. An unquoted value with an apostrophe produced a query
matching **every document** (8,973,890,028 features). As a download, that streams the
whole collection.
**Fixed:** `LazyWalk`/`Walk` and the join and workspace-group id lists re-encode with the strict
encoder (`lib/rqlEncode.js`). *Correction:* the "matches every document" case was not D1. It is
D6 below.

**D2. The `rql` library turns `%3C` / `%3E` into comparison operators** before tokenizing (FIQL
shorthand), even inside quotes. `periplasmic => Ivy` became `gt(…)`. A value containing `<` or
`>` cannot currently be expressed.
**Fixed:** before each parse, `<` `>` inside a quoted value are swapped for private-use
placeholders the parser ignores, and restored when the value is emitted. Outside quotes nothing
changes, so the shorthand still works. Limitation: a value that also contains an encoded `"` can
shift the quote pairing.

**D3. `eq`/`ne` and `in` emit values differently into the Solr query.**
`eq` leaves the value percent-encoded (`product:"hypothetical%20protein"`), which is correct only
where Solr URL-decodes the request body. `in` emits the decoded text raw, so a literal `&` in a
value splits the Solr request (400), and `%` / `+` are at risk. Neither escapes a `"` or `\`
inside the quotes.
**Fixed:** one emission helper for `eq`, `ne` and `in`. A quoted value becomes a phrase with
`\` and `"` escaped; an unquoted token is unchanged. Both are transport-encoded once.

**D4 (behaviour, not a defect). Unquoted multi-word `eq` is an AND of words.** Kept for
compatibility; Rule A1 avoids it. Changing it would alter results for existing clients and
needs a separate decision.

**D5. The join resolver double-encoded `genome()` filters.** `findJoins` handed on the
filter still transport-encoded, and every consumer encoded it again. So
`genome(eq(host_name,"Homo sapiens"))` was counted against a literal `Homo%20sapiens` and
matched nothing. A count of 0 leaves the join to Solr unchecked, so such filters **bypassed the
too-broad refusal and the taxonomic rewrite**. An 806-genome join measured on alpha was never
rewritten. With D3 encoding every quoted value, every quoted `genome()` value would have hit this.
**Fixed:** `findJoins` form-decodes the filter it extracts. Verified: the same join is now
rewritten to `{!terms}`, with the correct count.

**D6. A bare `< > " ' ;` in a GET query dropped the whole filter.** `middleware/http-params.js`
has an XSS guard on query-string parameter names. RQL in a GET query string has no `=`, so the
whole expression is the "name". The guard skipped it and the request ran with **no filter**:
`q=*:*`. A bare `'` (which `encodeURIComponent` leaves) was enough. This is what produced
"matched all 8,973,890,028 features" and "every genome" for a group path. **Fixed:** the API now
answers 400, asking for percent-encoding, and does not echo the input.

`http_target_filter` calls the converter directly and skips `ExpandingQuery`, so D1 never
affected it. It gets the D2 and D3 fixes like everything else.

**D7. `keyword()` text was emitted raw** into the form-encoded Solr request. `&` cut the query
short and `+` became a space. A bare `%` broke decoding: `&` and `%` gave a 400 on alpha.
**Fixed:** `keyword()` text is transport-encoded once, like other values, so Solr receives exactly
the text sent. Encode keyword text with `rqlEncode` (strict, **unquoted**); its quotes, if any,
are Solr phrase syntax.

**`genome(keyword(…))` on other collections** failed with Solr's `no field name specified … no
default specified via 'df'`. A keyword has no field: queried directly, the genome collection
supplies `df=text`, but inside a cross-collection join it doesn't. It surfaced only when the join
was left to Solr (between the 50,000-genome rewrite and the 150,000-genome refusal).
**Fixed:** a `genome()` filter containing `keyword()` names its default field
(`{!lucene df=text}`). Other joins are unchanged.

**Solr errors** used to reach clients as `A Database Error Occured:` plus the whole Solr error
object, as `text/html`: Java exception classes, internal shard URLs, and sometimes a
kilobytes-long grammar dump. **Fixed:** a JSON 400,
`{"status":400,"message":"Query rejected by the search backend: undefined field nosuchfield"}`,
keeping only the actionable part. The full error still goes to the server log.

## 8. Workarounds on an API without the fixes

- **Solr-format queries skip RQL entirely** and handle every character:
  `POST` with `Content-Type: application/solrquery+x-www-form-urlencoded` and a body like
  `q=*:*&fq=product:%22Enoyl-CoA%20hydratase%20%28EC%204.2.1.17%29%22` (form-encoded; Lucene
  rules apply inside the quotes). Verified: correct count for the parenthesised example.
- **Do not double-encode parentheses** to get past D1. `in(f,("…%2528…"))` returned the right
  rows only because it cancelled the D1 decode, and it **breaks on a fixed API**. Check
  `/capabilities` for `rql_strict_values` instead. (The website alpha has none left; a search for
  `%2528` finds only unrelated numbers.)
- **As of 2026-12-17 these workarounds are needed only against production**, until the merge.
- **Quote everything (A1).** That alone removes the over-matching and the match-everything case.

## 9. Evidence

The tables below are the **before** measurements, on alpha without the §7 fixes. After them
(2026-12-11, a local API with the fixes against the production cluster),
`scripts/verify-rql-values.js` passed **every** check:
- all 11 character classes matched Solr-format ground truth for both `eq` and `in`;
- wildcards were unchanged;
- the 806-genome `genome()` join was counted correctly and rewritten to `{!terms}`.

The same script against unfixed alpha reported 7 failures.

**Re-run 2026-12-17:**
- alpha (`a1bcc8c8`, fixes deployed): **ALL OK**. That covers every character class for `eq` and
  `in`, the wildcards, `genome(keyword())` across collections, short JSON Solr errors, and the
  806-genome join (1,210 rows, rewritten to `{!terms}`).
- production (master): **10 failures**, including raw HTML "A Database Error Occured" Solr
  dumps and a 400 on the quoted multi-word `genome()` join.

Measured on alpha 2026-12-09 with real `genome_feature.product` values from H37Rv (83332.12),
E. coli K-12 (511145.12) and P. aeruginosa PAO1 (208964.12), comparing the API's count with the
count in the downloaded features, for each of five encodings per character class. Representative
values:

| class | value | result, quoted and fully encoded |
|---|---|---|
| parentheses | `Ethanolamine ammonia-lyase heavy chain (EC 4.3.1.7)` | `eq` 400; `in` 0 rows (2 correct) |
| comma | `Transcriptional regulator, AcrR family` | 76 (76 correct); unquoted 80 |
| slash | `Oxidoreductase, short-chain dehydrogenase/reductase family` | 39 (39); unquoted 43 |
| apostrophe | `GTP 3',8-cyclase (EC 4.1.99.22)` | 400; unquoted `encodeURIComponent` form matched all 8,973,890,028 |
| ampersand | `Penicillin-insensitive transglycosylase (EC 2.4.2.-) & transpeptidase PBP-1C` | 400 in every form |
| `=>` | `Inhibitor of vertebrate c-type lysozyme, periplasmic => Ivy` | `eq` 400; `in` became `gt(…)`, 0 rows |
| semicolon | `Small Subunit Ribosomal RNA; ssuRNA; SSU rRNA` | 12 (12) in every form |
| `!` | `hypothetical! protein` (constructed) | 400 `Illegal character in query string encountered !` |
| colon | `FIG006045: Sigma factor, ECF subfamily` | 9: the 8 exact plus one longer product containing the phrase (§4) |

The harness that produced this is now `scripts/verify-rql-values.js`.

## 10. For API developers

- **Never re-encode a value with `encodeURIComponent`** when building RQL server-side; use the
  A2 encoder.
- **Emit values into Solr one way** (§7 D3) and test new operators with values containing
  `( ) ' & " , : < >` and a space, and run `scripts/verify-rql-values.js` against a deployment. A string-equality test on a plain word proves nothing.
- **Assert against data, not strings.** Every defect above has an operator that emits
  plausible-looking Solr. Count the rows.
