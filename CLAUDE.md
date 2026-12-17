# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

BV-BRC API (p3api) is a Node.js/Express REST API providing access to BV-BRC bioinformatics data. It acts as a gateway to Solr backends, supporting RQL (Resource Query Language) and Solr query syntax.

## Branch state (2026-11-11; re-verified same day, counts unchanged since 2026-11-02)

**`upstream/alpha` is 161 commits AHEAD of `upstream/master`, 0 behind** — master is an
ancestor, so the merge is a **fast-forward with zero conflicts**. This section goes stale
fast; check with `git rev-list --left-right --count upstream/master...upstream/alpha` rather
than trusting any sentence in it.

- `upstream/master` = **`6397c6cf`** (unmoved since 2026-09-03), `upstream/alpha` =
  **`bec12ba9`**.
- **PR #239 (alpha → master) is the ONLY open PR**, carrying **161 commits, 119 files,
  +22,178 / −34,479, 59 merged PRs (#206–#280)**.
  - **The large deletion count is not churn.** 33k of it is the retired download bundler
    and its fixtures (`tests/test-download/83332.12/*.faa` alone is 28,590 lines);
    excluding `package-lock.json` the code/test/doc delta is +21,933 / −34,124.
  - **`package-lock.json` is NO LONGER byte-identical between the branches** — an earlier
    version of this section said it was, and the claim was load-bearing for "the
    dependabot bumps apply equally either side." Alpha removed the `archiver` tree in
    `a89d1ae6` ("retire the download bundler") and reworked the lockfile again in #280.
  - The only `package.json` delta besides dependencies is one line,
    `--stack-size=65536` → `--stack-size=7000` (65536 exceeded the OS thread stack, so
    V8's guard never fired and deep recursion segfaulted the worker instead of throwing
    `RangeError`).
- A draft of the user-facing notes for this release is
  `Docs/RELEASE_NOTES_alpha_to_master.md` (the older `Docs/RELEASE_NOTES_DRAFT.md` is
  marked superseded). Two items need a decision before publication: whether the ACL
  finding ships described or silent, and that concurrency figures stay out until
  production tuning settles.

- Everything described in the rest of this file as "on alpha only" is still exactly that.
  **Master has none of the overload-protection work, neither worker-crash fix
  (`31a1d5ad` dataRouter, `6b1335e4` ExpandingQuery), nor the self-call elimination.**

**Dependabot now targets `alpha`** (`.github/dependabot.yml`, added 2026-11-02). It used
to default to `master`, where every bump was useless twice over: the fix was not where
the work was, and a commit on `master` would end the fast-forward. **Dependabot reads
that file from the DEFAULT branch only**, so it takes effect when #239 merges.

**The remotes are `origin` (`olsonanl/p3_api`, personal fork, HTTPS) and `upstream`
(`BV-BRC/BV-BRC-API`, canonical).** An earlier version of this section said the opposite —
that `origin` was canonical, that there was *no* remote named `upstream`, and that the fork
was called `bob`. All three are wrong now. Push feature branches to `origin` and open the PR
with `--head olsonanl:<branch>`. **`gh pr edit` still does not work against this repo**
(`GraphQL: Projects (classic) is being deprecated`); `gh pr create` is fine, and to change a
body afterwards use `gh api -X PATCH repos/BV-BRC/BV-BRC-API/pulls/<n> -F body=@file`.

**All dependabot PRs are closed** — #209, #214, #215, #217, #218, #223,
#227, #233, #242, #256, #275, superseded by **#280**, one sweep against alpha; and
**#282/#283 closed 2026-11-11** as superseded by #239 (see below).

**2026-11-11: the trap is still live.** Dependabot opened #282 (`systeminformation`
5.33.1→5.33.19) and #283 (`postcss-selector-parser` 6.0.6→6.1.5) against **master** —
it reads `.github/dependabot.yml` from the default branch, which does not have
`target-branch: alpha` until #239 merges. Both were evaluated for application to alpha
and **closed as superseded**: alpha's lockfile already resolves 5.33.19 and 6.1.5
(picked up in the #280 sweep; #283 carried GHSA-rj75-hqrm-r3gf, a CPU-exhaustion fix —
`npm audit` on alpha shows neither package vulnerable, 39 advisories total, the 2
criticals being the documented `request-promise` + `@pm2/js-api` axios pair). Merging
either to master first would have ended the fast-forward. Neither is request-path
(systeminformation ← pm2-sysmonit ← pm2 devDep; postcss-selector-parser ← tailwind/
purgecss build tooling).

That queue should not be treated as noise, which is how an earlier version of this section
read. **Every one of the eleven carried an advisory**, and #227 was **critical**:
`proxy-addr` IP spoofing via an IPv4-mapped IPv6 trust subnet, in the package Express uses
to derive client IP from `X-Forwarded-For`. (Not exploitable through
`middleware/adminGate.js`, which reads `req.socket.remoteAddress` and never `req.ip` —
that was deliberate, and this advisory is why it was right.)

#280 measured **`npm audit` 66 → 55**, critical 3 → 2, high 25 → 18; confirmed by `npm ci`
on alpha after deploy. The two surviving criticals are the documented ones —
`request-promise` (deprecated upstream, no fix; retiring it is the 5-file job below) and
`@pm2/js-api`'s pinned axios 0.21.4. **Do not run `npm audit fix --force`:** it offers
`redis` 2.x → 4+, which removes the callback API `rpc/proteinFamily.js` and
`routes/dataRouter.js` both use.

**nodemailer 9.0.5 → ^10.1.4 (installed 10.3.1) shipped in #280** and was hand-verified
first: `lib/mailer.js` uses only `createTransport` (sendmail + SMTP + auth + tls) and
**callback-style** `sendMail`, all three tested against 10.3.1. Engine `>=20.0.0`; prod
runs 22.4.1. A live send has not been exercised — worth triggering one deliberately if
anything on alpha mails (indexer alerts go to `bvbrc-admin@lists.cels.anl.gov`).

**#151 is CLOSED** (2026-10-07), not open. It proposed a `protein_structure` access-control
filter; the premise did not hold. All 18,166 private-genome-joined `protein_structure` rows
carry a `pdb_id` — they are public RCSB depositions — and 34,086 rows have no `genome_id` at
all and would have vanished for every user. The filter also cost 0.2–120s. Rationale is on
the closed PR. The 9 older dependabot PRs listed under "Dependency Security Maintenance"
below (#117, #118, #123–#126, #128, #129, #133) are **also closed** — that paragraph is
stale in the other direction.

Merge-resolution notes worth keeping, from the **#202** merge — the current #239 merge is a
fast-forward and has no conflicts at all, but these apply to any future one that does. The
only conflicts were `package.json` and `package-lock.json`, and `package.json` was resolved
**in alpha's favour on all four differing lines** — keep the inlined `lib/solrjs`, keep
`dojo-declare`, keep the two test scripts, and **do not restore the external `solrjs`
dependency**. Taking master's side there looks right (its dependency work is newer) but
reintroduces the package while the code imports `lib/solrjs`; both resolve, so it fails
silently. Full risk analysis: `Docs/ALPHA_TO_MASTER_MERGE_RISK.md`.

Historical reports (`Docs/ALPHA_MERGE_REPORT.md`, `Docs/ALPHA_PR_BODY.md`,
`Docs/ALPHA_MERGE_REPORT_SLACK.txt`, `Docs/BRANCH_RISK_ANALYSIS.md`) describe the pre-#189
delta and are provenance only.

**Rolling the deployment between these two points requires `npm ci`, not just a checkout.**
The manifests differ: pre-merge master needs the external `solrjs` package, post-merge
master needs `dojo-declare` for the inlined client. A bare `git checkout` in either
direction gives every worker `Cannot find module …`. Verify before restarting:

```bash
npm ci
node -e "require('dojo-declare/declare'); require('./lib/solrjs'); console.log('deps OK')"
```

Then **`pm2 reload`**. `pm2 delete` is *not* required to pick up new code — it is only for
fixing colliding log paths. An earlier note here said otherwise.

**CI exists since 2026-12-17** (`.github/workflows/ci.yml`). On every PR and push to
`alpha`/`master` it runs, on Node 22 and 24:
- `npm run test-offline`: the util, join and distributed suites plus the CORS security suite;
- a load of the app module graph;
- `.github/scripts/check-workflows.js`, which runs `bash -n` on every workflow `run:` script
  and **rejects `${{ }}` inside one**. Pass values through `env:`; see
  `PLAN_RELEASE_VERSIONING.md`.

**Offline-suite baseline on `upstream/alpha` is 911 passing / 0 failing** (measured
2026-12-14 at `a1f892cb`, `npx mocha tests/test-util/ tests/test-join/
tests/test-distributed/`). Any failure is now a regression. The long-standing
`fastaHeaderFormatter` failure was a stale expectation, fixed with the 2026-12-14 note on
the intended contig-header format. Older baselines (478/1, 370/1, 351/1, ...) all carried that
one failure. `tests/test-security/security-cors.spec.js` is also
offline and passes **19/19** separately. The self-call work's own specs need a live API and
a populated Solr, so none of them land in these suites — run those against `:23001` with the
command in `PLAN_ELIMINATE_SELF_CALL.md`.

**`distributedQuery` defaults to `enabled: true` with an empty `excludeNodes`,** and the path
needs direct network access to every Solr replica. Production `p3api.conf` sets
`enabled: false` — that is deliberate, keep it. The `excludeNodes` list lives only in that
untracked file.

**Correction (2026-10-27): production DOES reach every Solr replica.** Several notes in
this file and under `Docs/` said it does not; that was wrong, and it muddled two separate
constraints:

- **Production** has direct replica access. `DirectSolrClient` is viable there, and the
  `excludeNodes` option exists to skip individual hosts that are down — which only makes
  sense if the rest are reachable.
- **An off-site dev laptop does not**, and neither does anything reaching Solr through a
  proxy URL. That is the real reason `media/genbank.js` and `lib/internalQuery.js` use the
  ordinary `Solrjs` client: a path that only works on-prem cannot be developed or tested
  where the work actually happens.

So "do not use `DirectSolrClient` here" remains good advice for code that must run
anywhere, but **not** because production lacks the access. If a path is production-only
and would benefit from parallel shard fan-out, `DirectSolrClient` is on the table.
Whatever keeps `distributedQuery.enabled: false` in production, it is not reachability —
re-derive the reason before changing it.

## Planning docs (not yet implemented)

Repo-root `PLAN_*.md` files are proposals, in varying states of vetting:

| doc | subject |
|---|---|
| `PLAN_ELIMINATE_SELF_CALL.md` | **DONE — merged to alpha as PR #206** (`4f64b1d4`, 2026-09-03). All 8 steps. Not on master; see below for what remains deferred. |
| `PLAN_PRIVATE_METADATA_OVERLAY.md` | Private per-user metadata collection overlaying `genome` — display, filter, facet. See below. |
| `PLAN_GENOME_POSTFILTER.md` | JS-side post-filtering for negation-only `genome()` conditions |
| `PLAN_DOWNLOAD_SSE_NOTIFICATIONS.md` | SSE start/complete events for downloads (hidden-form POSTs can't read headers) |
| `PLAN_RELEASE_VERSIONING.md` | Release tagging via GitHub workflows (modelled on BV-BRC-Web), `GET /version`, deploy-by-tag. Decisions made 2026-12-17: `v2.0.0` for #239, `v` prefix, release pages; stray `3.25.0` deleted. |
| `PLAN_SOLR_OVERLOAD_PROTECTION.md` | Multi-layer throttling; broad-taxon join OOM mitigation. **Amended — read `Docs/OVERLOAD_PROTECTION_AMENDMENT-2026-10.md` first**: the download-amplification half shipped, the join half did not, and the plan's `timeAllowed` mitigation and 10,000-genome threshold are both measurably wrong. **For the order of remaining work see `Docs/COMPLETION_PLAN-2026-10.md`**, which sequences the joins, admission control, and the production deployment into phases. |

### HTTP self-calls (merged to alpha as PR #206; not on master)

**The API called its own listening port instead of invoking handlers in-process**, at 17
sites. Over a 36-hour production window `::ffff:127.0.0.1` was the top client by a factor of
three: **33,101 requests (33% of all traffic), 615,681s cumulative**. Beyond the wasted round
trip it is a resource-loop hazard — an outer request holds a slot in the same worker pool its
children need, so parents can occupy every slot while children queue behind them.

Find the survivors with `grep -rn "get('http_port')" --include=*.js` (excluding `app.js`'s own
`listen`). The sites were **identical on master and alpha**; the fixes below are now on
**alpha only**, so every one of them is still live on master.

**There is no remote named `upstream`.** Earlier notes here and in the plan said "pushed to
upstream"; that was wrong. The remotes are `origin`
(`https://github.com/BV-BRC/BV-BRC-API`, canonical) and `bob`
(`https://github.com/olsonanl/p3_api`, a personal fork). `bob` was an SSH URL until
2026-09-03 and no key is loaded on this host, so pushes failed with
`Permission denied (publickey)`; it is HTTPS now. Also note **`gh pr edit` does not work
against this repo** — it fails with `GraphQL: Projects (classic) is being deprecated
(repository.pullRequest.projectCards)`. `gh pr create` is fine; to change a body afterwards
use `gh api -X PATCH repos/BV-BRC/BV-BRC-API/pulls/<n> -F body=@file`.

Shipped, based on `6397c6cf` (master) and merged into alpha by `4f64b1d4`:

- **`febb9cf8`** — `multiQuery` no longer stores sub-query failures as results.
  `util/http.js`'s `httpRequest` discards `res.statusCode` and resolves the body regardless,
  so a 500's error body was `JSON.parse`d into the caller's result slot inside an outer HTTP
  200. New `httpRequestWithStatus()` exposes the status; `httpRequest` is unchanged because
  four other call sites expect a bare string.
- **`fcee5a0a`** — `lib/internalQuery.js`, inert until the conversions land. Goes **direct to
  Solr** rather than synthesizing a `req`/`res` and replaying the ~27-middleware chain,
  following the `media/genbank.js` precedent (`06dd7618`).
- **`73e5d2a3`** — `multiQuery` converted.
- **`31a1d5ad`** — `dataRouter` converted (3 sites; `/taxon_category/` was already
  in-process). Also fixes a **production-crash defect** — see below.
- **`6b1335e4`** — `ExpandingQuery` converted (`runJoinQuery`, `runSDISubQuery`). Fixes the
  **same abort from a second route** and a live cross-collection-download break; see below.
- **`3fc64ead`** — wall-clock deadline in `util/http.js`. See "Outbound request timeouts"
  below; that section's two gaps are now closed.

That is the whole of the branch's code scope. **All three hot-path self-callers
(`multiQuery`, `dataRouter`, `ExpandingQuery`) are converted**; the remaining `http_port`
matches are `app.js`'s own `listen`, the 10 deferred RPC sites, `bundler/genome.js:10`, and
`util/featureSequence.js:12,29`. Status table and pickup instructions are at the top of the
plan.

Two invariants for anything built on `internalQuery`:

- **`user` is explicit at every call site; `publicFree` defaults.** Neither default is safe
  for `user` — `multiQuery` forwards the caller's identity, while `/data` must stay anonymous
  because its `apicache` key is **not user-scoped**, so inheriting an identity would leak
  private counts into a shared cache. `publicFree` defaults because `buildPermissionFq`
  fails **closed** without it and would silently over-filter exempt collections.
- **The collection allowlist must be reinstated.** The HTTP path gates it at `app.js:187`
  via `app.param('dataType')`; callers build the target from client-supplied input, so
  bypassing HTTP would otherwise allow a query against an arbitrary Solr core.

A third invariant, learned in step 6: **`lib/internalQuery.js` must not require anything
under `middleware/`.** Doing so closes a cycle through `ExpandingQuery`, and the cycle is not
benign — `RQLQueryParser` assigns `module.exports = function (…)`, replacing the exports
object, so whichever module loads first captures a stale `{}` for its partner and the failure
surfaces only when a query needs it. That is why `sanitizeErrorMessage` lives in
`lib/sanitizeErrorMessage.js` and is merely *re-exported* from `RQLQueryParser`.

The 10 RPC self-call sites are deliberately deferred (the RPC identity model is
client-supplied `params[1].token`, validated only by the inner self-call — see item 4 of
"Five defects" below). `bundler/genome.js` and `util/featureSequence.js:12,29` also
self-call and were never in the 17-site tally; they carry the same `JSON.parse` shape.
`bundler/genome.js` is still unaudited; `util/featureSequence.js:29` turned out to be dead
code (item 5).

#### `JSON.parse` on a self-call body is how a worker dies

The self-calls are not only slow — one of them has been **aborting production workers**, and
the mechanism generalizes to every remaining site. Chain, verified end to end locally:

1. `util/http.js`'s `httpRequest` **discards `res.statusCode`** and resolves the body either
   way. An inner error response is the plain-text `"A Database Error Occured: …"`, not JSON.
2. `JSON.parse(body)` throws a `SyntaxError` **inside a promise**.
3. If that promise has no rejection handler, the rejection is unhandled.
4. `--unhandled-rejections=strict` (set in `package.json`'s `start`) turns it into an
   `uncaughtException`, which **`app.js:34` swallows and continues past**.
5. The request never reaches `next()` — it **hangs forever holding a worker slot**.
6. `async_hooks` state is now corrupt, and the **next** Solr-backed request aborts the
   process: `node::AsyncHooks::push_async_context … Assertion failed: (trigger_async_id) >= (-1)`.

Reproduced **3/3** on the dev server from two unauthenticated GETs, with a control run
confirming neither alone is sufficient:

```bash
curl 'http://localhost:23001/data/distinct/genome/host_group?q=foo%3A%28'   # hangs
curl -H 'Accept: application/solr+json' http://localhost:23001/data/taxon_category/  # aborts
```

The 22 native frames match `api.err.crash-162500` exactly, and the production log lines
immediately before that abort are `dataRouter.js:60` and `:157` self-calls timing out at 120s.

**`ExpandingQuery` had the same defect, and it did not need a malformed *outer* query.**
`runJoinQuery` did `JSON.parse(body).facet_counts.facet_fields[field]` inside the **success**
handler of a `.then(ok, fail)` pair — which `fail` does not catch — so a sub-query error took
the identical path. Three ordinary client mistakes each killed the worker 3/3, unauthenticated,
one request apiece: an undefined field in the sub-query, an unknown sub-query collection, and
a smuggled `shards` parameter (the sanitizer *correctly* 400s that one; the 400 is what did
the damage on the way back). Note the second variant of the chain — when the body *is* valid
JSON, `JSON.parse` succeeds and the `.facet_counts` dereference throws instead. Same outcome.
Fixed in step 6; regression test is `tests/test-api/test.expanding-errors.spec.js`, which
takes the pre-conversion worker down on its first case.

**Fixed in `dataRouter` by `31a1d5ad` and in `ExpandingQuery` by step 6; the pattern is still
live elsewhere.** Other `JSON.parse`-on-a-self-call-body sites, each needing the same audit —
three questions, because there turned out to be three ways in: does its promise have a
rejection handler, is the parse in the `ok` or the `fail` arm, and **does its `catch`
actually `return`?**

`rpc/proteinFamily.js:51,118,131` · `rpc/msa.js:28` ·
`rpc/biosetResult.js:27,52` · `rpc/transcriptomicsGene.js:30,95,97,141,146,166,247` ·
`routes/indexer.js:151` · `bundler/genome.js` · `util/featureSequence.js`

**`rpc/transcriptomicsGene.js:141` is the worked example of the third question, and it is
live — it took the dev worker down during step 7's test runs, on both codepaths.**
`readPublicExperiments` wraps everything in `new Promise(async (resolve, reject) => …)`, an
async executor, so anything thrown inside becomes an unhandled rejection of the inner async
function rather than rejecting the outer promise. Then:

```js
let response
try {
  response = JSON.parse(res)
} catch (err) {
  reject(new Error(`readPublicExperiments(): Error parsing JSON from SOLR: ${err}`))
}          // <- no return; execution continues

const numFound = response.response.numFound   // response is undefined -> TypeError
```

The `catch` looks like it handles the error. It rejects, but it does not `return`, so control
falls straight through to a deref of `undefined`. The resulting `TypeError: Cannot read
properties of undefined (reading 'numFound')` then takes the documented six-step path to an
aborted worker. Observed identically in the pre-change and post-change logs; step 7's deadline
did not cause it, it only made it fire sooner by letting the caller give up and issue the next
Solr-backed request. Deferred with the rest of the RPC sites — but of the deferred set this is
the one with a confirmed live abort.

Two things make this worse than it looks. `app.js:34` swallowing `uncaughtException` converts
a clean crash into silent state corruption that surfaces later on an unrelated request, so
the stack trace never names the guilty route. And an `if` with no `else` around a response —
there were two in `dataRouter` — hangs by exactly the same mechanism without any exception at
all.

#### All `/data/*` counts are public-data-only

`dataRouter`'s sub-queries run with **`user: undefined`**, matching the hardcoded
`Authorization: ''` of the HTTP version they replaced. Private rows are never counted, for
any caller, authenticated or not.

**Do not "fix" this by forwarding the caller's identity.** Three of the four endpoints are
wrapped in `cacheWithRedis('1 day')` whose key is `req.originalUrl` with `appendKey: []` — it
is **not user-scoped**. An identity reaching these queries would publish one user's private
counts to every subsequent requester for 24 hours. Making these counts private-aware requires
scoping the cache key first.

**One exception to the heading, and it cuts the other way.** `/taxon_category/` does not use
`subQuery` at all — it hand-assembles its own chain and skips `DecorateQuery`, so it is not
public-only, it is **unfiltered**. See item 2 of "Five defects found during this work" below.
The `subQuery` doc comment in `routes/dataRouter.js` says "ALL /data/* COUNTS ARE
PUBLIC-DATA-ONLY"; read that as scoped to `subQuery`'s three consumers, which is where it
sits.

#### `join()` identity, and the two expanders that differ

The RQL expanders in `ExpandingQuery.js` do **not** share one identity policy. Each choice is
deliberate:

- **`runJoinQuery` forwards the caller** (`opts.req.user`), preserving what the self-call did
  with `opts.req.headers['authorization']`. A user joining against their own private genomes
  must still see them.
- **`runSDISubQuery` is pinned anonymous** (`user: undefined`). It *looks* like it forwarded,
  but its only call site passes no `opts` at all, so it always was; `ppi` is `publicFree`, so
  today this is moot either way. It is pinned explicitly, with a comment, rather than
  silently promoted.

Two behavior notes for this file:

- **A failed `join()` sub-query now returns 400** rather than degrading to
  `in(field,(NOT_A_VALID_ID))` → HTTP 200 with zero rows. Nothing was lost: before the
  conversion every reachable error *hung* instead of degrading. `GenomeGroup()` and
  `FeatureGroup()` **keep** their degradation — that path is reachable and clients depend on
  the empty answer. `tests/test-api/test.expanding-errors.spec.js` pins both.
- **A broad `join()` can pin the event loop.** `join(genome,eq(genome_status,Complete),genome_id)`
  facets to tens of thousands of ids and parsing the resulting `in(genome_id,(...))` took the
  dev server to 3.3 GB RSS with `/health` unanswerable. This is the RQL parse, not the
  transport, so the conversion neither caused nor cured it — see
  `PLAN_SOLR_OVERLOAD_PROTECTION.md`.

#### `ResolveQuery` needs the real `req`, not `{}`

`ExpandingQuery.ResolveQuery(rql, { req, res })` reads `req.user` (permission scope for join
sub-queries) and `req.headers.authorization` (the Workspace API). Passing `{}` used to throw a
`TypeError` on the unguarded `req.headers` deref, inside an unwatched promise — which killed
the process. That is fixed, but the trap moved rather than vanished: with the guard in place,
`{}` now resolves **anonymously and silently**, dropping the caller's private rows.
`middleware/CrossCollectionSource.js` was the one caller doing this, so **every
cross-collection download whose source filter contained `join()`/`GenomeGroup()`/
`FeatureGroup()` was broken**; it now threads the real `req`. Any new caller must too.

#### Five defects found during this work and deliberately NOT fixed

Each was found while auditing the self-call sites, each is out of the branch's scope, and
each was re-verified against the code on 2026-08-27. They are recorded here because the
next person to touch these files needs to know, and because two of them are worse than
their one-line descriptions suggest.

**1. `rpc/proteinFamily.js`'s `pfs_` cache serves one user's private genome to the next.**
This is the one to fix first. `fetchFamilyDataByGenomeId` (`:96`) keys Redis on
`'pfs_' + genomeId` with **no user scoping**, while the fetch that populates it forwards
`options.token` (`:114`) and therefore runs permission-scoped. So the cache is written with
one identity and read with any other, for a 24-hour TTL:

- owner requests a private genome → `pfs_<id>` holds its `pgfam_id`/`plfam_id`/`figfam_id`/
  `aa_length` rows → any anonymous caller asking for the same `genomeId` reads them back;
- and in the other direction, an anonymous request caches the empty public answer, after
  which the owner gets zero rows for their own genome until the TTL expires.

This is the **identical shape** as the enrichment leak under "Permission scoping" below —
process-wide cache, unscoped key — which is documented there as a real, live cross-user
read that was fixed. The fix is the same: prefix the key with `permissionScopeKey()` from
`lib/permissionFilter.js`. It is deferred only because it sits behind the RPC identity model
(item 3), not because it is theoretical. Note the RPC endpoint is unauthenticated at the
route level, so no login is needed to read a warm cache.

`fetchFamilyDescriptionBatch`'s cache (`:22,:53`, keyed on bare `family_id`) is **fine** and
should not be "fixed" alongside it: `protein_family_ref` is public reference data and that
fetch sends no `Authorization` at all.

**2. `routes/dataRouter.js:217` (`/taxon_category/`) queries `genome` with no permission
filter whatsoever.** It hand-assembles `RQLQueryParser → APIMethodHandler → media`, skipping
both `DecorateQuery` and `PublicDataTypes`. It returns only the *keys* of the
superkingdom/order/family facets, so this discloses the taxonomic names present among
private genomes rather than any row content — much milder than item 1, but it is the one
`/data` endpoint where "public-data-only" (see above) is not merely a limitation but an
unenforced one. It is also the only `/data` route with no `cacheWithRedis`, which is why it
has no cache-key problem of its own.

**3. `routes/rpcHandler.js:25` is a dead auth gate.** It tests `methodDef.requireAuth`;
all six RPC modules declare **`requireAuthentication`** (verified: `biosetResult:153`,
`cluster:107`, `msa:231`, `panaconda:63`, `proteinFamily:237`, `transcriptomicsGene:349`).
The property never matches, so the 401 has never fired. Harmless *today* only because every
method declares `false` — the hazard is that setting one to `true` looks like it enforces
authentication and silently does not. Fix the name and the declarations together, or delete
the gate; leaving it is the worst of the three options.

**4. The RPC identity model is client-supplied, which is why those 10 sites are deferred.**
`app.js:144` is `app.post('/', rpcHandler)` with **no auth middleware** — verified, there is
no global one either — so `req.user` is always `undefined` inside RPC. The real identity is
`params[1].token`, forwarded as an `Authorization` header on the inner self-call and
validated only by that self-call's own chain. Converting these to `internalQuery` naively
would drop the token and break private workspace transcriptomics; doing it properly means
validating the token at the RPC boundary first. That is a design change, not a transport
change.

**5. `util/featureSequence.js:24` `_getSequenceDictByHash` is dead code.** Defined, never
exported (`module.exports` at `:84` lists only `getSequenceByHash` and
`getSequenceDictByHash`), never called anywhere in the tree. Its self-call at `:29` is
therefore unreachable, unlike `getSequenceByHash`'s at `:12`, which is live. Worth deleting
rather than auditing.

One incidental payoff of step 7 worth knowing: `rpc/proteinFamily.js:7` gives its self-calls
an agent with **`maxSockets: 1`** — literally the configuration the queue-wait test models.
Concurrent RPC calls serialize behind that one socket, and before `3fc64ead` the queued ones
had no deadline of any kind. They now inherit the `util/http.js` wall-clock deadline even
though the site itself is unconverted.

### Facet counts cannot be corrected inside Solr

Worth knowing before designing anything that merges a second collection into `genome` results
— this is the finding that shapes `PLAN_PRIVATE_METADATA_OVERLAY.md`:

- **`JoinEnrichment` is post-query and page-scoped** (`middleware/JoinEnrichment.js:109`). It
  decorates the ~25 returned rows; Solr computed the facet counts over the entire matched
  DocSet long before that middleware ran.
- **`{!join fromIndex=…}` filters but does not project.** It restricts *which* docs match; it
  cannot change the field *values* Solr counts.
- **Facets bypass the distributed path entirely** (`middleware/DistributedQuery.js:171` returns
  `useDistributed: false` for `facet=true`/`group=true`), so there is no streaming hook either.

So any overlay that changes field values must correct facet counts **arithmetically, API-side,
after the query** — which is only practical when the overlay set is small enough to hold whole
(hundreds, not millions).

Files that alter **preexisting shared-path behavior** (vs. new/leaf code) — where review
effort belongs:

| file | change |
|---|---|
| `middleware/DistributedQuery.js` | join-enrichment hook; pipe-boundary error forwarding |
| `lib/solrjs/rql.js` | `terms()`; empty-group guard; unknown-operator rejection |
| `middleware/APIMethodHandler.js` | join-enrichment hook on `streamQuery` |
| `middleware/DecorateQuery.js` | delegates to `lib/permissionFilter` |

The join-enrichment hooks pipe streaming results through `JoinEnrichmentStream` whenever
`req._joinSpecs` is set. Setup is `try/catch`-guarded; mid-stream errors are handled for the
distributed path (error forwarding across the pipe boundary) but that pattern is newer than
the rest. Everything else is additive or guard-gated. The table is **provenance for the #189
/ #202 review** — it was written when the whole distributed-query + join subsystem was
net-new against master; PR #202 landed it there, so it is no longer a branch delta. Older
breakdown: `Docs/BRANCH_RISK_ANALYSIS.md`.

## Common Commands

```bash
# Install dependencies
npm install

# Start the server (port 3001 by default)
npm start

# Start with debug output
DEBUG=p3api-server npm start

# Start with distributed query debug output
DEBUG=p3api-server:distributed:* npm start

# Run tests
npm run test-api           # API tests
npm run test-permissions   # Permission tests
npm run test-media         # Media format tests
npm run test-rpc           # RPC tests
npm run test-distributed   # Distributed query tests
npx mocha tests/test-security/  # Security tests (SSRF, path traversal)

# Run a single test file
npx mocha tests/test-api/test.datatype.spec.js

# Build singularity container
npm run build-image
```

## Configuration

- Copy `p3api.conf.sample` to `p3api.conf` and configure Solr endpoints
- Test config: copy `tests/config.sample.json` to `tests/config.json` with test tokens
- Requires Redis for caching (used by apicache)

## Architecture

### Request Flow

1. **app.js** - Express entry point, mounts all routers
2. **routes/dataType.js** - Main data endpoint handler (`/:dataType/`)
3. **Middleware chain** (in order):
   - `http-params` - Extracts `http_*` query params as headers
   - `auth` - Authentication via `bv-brc-auth/validateToken`
   - `PublicDataTypes` - Handles public vs private data access
   - `RQLQueryParser` - Converts RQL to Solr query syntax
   - `DecorateQuery` - Adds user permissions to queries
   - `Limiter` - Enforces query limits
   - `JoinFieldInjector` - Injects join key fields into `fl=`, sets `req._joinSpecs`
   - `DistributedQuery` - Routes large queries through distributed shard system
   - `ShardsPreference` - Sets Solr shard routing preferences
   - `checkIfStreaming` - Converts query to stream for downloads
   - `APIMethodHandler` - Executes Solr queries
   - `JoinEnrichment` - Enriches paginated query results with joined fields
   - `media` - Content negotiation and response formatting

### Key Components

- **middleware/** - Request processing middleware
  - `RQLQueryParser.js` - RQL to Solr conversion using solrjs/rql
  - `DecorateQuery.js` - Injects user permission filters
  - `APIMethodHandler.js` - Solr query execution
  - `ExtractCustomFields.js` - Handles custom field extraction

- **media/** - Response serializers by content type
  - JSON, CSV, TSV, Excel, FASTA (DNA/protein), GFF, Newick, GenBank
  - Auto-registered from filenames in `media/index.js`
  - GenBank serializer (`genbank.js`) handles both query and streaming modes — extracts genome_ids from results, then fetches contigs/features per genome via direct Solr queries using the standard `Solrjs` client (not `DirectSolrClient` — see design note below). **GenBank downloads must target the `genome` collection** (see "GenBank downloads" below).
  - FASTA serializers (`dna+fasta.js`, `protein+fasta.js`) use `DirectSolrClient` + `SequenceJoinStream` for efficient sequence lookups with prefetch batching
  - Serializers may declare `contentTypeAliases` (array) in addition to `contentType`; `media/index.js` registers each alias for the same serializer. Used so GFF answers to both `application/gff` and `text/gff3`/`text/x-gff3`.
  - **Design note — GenBank uses Solrjs, not DirectSolrClient**: GenBank's secondary fetches (genome metadata, contigs, features) are small targeted queries scoped to a single `genome_id`. They don't benefit from `DirectSolrClient`'s parallel shard fan-out, and `DirectSolrClient` requires `SolrClusterClient` for replica discovery which needs direct network access to every Solr replica. Using the standard `Solrjs` client (same as `APIMethodHandler`) means GenBank works through any Solr proxy URL — including on offsite laptops without VPN access to the on-prem cluster. FASTA serializers use `DirectSolrClient` because they join large streaming result sets with sequence data, where direct replica access and batched prefetch are worth the complexity.

- **routes/** - Express routers
  - `dataType.js` - Main `/:dataType/` endpoints (query, get, schema)
  - `dataRouter.js` - `/data/` summary endpoints with Redis caching
  - `rpcHandler.js` - JSON-RPC endpoint at `POST /`
  - `genomePermissionRouter.js` - Genome permission management
  - `distributedQueryRouter.js` - Distributed query test endpoints (`/test/distributed-query`)

- **lib/distributed/** - Distributed query system for parallel shard queries and streaming enrichment

- **rpc/** - JSON-RPC method handlers (cluster, msa, proteinFamily, etc.)

### Query Types

- **RQL queries**: `eq(field,value)`, `and()`, `or()`, `select()`, `limit()`, etc.
- **Solr queries**: Direct Solr syntax via `application/solrquery+x-www-form-urlencoded`
- Content-Type header determines query parser selection

### Data Collections

Collections are defined in `p3api.conf`. Common ones: `genome`, `genome_feature`, `taxonomy`, `pathway`, `subsystem`, `protein_structure`

### Private Data Collections

Some collections support private data with owner-based permissions managed via `genomePermissionRouter.js`. These require the `owner`, `user_read`, and `user_write` fields. The genome-related private collections include:
- `genome`, `genome_sequence`, `genome_feature`, `pathway`, `sp_gene`, `subsystem`
- `genome_amr` - Antimicrobial resistance data
- `genome_typing` - Genome typing data (fields: genome_id, scheme_name, id, allele_profile)

**`private_genome_metadata`** (added 2026-08-21) is private but **not** in that sharing set —
see below. Registering it needed only two `config.js` entries (`collections`, and
`collectionUniqueKeys: 'id'`) because its permission fields match the contract
`lib/permissionFilter.js` already implements; `DecorateQuery` scopes it with no special code.
Its `uniqueKey` is a **UUID, not `genome_id`**, so one genome may carry several metadata
records from different owners.

**Its permissions are managed out of band, so it is deliberately absent from
`genomeCoresUUIDs` (`routes/genomePermissionRouter.js`).** That map lists the cores whose ACLs
are rewritten when a genome is shared; adding this collection would silently widen access to
private metadata every time the underlying genome is shared. The omission looks like an
oversight and carries a comment saying it is not — **don't "fix" it.**

### Hidden public taxa (`hiddenPublicTaxa`)

`hiddenPublicTaxa.roots` in `p3api.conf` hides **public** rows under those taxa from every
read path; rows visible through `owner`/`user_read`/`publicOwners` stay visible. Alpha uses
it to hide BV-BRC's public influenza genomes (genera 197911, 197912, 197913, 1511083) while
`publicOwners` exposes lowvan's. It lives in `lib/permissionFilter.js` via `lib/hiddenTaxa.js`,
so it reaches queries, gets, enrichment, cross-collection and FASTA downloads, and `/data`.

- **Only collections with ownership fields are filtered.** publicFree collections
  (`protein_feature`, `epitope`, `protein_structure`, ...) are left alone by design.
- `genome` filters on `taxon_lineage_ids` (4 ids, cheap).
  `genome_feature`, `genome_sequence`, `sp_gene`, etc. carry only `taxon_id`, so they need the
  whole subtree: **~131k ids, a ~1 MB fq on every request**. It is resolved from `taxonomy`
  at startup and daily, not hardcoded — new strain taxa arrive with every load.
- **Fails closed**: until the subtree is resolved, `taxon_id` collections serve *no* public
  rows. Set `cacheFile` so a restart starts from the last list. A refresh that shrinks the
  list by >10% is rejected (taxonomy mid-reload).
- After enabling: `pm2 reload`, then `node scripts/clear-data-cache.js --yes` (see
  "Clearing the `/data` cache" below), and note `taxonomy` docs' precomputed genome
  counts still include the hidden rows.

## Testing Requirements

- Local Solr instance — **see `Docs/LOCAL_SOLR_SETUP.md`** (Solr 9.6.1, cloud mode, configsets from [bv-brc/bv-brc-solr](https://github.com/bv-brc/bv-brc-solr)). `tests/README.md`'s pointer to `PATRIC3/patric_solr` is stale: that repo is archived and Solr 5.3-era.
- Redis server running
- Test data loaded via `tests/load-test-solr.js` (fetches from `https://www.bv-brc.org/api`, override with `DATA_API_URL`). Note it sets `owner`/`public` but **never `user_read`** — set that field directly in Solr for permission-sharing fixtures.
- Health check: `GET /health` returns "OK (version)"
- `GET /version` (`lib/version.js`, resolved once at startup) returns `version` (package.json, set by the release workflows), `tag` (null unless HEAD is exactly a tag), `describe`, `commit`, `dirty`, `started_at`, `node`. Non-checkout deploys set `BVBRC_API_VERSION` / `BVBRC_API_COMMIT`. Mounted above `/:dataType/`; its gate (`tests/test-util/test.version.spec.js`) starts the real app in a child process, because a handler-level test passes even when the route is shadowed. `verify-protections.js` prints it at the top of every report.

### Two gotchas that produce silent, misleading failures

**Streaming downloads used to require an explicit `sort()`; the server now adds one.** `solrjs.stream()` paginates with `cursorMark`, which Solr rejects (400, "Cursor functionality requires a sort containing a uniqueKey field tie breaker") unless the sort includes the collection's uniqueKey, and `_streamQuery`'s error path emits `end`, so the client received **HTTP 200 with zero bytes**. `APIMethodHandler.streamQuery` now runs `ensureSortHasUniqueKey` (`lib/sortUniqueKey.js`, shared with `cursor()`), which appends the uniqueKey (or sets it as the sort). The error path still ends the stream silently, so any *other* Solr rejection mid-download remains an empty or truncated 200 — same class as the shard-failure defect found in query-replay testing.

**Stream page sizing and prefetch (2026-12-11, -12).** Downloads walk a cursor and request page N+1 before emitting page N. The first page is `streamChunkSize` rows (default **25000**; per collection via `solr.streamChunkSizes`, built-in `genome_sequence: 10`, `feature_sequence: 5000`); every later page is sized from the previous page's bytes per row toward `solr.streamTargetPageBytes` (32 MB), capped at `solr.streamMaxChunkSize` (25000). **Sizing by bytes is the point:** rows vary ~1000× (a `genome_sequence` row is a whole contig, up to ~10 MB for a complete chromosome), so any fixed row count is either slow for small rows or unbounded in memory for large ones; a page is held as one string, V8's limit is ~512 MB, and prefetch holds a second. Bodies over `SOLR_MAX_RESPONSE_BYTES` (400 MB) are rejected (`ERESPONSETOOLARGE`). History: at 2000 rows a 200k-row download made 100 sequential requests against a 25k-row cursor client's 8 — 1.7× slower than the Go SDK on production and 4× on alpha (fixed cost ≈ 0.14 s/request on production, ≈ 0.8 s on alpha because of the ~1 MB hiddenPublicTaxa filter); #306 cut alpha to ~1.2–1.3×. Response bodies are collected as Buffers and decoded once — **`rawData += chunk.toString()` corrupted any multi-byte UTF-8 character split across network chunks** (U+FFFD in the parsed doc). The distributed path (`cursorBatchSize`, parallel across shards) is separate and unchanged. Gate: `tests/test-util/test.streamPages.spec.js`.

**Token validation can fail silently behind Cloudflare.** `bv-brc-auth/validateToken` fetches the signing key from `user.patricbrc.org/public_key`. Cloudflare answers clients whose `User-Agent` it does not recognize with a 403 challenge page; the key fetch then yields HTML, `getSigner` rejects, and *every* token is refused — requests fall through to anonymous and simply return less data, with no error. Symptom: authenticated queries return only public rows.

Diagnose with a **Node** request, not curl — curl's default UA passes, so curl-based checks mislead:

```bash
node -e "require('https').get('https://user.patricbrc.org/public_key', r => console.log(r.statusCode))"   # 403 => blocked
```

**Fixed on both sides as of 2026-08-17 — no local patch required any more.** The app side is covered by "Outbound User-Agent" below. The token side used to be a hand-edit to `node_modules/p3-user/validateToken.js` that did **not** survive `npm install`; that is obsolete. Token validation now comes from the `bv-brc-auth` package, whose `validateToken.js` sends `withUserAgent()` and carries the non-JSON signer guard. **Do not re-apply the old patch.** If authenticated requests start returning only public rows again, check the pinned `bv-brc-auth` SHA and re-run the Node probe above rather than reaching for `node_modules`.

## Distributed Query System

The distributed query system (`lib/distributed/`) provides direct parallel querying of Solr shards for improved performance on large result sets.

### Key Components

- **DistributedQueryManager** - High-level orchestrator for distributed queries
- **ParallelQueryCoordinator** - Manages concurrent queries across shards (unordered output)
- **MergeSortStream** - K-way merge sort for sorted output across shards
- **ShardCursorStream** - Cursor-based pagination for individual shards
- **SolrClusterClient** - Cluster metadata with caching
- **JoinEnrichmentStream** - Transform stream for inline join enrichment during streaming

### Configuration

Add to `p3api.conf`:
```json
{
  "distributedQuery": {
    "maxParallelism": 8,
    "cursorBatchSize": 2000,
    "excludeNodes": ["hostname1\\.", "hostname2\\."],
    "rejectUnauthorized": false,
    "ca": "/path/to/ca-cert.pem"
  }
}
```

### Debug Output

```bash
# Enable distributed query debugging
DEBUG=p3api-server:distributed:* npm start

# Specific components
DEBUG=p3api-server:distributed:coordinator npm start
DEBUG=p3api-server:distributed:shard-cursor npm start
DEBUG=p3api-server:distributed:cluster npm start
```

### Testing

```bash
# Run distributed query tests
npm run test-distributed

# Test endpoint
curl -X POST http://localhost:3001/test/distributed-query \
  -H "Content-Type: application/json" \
  -d '{"collection": "genome_feature", "query": "fq=genome_id:123"}'
```

### Network Requirements

The distributed query system requires direct network access to all Solr shard replicas. If some hosts are inaccessible, use `excludeNodes` to filter them out. Each shard must have at least one accessible replica.

### Paged queries take the standard path; the distributed path sets its own Content-Range

The distributed path always streams from row 0 (`stripManagedParams` drops `start` and
`cursorMark`) and switches `call_method` to `stream`, which `content-range.js` skips. Until
2026-12-16 that meant `limit(10000,10000)` silently returned page 1 again, `cursor()` got no
next mark, and no `Content-Range` was sent. That last part crashed `bvbrc_js_client`
(GenomeAlignment on alpha). Now `shouldUseDistributedQuery` refuses a `query` with
`start>0`, a cursor, or `prewarmShards: false`, ahead of the overrides. The middleware sets
`Content-Range` from the prewarm total and falls back to the standard path if that total is
missing or partial. Write-up for client developers: `Docs/DISTRIBUTED_PAGING_DEFECT-2026-12.md`.
Gate: the "paged query" and "carries Content-Range" blocks in
`tests/test-distributed/test.middleware.spec.js` (11 fail before).

**Follow-up the same day: a `query` is no longer routed distributed at all unless the
caller asks** (`X-Distributed-Query: true` or `distributed=true`). With pages 2+ on the
standard path, sending page 1 distributed split one `start`+`limit` walk across two
transports with different row orders. Measured on alpha with unsorted `limit(10000)`, page 1
shared **2,578 of 10,000** rows between the two paths, and ties on a non-unique sort diverge the
same way. It was also slower for a single response: sorted `limit(25000)` took 1.7–2.0 s
distributed vs 0.6–1.1 s standard. Only streams (downloads) are routed automatically. The
#315 guards and `Content-Range` still apply to an overridden query. Separately, **unsorted
paging is unstable even on the standard path alone** (two identical requests shared 4,682
of 10,000 rows, because each can land on a different replica with a different index order).
That predates this work and is not fixed; a client that pages needs a sort ending in the
uniqueKey, or `cursor()`.

**#316 also switched off distributed DOWNLOADS, which is fixed in the follow-up.** A download reaches
`DistributedQuery` as `call_method: 'query'`; it only becomes `'stream'` in `checkIfStreaming`,
which runs *later* in the chain (`routes/dataType.js`). #316 refused every `'query'`, so the
distributed path went idle on alpha. Its tests passed because their fixtures used
`call_method: 'stream'`, a request shape a download never has at that point. Classification now
goes through `willStream(req)`, exported from `middleware/stream.js` and shared with
`checkIfStreaming` so the two cannot drift. **Test routing with `call_method: 'query'` +
`isDownload`, not `'stream'`.**

### Shard pages are POSTs — do not convert them back to GET

`ShardCursorStream` sends each cursor page as a **POST with a form-encoded body**. It was the
last GET in the subsystem carrying a user-sized filter, and that broke `terms()`:

- An RQL `terms()`/`in()` clause over a few hundred feature ids crosses Jetty's default
  **`requestHeaderSize` of 8192 bytes**. The shard answers **`414 URI Too Long`**.
- The client sees **HTTP 200 with a one-byte body, `[`** — `media/json.js` writes the opening
  bracket before the first document arrives, so no mid-stream shard failure can change the
  status code. Same empty-200-on-failure class as the streaming-`sort()` and shard-failure
  defects documented elsewhere in this file.
- Measured ceiling ≈ **148 feature ids** (~55 bytes each). Verified after the fix: 3000 ids,
  a **166 KB** `fq` (~20× the old ceiling), returns 2,338,240 bytes byte-identical to the
  standard path.

Two traps if you touch `_buildQueryParams`:

- **Parse the caller's fragment, don't concatenate it.** `URLSearchParams` decodes it exactly
  as Solr decodes a query string (`+`→space, `%XX`→byte) and re-encodes it for the body, so
  Solr local params like `{!terms f=x}` and values containing spaces survive intact.
- **`append()`, not `set()`, for caller params, and only default `q=*:*` when the caller has
  none.** Repeated `fq=` must all survive, and an unconditional `q=*:*` produces a duplicate
  `q=` and an empty result set when the RQL constraint landed in `q=` rather than `fq=`.

This bug only bites where `distributedQuery.enabled` is true. Production sets it `false`, and
`in()` never reached the path at all — `Limiter.detectFixedIdCount` caps a fixed-id query's
limit to `idCount + 10`, dropping it below `minLimitThreshold` (10000). `feature_sequence` is
likewise immune because it is not in `enabledCollections`.

`terms()` used to be the exception that let a user-sized filter through; as of the
`detectFixedIdCount` change it is capped the same way, so **nothing in normal use reaches this
code path with a large filter any more**. That makes the gate below the only thing holding the
regression down — do not delete it on the grounds that the bug is unreachable.

Gate: `tests/test-distributed/test.shardcursor-post.spec.js` (9 tests, fully offline against a
stub Solr; all 9 fail against the pre-change module).

### The merge comparator must match Solr's byte order, not ICU collation

**`MinHeap.compareUtf8` exists because `localeCompare` silently misordered sorted distributed
results.** Solr sorts string fields on their indexed BytesRef, which Lucene compares as
**unsigned UTF-8 bytes**. `localeCompare` is ICU collation and orders by base letter, ignoring
case at the primary level, so the two disagree: ICU puts `misc_feature` before `misc_RNA`,
Solr puts `misc_RNA` first (`R` 0x52 < `f` 0x66).

That only matters because each shard arrives **already sorted by Solr** — `MergeSortStream`'s
k-way merge is only correct if its comparator agrees with the order its inputs came in.
Disagreement interleaves correctly-sorted shards into a wrongly-ordered output. A live
`sort(+feature_id)&limit(25000)` returned **7 out-of-order positions** in 25,000 rows against
a monotonic standard-path response.

Anything comparing sort-field values must go through `MinHeap.compareUtf8`. It is not simply
`Buffer.compare`: JS `<` is UTF-16 code-unit order, which is *identical* to UTF-8 byte order
for any string without a surrogate pair, so the common case is handled natively and only
strings carrying a supplementary character fall back to an explicit byte compare. That
matters — `Buffer.compare` on every comparison measured **10× slower than the `localeCompare`
it replaces** (1071 vs 107 ns), while the guarded form is 123 ns, i.e. free. The fallback is
not decorative: UTF-8 sorts supplementary characters above all BMP code points, whereas their
UTF-16 surrogates (0xD800–0xDBFF) fall below the 0xE000–0xFFFF range, so plain `<` gets emoji
vs. private-use characters backwards.

Verified live after the fix, distributed vs standard path, **byte-identical documents** in
every case: `sort(+feature_id)`, `sort(+feature_type)` (the field carrying the
`misc_RNA`/`misc_feature` collision), `sort(+product)` (free text), a descending sort, and a
3000-id `terms()` filter combined with a mixed-case sort. Each previously had out-of-order
positions or, for the last, failed outright.

Gate: the `compareUtf8` and mixed-case cases in `tests/test-distributed/test.minheap.spec.js`
(6 tests, offline; all 6 fail against the pre-change comparator, and the 23 pre-existing tests
in that file pass either way — none of them encoded the ICU behavior).

Note this fix does **not** touch missing-value ordering. `fieldComparator` sorts
`null`/`undefined` last on ascending, which is Solr's `sortMissingLast` behavior but not its
universal default; if a sorted distributed query ever disagrees with the standard path on rows
missing the sort field, that is where to look.

## Verifying the overload protections against a running server

`scripts/verify-protections.js` exercises a deployment and reports which protections are
present and working. **Run it after every deploy that touches the query path.**

```bash
node scripts/verify-protections.js https://alpha.bv-brc.org/api
node scripts/verify-protections.js https://alpha.bv-brc.org/api --load --concurrency 10
node scripts/verify-protections.js http://localhost:3001 --only=joins,regression
```

Read-only (every request is a query), no dependencies, exit code = number of failures.
Groups: `admission`, `joins`, `timeouts`, `security`, `regression`, `load` (opt-in).

**Why it exists: twice, a full green offline suite covered the wrong code path and the bug
only appeared against a deployed server.** Phase 0.1 patched solrjs's `subQuery()` but not
`query()` — the method the main data path actually uses — so every unit test passed while a
real 429 still reached the client as a 500. Phase 1's sanitizer keyed off `req.queryType` to
tell a client-written join from a generated one; `queryType` comes from the *content-type*,
so **every `genome()` query 400'd on alpha**, through a suite that contained a test named for
exactly that trap. Offline tests cannot catch a wrong assumption about the live request
shape; this can.

Two things it is careful about, both learned the hard way:

- **A 200 is not success.** `regression` asserts byte counts on a streaming download,
  because this codebase's characteristic failure is HTTP 200 with a truncated or empty body
  (the `sort()` trap, mid-stream shard failure, the 8 KB shard-fetch ceiling). The `load`
  group asserts every concurrent download returns an *identical* size.
- **A Cloudflare 524 is not a protection failure.** The origin was simply slower than the
  edge's ~100s limit, and it is intermittent — measured on alpha 2026-10-16, 10 concurrent
  downloads produced nine 524s on one run and ten 200s minutes later. Reported as SKIP with
  the numbers, so a transient edge timeout cannot make a healthy deployment look broken.

The `load` group samples `/stats` every 250 ms while the load runs, which is the only way to
see queue depth — it is zero before and after. With `queryAdmission.enabled: false` (the
shipped default) that is a **dry run**: it reports what *would* have been bounded, which is
what the pool sizes should be tuned against before enforcement is switched on.

### Admission control, measured end to end (alpha, 2026-10-17)

First run with `queryAdmission.enabled: true` on a real deployment. **8/8 in the `load`
group at `--concurrency 30`:**

```
30 requests in 8.3s — 27 ok, 3 shed (429), 0 other
Retry-After: 10        "The server is busy processing other large requests. Please retry shortly."
median shed latency 0.99s
peak heavy active=3 depth=6; peak socket queue=0
all 27 completed downloads returned 2,850,853 bytes — identical
```

Concurrency pinned at exactly the 3-slot limit, the queue filled to its 6-deep bound,
overflow shed in ~1 s with a valid `Retry-After`, and **no truncated-but-200 downloads**.
The socket queue stayed empty throughout, which is the point of keeping the admission pool
smaller than `maxSockets` (3 vs 8): admitted work never waits on the agent.

**`--concurrency 12` is not enough to shed, and that is not a failure.** A download finishes
in ~4 s, so 12 requests drain through 3 slots + 6 queue without the queue ever filling —
the run reports 23/24 with "all 12 admitted". The harness says so in the failure text. Use
**30** to demonstrate shedding.

**Which pool a request lands in decides whether the website ever sees a 429**, and the split
is deliberate:

| pool | slots | queue | wait | what lands here |
|---|---|---|---|---|
| `heavy` | 3 | 6 | 10 s | `http_download=true`, `call_method=stream`, `rows>=10000` |
| `interactive` | 20 | 20 | 1 s | grid pages, facets, single gets — everything else |

The harness issues **only heavy downloads**, so it saturates `heavy` and leaves
`interactive` untouched (`rejected_*` stayed 0 on every run). A user browsing grids during
the load sees nothing; a user clicking ~10 downloads at once gets shed. That is the intent —
shed the amplifier, keep the UI alive. Exercising the website's 429 path on *ordinary* grid
traffic needs >40 concurrent queries or a Solr slow enough to blow the 1 s queue deadline;
temporarily lowering `interactiveMaxConcurrent`/`interactiveMaxQueue` is far more reliable
than trying to generate that by hand.

**Pool state is per worker, and alpha runs THREE workers — so the table above is per
worker, not per deployment.** Confirmed 2026-10-29. Effective cluster-facing limits on
alpha are **heavy 9 slots / 18 queue** and **interactive 60 / 60**, i.e. slots × workers.

`default_pm2_config.js` (tracked) says `instances: 1`, so the worker count comes from an
untracked deployment override — the same pattern as `p3api.conf`. **Do not infer the
worker count from the tracked config.** Measure it:

```bash
# distinct pids across repeated calls = worker count
for i in $(seq 1 8); do curl -s $BASE/stats | python3 -c 'import json,sys; print(json.load(sys.stdin)["pid"])'; done | sort -u
```

Two consequences that bite immediately:

- **`/stats` is a per-worker sample, not a deployment view.** Whichever worker answers
  reports only its own pools, so a single reading showing `heavy.active=0` means nothing
  — a download may be saturating a different worker. Repeated samples appear to
  oscillate; that is round-robin across workers, not activity changing. Any load harness
  reading `/stats` must either aggregate across pids or be read as a lower bound.
- **The 2026-10-17 admission measurements above were taken against one worker.** Their
  per-pool conclusions still hold, but the deployment-level shedding threshold on a
  3-worker alpha is 3× what that run implies.

**Tuning is deliberately deferred until production runs this.** Alpha is the wrong place
to size these: production carries heavier, currently unprotected traffic, and tuning
against alpha's lighter load would bake in the wrong numbers. Expect to revisit
`heavyMaxConcurrent` / `interactiveMaxConcurrent` and the worker count together — they
multiply, so changing one without the other moves the real limit unexpectedly.

### Reading admission control from the logs

With `queryAdmission.enabled: true`, three things appear in the worker's stdout log, all
keyed by the same `rid` as the access log:

```
[ISO] [Admission] rejected category=heavy reason=queue_full pool=heavy waited=0ms active=3/3 depth=6/6 rid=…
[ISO] [Admission] slow wait category=interactive pool=interactive waited=815ms active=20/20 depth=4/20 rid=…
[ISO] ::1 GET /… 200 1495.652 [QUERY 673] ms - 1700088 <unauth> rid=… adm=interactive:815
```

- **`rejected`**: every 429 from admission (`queue_full` or `wait_timeout`).
- **`slow wait`**: a request admitted after queueing at least `queryAdmission.slowWaitLogMs`
  (default 250 ms).
- **` adm=<category>:<ms>`** on the access line: any request that queued at all. Lines for
  requests admitted at once are unchanged. It is part of the `request-id` morgan token
  because morgan prints `-` for an empty token.

`/stats` adds `waited_admitted_total`, `wait_ms_total` and `wait_ms_max` per pool (queued
admissions only; mean queued wait = total / count). Rejection lines before this change had
no timestamp and no occupancy; alpha's pm2 config does not add `log_date_format`.
Nothing is logged while admission is disabled.

**Ganglia:** `scripts/admission-ganglia.js`, run from cron once a minute on each API host,
publishes the pool gauges, per-minute rates and mean queued wait via `gmetric` (group
`p3api_admission`). It samples `/stats` repeatedly to cover every worker. Install and
metric reference: `Docs/ADMISSION_GANGLIA.md`.

### `Retry-After` must stay in `EXPOSED_HEADERS`

`app.js`'s terminal error handler sets `Retry-After` on every 429 and 503 — admission
rejections and Solr circuit-breaker trips (`SolrHttpError`) alike. It was **not** in
`EXPOSED_HEADERS` in `util/corsOptions.js` until PR #240, so for a **cross-origin** caller
the browser stripped it before JS could read it, silently. The client sees the 429, cannot
see the pacing, and falls back to its own default backoff — retrying faster than the server
asked, exactly when the cluster is already shedding.

Same-origin callers were never affected: the website reaches the API through the relative
`/api-for-website/` path and reads every header. **That asymmetry is the trap** — testing
429 handling same-origin passes while the cross-origin path silently ignores the server's
pacing. Note the allowlist gates *credentials, not reads*, so anonymous third-party
consumers get the header too; they are the callers least likely to have bespoke backoff.

Gate: two cases in `tests/test-security/security-cors.spec.js`, both of which fail against
the pre-#240 list. Client-side contract: `Docs/CLIENT-429.md`.

## Trace Replay & Shakedown Testing

`scripts/replay-queries.js` replays captured real-user API traces against a dev server and deep-diffs each response against the recorded original. It was moved into this module (it originated in the web module) because the queries it exercises are the API's responsibility. It was the primary tool used to shake down the `feature/distributed-query` branch — full findings in `Docs/DISTRIBUTED_QUERY_SHAKEDOWN.md`.

### Trace logs and tokens

- Trace logs: `/disks1/p3/query_log/<user>@...jsonl` (JSONL, one request/response per line; filename embeds the capture timestamp `...YYYY-MM-DDTHH-MM-SS-mmmZ.jsonl`).
- Per-user auth tokens: `token.<user>` in the repo root (git-ignored; treat as secrets).

### Two validation modes

- **Recorded replay** (default) — replay each query against the dev API and diff the live response against the recorded one. Data drift between capture and replay is the dominant noise source.
- **Live A/B** (`--compare <url>`) — send each query to *both* the dev server and a reference endpoint (e.g. production `https://www.bv-brc.org/api`) at the same instant against the same live Solr, and compare the two live responses to each other (recorded response ignored). This isolates *code* differences from time drift; since production has no distributed subsystem, it directly checks that the distributed path matches the standard path. This is the strongest test.

### Key flags

- `--compare <url>` — live A/B against a second endpoint.
- `--inserted-before <ISO|auto>` — appends a `date_inserted` upper bound to each query (`auto` uses the per-entry `ts`, falling back to the timestamp parsed from the log filename) to eliminate post-capture ingestion drift. Applied only to collections that carry `date_inserted` (hardcoded allowlist; override with `--inserted-before-collections`) and only to plain collection queries. RQL colons in the datetime are `%3A`-encoded (`:` is RQL's type-converter separator).
- `--ignore-order` — treat arrays order-insensitively; required for unsorted queries (`in(...)` without `sort(...)`), which Solr returns in a different order over time.
- `--token <tok>`, `--summary`, `--output <file>`.

The comparator ignores volatile `_version_` (Solr's optimistic-concurrency stamp) and the query echo (`responseHeader.params.q`/`.fq`, which differ cosmetically across RQL→Solr formatting). `response.*` is compared first, so ignoring these never hides a real data difference.

### Example

```bash
node scripts/replay-queries.js /disks1/p3/query_log/<user>@...jsonl http://localhost:23001 \
  --token "$(cat token.<user>)" --ignore-order --inserted-before auto --summary
# live A/B against production:
node scripts/replay-queries.js /disks1/p3/query_log/<user>@...jsonl http://localhost:23001 \
  --compare https://www.bv-brc.org/api --token "$(cat token.<user>)" --ignore-order --summary
```

### Shakedown result (for context)

Five defects were found and fixed (alias resolution, dropped `q=` constraint, backpressure EOF truncation, JSON-stream header crash, facet/group misrouting) and the branch was validated as **result-identical to production** across four user workloads — all remaining diffs are SolrCloud replica drift, not code. Note that not every trace exercises the distributed streaming path: a query only engages it when it targets an enabled collection (`genome_feature`, `genome`, `pathway`, `subsystem`), is a `stream` (no `facet=true`/`group=true`), and has `rows >= minLimitThreshold`. **Since 2026-12-16 a plain `query` never engages it without an explicit override** (see "Paged queries" below), so replaying a query trace now tests only the standard path unless it sends `X-Distributed-Query: true`. Recent traces whose large queries were facet requests or hit non-enabled collections took the standard path and did not test distributed streaming. Check the `X-Distributed-Query` response header (requires `exposeMetadataHeaders`) to confirm whether a query actually engaged the distributed path.

## Dependency Security Maintenance

Baseline refresh done 2026-08-17 (branch `deps/security-refresh`). `npm audit` went
**106 → 53** advisories (critical 15→11, high 59→22). Test results are byte-identical to
pristine alpha, so the refresh introduced no regressions.

### Never declare `npm` as a dependency

`package.json` used to list `"npm"` and `"install"` — neither imported anywhere
(`require('npm')` / `require('install')` → 0 hits), nothing invoking
`node_modules/.bin/npm`. They arrived incidentally in `84e20f6f`, a commit about solrjs that
never mentions them; almost certainly a stray `npm install npm install`.

Declaring `npm` vendors the **entire npm CLI** into the tree: 143 of 1339 lockfile entries
lived under `node_modules/npm/`. Its subpackages (`@npmcli/*`, `@sigstore/*`, `libnpm*`,
`pacote`, `cacache`) declare `node: ^20.17.0 || >=22.9.0`, so on prod's Node 22.4.1 every
install printed **80+ `EBADENGINE` warnings** — npm complaining that a vendored copy of
*itself*, which nothing would ever execute, didn't match the running Node. Production runs
from a persistent checkout on the **system** npm, so the vendored copy was pure dead weight.

Removing both dropped 145 packages. `apicache` was bumped `^1.6.2 → ^1.6.3` at the same time
(1.6.2 declares `node: >=8 <=15`, the one remaining warning; 1.6.3 relaxes it to `>=8`).
`npm install` is now silent on EBADENGINE.

If EBADENGINE noise reappears, check for a package that vendors a toolchain before assuming
the running Node is wrong. Note the repo pins **no** Node version (no `engines`, no
`.nvmrc`), so nothing catches this class of drift automatically.

### What changed

Only three manifest entries moved; everything else was a lockfile-only in-range update
(`npm audit fix --package-lock-only`, which needed no `package.json` edits and cleared 49
advisories on its own).

| dep | from | to | why it was safe |
|---|---|---|---|
| `ejs` | `^2.7.4` | `^3.1.10` | major, but the 2→3 break is the removal of old-style `<% include x %>`. **The 5 templates in `views/` contain zero includes** and all compile clean under 3.1.10. |
| `nodemailer` | `^6.10.1` | `^9.0.5` | major, but `lib/mailer.js` uses only `createTransport` (sendmail + SMTP + auth + tls) and callback-style `sendMail`. All verified working on 9.0.5. |
| `nconf` | `^0.10.0` | `^0.13.0` | major, but `config.js:234` is the sole consumer — one chained `argv().env().file().defaults()`. Verified identical resolution on 0.13. |

### Do not bump these without a real migration

`npm audit fix --force` will offer them. Each is a genuine breaking change, not a version bump:

- **`redis` 2.x → 4+** — v4 removed the callback API. `rpc/proteinFamily.js` and
  `routes/dataRouter.js` both use `client.get(key, cb)` / `client.set(k, v, 'EX', ttl)`.
  Needs a promise/`node-redis` v4 rewrite plus an `apicache` compatibility check.
- **`pm2`** — process supervisor, not imported by any app code. Its CVEs are ops-surface, not
  request-path. It is a **devDependency**; the container installs pm2 globally
  (`singularity.def:51`) and prod runs `app.js` under pm2 via `default_pm2_config.js`.
  (`forever` used to sit here too — **removed 2026-08-17**, see below.)
- **`request-promise` / `request`** — deprecated upstream, no fix exists. **Retired
  2026-12-10** (see "Retired 2026-12-10" below) — both criticals are gone.
- **`mocha` 7 → 11** — dev-only; would need a test-suite pass.

### Deprecation warnings on `npm install`

Distinct from vulnerabilities — `npm audit` never reports these, so they need their own pass.
After the refresh, the ones that remain on a cold install are **almost all transitive and not
fixable from this repo**:

| warning | comes from | ours? |
|---|---|---|
| ~~`nodemailer@1.11.0`, `mailcomposer@2.1.0`, `buildmail@2.0.0`~~ | ~~`p3-user`'s pinned nodemailer 1.x~~ | **cleared** by the p3-user repin |
| ~~`bson@0.2.22`~~ | ~~`p3-user` → `^0.2.17`~~ | **cleared** — p3-user is no longer installed at all (#298, `bv-brc-auth`) |
| ~~`request-promise@4.2.2`~~ | ~~**root** (`routes/genomePermissionRouter.js` + tests)~~ | **cleared** — ported to `axios` (#299) |
| `rimraf@3.0.2` | `@mapbox/node-pre-gyp`, `flat-cache`, `temp`, `utile` | no |
| `@humanwhocodes/*` | `eslint@7` | no — see below |
| `eslint@7.32.0` | direct devDep | blocked, see below |

`uuid` was the one clean win: root dep at `^2.0.1`, used only as `Uuid.v4()` in
`routes/indexer.js:204`. Bumped to `^11.1.1` — that named export is unchanged, and although
uuid 11 is `"type": "module"`, its `exports` map has a `node.require` condition so plain CJS
`require('uuid')` still resolves. Verified.

**`eslint` 7 → 8 does not work.** `eslint-config-standard@12` and `eslint-plugin-import@2.22`
both pin peer `eslint@"^2 || … || ^7.2.0"`, so npm fails with `ERESOLVE`. Upgrading eslint
means upgrading the whole standard/plugin stack together and re-running lint (56 pre-existing
errors would shift). Not worth bundling into a dependency refresh — do it on its own.

### Where the remaining 53 live

Almost none are in first-party request-path code:

- ~~**`p3-user` tree (6 criticals)**~~ — **resolved 2026-08-17.** See below.
- **`pm2` tree** — ops tooling, see above.
- **`npm` bundled (3)** — vendored inside the `npm` dependency's own `node_modules`.
- **`axios`** — the *direct* dep is already at latest (1.19.0) and clean; the remaining
  alert is `@pm2/js-api`'s pinned 0.21.4.

### p3-user moved repos (2026-08-17)

The dependency pin now points at **`BV-BRC/BV-BRC-UserManagement`**, not the old
`PATRIC3/p3_user`. That repo received its own dependency refresh (`p3-user` 2.0.1), which
cleared the largest remaining cluster here: `npm audit` **53 → 47**, criticals **11 → 6**.

Gone from the tree entirely: `bson@0.2.22`, `mailcomposer@2.1.0`, `buildmail@2.0.0`, and the
nested `nodemailer@1.11.0` / `ejs@2.5.9` / `nconf@0.6.9` copies. Total package count 1191 → 1106.
(An earlier version of this note said p3-user had dropped `mongodb`. It had not —
UserManagement still declares `mongodb`/`dactic`/`dactic-store-mongodb`, and that tree was
the source of 3 of the 5 criticals still present in December.)

**Superseded 2026-12-10 by #298: the API no longer depends on `p3-user` at all.** Token code
was factored out into `BV-BRC/BV-BRC-Auth` (`bv-brc-auth`, pinned by SHA in `package.json`),
a config-free library whose only dependencies are `debug`, `promised-io` and `uuid`.
`middleware/auth.js` requires `bv-brc-auth/validateToken`. Everything below about p3-user's
`validateToken.js` describes code that now lives in `bv-brc-auth`; the SigningSubject
check-before-fetch, http(s)-only signer, 64 KiB cap and 15 s timeout all carried over.

**The local `validateToken.js` patch is obsolete — do not re-apply it.** The old note here
said the Cloudflare User-Agent fix lived in `node_modules/p3-user/validateToken.js` and had to
be re-applied after every `npm install`. Both halves of that patch are now upstream:
`validateToken.js` sends `withUserAgent()` and carries the non-JSON guard that turns a
challenge-page response into a clear error instead of a generic "invalid token". Verified
against live Cloudflare — p3-user sends `bvbrc-user/2.0.1` and
`https://user.patricbrc.org/public_key` answers **200** with real JSON.

**The `SigningSubject` bug was worse than it looked — fixed upstream, pin bumped to
`105a60b7`.** An earlier draft of this note called it a harmless `ReferenceError` on an
unreachable path. That was wrong on both counts, and the correction is worth keeping:

```js
if (parsedToken.SigningSubject !== signingSubject) {
  new Error('Invalid Signing Subject: ' + signingSubjectURL)   // never thrown; wrong variable
}
```

- It *was* reachable. A mismatched subject produced
  `500 {"message":"signingSubjectURL is not defined"}` — reproducible against production.
  The service was fail-closed **only by accident**: the `ReferenceError` aborted the request.
- **Fixing only the variable name would have opened an authentication bypass.** With the
  `ReferenceError` gone and nothing thrown, execution falls through to
  `getSigner(parsedToken.SigningSubject)` — fetching the verification key from a URL *the token
  itself supplies*. An attacker publishes a keypair, signs a token claiming any identity
  (including admin), points `SigningSubject` at their own server, and this service fetches that
  key and verifies against it. Confirmed end to end against the pre-fix logic.

The fixed branch resolves `false` and logs, so a mismatched subject is refused **before any
fetch**. Verified here after the repin: a token with `SigningSubject=https://evil.example.com/key`
is rejected with no outbound request.

The same upstream commit replaced `request` with node's native `http`/`https` in `getSigner`,
adding a non-http(s) protocol rejection, a 64 KiB response cap, a 15s timeout, and distinct
handling for non-200 vs non-JSON. It also fixed token parsing to split on the *first* `=`, so a
`SigningSubject` carrying a query string is no longer truncated.

**Moral for this codebase:** a dead-code guard is not automatically low-severity. Check what
happens if it starts working.

### `forever` removed (2026-08-17)

**The services run under pm2, not forever.** `forever` was a declared *runtime* dependency
that nothing used: `require('forever')` → 0 hits, and it appears nowhere in the deploy path
(`singularity.def` installs pm2 globally and runs `pm2-runtime`; `default_pm2_config.js` points
at `./app.js`). BV-BRC-UserManagement dropped it at the same time.

Removing it took **206 packages** out of the tree and cleared the whole
`forever → forever-monitor → broadway → flatiron → utile → optimist` chain, along with the
`minimist@0.0.10`, `chokidar@2`, `micromatch@3`, `braces@2` copies those pulled in.

Order matters: dropping `forever` from `package.json` alone changes **nothing**, because the
old `p3-user` pin depended on it too. It only takes effect stacked on the p3-user repin — the
new `p3-user` has no `forever` dependency. If you try this against an old checkout and see the
audit numbers not move, that's why.

### Retired 2026-12-10: `request-promise` (was the remaining criticals)

**Done** (branch `chore/retire-request-promise`). `request-promise` was deprecated upstream
with no fix, and was the only reason `request`/`form-data` stayed in the tree. All five use
sites moved to `axios` (already a direct dep):

| file | note |
|---|---|
| `routes/genomePermissionRouter.js` `updateSOLR()` | **the only production use** — one POST to Solr. Now `axios.post(url, commands, …)`; the custom `solrAgent` goes under `httpsAgent`/`httpAgent` chosen by the Solr URL scheme, and headers get `withUserAgent()` (request-promise sent no UA) |
| `tests/generate-local-data-files.js`, `tests/index-local-data-files.js` | `res.data` instead of the parsed body; Solr's 404 now reads `err.response.status` |
| `tests/test-permissions/update-genome-perms.js`, `test.spec.js` | wrapper resolves `{ statusCode, body }` and sets `err.statusCode` from `err.response.status`, so the specs' assertions are unchanged |

Response-shape change (`res.data` vs the parsed body) was invisible at the production call
site (body ignored on success) and is handled explicitly in the test files. Result on alpha:
**`npm audit` 44 → 39 advisories, criticals 2 → 0** (813 packages; `request`, `request-promise`,
`form-data` gone from the lockfile).

### Re-running this analysis

```bash
npm audit --json > /tmp/audit.json
# group remaining high/critical by the root package that would fix them:
node -e "const a=require('/tmp/audit.json');Object.values(a.vulnerabilities).filter(v=>['critical','high'].includes(v.severity)).forEach(v=>{const f=v.fixAvailable;console.log((v.isDirect?'DIRECT ':'       ')+v.name.padEnd(22),v.severity.padEnd(9),f===true?'in-range':f&&f.name?f.name+'@'+f.version+(f.isSemVerMajor?' MAJOR':''):'NONE')})"
```

`isDirect` is the field that matters — a transitive alert usually means bumping some *other*
package, and `fixAvailable.isSemVerMajor` marks the ones that need the review above.

**The 9 open dependabot PRs (#117, #118, #123, #124, #125, #126, #128, #129, #133) are all
obsolete.** They date from 2022–2023, all target `master`, all conflict, and every package
they name is either already patched here or superseded by this refresh. Close them rather
than merging.

### Baseline test expectations

Offline suites (`test-util`, `test-join`, `test-distributed`) run without Solr or Redis:
**911 passing / 0 failing** (measured on alpha 2026-12-14). The `fastaHeaderFormatter`
"missing values" case that failed in every earlier baseline was a stale expectation. Contig
headers intentionally changed to `>accn|ID| description [name | id]` (see the release
notes), and the test now asserts that shape. `test-security` and `test-api` need a live API and will
`ECONNREFUSED` without one. `npx eslint` reports 56 pre-existing errors on the files touched
here; that count is unchanged by the refresh.

## Connection hygiene: Solr pool, nginx, shutdown (2026-12-10)

Found by polling alpha across `pm2 restart`/`reload` and reading nginx's error log.

- **Solr agent idle timeout (`web.js`).** HAProxy (`haproxy.theseed.org`) closes idle
  client connections after `timeout http-keep-alive 10s`; the agent had no idle expiry,
  so it reused sockets HAProxy was closing → `Error Querying SOLR: ... socket hang up`.
  The agent now gets `timeout: SOLR_AGENT_IDLE_TIMEOUT_MS` (default 4000, env override;
  a `timeout` in the agent config wins). **Keep it below HAProxy's value.** Node applies it
  only to free sockets; it does not abort in-flight requests (verified).
  `maxFreeScokets` in the defaults was a typo Node ignored, and `0` would not have
  disabled pooling anyway; removed.
- **One retry on a reset reused socket (`lib/solrjs`).** ECONNRESET/EPIPE with
  `req.reusedSocket` → retried once on a fresh socket, in `query`/`get`/`getSchema` and
  stream pages. Never for a fresh socket, a timeout, or an HTTP status. Before this a reset
  **stream page ended the download silently after the header doc: HTTP 200, no rows.**
- **`keepAliveTimeout` 65s (`app.js`)**, above nginx's default 60s upstream keepalive, so
  nginx never reuses a connection Node is closing (`upstream prematurely closed` /
  `reset by peer` in nginx's log). `headersTimeout` = keepAliveTimeout + 1s.
- **Graceful shutdown (`app.js`).** On SIGINT/SIGTERM/'shutdown': close the listener,
  close idle connections, let in-flight requests finish, exit; forced after
  `shutdown_grace_ms` (30s). Before, an in-flight request was cut off at once (verified
  against a 3s stub-Solr request). **pm2's default `kill_timeout` is 1.6s**, so deployments
  need `kill_timeout` > the grace (tracked `default_pm2_config.js` sets 35000; alpha's
  untracked pm2 config must too). The `draining` flag in app.js is still never set.
- **The Solr error log no longer prints credentials.** It logged the full Solr URL
  (`user:password@host`) and the whole query (~1 MB with hiddenPublicTaxa); now
  `sanitizeUrl()` and truncation to 2000 chars.

**Not explained yet:** after both `restart` and `reload` on alpha, nginx logged 28s of
`connect() failed (111: Connection refused)` on :13001 although the new workers were
running, then requests hung 40–60s; ~40s stalls also occur in steady state. The startup
timing one-liner and timestamped pm2 logs are the next step. Gate for the above:
`tests/test-util/test.solrStaleSocket.spec.js` (9 tests, offline; 6 fail before).

## Outbound request timeouts — both gaps now closed

The recurring failure mode in this codebase is an **outbound HTTP call with no deadline**. A
connection that is accepted but never answered (classically a pooled keepAlive socket the far
side has already dropped — a silent drop leaves no FIN, so the socket cannot be probed before
use) hangs until the OS tears down the TCP session. Measured at ~166s in
`Docs/GENBANK_DOWNLOAD_PERFORMANCE.md`; Cloudflare's ~100s origin limit fires first, so the
user sees a **524** while the worker still holds a socket slot.

PR #203 added `SOLR_REQUEST_TIMEOUT_MS` (default 120000) to the main data path.
`middleware/APIMethodHandler.js` builds all its Solr clients through `makeSolrClient()` so no
path can miss it, and `armTimeout()` in `lib/solrjs/index.js` now covers `query`, `get`,
`getSchema`, and the streaming path (previously only `query` honored `this.timeout`).

**Two gaps were found, both verified by experiment 2026-08-25:**

1. **A socket timeout does not bound time spent queued for a socket.** `req.setTimeout` only
   starts once the agent assigns a socket. Tested with `maxSockets: 1` against a black-hole
   server: a request with a 2000 ms timeout was **still pending after 6000 ms**. With
   `maxSockets: 8`, anything that slows Solr fills the pool and request 9 waits with no timer
   running — worst case is *(unbounded queue wait) + 120s*.
2. **`util/http.js` had no timeout mechanism at all** — not merely unset, absent. It carries
   the Workspace API calls and all 17 self-call sites.

**Both are fixed in `util/http.js` by `3fc64ead`** (step 7 of `PLAN_ELIMINATE_SELF_CALL.md`)
with a wall-clock deadline armed at request *creation* — a plain `setTimeout`, deliberately
**not** `req.setTimeout`, which is what makes gap 1 go away: one number covers queue wait,
connect, TLS, write, and response body.

- `HTTP_REQUEST_TIMEOUT_MS`, default 120000, matching `SOLR_REQUEST_TIMEOUT_MS`.
- Per-call override via `options.timeout`; **`timeout: 0` disables** the deadline entirely,
  for a caller that genuinely wants to wait.
- Rejects with `err.code === 'ETIMEDOUT'` and destroys the request so the socket is released.
  The message names host and path with the **query string stripped** — these reach clients,
  and a self-call path carries the caller's filter.
- All 10 async helpers are covered; the non-async `requestUrlForUrl` is not.

Two things to preserve when touching this file. The timer must be cleared on **both** settle
paths — mocha runs without `--exit`, so a leaked 120s timer stalls an entire suite rather
than failing one test. And `tests/test-util/test.userAgent.spec.js:126` counts
`'http[a-zA-Z]*':\s*async` against `withUserAgent(options` and requires the two to be equal,
so a new helper needs both the UA merge and the deadline.

Gate: `tests/test-util/test.httpTimeout.spec.js` (9 tests, fully offline — two local servers,
no API/Solr/Redis). 8 of the 9 fail against the pre-change module. The one that matters most
is "the deadline bounds time spent QUEUED for a socket": swap `armDeadline`'s `setTimeout` for
`req.setTimeout` and that test hangs while the other eight still pass.

**Gap 1 still applies to the Solr path.** `armTimeout()` in `lib/solrjs/index.js` remains
`req.setTimeout`-based, so `SOLR_REQUEST_TIMEOUT_MS` does not bound queue wait. Only
`util/http.js` has the creation-time deadline.

Also note `maxFreeSockets: 0` does **not** disable pooling — Node treats `0` as unset and
falls back to its default, so idle sockets are still retained. (Tested; an earlier note in
this file claiming otherwise was wrong.)

## Security Notes

### SolrQuerySanitizer (`middleware/SolrQuerySanitizer.js`)

Blocks dangerous Solr parameters (`shards`, `stream.url`, `stream.file`, `stream.body`, `qt`, `debug`, `debugquery`, `echoparams`, `collection`, `_route_`, `shards.*`) from reaching Solr. Prevents SSRF, file access, and information disclosure.

Key design decisions:
- **Recursive full decode**: `fullyDecode()` repeatedly applies `decodeURIComponent` (up to 10 iterations) before scanning. Catches double-encoded (`%2526`), triple-encoded (`%252526`), and deeper encoding attacks where `%26` becomes `&` at Solr's decoding layer, creating smuggled parameters.
- **Full-string scan**: The fully-decoded query string is scanned as a whole for dangerous parameter names. If ANY dangerous param is found anywhere in the decoded form, the **entire query is rejected** — no selective stripping.
- **Hard 400 rejection**: Returns `400 { error: "Request contains prohibited query parameters" }` and does NOT call `next()`.
- **Value scanning**: `sanitizeParamsObject()` also checks parameter values (not just keys) for smuggled params via encoded `&`.

Tests: `tests/test-security/security-solr-ssrf.spec.js`

### JBrowse input sanitization (`routes/JBrowse.js`)

All JBrowse endpoints sanitize user inputs before interpolating into Solr queries:
- `sanitizeSolrValue()` strips `& = ? # ; \ { } [ ] " ' \`` from string inputs
- `sanitizeNumeric()` validates against `/^-?\d+(\.\d+)?$/`, returns null on failure → early 400 response

### ACL fields: aggregation BLOCKED (PR #260), per-record visibility remains

**Permission enforcement here is row-level only.** `DecorateQuery` appends an `fq` deciding
*which documents* you see; nothing decides *which fields* of a visible document you may read,
facet, or sort on. `owner`/`user_read`/`user_write` are ordinary indexed fields, so on any
record shared with you, you can read its full ACL — including third parties.

Faceting amplified that into **bulk enumeration**, because facet counts are computed over the
whole permission-filtered DocSet rather than the returned page. Measured anonymously against
alpha, no credentials: `eq(public,false)&limit(1)&facet((field,user_read),(mincount,0))`
returned **100 account names** (the default facet limit; `facet.limit=-1` yielded **30,513**).
A ranked facet is also a collaborator graph.

**Fixed 2026-10-29 by PR #260** — `SolrQuerySanitizer` now 400s any query naming an ACL field
as the value of `facet.field`, `facet.pivot`, `facet.range`, `facet.interval`, `group.field`,
`sort`, or `stats.field`. Verified live on alpha: the original vector, the `facet.limit=-1`
form, and a raw Solr-format body (which bypasses `RQLQueryParser` entirely) all 400.

Three things not to "tidy" later:

- **Matching is anchored, not substring.** Values are lists or decorated
  (`facet.pivot=a,b`, `sort=f asc,g desc`, `facet.field={!ex=dt}owner`), so a whole-value
  compare under-matches while a bare substring would reject `owner_institution`,
  `downer_count`, `user_read_count`. Half of `tests/test-security/security-acl-aggregation.spec.js`
  (40 cases) is must-still-pass cases guarding that.
- **`fl` is deliberately NOT blocked.** Projection returns the field only for rows already
  visible, and owners must be able to read their own ACLs.
- **ACL fields as filter terms still work** — blocking them would break sharing, and it is
  not the scaling vector.

**Still open:** per-record ACL visibility and the targeted `eq(user_read,<user>)`
existence oracle. Closing those is field-level projection filtering (Option B in the doc) —
a new concern for this codebase and much larger. What shipped removes the part that *scales*.

Keep this in mind when designing anything that aggregates over private collections — see the
same row-level-vs-DocSet property in `PLAN_PRIVATE_METADATA_OVERLAY.md`.

### `/admin` — local-only operational endpoints (PR #261, #262)

`routes/adminRouter.js` behind `middleware/adminGate.js`. **Ships disabled**; every route
404s (not 403 — a disabled surface should not advertise itself) until `p3api.conf` carries:

```json
"admin": { "enabled": true, "token": "<a long random string>" }
```

Two independent factors, both required: a **loopback peer socket address** and
`X-Admin-Token`.

- **Reads `req.socket.remoteAddress`, never `req.ip` or `X-Forwarded-For`.** A TCP peer
  cannot be forged off-path; headers can. `req.ip` coincides today only because no
  `trust proxy` is set — reading the socket directly stops a future config change silently
  turning this into a header check. Note `app.js:77`'s log token *prefers* `x-forwarded-for`,
  so **the access log is not evidence of origin**.
- **Sound only because nginx runs on a separate host.** Colocating nginx would make every
  proxied request loopback and open the gate silently. That is why the token exists, and
  why port 13001 being reachable off-host matters.
- **Fails closed**: enabled with no token → 403, no peer address → 403.

**The trap: this host reaches itself over its PUBLIC address.** `netstat` on alpha shows
many `140.221.39.6:13001 ← 140.221.39.6:*` connections. On-host is not loopback — admin
callers must use `127.0.0.1` explicitly or get a 403.

**Refresh overwrites; it never deletes.** `apicache` does **no request coalescing** (no
inflight/pending/lock in the module), so every concurrent miss runs the handler
independently. Deleting a key opens a hole lasting the entire fill — **22.9 minutes** for
taxon 10239 — during which each arriving request starts its own recomputation. That is
strictly worse than doing nothing, and on failure the key is already gone. So the endpoint
fetches with `X-Apicache-Bypass` (honoured at `apicache.js:602`, skipping read *and* write)
and then writes the result itself; a non-200 leaves the previous value intact.

**It names an operation, not a path.** `REFRESHABLE` maps `summary_by_taxon` to a key
template plus an id validator. An earlier draft took `/cache/refresh/*` and self-fetched
whatever path the caller supplied — a request-forgery primitive that would fetch any
loopback route, `/admin` included, and store the result under a caller-chosen key.

**No `client.connected` precheck.** `createClient()` connects asynchronously and the client
is lazy, so such a check is false for the first few milliseconds — every worker 503'd its
first admin request, which with 3 workers meant the first three taxa of a run. node_redis
2.x queues commands until ready, so the command is issued directly and a real failure
surfaces as the actual error (`NOAUTH` says `NOAUTH`).

### Cache warming (`scripts/warm-taxon-summaries.sh`)

**Cron at 01:30, and the TTL on the three cached `/data` endpoints is 26 hours, not 24.**
Equal periods mean the schedule races its own expiry whenever a run is late — and losing
that race costs a user the full fill. The 2 h margin is only consumed when a run overruns.
`CACHE_TTL` in `routes/dataRouter.js`; **keep it strictly greater than the cron interval.**

**The warmer used to do nothing, and reported success.** A plain GET of an already-cached
URL is a hit, and `apicache` sets the TTL only on a *write* (`:140`) while a hit returns at
`:649` before any handler runs — reads never extend an entry. The 2026-10-29 run reported
`done in 4 min, 1 failure(s)` having refilled nothing; cached vs cold for the same taxon
measured 0.16 s vs 56.0 s. It now calls `/admin/cache/refresh/...` instead, reads the token
from `p3api.conf` (one copy of the secret; nothing in the crontab), and counts a
suspiciously fast refresh as a failure.

Complete `--top6` run after the fixes — **`53 min, 0 failure(s), 0 suspiciously fast`**:

| taxon | genomes | time |
|---|---|---|
| 2 Bacteria | 1.38M | 77 s |
| 10239 Viruses | 14.9M | **1373 s** (22.9 min) |
| 11308 Orthomyxoviridae | 2.2M | 124 s |
| 2955291 A. influenzae | 2.0M | 103 s |
| 2697049 SARS-CoV-2 | 9.4M | 796 s |
| 11118 Coronaviridae | 9.5M | 719 s |

All four spot-checked taxa returned counts **identical to production**, so the hand-rolled
cache write round-trips correctly through apicache's read path.

**Four of the six exceeded Cloudflare's ~125 s budget.** Most of this list is impossible
through the public URL at any speed, not merely slower — taxon 11118 returned 524 on alpha
*and* production and could not be warmed by any means before. **This is why the refresh must
run over loopback**; do not "simplify" it onto the public hostname.

### Clearing the `/data` cache (`scripts/clear-data-cache.js`)

Run it after anything that changes `/data` answers without changing their URLs
(`hiddenPublicTaxa`/`publicOwners` changes, data loads, permission fixes), **after**
`pm2 reload`. It's a dry run by default; pass `--yes` to delete. It reads Redis from `p3api.conf` via
`adminRouter.redisOptions()` and only touches `/data/*` keys.

**It keeps the warmed `summary_by_taxon` keys** (the warmer's `ALL_TAXA`, parsed from the
script so the lists cannot drift). Deleting one opens a hole that no request can fill
(Viruses: ~23 min vs Cloudflare's ~125 s). `--warm[=top6]` overwrites them in place first;
otherwise the nightly cron does. `--all` deletes them anyway.

### Tokens must not reach the logs (`lib/requestLogging.js`)

- **The 404 handler logs one line**, `[ISO] 404 no route: METHOD /path rid=…`. It used to
  `console.error('Unable to find router.', req)`, dumping the whole request object (hundreds of
  lines, **including the `Authorization` header**) for every scanner hit. By 2026-12-16 the
  production `p3-api.error-*.log` files were 46–55 GB each, and elm's `/disks` was 100% full
  (no log rotation is configured there). Never pass `req`, `res` or an axios error object to
  `console.*`: all three carry headers.
- **The access log's `:url` is redacted.** JBrowse and other GET clients send the token as
  `?http_authorization=…`, and morgan logged it verbatim (283 lines in the last 1 GB of
  `p3-api-web`'s log). `app.js` overrides the `url` token with `redactUrl()`. Note that
  `http-params` does *not* turn `http_authorization` into a header (its allowlist is
  `accept`, `range`, `content-type`, `download`).
- Gate: `tests/test-util/test.requestLogging.spec.js`.

### Other security fixes

- XSS fixes documented in `SECURITY_FIX.md`: parameter name validation in `http-params.js`, error message sanitization in `RQLQueryParser.js`, security headers (CSP, X-Frame-Options, etc.) in `app.js`
- IDOR fix in `APIMethodHandler.js`: multi-ID get requests check permissions on every document, not just the first
- Numeric input validation: invalid numeric params return clean 400 instead of forwarding to Solr (which leaked internal error details)

## Debug Logging

The application uses the `debug` module for logging. Enable debug output by setting the `DEBUG` environment variable.

### Common Debug Patterns

```bash
# All p3api-server debug output
DEBUG=p3api-server:* npm start

# All debug output (very verbose, includes solrjs)
DEBUG=* npm start

# Multiple specific namespaces
DEBUG=p3api-server:app,p3api-server:media,RQLQueryParser npm start
```

### Available Debug Namespaces

#### Core Application
| Namespace | File | Description |
|-----------|------|-------------|
| `p3api-server:app` | app.js | Express app initialization, request handling |
| `p3api-server:web` | web.js | Web server startup |
| `p3api-server:cacheClass` | cache.js | Cache class operations |
| `p3api-server:ExpandingQuery` | ExpandingQuery.js | Query expansion logic |

#### Middleware
| Namespace | File | Description |
|-----------|------|-------------|
| `p3api-server:middleware/APIMethodHandler` | middleware/APIMethodHandler.js | Solr query execution |
| `p3api-server:middleware/DistributedQuery` | middleware/DistributedQuery.js | Distributed query routing decisions |
| `p3api-server:http-params` | middleware/http-params.js | HTTP parameter extraction |
| `p3api-server:cachemiddleware` | middleware/cache.js | Response caching |
| `p3api-server:patchmiddleware` | middleware/patch.js | PATCH request handling |
| `p3api-server:media` | middleware/media.js | Content negotiation, response formatting |
| `RQLQueryParser` | middleware/RQLQueryParser.js | RQL to Solr query conversion |
| `SOLRQueryParser` | middleware/SolrQueryParser.js | Direct Solr query parsing |
| `ShardsPreference` | middleware/ShardsPreference.js | Shard preference selection |
| `p3api-server:SolrQuerySanitizer` | middleware/SolrQuerySanitizer.js | Dangerous Solr param blocking, encoding bypass detection |

#### Routes
| Namespace | File | Description |
|-----------|------|-------------|
| `p3api-server:route/dataType` | routes/dataType.js | Main data endpoint (`/:dataType/`) |
| `p3api-server:route/summary` | routes/dataRouter.js | Summary data endpoints (`/data/`) |
| `p3api-server:route/download` | routes/download.js | File download handling |
| `p3api-server:route/JBrowse` | routes/JBrowse.js | JBrowse genome browser API |
| `p3api-server:route/indexer` | routes/indexer.js | Solr indexing operations |
| `p3api-server:route/multiQuery` | routes/multiQuery.js | Multi-query batch requests |
| `p3api-server:route/rpcHandler` | routes/rpcHandler.js | JSON-RPC endpoint |
| `p3api-server:route/distributed-query` | routes/distributedQueryRouter.js | Distributed query test endpoints |
| `p3api-server:genomePermissions` | routes/genomePermissionRouter.js | Genome permission management |

#### Distributed Query System
| Namespace | File | Description |
|-----------|------|-------------|
| `p3api-server:distributed:manager` | lib/distributed/DistributedQueryManager.js | Query orchestration, stream type selection |
| `p3api-server:distributed:coordinator` | lib/distributed/ParallelQueryCoordinator.js | Parallel shard queries, backpressure handling |
| `p3api-server:distributed:merge-sort` | lib/distributed/MergeSortStream.js | K-way merge sort operations |
| `p3api-server:distributed:shard-cursor` | lib/distributed/ShardCursorStream.js | Cursor pagination per shard |
| `p3api-server:distributed:cluster` | lib/distributed/SolrClusterClient.js | Cluster state, shard/replica discovery |
| `p3api-server:distributed:cache` | lib/distributed/CacheManager.js | Schema/cluster cache hits/misses |
| `p3api-server:distributed:config` | lib/distributed/DistributedQueryConfig.js | Config loading and updates |
| `p3api-server:distributed:join-enrichment-stream` | lib/distributed/JoinEnrichmentStream.js | Streaming join enrichment batching |
| `p3api-server:distributed:utils` | lib/distributed/utils.js | Prewarm queries, URL sanitization |

#### RPC Handlers
| Namespace | File | Description |
|-----------|------|-------------|
| `p3api-server:cluster` | rpc/cluster.js | Cluster analysis RPC |
| `p3api-server:msa` | rpc/msa.js | Multiple sequence alignment |
| `p3api-server:ProteinFamily` | rpc/proteinFamily.js | Protein family analysis |
| `p3api-server:panaconda` | rpc/panaconda.js | Panaconda analysis |
| `p3api-server:BiosetResult` | rpc/biosetResult.js | Bioset result processing |
| `p3api-server:TranscriptomicsGene` | rpc/transcriptomicsGene.js | Transcriptomics gene analysis |

#### External Libraries
| Namespace | File | Description |
|-----------|------|-------------|
| `solrjs` | solrjs | Solr client library |
| `solrjs:rql` | solrjs/rql.js | RQL to Solr conversion in solrjs |

### Debug Examples

```bash
# Debug distributed query with backpressure monitoring
DEBUG=p3api-server:distributed:coordinator,p3api-server:distributed:shard-cursor npm start

# Debug query parsing and execution
DEBUG=RQLQueryParser,p3api-server:middleware/APIMethodHandler npm start

# Debug media serialization (CSV, JSON, etc.)
DEBUG=p3api-server:media npm start

# Debug RPC calls
DEBUG=p3api-server:route/rpcHandler,p3api-server:msa,p3api-server:cluster npm start

# Full distributed query debugging
DEBUG=p3api-server:distributed:*,p3api-server:middleware/DistributedQuery npm start
```

## SolrCloud Maintenance

### Shard Consistency Checker

The `scripts/check-shard-consistency.js` tool diagnoses and fixes SolrCloud replication issues. See `REPLICATION_LAG.md` for detailed documentation.

#### Quick Reference

```bash
# Check consistency for a specific query
node scripts/check-shard-consistency.js -c genome_feature \
  -q "genome_id:123.456" --all-replicas --count-only

# Check ALL leaders for disabled replication
node scripts/check-shard-consistency.js -c genome_feature --check-leaders

# Fix disabled leaders and sync followers
node scripts/check-shard-consistency.js -c genome_feature \
  --check-leaders --fix --force-sync
```

#### Common Issues

1. **Leader replication disabled**: Leaders have `replicationEnabled: false`, preventing followers from syncing
2. **Follower lag**: Followers have fewer documents than leaders
3. **Recovery needed**: Followers need to trigger REQUESTRECOVERY to sync

The tool can automatically detect and fix these issues. See `REPLICATION_LAG.md` for root cause analysis and manual remediation steps.

## Development Notes

### Outbound User-Agent

**Every outbound HTTP request must send a `User-Agent`.** Cloudflare fronts BV-BRC hosts and treats UA-less clients as bots — that is what silently broke token validation (see the Cloudflare note under Testing Requirements). Use the shared helper:

```js
const { userAgent, withUserAgent } = require('../lib/userAgent')

// header literal
headers: { Accept: 'application/json', 'User-Agent': userAgent(), ...opts.headers }

// or merge into an existing headers object (won't clobber a caller-supplied UA)
options = { ...options, headers: withUserAgent(options && options.headers) }
```

- Produces `bvbrc-api/<version>`, e.g. `bvbrc-api/1.9.2-254-gdf4dd12e`.
- **The `bvbrc-<component>/<version>` shape is allowlisted in the BV-BRC Cloudflare rules.** Keep the prefix — an arbitrary UA may be challenged. (Measured: `curl`, `axios`, `wget`, `python-requests` pass; bare `Mozilla/5.0` and a plain `p3-api/1.9.3` are blocked.)
- Version resolves once at load: `BVBRC_API_VERSION` env var → `git describe --tags --always --dirty` → `package.json`. The service runs from a git checkout, so the middle path is the live one; the env var exists for deploys that are not.
- Already wired into `util/http.js` (all exported helpers), `lib/solrjs` (covers all Solr traffic incl. GenBank), `DirectSolrClient`, `SolrClusterClient`, and the axios calls in the FASTA serializers and `util/featureSequence.js`. New clients must opt in themselves — there is no single chokepoint, since the codebase uses four different HTTP libraries.

### SSL/TLS Agent Configuration

When creating new HTTP clients that connect to Solr (or other HTTPS endpoints), you **must** pass the properly configured HTTPS agent with SSL/TLS options. The production Solr cluster uses self-signed certificates.

**Pattern to follow:**

```javascript
const { getConfig } = require('../lib/distributed/DistributedQueryConfig')
const https = require('https')
const fs = require('fs')

const config = getConfig()
const tlsOptions = {}

// Load CA certificate if configured
if (config.ca) {
  if (config.ca.startsWith('/') || config.ca.startsWith('./')) {
    tlsOptions.ca = fs.readFileSync(config.ca)
  } else {
    tlsOptions.ca = config.ca
  }
}

// Allow self-signed certificates if configured
if (config.rejectUnauthorized === false) {
  tlsOptions.rejectUnauthorized = false
}

// Create agent with TLS options
const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 10,
  ...tlsOptions
})

// Pass agent to clients
const clusterClient = new SolrClusterClient(solrUrl, { agent })
const directClient = new DirectSolrClient(clusterClient, { agent })
```

**Configuration in `p3api.conf`:**
```json
{
  "distributedQuery": {
    "rejectUnauthorized": false,
    "ca": "/path/to/ca-cert.pem"
  }
}
```

**Common error if agent is not configured:**
```
Error: self-signed certificate
```

## Solr Client Library (lib/solrjs)

The `lib/solrjs/` directory contains the inlined Solr client library (formerly the external `solrjs` npm package). It was inlined to simplify maintenance and enable direct modification.

- **`lib/solrjs/rql.js`** — extends the `rql` package's Query prototype with `.toSolr()` to convert RQL AST to Solr query strings. Contains all Solr-specific query handlers (eq, in, terms, genome, facet, etc.) and the cross-collection join logic.
- **`lib/solrjs/index.js`** — Solrjs HTTP client for making requests to Solr (`.query()`, `.stream()`, `.get()`, `.getSchema()`).
- **`rql` npm package** — generic RQL parser (still an external dependency). Parses RQL strings into Query AST nodes.

All `require('solrjs')` calls now use `require('../lib/solrjs')`. Do NOT add solrjs back to package.json.

### RQL values: read `Docs/RQL_VALUES.md` before touching quoting or encoding

That doc holds the client contract for quoting and encoding RQL values: two levels (value, then
transport), always quote strings, and encode `! ' ( ) *` as well, beyond what
`encodeURIComponent` does. It also lists four open server defects that break values containing
parentheses, apostrophes, `&` or `<>` (D1: `ExpandingQuery` re-encodes with
`encodeURIComponent`; D2: the `rql` lib turns `%3C`/`%3E` into operators; D3: `eq` and `in`
emit values differently). And it records that `string_ci` fields (`product`, `gene`,
`genome_name`) are **phrase**-matched via a word-delimiter analyzer, so `eq` can match longer
values containing the phrase.

Wildcards are a separate value kind (Rule A5): unquoted `%2A`/`%3F`, one token, letters/digits only on
`string_ci`. A quoted `"…*"` on `string_ci` silently ignores the `*`: it looks like a prefix
search and isn't. Use `rqlPattern` for user-requested patterns, and never auto-detect `*` in data values.

### RQL range operators: legacy brackets are SWAPPED, fix is config-gated

`gt`/`ge`/`lt`/`le` (and the FIQL `>` `>=` `<` `<=`) have emitted swapped Solr brackets since the
upstream solrjs days: `gt` behaves as ≥, `ge` as >, `lt` as ≤, `le` as <. `between()` is correct.
The fix is behind `rql.strictRangeOperators` (default **false** = legacy), because the website's
inclusive filters depend on the swap. Clients move inclusive bounds to `between(f,x,*)` /
`between(f,*,x)` first, since that is right in either mode. Then the switch goes on and `/capabilities`
lists `rql_strict_range`. **API-internal code must use `between()` for range bounds**, never
`gt`/`lt`, so the switch cannot move it. Full plan: `Docs/RQL_RANGE_OPERATORS.md`. Live check:
`node scripts/verify-range-operators.js <base> --expect=strict|legacy`.

### RQL `exact()`: whole-value equality, evaluated in Solr

`exact(field,value[,cs|ci])` (default cs) exists because `eq()` on `string_ci` is a phrase match.
It runs entirely in Solr: `{!term}` on the lowercased whole value (string_ci indexes it as one
term via WDGF `preserveOriginal`), plus for cs a docValues `{!frange}` `eq()` check. **There is no
API post-filter, so do not add one**: counts, paging, facets and downloads depend on that. toSolr is
sync but needs field types, so **every RQL→Solr conversion path must `await
FieldTypes.ensureForQuery(rql, collection)` first** (lib/fieldTypes.js; RQLQueryParser,
internalQuery, CrossCollectionSource do). A new conversion path that skips it 400s on exact()
("field types … not loaded"). Full doc: `Docs/RQL_EXACT.md`.

### RQL `terms()` operator

The `terms(field,(val1,val2,...))` operator generates a Solr
`{!terms f=field cache=false}val1,val2,...` filter query. This uses Solr's hash-set-based terms filter which is much more efficient than the boolean OR tree generated by `in()` for large value lists (hundreds+ values).

```
# Efficient — uses {!terms} hash filter
terms(genome_id,(123.456,789.012,345.678))

# Less efficient for large lists — uses field:(val1 OR val2 OR val3)
in(genome_id,(123.456,789.012,345.678))
```

Use `terms()` instead of `in()` when the value list is large. The `terms()` output goes into an `&fq=` parameter rather than into the main `&q=` query. It is marked `cache=false` — see "Vacating `q=` is the real cost" below; that is load-bearing, not a micro-optimization.

#### The win is `fq` vs `q`, not hash-set vs boolean

The rationale above ("hash-set filter beats the boolean OR tree") is **mostly wrong about the
mechanism**, though the conclusion holds. Measured 2026-09-03 against the production cluster,
direct to Solr, POST, **`rows` held constant** and a **fresh id list per repetition** so
nothing hits the filterCache (min-of-3 QTime ms, `genome_feature`/`feature_id`):

| n | `in()` → `q=` bool | `{!terms}` → `fq=` | `{!terms cache=false}` → `fq=` | bool → `fq=` |
|---|---|---|---|---|
| 100 | 47 | 33 | 50 | 32 |
| 500 | 152 | 71 | 71 | 80 |
| 1500 | 299 | 169 | 158 | 172 |
| 5000 | 925 | 479 | 393 | 357 |

Read the last column against the second: a **boolean OR in `fq` is as fast as `{!terms}`**, and
at n=5000 it is faster. Nearly all of `terms()`'s advantage over `in()` comes from the clause
landing in `fq` (a filter, unscored, no `maxScore` bookkeeping) instead of `q` (scored across
every matching doc). The hash set is close to a wash against Lucene's own boolean rewrite.

Practical consequence: **the same benefit is available to `in()`** by emitting it into `fq`
when the query needs no scoring — a cheaper change than pushing callers onto a second
operator. Not implemented. Note that `detectFixedIdCount` would need the matching pattern
change in the same commit, exactly as it did for `terms()` (see below).

#### Vacating `q=` is the real cost — hence `cache=false`

**List size is not the main variable; whether the id list is the *only* clause is.** This came
from an external harness
(`p3_core/t/client-tests/p3-rql-terms-bench.pl`) and it is correct — reproduced here on the
production cluster. `terms()` moves the id list to `fq` and leaves whatever else the client
sent as the entire scored query:

```
in(feature_type,(mat_peptide,CDS)) & in(feature_id,(6000 ids))
  -> q=(feature_type:(...)) AND (feature_id:(a OR b ...))   one boolean; Solr leads
                                                            with the selective id clause
in(feature_type,(mat_peptide,CDS)) & terms(feature_id,(6000 ids))
  -> q=(feature_type:(...))   fq={!terms f=feature_id}...   scores ~the whole core,
                                                            filters afterwards
```

Their measurement, `patric_id` over 6053 ids: alone `0.86×` (terms faster), plus
`in(feature_type,...)` `1.65×` (terms slower). Two `P3DataAPI` call sites send exactly this
shape — `retrieve_protein_feature_sequence` and `retrieve_nucleotide_feature_sequence` both
carry `in(feature_type,...)`.

Their proposed fix was to move the *remaining* clauses to `fq` too. Measured, it helps but
does not win. `cache=false` on the terms filter does (production cluster, 6000 ids +
`feature_type:(mat_peptide OR CDS)`, `rows` held constant, min-of-2 QTime):

| variant | QTime |
|---|---|
| both as `in()` → one boolean in `q=` | 2418 ms |
| `terms()` as we emitted it (cached filter) | 3952 ms |
| **`terms()` with `cache=false`** | **676 ms** |
| move both clauses to `fq` (their proposal) | 3005 ms |
| terms in `q=`, type clause to `fq` | 3200 ms |

Caching the filter makes Solr materialize its DocSet up front and then drive iteration from
the scored query. Uncached, the terms query is an ordinary scorer inside the intersection and,
being far more selective, **leads** it — which is the whole win, and it is bigger than the
one available by relocating clauses. Note the cached figure does **not** improve on a repeat of
the same id list: the cost is the scoring, not building the filter, so a filterCache hit does
not rescue that shape.

Standalone (no co-occurring clause) the two are a wash — 33/31, 74/80, 178/174 ms at
n=100/500/1500, min-of-5, fresh id list per rep — so this gives up nothing in the simple case
and it stops one-shot id lists from evicting reusable entries from the filterCache. An earlier
note here read a 50-vs-33 sample as evidence against a blanket `cache=false`; that was noise.

Emitted by `lib/solrjs/rql.js`; gate is `tests/test-util/test.rql-terms-cache.spec.js` (6 tests,
offline; 4 fail against the pre-change emitter). The remaining trade is a client that re-sends
an identical `terms()` filter while paging — that pays for the cache. No such caller exists
today: the web grid pages with `in()`, and `terms()` must be written explicitly.

**The other `{!terms}` emitters are deliberately unchanged.** `media/genbank.js:136`,
`rpc/transcriptomicsGene.js:233,253` and `lib/distributed/DirectSolrClient.js:280` all pair
their filter with `q=*:*`, so there is no scored query for the filter to lose a race against
and the degradation mechanism does not apply.

**A client-supplied Solr-format `{!terms}` does not get `cache=false`, and that gap is real.**
`RQLQueryParser` returns early for `queryType === 'solr'` (`:68`), and neither
`SolrQuerySanitizer` nor `SolrQueryParser` touches `fq` at all (zero `terms` references in
either). So a request sent as `application/solrquery+x-www-form-urlencoded` carrying its own
`fq={!terms f=…}` keeps Solr's default *cached* filter, and if it also carries a scored `q=`
it lands on the slow shape above. Left alone on purpose: rewriting an explicit client local
param is a different call from choosing what our own emitter produces, and a client paging
with a repeated identical filter genuinely wants the cache. Nothing in-tree is affected —
the four emitters above bypass this chain and all pair with `q=*:*`.

**Routing is *not* part of that gap.** `detectFixedIdCount`'s pattern is
`\{!terms\b([^}]*)\}` — the cache directive is deliberately not required, pinned by
"recognizes the filter without the cache directive" in
`tests/test-util/test.limiter-terms.spec.js`. A bare Solr-format
`fq={!terms f=feature_id}a,b,c,d,e` with `rows=25000` still comes out of `Limiter` at
`rows=15`, hence still below `minLimitThreshold`, hence still on the standard path.

#### The reported small-list slowdown was the distributed path, not `terms()`

The same external report measured `terms()` **2.3× slower at n=100**, shrinking to parity at a
crossover around 15k values on `genome_feature`, and hypothesized per-request overhead in the
`fq` construction. **That hypothesis is wrong, and the numbers are real** — the cause is on our
side but it is not `terms()`.

The harness runs against **alpha, which sets `distributedQuery.enabled: true`**; production and
this dev config set it `false`, which is why it did not reproduce locally at first. `P3DataAPI`
sends `limit(25000)` on every `query_cb` (`chunk_size`). So:

- `in()` is caught by `Limiter.detectFixedIdCount` and capped to `rows = idCount + 10` — below
  `minLimitThreshold` (10000) — and takes the **standard** path.
- `terms()` was invisible to that regex, kept `rows=25000`, and took the **distributed** path.

**Fixed** — `detectFixedIdCount` now recognizes both forms and the two operators get identical
`rows`; see "`detectFixedIdCount` sees both operators" below.

The two operators were never running on the same transport. Confirmed on their own endpoint:
with `rows` held equal, `terms()` is faster there too (0.88× / 0.47× / 0.44× at n=100/500/1500);
at `limit(25000)` it is 5.82× / 3.65× / 2.50× slower and comes back with
`x-distributed-query: true`. The ratio shrinks with n because the distributed path's fixed
setup cost amortizes, and at n=15000 `in()`'s capped 15010 rows also crosses the threshold, so
both go distributed and the ratio lands at their measured 0.95×. That accounts for the
crossover exactly.

With `rows` held constant, `terms()` is faster at every size on both
`genome_feature`/`feature_id` and `feature_sequence`/`md5`, with contiguous *and* scattered id
lists (min-of-3 wall ms, scattered `feature_id`, `limit(n)`): 100 → 117 vs 51, 500 → 342 vs
158, 1500 → 680 vs 355, 5000 → 2696 vs 931. Scattering the ids *widens* the gap in `terms()`'s
favour, which is the expected direction — a boolean rewrite pays per-term dictionary seeks.

Also note a best-of-N harness that reuses **one** id list lets runs 2..N hit the filterCache,
which flatters `terms()` — that design can only understate a `terms()` loss, never invent one.

#### `detectFixedIdCount` sees both operators

`middleware/Limiter.js` recognizes both id-list forms and caps `rows` to `idCount + 10` for
either:

```
in(pk,(a,b,c))     -> q= ... (pk:(a OR b OR c))
terms(pk,(a,b,c))  -> &fq={!terms f=pk cache=false}a,b,c
```

Verified end to end (RQL → `toSolr` → `Limiter`, `genome_feature`, `limit(25000)`): at
n=100/1500/9000/15000 both operators now emit `rows` of 110/1510/9010/15010, so both stay on
the standard path below 15000 and both cross `minLimitThreshold` at 15000. Previously `terms()`
held `rows=25000` at every size.

Three things about the detection worth preserving:

- **It is anchored to `&fq=`.** Only an `fq` is unconditionally ANDed, so only there does the
  value count bound the result set. The `in()` pattern has no such anchor and will happily
  match inside an `or()`, where the count bounds nothing — a **pre-existing** looseness that
  the terms pattern deliberately does not copy.
- **It skips a filter carrying a `separator` local param** rather than comma-counting it. The
  emitter never sets one; skipping leaves `rows` uncapped, which is the safe direction.
- **`cache=false` is optional to the match.** Other emitters and captured queries predate it.

Note this is what exposed the 8 KB shard-fetch ceiling — a `terms()` query used to be the only
way a user-sized `in`-style filter reached the distributed path. It no longer is, so
`tests/test-distributed/test.shardcursor-post.spec.js` is now the only thing holding that
regression down; see "Shard pages are POSTs" above.

Gate: `tests/test-util/test.limiter-terms.spec.js` (13 tests, offline; 8 fail against the
pre-change middleware, and the 5 that pass are the negative cases).

## Cross-Collection Joins and Query Safety

### How joins are generated

The API generates Solr cross-collection joins in two places — never from client input:

1. `lib/solrjs/rql.js:75-94` — RQL `genome()` clause. When the target collection is `genome`, the filter is inlined directly as `&fq=` (no join needed — genome self-join elimination). For other collections, generates `{!join method=crossCollection fromIndex=genome from=genome_id to=genome_id}`.
2. `routes/dataRouter.js:59` — hardcoded summary endpoint for taxon category feature counts.

Both join from the `genome` collection to other collections via `genome_id`. The join filter can include any genome field (taxon_lineage_ids, genome_status, host_name, etc.), not just taxonomy.

### Known crash risk

Broad taxon joins (e.g., `taxon_lineage_ids:2` = all Bacteria) generate 57-93M match DocSets per shard and have caused JVM OOM crashes on data nodes. See `crash-analysis-2026-06-25.md` and `PLAN_SOLR_OVERLOAD_PROTECTION.md` for full analysis and mitigation plan.

### Join resolution must include the caller's private genomes (fixed 2026-12-17)

`JoinResolution`'s genome lookups are anonymous internalQuery calls, i.e. `public:true`, but
the join they replace matches every genome and leaves visibility to the outer permission
fq. Resolving to the public set alone dropped a logged-in user's private genomes from every
rewritten join (owner taxon query 10,344 -> 5,334 features locally), and from sliced
(`batchedDownloads`) downloads, whose target query was anonymous too. Now: public lists
(shared cache) union `queryGenomePrivate` (`*:* -<anonymous fq>` as the caller, per-user
cache); the sliced walk is caller-scoped. **Any new resolver lookup must take the same
union.** Gate: `tests/test-util/test.join-private-and-live.spec.js`.

**The taxon rewrite picks the smaller list.** Since 2026-12 most influenza is deprecated
(Influenza A 1,982,744 deprecated vs 371,637 live), which blew `exclusionMaxIds` and refused
the whole influenza A lineage. When live < deprecated it sends the live ids as a positive
`{!terms f=genome_id}` list (`inclusionMaxIds`, default 400,000; Orthomyxoviridae needs ~440k).

### Planned fix: local join resolution

Replace the Solr cross-collection join with API-side resolution, rewriting joins as
`{!terms f=genome_id cache=false}` filters. See the "Eliminating Cross-Collection Joins"
section in `PLAN_SOLR_OVERLOAD_PROTECTION.md` **and the corrections in
`Docs/OVERLOAD_PROTECTION_AMENDMENT-2026-10.md`**.

Measured 2026-10-12, taxon 1386 (14,317 genomes), all ids: the `{!terms}` rewrite returns
**identical `numFound`** (129,545,777) in **769 ms** against the join's **2,447 ms** — 3.2×,
carrying a 144 KB body. Fetching the id list from `genome` costs ~0.5 s, so **the SQLite
cache (`better-sqlite3`) is an optimization, not a prerequisite** — build the rewrite first.

`cache=false` is load-bearing here for the same reason it is on `terms()` (see "Vacating `q=`
is the real cost" above). Note the 144 KB body depends on shard pages being POSTs; reverting
that would break this rewrite.

## Join Enrichment System

The API supports augmenting query results with fields from related collections. When a client requests fields that belong to a related collection (e.g., `genome_name` from `genome` when querying `genome_feature`), the API fetches and merges those fields automatically.

### Two paths

- **Paginated queries**: `JoinEnrichment` middleware enriches the in-memory docs array after query completion.
- **Streaming downloads**: `JoinEnrichmentStream` (a Transform stream in `lib/distributed/`) buffers documents into batches, enriches via `BatchJoiner`, and pushes enriched docs downstream. Wired into both `DistributedQuery.js` and `APIMethodHandler.js`.

### Request flow

`JoinFieldInjector` runs early in the middleware chain (before query execution). It detects joinable fields in the `fl=`/`select()`, injects join key fields (e.g., `genome_id`), and stores `req._joinSpecs` for downstream use. The downstream middleware checks `req._joinSpecs` to decide whether to pipe through `JoinEnrichmentStream` (streaming) or defer to `JoinEnrichment` (paginated).

### Configuration

Joinable fields are configured per collection in **`lib/joinConfig.js`** (defaults) or `joinEnrichment` in `p3api.conf`. See `Docs/JOIN_ENRICHMENT_API.md` for the full developer reference.

`lib/joinConfig.js` is shared by `JoinFieldInjector` and `JoinEnrichment` — the config loader and spec builder used to be duplicated verbatim in both (the old comment blamed circular dependencies; there is no cycle). Keep it shared: the injector decides which key to put in `fl=` and the enricher walks the hops, so two copies of the grammar drift and the symptom is a silently unenriched field.

**Multi-hop joins.** A joinable field may declare an ordered `path` of hops instead of a single `{from, via, field}`; each hop names a `carry` field feeding the next, and the last names the `field` to attach. `BatchJoiner.enrichDocsChained(docs, spec, ctx)` walks it. Single-hop specs are unchanged. Each hop resolves its **own** permission context from its own target collection — hops span collections with different `publicFree` status, so one shared `fq` is wrong in both directions, and scoping only the first hop rebuilds the permission-blind bug one layer down.

### Permission scoping (fixed 2026-08-06 — was a live cross-user read)

Enrichment's secondary fetches are permission-scoped. **Any new enrichment fetch must carry a permission context** — the fetch bypasses the middleware chain, so `DecorateQuery` does not protect it.

`lib/permissionFilter.js` is the single source of truth:

```js
const { permissionContext } = require('../lib/permissionFilter')
const { permissionFq, scopeKey } = permissionContext({ collection, user: req.user, publicFree: req.publicFree })
```

- `buildPermissionFq()` → the `fq` (`null` for `publicFree` collections, `public:true` anonymous, the `owner`/`user_read` triple otherwise). `DecorateQuery` calls this too, so primary and secondary queries cannot drift apart.
- `permissionScopeKey()` → the cache partition (`public` or `user:<id>`).
- **Both caches are scope-keyed**: `BatchJoiner`'s per-collection LRU (prefix `${scopeKey} ${value}`) and `GenomeMetadataJoinStream`'s own cache. `BatchJoiner` is a process-wide singleton, so an unscoped key serves one user's private row to the next — a fetch-only fix still leaks from a warm cache.
- Callers thread `ctx = { user, publicFree }`: `enrichDocs(docs, spec, ctx)`, and `{ user, publicFree }` in the `JoinEnrichmentStream` / `GenomeMetadataJoinStream` / `SequenceJoinStream` constructors.

**What the bug actually was.** Not latent: `genome` — the target of every configured join — is **not** in `publicFree` (only `feature_sequence` is), so private genome rows were being fetched unfiltered and cached user-blind. Verified against live Solr: with the fix reverted, an *anonymous* request enriching a public feature that references a private genome reads back that genome's name. Requires a public row pointing at a private one, which is exactly what a cross-collection download does. (An earlier draft of the plan claimed all targets were `publicFree` and that users could not enrich their own private data — both wrong; Solr enforces no ACLs here, so an unfiltered fetch returns *more*, never less.)

Tests: `tests/test-permissions/test.permissionfilter.spec.js`, `tests/test-permissions/test.enrichment-permissions.spec.js`. The cross-user cache test is the merge gate — it must fail against a fetch-only fix. Live-Solr procedure: `Docs/LOCAL_SOLR_SETUP.md`; full record in `PLAN_ENRICHMENT_PERMISSIONS.md`.

## Cross-Collection Downloads (implemented 2026-08-07)

Download from one collection using a filter that belongs to another — e.g. a Specialty Genes grid (`sp_gene`) downloading protein FASTA from `genome_feature`. The API resolves the link server-side; the client sends only its grid filter. Plan and full verification record: `PLAN_CROSS_COLLECTION_DOWNLOAD.md`.

```
POST /genome_feature/?http_download=true&http_accept=application/protein+fasta
     &http_source_collection=sp_gene&http_source_link_field=feature_id
body: <the sp_gene grid filter, verbatim>
```

Replaces the web client's two-round-trip prefetch (fetch all IDs into the browser, POST them back as a multi-MB `in(...)` clause).

### Pipeline

`CrossCollectionSource` (after `Limiter`) → `CrossCollectionStream` (after `checkIfStreaming`) → media serializer.

1. **`middleware/CrossCollectionSource.js`** — the security boundary. Validates the (source, linkField, target) triple against a server allowlist (400 on miss), permission-scopes the **source** query with `buildPermissionFq`, and re-parses the source RQL against the *source* collection. Inert when `http_source_*` is absent.
2. **`middleware/CrossCollectionStream.js`** — builds the resolution stream, sets `res.results = { stream }` + `skipAPIMethodHandler` (same contract as `DistributedQuery`), destroys the stream on client disconnect.
3. **`lib/CrossCollectionSourceStream.js`** — cursor-pages the source for link values, fetches target docs via `{!terms}`, prefetches the next page while the current one drains.

Because the stream emits **ordinary target documents** — the same shape `res.results.stream` always has — every serializer works unchanged. `gff` (a cross-collection redirect that is not FASTA) needs no special wiring.

### Non-obvious invariants — break these and downloads fail silently

Every bug found in this feature produced a plausible-looking file with HTTP 200. Assert on **counts**, never on "we got bytes."

- **Emit the leading metadata document.** Solrjs streams do, and serializers skip the first doc (`streamWithBackpressure` `skipFirstDoc` defaults true). A stream without it loses its first record in every serializer.
- **Dedup link values across batches, not just within one.** The source is sorted by its uniqueKey, not the link field, so rows sharing a link value scatter across cursor pages. Per-batch dedup alone emitted 1708 records where 965 were distinct.
- **Pass an explicit `rows` to `fetchByIds` for one-to-many links.** It defaults to `values.length`, assuming one target doc per key — true for md5→sequence, false for `genome_id`→contigs. A 105-contig download returned 2 records.
- **Union serializer join keys into the target `fl`.** The FASTA serializers join to `feature_sequence` on `aa_sequence_md5`/`na_sequence_md5`, which no client `select()` would name. `JoinFieldInjector` protects the ordinary path; this path bypasses it. Missing it yields correct headers with empty sequences (`SERIALIZER_REQUIRED_FIELDS` in `CrossCollectionStream.js`).
- **Read the source RQL from `req._originalRql`**, captured before `RQLQueryParser` rewrites `call_params[0]` against the target. `req._rawBody` only exists for `application/x-www-form-urlencoded`; relying on it dropped the filter for `rqlquery+...` requests, so the download silently resolved the *entire* source collection.
- **Pass the real `req` to `Expander.ResolveQuery`, not `{}`.** This call site did the latter, so a source filter containing `join()`/`GenomeGroup()`/`FeatureGroup()` crashed the worker; with that guarded it would instead resolve anonymously and drop the user's own private rows. See "`ResolveQuery` needs the real `req`" above.
- **Permission-scope every collection independently** — source, target, and each `enrichDocsChained` hop. They differ in `publicFree` status.

### Result counts are not readable from headers

`X-Source-Rows` / `X-Resolved` / `X-Result-Count` are set when resolution finishes, but a streaming download commits headers on the first `res.write`. **They therefore land only on empty downloads.** That is inherent: making them accurate *and* header-visible would require resolving the whole source set before writing a byte, i.e. the unbounded memory this feature avoids. Counts are always in `res.locals.crossSourceStats`, and empty results are logged. The user-visible path is `PLAN_DOWNLOAD_SSE_NOTIFICATIONS.md` — a **hard dependency**, also because a hidden-form POST cannot read response headers at all.

### `http_target_filter` (target-side filter, 2026-12-08)

An RQL filter on the TARGET records (e.g. only some segments' contigs). It's parsed against the
target in `CrossCollectionSource`, restricted to filter operators (`TARGET_FILTER_FORBIDDEN`), and
**pre-flighted with one `rows=0` target query through `internalQuery`** before streaming. That
query is what applies `SolrQuerySanitizer` and the target permission filter, and it turns an
unknown field into a 400 instead of an empty 200 mid-stream. The parsed fq rides to every
`fetchByIds` as `extraFq`. Without the source params it's a 400. Values with spaces must be
RQL-quoted (`%22M%3B%20medium%22`), or the `in()` handler splits them into separate terms.

### Allowlist

`sp_gene.feature_id → genome_feature`, `genome.genome_id → genome_feature`, `genome.genome_id → genome_sequence`. Verified against the website's `DownloadFormats.js` `formatOverrides`. Extend via `crossCollectionDownload.allowedSources` in `p3api.conf`, not code.

### Tests

`tests/test-download/test.cross-collection.spec.js` (HTTP integration; derives expectations from Solr at runtime, skips cleanly without API/collections/tokens), `tests/test-join/test.crosssourcestream.spec.js`, `tests/test-permissions/test.crosscollectionsource.spec.js`, `tests/test-join/test.chainedjoin.spec.js`.

### Future: Solr query cancellation

Solr 9.6.1 supports task cancellation via `canCancel=true&queryUUID=<uuid>` on queries and `GET /solr/admin/tasks/cancel?queryUUID=<uuid>` to cancel. This could be used to cancel in-flight Solr queries when the browser disconnects (`req.on('close')`). See `solr-query-cancellation.md` for design details. **Not yet implemented** — the local join resolution and `timeAllowed` mitigations take priority. Cancellation is a general resource hygiene improvement for later.

## GenBank Downloads

GenBank export is served by `media/genbank.js`. Full investigation, diagnosis, and performance history: `Docs/GENBANK_DOWNLOAD_PERFORMANCE.md`.

### Must target the `genome` collection

Request GenBank from `/genome/`, not a feature-level collection:

```
GET /genome/?in(genome_id,(ID1,ID2,...))&http_download=true&http_accept=application/genbank
```

The serializer only needs the genome_id list from the query and fetches contigs/features per genome itself. Requesting from `genome_feature` would stream millions of feature docs just to recover the genome_id list. A guard in `routes/dataType.js` **rejects GenBank downloads on any non-`genome` collection with a 400** pointing at `/genome/`. Update client download links accordingly.

### Streaming design

- One record per contig (default) or a single merged record (`http_genbank_merged=true`).
- Per-genome data is fetched in one parallel wave (`fetchGenomeData`: genome + contigs + features), and the next genome is prefetched while the current one is written (pipeline).
- Writes honor `res.write` backpressure (`writeChunk` awaits `drain`) so memory stays bounded on slow clients; the loop stops on client disconnect (`res.destroyed`/`close`).
- Sets `X-Accel-Buffering: no` so nginx doesn't re-buffer and defeat backpressure.

### Solr fetch resilience (env-tunable)

The per-genome Solr fetches have a request timeout + retry as a backstop against stale keepalive sockets (see the perf doc — the production stalls were traced to HAProxy `maxconn` shedding keepalive connections):

- `GENBANK_SOLR_TIMEOUT_MS` (default 30000) — aborts a hung Solr request via `req.destroy`. Consider lowering to ~5000; a healthy fetch is ~400ms.
- `GENBANK_SOLR_RETRIES` (default 1) — retry on a fresh connection after timeout.
- `GENBANK_SOLR_KEEPALIVE=0` — give the fetches a non-keepAlive agent (diagnostic A/B).

`Solrjs.query()` honors an optional `this.timeout` / `options.timeout` (added for this).

### Diagnostics

- `DEBUG=p3api-server:media:genbank:timing` — per-genome `fetchWait`/`format`/`write` ms plus a `REQUEST SUMMARY`. This is what localized the stall to Solr fetch wait.
- `scripts/repro-genbank-stall.sh <base_url> [rate] [rql]` — curl+pv reproducer with per-interval rate log and a completeness check. **Test unthrottled** to see real stream behavior; `--rate` throttling makes curl the bottleneck and masks upstream stalls (use it only to simulate a slow client for backpressure tests).

### Related infrastructure note

The API reaches Solr through a pair of HAProxy load balancers (`p3.theseed.org:7001`), not directly. Keep HAProxy — it provides Solr coordinator health-checking and failover. A too-low HAProxy `global maxconn` was the root cause of the download stalls (it shed the API's keepalive sockets, which the API then hung on for ~166s with no timeout). See the perf doc for the full write-up.
