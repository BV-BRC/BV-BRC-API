/**
 * Distributed Query Middleware
 *
 * Routes qualifying queries through the distributed query system for improved
 * performance on large result sets. Integrates with the existing middleware chain
 * after DecorateQuery (permission filters applied) and Limiter (limits enforced).
 *
 * Decision criteria for using distributed query:
 * 1. Collection must be in enabledCollections (or not in disabledCollections)
 * 2. Request limit must exceed minLimitThreshold
 * 3. Call method must be 'query' or 'stream' (not 'get')
 * 4. Can be overridden via X-Distributed-Query header or ?distributed= query param
 *
 * Security: Permission filters are already applied by DecorateQuery middleware
 * before this middleware runs, so all security controls are preserved.
 */

const { willStream } = require('./stream')
const debug = require('debug')('p3api-server:middleware/DistributedQuery')
const Config = require('../config')
const { getConfig } = require('../lib/distributed/DistributedQueryConfig')

// Singleton manager instance (lazy initialized)
let distributedQueryManager = null
let managerInitPromise = null

/**
 * Get or create the DistributedQueryManager singleton.
 * @returns {Promise<DistributedQueryManager>}
 */
async function getManager () {
  if (distributedQueryManager) {
    return distributedQueryManager
  }

  if (managerInitPromise) {
    return managerInitPromise
  }

  managerInitPromise = (async () => {
    const DistributedQueryManager = require('../lib/distributed/DistributedQueryManager')
    const solrUrl = Config.get('solr').url
    const config = getConfig()

    distributedQueryManager = new DistributedQueryManager(solrUrl, {
      rejectUnauthorized: config.rejectUnauthorized,
      ca: config.ca
    })

    debug('DistributedQueryManager initialized')
    return distributedQueryManager
  })()

  return managerInitPromise
}

/**
 * Parse the limit from a Solr query string.
 * @param {string} query - Solr query string
 * @returns {number} The limit (rows) value, or 0 if not found
 */
function parseLimit (query) {
  // Match rows= at start of string, or after & or ?
  const match = query.match(/(?:^|[&?])rows=(\d+)/)
  if (match) {
    return parseInt(match[1], 10)
  }
  return 0
}

/**
 * Parse the sort from a Solr query string.
 * @param {string} query - Solr query string
 * @returns {string|null} The sort value, or null if not found
 */
function parseSort (query) {
  // Match sort= at start of string, or after & or ?
  const match = query.match(/(?:^|[&?])sort=([^&]+)/)
  if (match) {
    // Replace + with space before decoding (+ is space in URL query strings)
    return decodeURIComponent(match[1].replace(/\+/g, ' '))
  }
  return null
}

/**
 * Parse the field list from a Solr query string.
 * @param {string} query - Solr query string
 * @returns {string|null} The fl value, or null if not found
 */
function parseFields (query) {
  // Match fl= at start of string, or after & or ?
  const match = query.match(/(?:^|[&?])fl=([^&]+)/)
  if (match) {
    // Replace + with space before decoding (+ is space in URL query strings)
    return decodeURIComponent(match[1].replace(/\+/g, ' '))
  }
  return null
}

/**
 * Strip parameters from a query string that will be added by ShardCursorStream.
 * These include: rows, sort, fl, cursorMark, wt, shards, preferLocalShards
 *
 * The distributed query system adds its own versions of these parameters,
 * so we need to remove them from the original query to avoid duplication.
 *
 * Special handling for 'q' parameter: ShardCursorStream uses q=*:* as a base,
 * so we convert the original q= value to fq= to preserve the filter.
 *
 * @param {string} query - Solr query string
 * @returns {string} Query string with only fq and other non-conflicting parameters
 */
function stripManagedParams (query) {
  // Parameters that ShardCursorStream will add/manage (not including 'q' - handled specially)
  const managedParams = ['rows', 'sort', 'fl', 'cursorMark', 'wt', 'shards', 'preferLocalShards', 'start', 'distributed']

  // Handle query strings that may or may not start with ? or &
  let queryStr = query
  if (queryStr.startsWith('?') || queryStr.startsWith('&')) {
    queryStr = queryStr.substring(1)
  }

  // Split by & and filter out managed params
  const params = []
  const parts = queryStr.split('&')
  for (const part of parts) {
    if (!part) continue

    const eqIndex = part.indexOf('=')
    const paramName = eqIndex > 0 ? part.substring(0, eqIndex) : part
    const paramValue = eqIndex > 0 ? part.substring(eqIndex + 1) : ''

    if (paramName === 'q') {
      // Convert q= to fq= (unless it's just *:* which is the default)
      if (paramValue && paramValue !== '*:*' && paramValue !== '*%3A*') {
        params.push('fq=' + paramValue)
      }
    } else if (!managedParams.includes(paramName)) {
      // Keep this param if it's not in the managed list
      params.push(part)
    }
  }

  // Return the filtered query string (with leading & for appending)
  if (params.length === 0) {
    return ''
  }
  return '&' + params.join('&')
}

/**
 * Check if distributed query should be used for this request.
 *
 * @param {Object} req - Express request object
 * @param {Object} config - Distributed query config
 * @returns {Object} Decision object with { useDistributed, reason }
 */
function shouldUseDistributedQuery (req, config) {
  // Check if distributed query is globally enabled
  if (!config.enabled) {
    return { useDistributed: false, reason: 'disabled globally' }
  }

  // Facet and grouped queries cannot be served by the distributed streaming path:
  // it concatenates raw docs from independent shards and has no way to compute
  // facet_counts or a grouped response. These must use the standard Solr query
  // path regardless of limit. RQLQueryParser emits &facet=true / &group=true, and
  // a direct Solr query may contain them too. Checked before the header/param
  // overrides so an explicit distributed=true cannot silently drop facets.
  const contentQuery = req.call_params[0] || ''
  if (/(?:^|&)facet=true(?:&|$)/.test(contentQuery) || /(?:^|&)group=true(?:&|$)/.test(contentQuery)) {
    return { useDistributed: false, reason: 'facet/group query requires standard query path' }
  }

  // An UNRESOLVED cross-collection join must not be fanned out to the shards.
  //
  // stripManagedParams keeps every fq, so a surviving {!join method=crossCollection}
  // reaches each shard intact and every one of them builds the join DocSet independently
  // -- the broad-taxon cold build that OOMed data nodes (crash-analysis-2026-06-25.md)
  // and that Cloudflare cuts at 125s. JoinResolution normally removes the clause, either
  // by rewriting it to {!terms} or by attaching a stream; this is the backstop for when
  // it does not, which today means the fail-open path (a Solr blip during the genome
  // lookup leaves the join intact and calls next()).
  //
  // Belt and braces with the res.results guard in the middleware: that one stops the
  // known route in, this one stops the clause regardless of how it got here. The
  // standard path handles these correctly -- measured 200/3.05 MB in 5.7s where the
  // distributed path returned 524 after 125s.
  if (/crossCollection/.test(contentQuery)) {
    return { useDistributed: false, reason: 'unresolved crossCollection join requires standard query path' }
  }

  // A paged QUERY cannot be served by the distributed path. It always streams from row
  // 0: stripManagedParams drops `start` and `cursorMark`, and no next cursor mark is
  // produced. Measured on alpha 2026-12-16, genome_feature, taxon 83332, 41,779 rows:
  //
  //   limit(10000,10000)      standard: items 10000-20000/41779, page-2 rows
  //                           distributed: no Content-Range, page-1 rows AGAIN
  //   cursor(*)&limit(10000)  standard: Content-Range + X-Cursor-Mark
  //                           distributed: neither -- the cursor walk cannot continue
  //
  // An offset pager therefore silently received page 1 over and over, with HTTP 200.
  // Scoped to call_method 'query': a stream never honours start/cursorMark on either
  // path, so moving one would change nothing but the transport. Checked before the
  // overrides because no override makes the distributed path page correctly.
  // A download arrives here as 'query' and only becomes 'stream' in checkIfStreaming,
  // which runs AFTER this middleware -- so classify it the way that will.
  const pagedQuery = req.call_method === 'query' && !willStream(req)

  if (pagedQuery) {
    if ((req.cursorMark !== undefined && req.cursorMark !== null) || /(?:^|[&?])cursorMark=/.test(contentQuery)) {
      return { useDistributed: false, reason: 'cursor pagination requires standard query path' }
    }
    const startMatch = contentQuery.match(/(?:^|[&?])start=(\d+)/)
    if (startMatch && parseInt(startMatch[1], 10) > 0) {
      return { useDistributed: false, reason: `offset start=${startMatch[1]} requires standard query path` }
    }
    // A query response must carry Content-Range, and on this path the total comes only
    // from the shard prewarm. Without it there is nothing honest to put in the header.
    if (config.prewarmShards === false) {
      return { useDistributed: false, reason: 'query needs a total count; prewarmShards is disabled' }
    }
  }

  // Check for explicit header override
  const headerOverride = req.headers['x-distributed-query']
  if (headerOverride !== undefined) {
    const useIt = headerOverride === 'true' || headerOverride === '1'
    return {
      useDistributed: useIt,
      reason: useIt ? 'header override (enabled)' : 'header override (disabled)'
    }
  }

  // Only applies to query and stream methods
  if (req.call_method !== 'query' && req.call_method !== 'stream') {
    return { useDistributed: false, reason: `method ${req.call_method} not supported` }
  }

  // Check for query param override
  const query = req.call_params[0] || ''
  const distributedParam = query.match(/(?:^|[&?])distributed=(true|false|1|0)/)
  if (distributedParam) {
    const useIt = distributedParam[1] === 'true' || distributedParam[1] === '1'
    return {
      useDistributed: useIt,
      reason: useIt ? 'query param override (enabled)' : 'query param override (disabled)'
    }
  }

  // A QUERY is never routed here automatically -- only streams (downloads) are. The
  // explicit header / distributed= overrides above still work, for testing.
  //
  // Paged queries already take the standard path (start>0, cursor). Routing the FIRST
  // page here therefore split one pagination across two transports whose row orders
  // differ: Solr's on the standard path, shard interleave or the API's merge comparator
  // here. Measured on alpha 2026-12-16, genome_feature taxon 83332, unsorted
  // limit(10000): page 1 shared 2,578 of 10,000 rows between the two paths, so a
  // start+limit walk would skip and duplicate rows. A sort on a non-unique field has the
  // same problem through its ties.
  //
  // And it bought nothing for a single response: sorted limit(25000) took 1.7-2.0 s here
  // against 0.6-1.1 s standard. The parallel fan-out pays off when streaming a large
  // download, not for one page that is buffered either way.
  //
  // `pagedQuery`, not call_method: #316 tested call_method and so also refused every
  // download, which is still 'query' at this point -- switching the distributed path off
  // for exactly the traffic it exists for.
  if (pagedQuery) {
    return { useDistributed: false, reason: 'query uses the standard path; distributed is for streams' }
  }

  const collection = req.call_collection

  // Check collection whitelist/blacklist
  if (config.enabledCollections && config.enabledCollections.length > 0) {
    if (!config.enabledCollections.includes(collection)) {
      return { useDistributed: false, reason: `collection ${collection} not in enabledCollections` }
    }
  }

  if (config.disabledCollections && config.disabledCollections.length > 0) {
    if (config.disabledCollections.includes(collection)) {
      return { useDistributed: false, reason: `collection ${collection} in disabledCollections` }
    }
  }

  // Check limit threshold
  const limit = parseLimit(query)
  const threshold = config.minLimitThreshold || 10000

  if (limit < threshold) {
    return { useDistributed: false, reason: `limit ${limit} below threshold ${threshold}` }
  }

  return { useDistributed: true, reason: `limit ${limit} >= threshold ${threshold}` }
}

/**
 * Create a stream wrapper that makes the distributed query stream compatible
 * with the existing media handlers.
 *
 * The existing media handlers expect res.results to have a specific format:
 * - For 'stream' method: { stream: ReadableStream }
 * - For 'query' method: { response: { docs: [...], numFound: N } }
 *
 * @param {Object} queryResult - Result from DistributedQueryManager.executeQuery()
 * @param {string} callMethod - The request call method ('query' or 'stream')
 * @returns {Object} Result object compatible with media handlers
 */
function wrapForMediaHandler (queryResult, callMethod) {
  if (callMethod === 'stream') {
    // For streaming, media handlers expect { stream: ReadableStream }
    // The stream should emit objects (documents) in object mode
    // Add a fake 'head' object first as expected by json.js media handler
    const { Transform } = require('stream')
    let sentHead = false

    const wrappedStream = new Transform({
      objectMode: true,
      transform (doc, encoding, callback) {
        if (!sentHead) {
          // Send an empty head object first (matches solrjs stream behavior)
          this.push({})
          sentHead = true
        }
        callback(null, doc)
      }
    })

    queryResult.stream.pipe(wrappedStream)

    // pipe() does NOT forward 'error' from source to destination. Without this,
    // a coordinator/shard error (or a mid-stream cancel) becomes an unhandled
    // 'error' event -> uncaughtException, while the wrapped stream stalls and the
    // response truncates to a silent, empty "[". Forward the error so the media
    // handler's error path runs (and log it so the real trigger is visible).
    queryResult.stream.on('error', (err) => {
      console.error(`Distributed query stream error: ${err && err.message}`)
      wrappedStream.destroy(err)
    })

    return {
      stream: wrappedStream
    }
  } else {
    // For query method, we need to collect all docs into an array
    // But since we're dealing with large result sets, we should switch to stream mode
    // and let the media handler stream the results

    // Actually, for query method with large results, we'll change the call_method to 'stream'
    // This is handled in the middleware below
    return {
      stream: queryResult.stream
    }
  }
}

/**
 * Distributed Query Middleware
 *
 * Checks if the request qualifies for distributed query execution and
 * routes qualifying queries through the distributed query system.
 */
module.exports = async function distributedQueryMiddleware (req, res, next) {
  // Only process if we have a call method and collection
  if (!req.call_method || !req.call_collection) {
    return next()
  }

  // SOMETHING UPSTREAM ALREADY RESOLVED THIS REQUEST INTO A STREAM. Leave it alone.
  //
  // `res.results = wrapForMediaHandler(...)` below overwrites res.results
  // unconditionally, and that silently discarded the stream JoinResolution attaches for
  // an over-broad join. JoinResolution handles those by attaching a BatchedJoinStream
  // rather than by rewriting the query, so req.call_params[0] still carries the raw
  // {!join method=crossCollection} clause -- and stripManagedParams keeps every fq, so
  // the untouched join was sent to each shard. That is the 258s cold build; Cloudflare
  // cut it at 125s with zero bytes.
  //
  // Measured on alpha 2026-10-29, identical protein-FASTA download of taxon 10239:
  //
  //                        distributed            standard
  //     limit(9000)        524 @ 125s             200, 2.76 MB @ 6.3s
  //     limit(10000)       524 @ 125s             200, 3.05 MB @ 5.7s
  //
  // The transport decided the outcome, not the row count -- the apparent cliff at 10,000
  // was only minLimitThreshold choosing the path. Controls: the same limit(10000) with NO
  // join returns byte-identical results on both paths (4,214,626 B), and a small-taxon
  // join -- which JoinResolution *rewrites* into {!terms} instead of attaching a stream --
  // succeeds distributed. The failure needs all three: a join, broad enough to be refused,
  // on a request routed distributed.
  //
  // Checked before shouldUseDistributedQuery so an explicit `distributed=true` override
  // cannot resurrect the bug: a caller asking for the distributed path does not override
  // the fact that this request is already answered.
  if (req.skipAPIMethodHandler || (res.results && res.results.stream)) {
    debug('Request already has a stream attached upstream; leaving it untouched')
    return next()
  }

  const config = getConfig()
  const decision = shouldUseDistributedQuery(req, config)

  debug(`Collection: ${req.call_collection}, Method: ${req.call_method}, Decision: ${decision.useDistributed} (${decision.reason})`)

  if (!decision.useDistributed) {
    return next()
  }

  // Use distributed query
  try {
    const manager = await getManager()
    const query = req.call_params[0] || ''

    // Parse query parameters before stripping
    const limit = parseLimit(query)
    const sort = parseSort(query)
    const fields = parseFields(query)

    // Strip parameters that ShardCursorStream will add to avoid duplication
    // Keep only fq (filter queries) and other non-conflicting parameters
    const strippedQuery = stripManagedParams(query)

    debug(`Executing distributed query: collection=${req.call_collection}, limit=${limit}, sort=${sort}`)
    debug(`Stripped query for shards: ${strippedQuery}`)

    const startTime = Date.now()

    // Execute the distributed query
    const queryResult = await manager.executeQuery({
      collection: req.call_collection,
      query: strippedQuery,
      queryType: 'solr', // Query is already in Solr format after RQLQueryParser
      sort: sort,
      fields: fields,
      limit: limit,
      requireSorted: !!sort
    })

    const setupTime = Date.now() - startTime
    debug(`Distributed query setup completed in ${setupTime}ms, streamType=${queryResult.metadata.streamType}`)

    // A QUERY response must carry Content-Range. content-range.js skips any request whose
    // call_method is not 'query', and this path switches it to 'stream' below, so the
    // header used to be omitted -- and clients that read it unconditionally
    // (bvbrc_js_client's `headers.get('content-range').split`) threw on a successful
    // response. Set it here from the prewarm total. If the total is missing or partial
    // (a shard failed its prewarm), fall back to the standard path rather than send a
    // wrong count.
    const originalCallMethod = req.call_method
    const pagedQuery = originalCallMethod === 'query' && !willStream(req)
    let contentRange = null
    if (pagedQuery) {
      const total = queryResult.metadata.totalFound
      if (typeof total !== 'number' || queryResult.metadata.prewarmErrors > 0) {
        console.error(`Distributed query has no reliable total (totalFound=${total}, prewarmErrors=${queryResult.metadata.prewarmErrors}); using standard query path`)
        if (queryResult.stream && typeof queryResult.stream.on === 'function') {
          queryResult.stream.on('error', () => {}) // cancel() destroys the stream
        }
        if (queryResult.cancel) queryResult.cancel()
        return next()
      }
      contentRange = `items 0-${Math.min(limit, total)}/${total}`
    }

    // Set response headers if configured
    if (config.exposeMetadataHeaders) {
      res.set('X-Distributed-Query', 'true')
      res.set('X-Stream-Type', queryResult.metadata.streamType)
      res.set('X-Parallelism', String(queryResult.metadata.parallelism))
      res.set('X-Shard-Count', String(queryResult.metadata.shardCount))

      if (queryResult.metadata.totalFound !== null) {
        res.set('X-Total-Found', String(queryResult.metadata.totalFound))
      }
      if (queryResult.metadata.prewarmElapsedMs !== null) {
        res.set('X-Prewarm-Time-Ms', String(queryResult.metadata.prewarmElapsedMs))
      }
    }

    // For large result sets, always use streaming mode
    // This ensures efficient memory usage regardless of original call method
    if (originalCallMethod === 'query') {
      if (contentRange) res.set('Content-Range', contentRange)
      req.call_method = 'stream'
      debug('Switched call_method from query to stream for distributed query')
    }

    // Wrap the result for media handler compatibility
    res.results = wrapForMediaHandler(queryResult, 'stream')

    // Pipe through join enrichment stream if join specs were prepared
    if (req._joinSpecs && req._joinSpecs.length > 0 && res.results.stream) {
      try {
        const JoinEnrichmentStream = require('../lib/distributed/JoinEnrichmentStream')
        const { getJoiner } = require('./JoinEnrichment')
        const joiner = await getJoiner()

        const joinStream = new JoinEnrichmentStream(joiner, {
          joinSpecs: req._joinSpecs,
          batchSize: 50,
          skipHeader: false, // wrapForMediaHandler already handles header
          user: req.user,
          publicFree: req.publicFree
        })

        const upstream = res.results.stream
        // Forward errors across the pipe boundary (pipe() does not), so a failure
        // in the wrapped/coordinator stream surfaces on the join stream instead of
        // becoming an unhandled 'error' event.
        upstream.on('error', (err) => {
          console.error(`Distributed join-enrichment upstream error: ${err && err.message}`)
          joinStream.destroy(err)
        })
        res.results.stream = upstream.pipe(joinStream)
        debug(`Piped distributed query through JoinEnrichmentStream: ${req._joinSpecs.map(s => s.fields.join(',')).join('; ')}`)
      } catch (err) {
        // Don't fail the request — just skip enrichment
        debug(`Failed to set up stream join enrichment: ${err.message}`)
      }
    }

    // Set flag to skip APIMethodHandler
    req.skipAPIMethodHandler = true

    // Track query for cleanup on response finish
    res.on('finish', () => {
      debug(`Distributed query completed, total time: ${Date.now() - startTime}ms`)
    })

    res.on('close', () => {
      // 'close' also fires on normal completion. Only cancel on a genuine client
      // disconnect (response not fully written). Cancelling an already-finished
      // query destroys the coordinator stream with an error -> uncaughtException.
      if (!res.writableEnded && queryResult.cancel) {
        debug('Client disconnected before completion, cancelling distributed query')
        queryResult.cancel()
      }
    })

    next()
  } catch (err) {
    // Log the error and fall back to standard query
    console.error(`Distributed query failed, falling back to standard query: ${err.message}`)
    debug(`Distributed query error: ${err.stack}`)

    // Increment circuit breaker counter here if implemented
    // For now, just fall back to standard query
    next()
  }
}

// Export for testing
module.exports.shouldUseDistributedQuery = shouldUseDistributedQuery
module.exports.parseLimit = parseLimit
module.exports.parseSort = parseSort
module.exports.parseFields = parseFields
module.exports.stripManagedParams = stripManagedParams
module.exports.getManager = getManager
