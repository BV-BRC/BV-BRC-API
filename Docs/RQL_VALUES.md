# RQL values: quoting and encoding rules

**Status (2026-12-09):** the rules below are the **contract** clients should follow. The API does
**not yet fully honour them**: four server-side defects (§6) still break some characters even
when a client follows the rules exactly. §6 says which characters, and §7 gives workarounds
until the fixes land. Evidence: §8.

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

**Rule A1. Quote every string value.** Wrap it in `%22` … `%22`, an encoded double quote.

Unquoted, a multi-word value is split into one term per word and ANDed:
`eq(product,hypothetical%20protein)` becomes `product:hypothetical AND product:protein`. On
exact-match fields (`string`, `string_ci`) that returns wrong rows, not an error. Quote even
when the value has no space today: data changes.

Numbers, booleans, dates and the wildcard `*` are not strings; don't quote them
(`eq(genome_length,5000)`, `eq(sequence_id,*)`).

**Rule A2. Percent-encode every byte except `A–Z a–z 0–9 - _ . ~`.**

This is **stricter than JavaScript's `encodeURIComponent`**, which leaves `! ' ( ) *` unencoded.
`( )` and `'` are RQL syntax; an unencoded parenthesis in a value is read as the start of an
operator call. Python's `urllib.parse.quote(s, safe='-_.~')` is the reference behaviour.

```js
// JavaScript: the one value encoder every BV-BRC client should use
function rqlValue (s) {
  return '%22' + encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()) + '%22'
}

const q = 'and(eq(genome_id,83332.12),eq(product,' + rqlValue('Enoyl-CoA hydratase (EC 4.2.1.17)') + '))'
// -> and(eq(genome_id,83332.12),eq(product,%22Enoyl-CoA%20hydratase%20%28EC%204.2.1.17%29%22))
```

```python
# Python: same output, byte for byte
from urllib.parse import quote
def rql_value(s):
    return '%22' + quote(str(s), safe='-_.~') + '%22'
```

**Rule A3. Lists are built from encoded values.**
`in(field,(` + values.map(rqlValue).join(',') + `))`. The commas and parentheses of the list are
RQL syntax and stay unencoded. Every comma inside a value is `%2C` because of A2.

**Rule A4. Field names are not values.** Field names are plain identifiers
(`[A-Za-z0-9_.]`); never quote or encode them.

## 3. Level B: carrying the RQL to the server

| where the RQL travels | what the client sends | server-side decoding |
|---|---|---|
| **URL query string**: `GET /genome_feature/?<rql>` | the RQL string **as-is** | none beyond the RQL parser |
| **POST body**, `Content-Type: application/rqlquery+x-www-form-urlencoded` | the RQL string **as-is** as the body | none beyond the RQL parser |
| **Inside a URL parameter**: `&http_target_filter=<rql>` | `encodeURIComponent(rql)` | one decode, then the RQL parser |
| **HTML form field** `rql=` (`application/x-www-form-urlencoded`; the website's hidden-form downloads) | field value `encodeURIComponent(rql)`; the browser then form-encodes the field again | form decode + one explicit decode (`routes/dataType.js`), then the RQL parser |

Same RQL string, four transports. The level-A encoding inside it is identical in every case.

Common mistakes:

- **Copying a form request's wire bytes into `curl --data`** with the rqlquery content type sends
  the form's extra level along, so a `%22` arrives as `%2522`. The API answers `400 Illegal
  character in query string`. For curl, send the RQL string itself with
  `-H 'Content-Type: application/rqlquery+x-www-form-urlencoded' --data-binary '<rql>'`.
- **Encoding the RQL string again** for the query string or rqlquery body decodes to a single
  opaque token, usually `400 Unknown converter` or `Illegal character`.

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
phrase. That is the schema working as defined, not an RQL defect. True exact equality on a
`string_ci` field is not available through a filter today: post-filter the results client-side,
or use a `string`-typed field where one exists.

## 5. Character reference

What a client must send at level A, and whether the API currently gets the value to Solr intact
(✔ works today; ✘ broken today, §6 has the defect, §7 the workaround). Counts were checked on
`product` (`string_ci`), so ✔ means "correct phrase-match rows" as defined in §4.

| character in the value | encoded as | `eq(f,"…")` today | `in(f,("…"))` today | defect |
|---|---|---|---|---|
| space | `%20` | ✔ (quoted) | ✔ | |
| `,` comma | `%2C` | ✔ | ✔ | |
| `;` semicolon | `%3B` | ✔ | ✔ | |
| `/` slash | `%2F` | ✔ | ✔ | |
| `+` plus | `%2B` | ✔ | ✔ | |
| `:` colon | `%3A` | ✔ (9 rows = 8 exact + 1 containing the phrase, §4) | ✔ | |
| `(` `)` parentheses | `%28` `%29` | ✘ 400 | ✘ 0 rows | D1 |
| `'` apostrophe | `%27` | ✘ 400, or **matches every row** if unquoted | ✘ 400 | D1 |
| `*` asterisk | `%2A` | ✘ | ✘ | D1 |
| `!` | `%21` | ✘ (same mechanism) | ✘ | D1 |
| `&` ampersand | `%26` | ✘ 400 | ✘ 400 | D3 |
| `<` `>` | `%3C` `%3E` | ✘ becomes a comparison | ✘ | D2 |
| `=` alone | `%3D` | untested: every real `=` value found also had parentheses | untested | |
| `"` double quote | `%22` inside the quotes | ✘ untested; unescaped today | ✘ | D3 |
| `%` percent | `%25` | untested | untested | D3 |
| non-ASCII (`ü`, `株`) | UTF-8 bytes, `%C3%BC` | untested; expected to work | untested | |

## 6. Known server-side defects (to be fixed)

**D1. `ExpandingQuery` re-encodes values with `encodeURIComponent`.**
`RQLQueryParser` passes every query through `ExpandingQuery.ResolveQuery`, which parses the RQL,
re-serializes it, and then the converter parses it again. The re-serializer (`LazyWalk` /
`Walk`) encodes string values with `encodeURIComponent`. That leaves `( ) ' ! *` bare, so a
correctly sent `%28EC 4.3.1.7%29` reaches the second parse as `(EC 4.3.1.7)`, an operator call:
`400 unknown operator %22Ethanolamine…`. An unquoted value with an apostrophe produced a query
matching **every document** (8,973,890,028 features). As a download, that streams the
whole collection.
*Fix:* re-encode with the A2 encoder, or skip the round trip when there is nothing to expand.

**D2. The `rql` library turns `%3C` / `%3E` into comparison operators** before tokenizing (FIQL
shorthand), even inside quotes. `periplasmic => Ivy` became `gt(…)`. A value containing `<` or
`>` cannot currently be expressed.
*Fix:* protect quoted values from that rewrite before handing the string to the parser.

**D3. `eq`/`ne` and `in` emit values differently into the Solr query.**
`eq` leaves the value percent-encoded (`product:"hypothetical%20protein"`), which is correct only
where Solr URL-decodes the request body. `in` emits the decoded text raw, so a literal `&` in a
value splits the Solr request (400), and `%` / `+` are at risk. Neither escapes a `"` or `\`
inside the quotes.
*Fix:* emit every value one way: decoded, Lucene-escaped inside the quotes (`\"`, `\\`), and
transport-encoded once by the Solr client.

**D4 (behaviour, not a defect). Unquoted multi-word `eq` is an AND of words.** Kept for
compatibility; Rule A1 avoids it. Changing it would alter results for existing clients and
needs a separate decision.

`http_target_filter` (cross-collection downloads) calls the converter directly and skips
`ExpandingQuery`, so D1 does not affect it; D2 and D3 do.

## 7. Workarounds until the fixes land

- **Solr-format queries skip RQL entirely** and handle every character:
  `POST` with `Content-Type: application/solrquery+x-www-form-urlencoded` and a body like
  `q=*:*&fq=product:%22Enoyl-CoA%20hydratase%20%28EC%204.2.1.17%29%22` (form-encoded; Lucene
  rules apply inside the quotes). Verified: correct count for the parenthesised example.
- **Do not double-encode parentheses** to get past D1. `in(f,("…%2528…"))` happens to return
  the right rows today only because it cancels the D1 decode; it breaks as soon as D1 is fixed.
- **Quote everything (A1).** That alone removes the over-matching and the match-everything case.

## 8. Evidence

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
| colon | `FIG006045: Sigma factor, ECF subfamily` | 9: the 8 exact plus one longer product containing the phrase (§4) |

The harness that produced this will become a regression test when the fixes land.

## 9. For API developers

- **Never re-encode a value with `encodeURIComponent`** when building RQL server-side; use the
  A2 encoder.
- **Emit values into Solr one way** (§6 D3) and test new operators with values containing
  `( ) ' & " , :` and a space. A string-equality test on a plain word proves nothing.
- **Assert against data, not strings.** Every defect above has an operator that emits
  plausible-looking Solr. Count the rows.
