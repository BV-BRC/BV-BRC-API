# Large-limit queries on alpha: missing Content-Range, ignored offsets and cursors

2026-12-16. For: the synteny graph / GenomeAlignment developer and the BV-BRC-Web
maintainers. The API fix is BV-BRC-API PR #315
(https://github.com/BV-BRC/BV-BRC-API/pull/315); the client-side items are listed under "bvbrc_js_client" below.

## Symptom

Every GenomeAlignment / Mauve view on alpha fails with

```
TypeError: Cannot read properties of null (reading 'split')
    at BVBRCAPIService.query (bvbrc_js_client/src/index.js:136)
```

## Cause (API)

The developer's diagnosis is correct:

1. GenomeAlignment queries `genome_feature` with `limit(25000)`.
2. On alpha the API's distributed-query path takes any query with `rows >= 10000`
   (`minLimitThreshold`) on its enabled collections, and switches `req.call_method` from
   `query` to `stream` (`middleware/DistributedQuery.js`).
3. `middleware/content-range.js` returns early for anything that is not `query`, so the
   response has **no `Content-Range` header**. The rows themselves are correct.
4. `bvbrc_js_client` reads the header unconditionally and throws.

Testing this turned up a worse defect underneath. **The distributed path ignores paging
entirely**: it drops `start` and `cursorMark` and always streams from row 0. Measured live on
alpha against `genome_feature` for taxon 83332 (41,779 rows), `sort(+feature_id)`:

| request | standard path | distributed path |
|---|---|---|
| `limit(10000,10000)` | `Content-Range: items 10000-20000/41779`, rows 10000–19999 | no header, **rows 0–9999 again** |
| `cursor(*)&limit(10000)` | `Content-Range` + `X-Cursor-Mark` | neither header; the cursor walk cannot continue |

So if the client only tolerated the missing header, an offset pager would silently receive
page 1 on every request, with HTTP 200. That affects any client paging with
`limit(N,start)` at N ≥ 10000: `P3DataAPI.pm`'s `query()` (50,000-row pages),
`bvbrc_js_client` callers passing `start`, and cursor-based downloads such as the alpha
website's `CursorDownload.js` (25,000-row `cursor()` pages).

### Where it applies

| deployment | distributed path | collections |
|---|---|---|
| alpha (`p3-api-alpha`) | on | `genome_feature`, `genome_sequence`, `feature_sequence`, `subsystem` |
| production `p3-api`, `p3-api-internal` | on | `genome_feature` |
| production `p3-api-web`, `p3-api-bulk` | off | none |

The website reaches the API through `p3-api-web`, so production website traffic is not
affected. Direct API clients on production are, for `genome_feature`.

### API fix

- A `query` with `start > 0` or a cursor always takes the standard path, even with the
  `X-Distributed-Query` header or `distributed=true` overrides; no override can make the
  distributed path page correctly.
- A first-page `query` that does go distributed now gets
  `Content-Range: items 0-<min(limit,total)>/<total>`. The total comes from the shard
  prewarm. If it is missing, or a shard failed its prewarm (so the total would be short),
  the request falls back to the standard path instead of sending a wrong count.
- Streams (`http_download`, `call_method=stream`) are unchanged. Neither path honors an
  offset on a stream, and streams never carried `Content-Range`.

## bvbrc_js_client (`public/js/bvbrc_js_client/src/index.js`)

What `query()` does: it builds an RQL body (`query&limit(n,start)&select(...)`) or a Solr
body (`q=&rows=&start=&fl=`), sends a GET if the body is under 2000 characters and a POST
otherwise (via `fetchWithBackoff`, which retries 429/503), and then for
`accept: application/json` parses `Content-Range: items S-E/TOTAL` into
`QueryResult{items, start, total_items}`. It makes one request per call; paging is the
caller's job.

Defects, independent of the API fix. The API change removes the trigger for #1, but the
client should not throw away a successful response because a header is missing.

1. **Unconditional header parse (line 136).** `response.headers.get('content-range')` is
   `null` whenever the header is absent, and `.split` throws. Suggested:
   ```js
   const rows = await response.json()
   const cr = response.headers.get('content-range')
   const m = cr && cr.match(/items\s+(\d+)-(\d+)\/(\d+)/)
   const meta = m
     ? { start: parseInt(m[1], 10), total_items: parseInt(m[3], 10) }
     : { start: options.start || 0, total_items: undefined }
   return new QueryResult(rows, meta)
   ```
2. **Missing `new` (line 88).** `throw errors.InvalidQueryLanguage(...)` calls a class
   constructor without `new`, which throws "Class constructor cannot be invoked without
   'new'" instead of the intended error.
3. **`QueryResult` fallback is wrong.** `this.total_items = meta.total_items || this.length`:
   `this.length` is undefined (it should be `items.length`), and a real total of 0 also
   takes the fallback. Use `meta.total_items ?? items.length`.
4. **`limit: 0` is ignored.** `if (options.limit)` is falsy for 0, so no `limit()` is sent
   and the server returns its default 25 rows. Use `options.limit !== undefined`.
5. **Solr-mode values are not encoded.** `q=${query}` and the `fl` list go into the body
   or URL raw, so `&`, `+` or `%` in a Solr query is mangled. (RQL mode expects the caller
   to send already-encoded RQL; see BV-BRC-API `Docs/RQL_VALUES.md`.)
6. **`accept` is matched exactly.** `application/json; charset=utf-8` falls through to the
   text branch and returns a string instead of a `QueryResult`.
7. **Nothing warns about truncated results.** A limit above the server cap returns fewer
   rows than requested. Callers that need everything should page until
   `start + items.length >= total_items`, or use `cursor()`.

CORS is not a factor: `Content-Range` is in the API's exposed headers, so cross-origin
callers can read it.

## Verifying after deploy

```bash
B=https://alpha.bv-brc.org/api
Q='eq(taxon_id,83332)&sort(+feature_id)&select(feature_id)'
# first page, distributed: expect Content-Range items 0-25000/<total>
curl -s -D- -o /dev/null -H 'X-Distributed-Query: true' "$B/genome_feature/?$Q&limit(25000)" | grep -i 'content-range\|x-distributed'
# page 2: expect items 10000-20000/<total>, and a first row different from page 1
curl -s -D- -o /dev/null -H 'X-Distributed-Query: true' "$B/genome_feature/?$Q&limit(10000,10000)" | grep -i content-range
# cursor: expect Content-Range and X-Cursor-Mark
curl -s -D- -o /dev/null -H 'X-Distributed-Query: true' "$B/genome_feature/?$Q&cursor(*)&limit(10000)" | grep -i 'content-range\|x-cursor-mark'
```

## Follow-up: large queries no longer take the distributed path at all

After #315, page 1 of a `start`+`limit` walk (`start=0`) still went distributed while pages
2+ took the standard path. The two paths order rows differently, so one walk was split across
two orderings. Measured on alpha, taxon 83332:

| test | result |
|---|---|
| unsorted `limit(10000)`, page 1, distributed vs standard | **2,578 of 10,000** rows in common |
| unsorted `limit(10000)`, standard path, two identical requests | 4,682 of 10,000 in common |
| sorted `limit(25000)`, distributed vs standard | 1.7–2.0 s vs 0.6–1.1 s |

Now a `query` uses the standard path unless the caller explicitly sends
`X-Distributed-Query: true` or `distributed=true`. Only streamed downloads are routed
distributed automatically. For a single response the distributed path was slower anyway.

**Advice for clients that page with `start`+`limit`, which applies on every deployment:**
the second row of the table shows that unsorted paging is unstable even on the standard path,
because each request may be answered by a different Solr replica with a different internal
order. Always send a sort that ends in the collection's unique key (e.g.
`sort(+genome_id,+feature_id)` on `genome_feature`), or use `cursor()`, which requires one.
Without that, pages can skip or repeat rows no matter how the server routes them.
