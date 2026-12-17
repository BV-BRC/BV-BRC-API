# Release notes — `alpha` → `master`

**Range:** `master 6397c6cf` → `alpha a1bcc8c8`
**Measured:** 2026-12-16 · **239 commits**, 0 behind (fast-forward) · **189 files**,
+30,079 / −35,619 · **95 merged PRs** (#206–#319) · work spanning 2026-08-25 → 2026-12-16

Re-measure before publishing — these numbers move:

```bash
git rev-list --left-right --count upstream/master...upstream/alpha
git diff --shortstat upstream/master...upstream/alpha
```

The deletions are mostly the retired download bundler and its fixtures (one `.faa` fixture
alone is 28,590 lines), not churn. Of the lines added, **10,167 across 60 files under `tests/` are tests**.
Most of this release is hardening, and most of the hardening is pinned by a regression test
that fails against the old code.

> **Scope note.** This document covers the whole `master`→`alpha` delta and is the
> publication candidate. `Docs/RELEASE_NOTES_DRAFT.md` is an older scratchpad, superseded.
> §7 is for operators and should not be published as-is; §9 is the pre-publication checklist.

---

## 1. Headline

> The API now **protects itself under load** and **fails loudly instead of silently**.
> Downloads that previously timed out, truncated, came back empty, or returned different
> data on each run now complete correctly, and faster.

Everything below is detail.

---

## 2. What users will notice

### Downloads that came back empty now work

On the current production API, a streaming download without an explicit `sort()` returns
**HTTP 200 with zero bytes**: Solr rejects the cursor and the error path ends the stream
silently. The API now adds the collection's unique key to the sort automatically, so these
downloads return data. A download that was reset mid-stream by a stale connection used to
end the same way (header, no rows); it is now retried once on a fresh connection.

### Bulk downloads of broad taxa now work

Downloads covering very large taxa — all Viruses, all Bacteria, Coronaviridae — used to
fail after about two minutes with a gateway timeout, or produce a truncated file with no
error. They now complete. A 2,500,000-record protein FASTA download of taxon 10239 was
verified end to end through a browser and Cloudflare; the same query at `limit(10000)` went
from **HTTP 524 after 125 s** to **HTTP 200 in ~5 s**. (Requires
`joinResolution.batchedDownloads`; see §7.)

### Large downloads are faster

Streaming downloads now fetch pages sized by bytes rather than a fixed 2,000 rows, and
request the next page while writing the current one. At 2,000 rows a 200,000-row download
made 100 sequential Solr requests; it now makes about 8. Measured on alpha from a
well-connected host: a subsystem TSV download in 5–6 s against production's 11 s, a
genome_feature download in 8 s against 14 s.

### Repeated downloads return the same records

A download whose filter spanned a very large taxon could return a *different* subset of
records on each run — correct count, no error, different rows (~75% differed across three
runs of one `limit(5000)` download). Identical requests now return identical results.

**If you downloaded broad-taxon data before this release:** the files were complete in
count but not reproducible. Re-download if exact reproducibility matters.

On this path `sort()` orders records *within* each internal slice, not globally. Results
are deterministic and complete; they are not globally sorted. Ordinary downloads are
unaffected.

### Tabular downloads include every column

TSV, CSV and Excel downloads without `select()` used to take their columns from the
**first row only**, so a field that row lacked was dropped from the whole file. Measured on
a 40-genome subsystem download: 7,549 `gene` values and 30,699 `refseq_locus_tag` values
were silently missing. Columns now come from the collection's schema. **Visible change:**
columns that no row fills now appear, empty (for example `user_read`/`user_write` on public
data), matching what `fl=*` already returns in JSON.

### `limit(0)` now means zero rows

`limit(0)` used to return the default 25 rows. It now sends `rows=0`, so the response
carries the count (and any facets) but no documents — the usual meaning, and the cheap way
to ask "how many?". **Clients that used `limit(0)` to mean "default page" must change it**
(the BV-BRC website had one such call, fixed in BV-BRC-Web #1663).

### Large result pages are paged correctly and always carry `Content-Range`

On production's `p3-api` and `p3-api-internal`, a `genome_feature` query with `limit` ≥ 10,000
was served by the parallel shard path, which **ignored paging**:

- `limit(N,start)` returned the **first** page again, with HTTP 200. Offset pagers silently
  received duplicates and missed the rest.
- `cursor()` returned no next cursor mark, so cursor walks stopped after one page.
- The response had **no `Content-Range` header**, so clients that read it failed. That is how
  GenomeAlignment/Mauve broke on alpha.

Now a query (as opposed to a download) always takes the standard path, which pages correctly
and sends `Content-Range` and `X-Cursor-Mark`. It was also faster there: 0.6–1.1 s vs
1.7–2.0 s for a 25,000-row page. Downloads still use the parallel path. Explicit
`X-Distributed-Query: true` / `distributed=true` still forces it for a query, which then
refuses an offset or cursor and sends `Content-Range`. (#315, #316, #317)

**Clients that page with `start`+`limit` should sort on a key ending in the collection's
unique key** (e.g. `sort(+genome_id,+feature_id)`), or use `cursor()`. Without that, two
identical requests can be answered by different replicas in different orders, so pages may
skip or repeat rows. That has always been true and is not changed by this release; see §8.

### Values with special characters work in RQL

Values containing parentheses, apostrophes, `&`, `<` or `>` were mangled on several paths
(nested queries re-encoded them, `%3C`/`%3E` became operators, `eq` and `in` encoded
differently, some filters were dropped by parameter handling). These are fixed. The client
rules for quoting and encoding values are in `Docs/RQL_VALUES.md`.

New operator: **`exact(field,value[,cs|ci])`** for whole-value equality (`eq()` on text
fields is a phrase match), documented in `Docs/RQL_EXACT.md`. `keyword()` now works inside
`genome()` joins.

### Range operators: a fix behind a switch

`gt`/`ge`/`lt`/`le` have always emitted swapped Solr brackets (`gt` behaved as ≥, `ge` as >,
and so on). The fix ships **off** (`rql.strictRangeOperators`) because existing clients
depend on the old behaviour. Clients should use `between(f,x,*)` / `between(f,*,x)`, which
is correct either way; once they do, the switch can be turned on and `/capabilities`
advertises `rql_strict_range`. Plan: `Docs/RQL_RANGE_OPERATORS.md`.

### Very broad queries are refused quickly instead of failing slowly

A query whose genome set is too large to process returns **HTTP 400** in about a second,
with a message naming the count and a machine-readable `join_too_broad` code, rather than
consuming cluster resources and timing out. Client guidance: `Docs/CLIENT-join-too-broad.md`.

### New endpoints and parameters

- **`GET /:collection/fields`** — field discovery: type, and whether each field is
  returnable, filterable, sortable and facetable.
- **`GET /capabilities`** — feature flags a client can test (e.g. `rql_strict_range`).
- **`http_filename`** — names the downloaded file.
- **`http_target_filter`** — for cross-collection downloads, a filter on the target records
  (e.g. only some segments' contigs).
- **Cross-collection downloads** — download from one collection using another's filter
  (e.g. protein FASTA for a Specialty Genes grid) in one request.
- FASTA header format strings (`http_fasta_header`) and opt-in strict field validation.

### Interrupted downloads must be restarted, not resumed

**A limitation, not a change**, stated because the failure is confusing.

> The API streams results as they are generated, so a download has no fixed size and no
> stable byte positions. HTTP range requests are not supported. If a browser download is
> interrupted, **"Resume" produces an empty file** — restart it instead. For very large or
> unattended transfers, prefer the BV-BRC command-line toolkit.

### GenBank downloads must target `/genome/`

Requesting GenBank from a feature-level collection returns a clear **400** pointing at
`/genome/`, instead of streaming millions of feature documents to recover a genome list.

### Contig FASTA headers changed format

FASTA downloads from `genome_sequence` (contigs) use the shared header formatter.
**Feature FASTA headers (protein and DNA) are unchanged**; verified byte-identical against
production on 2026-12-14.

```
before: >accn|CP002871   Mycobacterium tuberculosis HKBS1, complete genome.   [Mycobacterium tuberculosis HKBS1 | 1010834.3]
after:  >accn|CP002871| Mycobacterium tuberculosis HKBS1, complete genome. [Mycobacterium tuberculosis HKBS1 | 1010834.3]
```

Scripts that split contig headers on runs of three spaces must instead split the id at `|`
and treat everything up to `[` as the description.

### Under heavy load, some requests may be shed with `429`

Admission control ships **disabled**. When enabled, a burst of concurrent downloads is
queued briefly and then shed with `429` and a `Retry-After` header, rather than starving
interactive traffic. Downloads and interactive queries use separate pools. Clients must
honour `Retry-After` — the contract is `Docs/CLIENT-429.md`.

---

## 3. Correctness fixes — previously plausible-looking wrong output

**The section that matters most for anyone who already downloaded data.** Each returned
HTTP 200 with a well-formed but *wrong* body.

| defect | symptom |
|---|---|
| Streaming download without `sort()` | HTTP 200, zero bytes |
| Stale pooled Solr connection reset mid-download | HTTP 200, header document only, no rows |
| Multi-byte UTF-8 character split across network chunks | U+FFFD replacement characters in the data |
| Tabular serializers took columns from the first row | fields missing from TSV/CSV/Excel whenever the first row lacked them |
| Batched-join downloads ignored `sort` | identical requests returned ~75% different records |
| Large queries on the parallel shard path ignored `start` and `cursorMark` | `limit(N,start)` with N ≥ 10,000 returned page 1 again; cursor walks stopped; no `Content-Range` (production `genome_feature`) |
| Merge comparator used ICU collation, not Solr's byte order | sorted distributed results out of order (7 positions in 25,000 rows) |
| Shard pages were GETs | filters past ~148 ids: HTTP 200 with a one-byte body |
| Join enrichment cache not permission-scoped | **one user's private genome data served to another** |
| Enrichment overwrote native fields | `genome_sequence.segment` returned the genome's list, not the contig's |
| `multiQuery` stored sub-query failures as results | an inner 500's text parsed into the caller's result |
| RQL nested negation; parameter handling dropped some filters | wrong result sets for those query shapes |

The enrichment leak was a **live cross-user read**, not a latent one, and is the most
important item here for anyone assessing disclosure obligations.

---

## 4. Stability

### Worker crashes from internal HTTP self-calls — eliminated

The API called its own listening port at 17 sites — **33% of all traffic** over a 36-hour
production window (33,101 requests, 615,681 s cumulative). An inner error returned plain
text, `JSON.parse` threw inside an unhandled promise, the request hung holding a worker
slot, and the *next* Solr-backed request aborted the process. Reproduced 3/3 from two
unauthenticated GETs. Converted to in-process calls: `multiQuery`, `dataRouter`,
`ExpandingQuery`. **Ten RPC sites remain deferred** (their identity model is client-supplied).

### Every outbound request now has a deadline

A stalled connection previously hung ~166 s — long enough for Cloudflare's ~100 s limit to
fire first, so users saw a 524 while the worker still held a socket. The deadline is armed
at request *creation*, so it also bounds time **queued** for a socket.
`HTTP_REQUEST_TIMEOUT_MS`, default 120000.

### Connection hygiene

- Pooled Solr sockets now expire after 4 s idle (`SOLR_AGENT_IDLE_TIMEOUT_MS`), below
  HAProxy's 10 s keep-alive, which was closing sockets the API then reused
  (`socket hang up`).
- The HTTP server's keep-alive timeout is 65 s, above nginx's 60 s, so nginx never reuses a
  connection Node is closing (`upstream prematurely closed` in nginx's log).
- **Graceful shutdown:** on reload or restart, a worker stops accepting connections and
  lets in-flight requests finish (up to 30 s) instead of cutting them off.
- Solr error logs no longer print credentials embedded in the Solr URL.

### Other

- Upstream Solr timeouts return **504**, not 500; Solr `429`s are treated as back-pressure.
- Raw Solr error dumps are no longer returned to clients.

---

## 5. Security

### Fixed

**Anonymous account enumeration via ACL faceting.** A facet over `user_read` returned a
ranked list of account names — with **no credentials**, 100 by default and **30,513** with
`facet.limit=-1`. ACL fields are now rejected (400) as facet, group, sort and stats fields.

**Credentials written to the logs.** Every request to an unknown path (scanners hit these
constantly) dumped the whole request object to the error log, **including its
`Authorization` header and cookies**. Separately, the access log recorded tokens that
clients pass in the URL as `?http_authorization=` (JBrowse does this): 283 lines in the last
1 GB of the website instance's log alone. A 404 now logs one line with no headers or query
string, and the access log shows `http_authorization=REDACTED`. On production the 404 dumps
had grown the API error logs to 46–55 GB per worker and helped fill the log disk. (#319)

**`/test/distributed-query` unmounted.** This test endpoint, mounted on master, ran queries
**without the permission filter**.

> **Decision needed before publication:** whether to describe either finding publicly.
> Both are fixed on alpha but **live on master until this merge is deployed**, so publishing
> the detail first would disclose a working attack against production.

Also: token validation moved to the `bv-brc-auth` library; CORS credentials gated on an
origin allowlist (master's options had a typo, `credential`, so credentialed cross-origin
requests never worked there and nothing changes in practice); `Retry-After` exposed to
cross-origin clients. `npm audit`: **0 critical** (39 total), down from 2 critical.

### Still open, deliberately

- **Per-record ACL visibility** — on a record shared with you, its full ACL is readable,
  and `eq(user_read,<user>)` works as an account-existence oracle. Closing it needs
  field-level projection filtering. What shipped removed the part that *scales*.
- **`rpc/proteinFamily.js`'s `pfs_` cache is not user-scoped** — behind the RPC identity
  model. See CLAUDE.md.

---

## 6. Performance

- **Stream page sizing** (§2): ~12× fewer Solr round trips per large download.
- **Cross-collection joins resolved locally** where the genome set is small enough:
  **769 ms vs 2,447 ms** on a 14,317-genome taxon, identical results.
- **`terms()` filters emit `cache=false`**: **3,952 ms → 676 ms** on a 6,000-id query with
  another clause.
- **`Limiter` treats `in()` and `terms()` id lists alike**, so both take the same transport.
- **Large queries use the standard path**: a sorted 25,000-row page took 0.6–1.1 s there vs
  1.7–2.0 s on the parallel shard path, which now serves downloads only (§2).
- **Summary endpoints computed by slicing** when a join is refused, and cache-warmed
  nightly. Taxon 11118 (9.5M genomes) previously could not be computed at all.

---

## 7. For operators

### Deployment

1. **`npm ci`, not just a checkout** — the manifests differ (`p3-user` is replaced by
   `bv-brc-auth`, the download bundler's dependencies are gone). `bv-brc-auth` is a git
   dependency, so the host needs HTTPS access to github.com. Verify before restarting:
   ```bash
   npm ci
   node -e "require('dojo-declare/declare'); require('./lib/solrjs'); require('bv-brc-auth/validateToken'); console.log('deps OK')"
   ```
2. **pm2: set `kill_timeout: 35000`** on every API app. The graceful shutdown waits up to
   30 s; pm2's default `kill_timeout` is 1.6 s and would SIGKILL the worker first, which
   also applies to scheduled `cron_restart`s. Add `log_date_format:
   'YYYY-MM-DD HH:mm:ss.SSS Z'` too, so every log line is timestamped.
3. `pm2 reload <app>` (not `delete`).
4. `node scripts/verify-protections.js <base-url>` — it exists because twice a fully green
   offline suite covered the wrong code path and the bug only appeared on a deployed server.
5. `node scripts/clear-data-cache.js` (dry run first, then `--yes`) if any `/data`-affecting
   setting changed (`hiddenPublicTaxa`, `publicOwners`).

**Rollback** is a checkout of the previous commit plus `npm ci` again — the manifests
differ in both directions.

Note: pm2 runs `app.js` directly, so the `node` flags in `package.json`'s `start` script
(`--stack-size`, `--unhandled-rejections`) do not apply to pm2-managed workers, before or
after this release.

### Logs: rotation, and clearing the tokens already logged

- **Production logs hold tokens until they are cleared.** #319 stops new ones from being
  written. After deploying, truncate or delete the existing API logs, including
  `/disks/p3c/logs`, rather than archiving them.
- **Log rotation was added on elm 2026-12-16.** Until then none was configured, and the
  production pm2 logs had reached 509 GB, filling `/disks`. It is now `pm2-logrotate` in
  the production daemon, whose home is **`/disks/p3/pm2-home`**, not `~svcbvbrc/.pm2`.
  Settings: daily, `max_size 1G`, `retain 30`, compressed. Empty very large logs *before*
  enabling it on another host: it rotates by copying, so the first pass needs free space
  equal to every oversized file.
- **`index-worker.log` is not a pm2 log** (12 GB in the prod checkout) and needs its own
  rotation.

### Configuration: `p3api.conf` overrides MERGE with defaults

nconf merges an object in `p3api.conf` with the same object's defaults in `config.js`; it
does not replace it. **Renaming or deleting a key in `p3api.conf` does not remove a
default.** To change one, override it explicitly. This matters for `shards`, whose defaults
set `replica.type:PULL,replica.type:TLOG` for `genome_feature`, `pathway` and `subsystem`:
```json
"shards": { "subsystem": { "preference": "replica.base:random" } }
```

### New configuration

Everything ships at the conservative setting except `joinResolution.enabled`, which is on
by default and changes behaviour immediately (over-broad joins get a 400).

| key | default | effect |
|---|---|---|
| `joinResolution.enabled` | `true` | reject/rewrite over-broad cross-collection joins |
| `joinResolution.batchedDownloads` | `false` | let a refused join stream in bounded slices (broad-taxon downloads) |
| `joinResolution.slicedSummary` | `false` | compute `summary_by_taxon` by slicing |
| `joinResolution.taxonomicRewrite` | `false` | taxon-subtree rewrite: subtree minus deprecated ids, or the live id list when that is smaller |
| `joinResolution.inclusionMaxIds` | `400000` | cap on that live id list; Influenza A needs ~372k, Orthomyxoviridae ~440k |
| `queryAdmission.enabled` | `false` | bounded concurrency + queue; `429` on overflow |
| `queryAdmission.*MaxConcurrent / *MaxQueue / *MaxWaitMs` | heavy 3/6/10 s, interactive 20/20/1 s | pool sizes, **per worker** |
| `queryAdmission.slowWaitLogMs` | `250` | log a line for requests that queued at least this long |
| `streamDribble.enabled` | `false` | hold back a byte reserve to survive proxy silence limits |
| `rql.strictRangeOperators` | `false` | correct `gt`/`ge`/`lt`/`le` brackets (see §2) |
| `publicOwners` | `[]` | named owners' private rows served as public |
| `hiddenPublicTaxa.roots` | `[]` | hide public rows under these taxa (adds a large filter to every query) |
| `admin.enabled`, `admin.token` | `false` | loopback-only operational endpoints (cache refresh) |
| `cors_origins` | `[]` | origins allowed credentialed cross-origin requests |
| `solr.streamChunkSize(s)`, `streamTargetPageBytes`, `streamMaxChunkSize` | 25000 / 32 MB / 25000 | download page sizing |

**`distributedQuery` now routes downloads only.** On production `p3-api` and
`p3-api-internal`, where it is enabled for `genome_feature`, it no longer handles ordinary
queries at any size; they take the standard path. Downloads are routed by `rows` ≥
`minLimitThreshold` as before, and returned byte-identical output to the standard path on
alpha (JSON and protein FASTA, 25,000 rows). No configuration change is needed.

Removed: `publicGenomeDir` (bundler retired), `joinEnrichment` defaults (now in
`lib/joinConfig.js`; a `joinEnrichment` block in `p3api.conf` still overrides).

### Admission control: logs and metrics

With `queryAdmission.enabled`, rejections and slow waits are logged with a timestamp, the
wait time and pool occupancy, and the access log gains ` adm=<pool>:<ms>` for any request
that queued. `/stats` reports per-pool counters, **for one worker per request**.
`scripts/admission-ganglia.js` publishes them to Ganglia from cron
(`Docs/ADMISSION_GANGLIA.md`). **With admission disabled, nothing is counted** — there is no
dry-run mode; the pools are not consulted at all.

Pool sizes are per worker: cluster-facing limits are slots × workers × instances. Tune them
on production traffic, not alpha's.

### Cache warming

`scripts/warm-taxon-summaries.sh` keeps the broad-taxon summaries warm. It needs
`admin.enabled` and a token, and **must run against `127.0.0.1`**: four of the six largest
taxa take longer than Cloudflare's ~125 s budget. Measured: 53 min for six taxa, 0 failures.
Cron at 01:30; the cache TTL is 26 h so a late run cannot race its own expiry.

---

## 8. Known issues carried forward

- 10 RPC self-call sites remain, including one with a confirmed worker abort
  (`rpc/transcriptomicsGene.js:141`). Deferred behind the RPC identity model.
- Streaming errors after the first byte still end the response with HTTP 200 (the status is
  already sent); a mid-download Solr failure produces a truncated file.
- Distributed-path downloads return rows in a different order on each run (contents
  identical) unless a `sort()` is given.
- **Unsorted `start`+`limit` paging is unstable on every path.** Two identical unsorted
  `limit(10000)` requests shared 4,682 of 10,000 rows on alpha, because each can be answered
  by a different replica with a different index order. Clients that page need a sort ending
  in the unique key, or `cursor()`.
- Admission classification counts a request as heavy by `rows` ≥ 10,000, download flag or
  stream. A cursor walk with pages just under 10,000 rows is classified interactive.

---

## 9. Checklist before publishing / deploying

- [ ] Re-measure the counts in the header.
- [ ] **Decide the disclosure question** (§5) — ACL enumeration and `/test/distributed-query`.
- [ ] **Website first:** `FeatureOverview.js` used `limit(0)` for the UniProt lookup; on this
      release that returns no rows, so the link would disappear. Fixed in BV-BRC-Web #1663
      (merged to the website's `alpha` 2026-12-14). Deploy it to the production website
      before or with this release.
- [ ] **After deploying, clear the existing API logs** on every host running the API; they
      contain tokens logged before #319 (§5, §7).
- [ ] Optional: BV-BRC-Web #1676 makes `bvbrc_js_client` tolerate a missing `Content-Range`.
      The API now always sends it on queries, so this is defensive rather than required.
- [ ] **Website RQL encoding: deploy with this release, or after it, never before.** The
      website `alpha` uses the strict value encoder (`rqlValue`, BV-BRC-Web #1653/#1658). On the
      unfixed production API, values containing parentheses get a 400 or zero rows. The current
      production website is safe against the fixed API, but a bare `'` in its GET queries now
      gets a 400 instead of every row. See `Docs/RQL_VALUES.md` status.
- [ ] Keep `rql.strictRangeOperators` **off** until the production website uses `between()`
      for inclusive bounds.
- [ ] Enable `queryAdmission` only once the website handles `429` + `Retry-After`.
- [ ] Decide whether §4 and §6 belong in user-facing notes or only an operator changelog.
