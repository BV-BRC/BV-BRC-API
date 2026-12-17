/**
 * Split a generated Solr string into its q and fq parts.
 *
 * @param {string} solr - output of Rql(...).toSolr()
 * @returns {{q: string, fq: Array<string>}}
 */
function splitSolr (solr) {
  const qMatch = solr.match(/[&?]q=([^&]*)/)
  const q = qMatch ? decodeURIComponent(qMatch[1]) : '*:*'
  const fq = []
  const fqRe = /[&?]fq=([^&]*)/g
  let m
  while ((m = fqRe.exec(solr)) !== null) {
    fq.push(decodeURIComponent(m[1]))
  }
  return { q, fq }
}

// Operators a target filter may not contain. It is a FILTER: projection, paging,
// ordering and aggregation belong to the request, and a cross-collection join here would
// bypass JoinResolution, which only rewrites the main query.
const TARGET_FILTER_FORBIDDEN = new Set([
  'select', 'limit', 'sort', 'facet', 'group', 'values', 'distinct', 'cursor',
  'genome', 'join', 'GenomeGroup', 'FeatureGroup', 'secondDegreeInteraction'
])

function findForbidden (node) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findForbidden(n)
      if (hit) return hit
    }
    return null
  }
  if (typeof node.name === 'string' && TARGET_FILTER_FORBIDDEN.has(node.name)) return node.name
  return findForbidden(node.args)
}

/**
 * Parse http_target_filter against the TARGET collection into fq strings.
 * Throws (message is client-facing) on a forbidden operator or a parse error.
 *
 * @param {string} rawRql
 * @param {string} targetCollection
 * @returns {Array<string>} fq strings, each to be ANDed with the target fetch
 */
function parseTargetFilter (rawRql, targetCollection) {
  const parsed = Rql(String(rawRql))
  const forbidden = findForbidden(parsed)
  if (forbidden) {
    throw new Error(`http_target_filter is a filter only; ${forbidden}() is not allowed there`)
  }
  const { q, fq } = splitSolr(parsed.toSolr({ maxRequestLimit: 1, defaultLimit: 1, collection: targetCollection }))
  return (q && q !== '*:*' ? [q] : []).concat(fq)
}

/**
 * One rows=0 query on the target with the filter, through internalQuery, which applies
 * SolrQuerySanitizer and the target permission filter like any other query. An unknown
 * field, a syntax Solr rejects, or a smuggled parameter fails here, as an exception
 * carrying statusCode, rather than at the first target fetch after headers have gone.
 *
 * Replaceable for tests via module.exports.hooks.
 */
async function defaultPreflight ({ collection, fq, req }) {
  const { internalQuery } = require('../lib/internalQuery')
  const query = 'q=*:*&rows=0' + fq.map((f) => '&fq=' + encodeURIComponent(f)).join('')
  return internalQuery({
    collection,
    query,
    queryType: 'solr',
    user: req.user,
    publicFree: req.publicFree,
    requestId: req.requestId
  })
}

const hooks = { preflight: defaultPreflight }

/**
 * CrossCollectionSource Middleware
 *
 * Phase 1 of PLAN_CROSS_COLLECTION_DOWNLOAD.md — the security boundary.
 *
 * A cross-collection download POSTs to the TARGET collection (e.g. genome_feature)
 * while the RQL body describes a query against a different SOURCE collection
 * (e.g. the sp_gene grid filter). This middleware recognizes that shape, validates
 * it against a server-side allowlist, permission-scopes the source query, and
 * records the result on `req._crossSource` for the download pipeline (Phase 3).
 *
 * It executes nothing on the source side. When the source params are absent — the
 * overwhelming majority of requests — it is a no-op and behavior is identical to
 * today.
 *
 * `http_target_filter` (optional) is an RQL filter on the TARGET records, e.g.
 * `in(segment,("HA","M; medium"))` to keep only some contigs of each genome. It is
 * parsed against the target collection, restricted to filter operators, sanitized, and
 * pre-flighted with one `rows=0` target query so that an unknown field or a blocked
 * parameter is a 400 before the first byte is streamed. It can only narrow the
 * download: it is ANDed with the target permission filter on every target fetch.
 *
 * Two properties this middleware is responsible for:
 *
 *   1. The (source, linkField, target) triple is allowlisted. Clients name a
 *      pair of collections; without an allowlist that is an arbitrary
 *      read-any-collection primitive. Same trust boundary as SolrQuerySanitizer.
 *   2. The SOURCE query is permission-scoped. The normal chain (DecorateQuery)
 *      scopes the TARGET query only — it has no idea a second collection is
 *      involved. An unscoped source cursor would read another user's private
 *      sp_gene rows into a download, which is an IDOR.
 */

const debug = require('debug')('p3api-server:middleware/CrossCollectionSource')
const Config = require('../config')
const { buildPermissionFq } = require('../lib/permissionFilter')
const Rql = require('../lib/solrjs/rql')
const FieldTypes = require('../lib/fieldTypes')
const Expander = require('../ExpandingQuery')
const sanitizeErrorMessage = require('../lib/sanitizeErrorMessage')

/**
 * Default allowlist of (sourceCollection, linkField, targetCollection) triples.
 *
 * Verified 2026-08-06 against the website's authoritative client-side map,
 * `../bvbrc_website/public/js/p3/util/DownloadFormats.js` `formatOverrides`
 * (genome: lines 220-224, sp_gene: lines 264-265).
 *
 * Note `genome -> genome_feature` covers both the FASTA formats and `gff`; the
 * source resolution is format-independent, so the triple is listed once.
 * `genome_feature -> genome_feature` is deliberately NOT here: a genome_feature
 * grid downloading sequences is same-collection and never takes this path.
 *
 * Override via `crossCollectionDownload.allowedSources` in p3api.conf.
 */
const DEFAULT_ALLOWED_SOURCES = [
  { source: 'sp_gene', linkField: 'feature_id', target: 'genome_feature' },
  { source: 'genome', linkField: 'genome_id', target: 'genome_feature' },
  { source: 'genome', linkField: 'genome_id', target: 'genome_sequence' }
]

/**
 * Load the cross-collection download config.
 *
 * @returns {Object} { enabled, allowedSources, batchSize }
 */
function getConfig () {
  const configured = Config.get('crossCollectionDownload') || {}
  const distributed = Config.get('distributedQuery') || {}

  return {
    enabled: configured.enabled !== false,
    allowedSources: configured.allowedSources || DEFAULT_ALLOWED_SOURCES,
    // Defaults to the shard cursor batch size; overridable if the source cursor
    // wants to diverge from it (plan §Edge cases).
    batchSize: configured.batchSize || distributed.cursorBatchSize || 2000
  }
}

/**
 * Check a (source, linkField, target) triple against the allowlist.
 *
 * @param {Array<Object>} allowedSources - Allowlist entries
 * @param {string} source - Source collection
 * @param {string} linkField - Field on source linking to target
 * @param {string} target - Target (URL) collection
 * @returns {boolean} True if the triple is permitted
 */
function isAllowed (allowedSources, source, linkField, target) {
  return allowedSources.some((e) =>
    e.source === source && e.linkField === linkField && e.target === target)
}

/**
 * Reject with a 400 in the same JSON shape as the GenBank collection guard.
 *
 * @param {Object} res - Express response
 * @param {string} message - Client-facing message
 */
function reject (res, message) {
  debug(`Rejecting cross-collection request: ${message}`)
  return res.status(400).json({ status: 400, message })
}

/**
 * Convert the raw source RQL into the Solr `q`/`fq` pieces the source cursor
 * needs, parsed against the SOURCE collection.
 *
 * This cannot reuse `req.call_params[0]`: RQLQueryParser has already converted
 * the body against the TARGET collection. For a `genome(...)` clause that
 * difference is not cosmetic — the generated join's `to=` field and whether the
 * self-join elimination fires both depend on which collection is being queried.
 *
 * `select()` and `limit()` in the body are the client's target-side intent and
 * are dropped here: the source cursor selects only the link field, and its page
 * size is the batch size. Ordering is likewise the cursor's concern.
 *
 * @param {string} rawRql - The RQL body as sent
 * @param {string} sourceCollection - Collection to parse against
 * @param {Object} [req] - The calling request. ExpandingQuery needs it to resolve
 *   join()/GenomeGroup()/FeatureGroup() terms as the caller: it reads `req.user` for the
 *   sub-query's permission scope and `req.headers.authorization` for the Workspace API.
 *   This used to be `{}`, which made any such term throw a TypeError inside an unwatched
 *   promise; with that fixed, passing `{}` would instead have silently resolved the term
 *   anonymously and dropped the user's private rows from their own download.
 * @returns {Promise<{q: string, fq: Array<string>}>}
 */
async function parseSourceQuery (rawRql, sourceCollection, req) {
  const cleaned = String(rawRql || '')
    .replace(/&?\bselect\([^)]*\)/g, '')
    .replace(/&?\blimit\([^)]*\)/g, '')
    .replace(/&?\bsort\([^)]*\)/g, '')
    .replace(/^&+/, '')
    .replace(/&&+/g, '&')
    .replace(/&+$/, '')

  if (!cleaned) {
    return { q: '*:*', fq: [] }
  }

  const resolved = await Expander.ResolveQuery(cleaned, { req: req || {}, res: {} })
  await FieldTypes.ensureForQuery(resolved, sourceCollection)
  const solr = Rql(resolved === '()' ? '' : resolved)
    .toSolr({ maxRequestLimit: 999999999, defaultLimit: 25, collection: sourceCollection })

  // Split the generated string into q and any fq parts. Everything else
  // (rows/fl/sort) is the cursor's business, not the caller's.
  return splitSolr(solr)
}

/**
 * CrossCollectionSource Middleware
 *
 * Place after Limiter, before JoinFieldInjector / checkIfStreaming.
 */
async function crossCollectionSourceMiddleware (req, res, next) {
  const params = req.sourceParams
  if (!params) {
    return next()
  }

  const sourceCollection = params.http_source_collection
  const linkField = params.http_source_link_field

  const targetFilter = params.http_target_filter

  // Neither present — normal request, nothing to do. Unless a target filter came without
  // them: on an ordinary request the body already is the filter, so honouring it would be
  // a different feature, and ignoring it would silently download unfiltered data.
  if (!sourceCollection && !linkField) {
    if (targetFilter) {
      return reject(res,
        'http_target_filter requires http_source_collection and http_source_link_field ' +
        '(it filters the target of a cross-collection download)')
    }
    return next()
  }

  // One without the other is a malformed request, not a normal one. Fail loudly
  // rather than silently ignoring half a cross-collection instruction and
  // running the source filter against the target collection.
  if (!sourceCollection || !linkField) {
    return reject(res,
      'Cross-collection download requires both http_source_collection and http_source_link_field')
  }

  const config = getConfig()
  if (!config.enabled) {
    return reject(res, 'Cross-collection downloads are not enabled on this server')
  }

  const targetCollection = req.call_collection
  if (!targetCollection) {
    return reject(res, 'Cross-collection download requires a target collection')
  }

  if (!isAllowed(config.allowedSources, sourceCollection, linkField, targetCollection)) {
    // Deliberately explicit: an allowlist miss is a client bug (or an attack),
    // and a silent empty file is exactly the failure mode this plan exists to
    // remove. Name the triple so the client can fix its mapping table.
    return reject(res,
      `Unsupported cross-collection download: ${sourceCollection}.${linkField} -> ${targetCollection}`)
  }

  // The RQL body is the SOURCE query. The normal chain has already parsed it
  // against the TARGET collection (RQLQueryParser), which is wrong for our
  // purposes — field names and any collection-scoped rewriting belong to the
  // source. Re-parse the original below.
  //
  // Prefer req._originalRql (captured in routes/dataType.js immediately before
  // RQLQueryParser, for every request shape). Fall back to req._rawBody, which
  // only exists for application/x-www-form-urlencoded POSTs. Taking _rawBody
  // alone silently dropped the filter for
  // application/rqlquery+x-www-form-urlencoded requests — the download then
  // resolved the client's ENTIRE source collection instead of its grid filter.
  const rawSourceQuery =
    (typeof req._originalRql === 'string' && req._originalRql) ||
    (typeof req._rawBody === 'string' ? req._rawBody : '')

  if (!rawSourceQuery) {
    debug('No source query found; the cursor will match all rows in ' + sourceCollection)
  }

  // Permission-scope the SOURCE. DecorateQuery scoped the target; nothing in the
  // chain knows about this second collection. Without this the source cursor
  // reads rows the user cannot see.
  const permissionFq = buildPermissionFq({
    collection: sourceCollection,
    user: req.user,
    publicFree: req.publicFree
  })

  // Parse the source RQL against the SOURCE collection. A malformed source
  // filter must fail here with a 400, not halfway through streaming a download
  // when the response has already started.
  let parsed
  try {
    parsed = await parseSourceQuery(rawSourceQuery, sourceCollection, req)
  } catch (err) {
    debug(`Source query parse failed: ${err.message}`)
    return reject(res, `Could not parse the source query for ${sourceCollection}: ${err.message}`)
  }

  // Target filter: parse, restrict, then pre-flight before anything streams.
  let targetFq = []
  if (targetFilter) {
    try {
      await FieldTypes.ensureForQuery(String(targetFilter), targetCollection)
      targetFq = parseTargetFilter(targetFilter, targetCollection)
    } catch (err) {
      debug(`Target filter parse failed: ${err.message}`)
      return reject(res, `Could not use http_target_filter on ${targetCollection}: ${sanitizeErrorMessage(err.message)}`)
    }
    if (targetFq.length > 0) {
      try {
        await hooks.preflight({ collection: targetCollection, fq: targetFq, req })
      } catch (err) {
        const status = err && err.statusCode >= 400 && err.statusCode < 500 ? 400 : 502
        debug(`Target filter pre-flight failed (${err && err.statusCode}): ${err && err.message}`)
        if (status === 400) {
          return reject(res, `http_target_filter was rejected for ${targetCollection}: ${sanitizeErrorMessage(err.message)}`)
        }
        return res.status(502).json({ status: 502, message: 'Could not validate http_target_filter against the target collection' })
      }
    }
  }

  req._crossSource = {
    collection: sourceCollection,
    linkField,
    target: targetCollection,
    rawQuery: rawSourceQuery,
    // Solr pieces for the source cursor, parsed against the source collection.
    sourceQ: parsed.q,
    sourceFq: parsed.fq,
    permissionFq,
    // Extra target-side filters from http_target_filter (validated above).
    targetFq,
    batchSize: config.batchSize,
    // Same ctx shape enrichDocs/enrichDocsChained take, so the target and
    // sequence hops are scoped by the existing permission-aware machinery.
    ctx: { user: req.user, publicFree: req.publicFree }
  }

  debug(`Cross-collection source: ${sourceCollection}.${linkField} -> ${targetCollection} ` +
        `(user=${req.user || 'anonymous'}, q=${parsed.q}, fq=${JSON.stringify(parsed.fq)}, ` +
        `permissionFq=${permissionFq || 'none'}, targetFq=${JSON.stringify(targetFq)})`)

  next()
}

module.exports = crossCollectionSourceMiddleware
module.exports.getConfig = getConfig
module.exports.isAllowed = isAllowed
module.exports.DEFAULT_ALLOWED_SOURCES = DEFAULT_ALLOWED_SOURCES
module.exports.parseTargetFilter = parseTargetFilter
module.exports.hooks = hooks
