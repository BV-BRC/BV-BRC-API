/**
 * DNA FASTA Serializer
 *
 * Serializes genome features and genome sequences to DNA FASTA format.
 *
 * Features:
 * - Streaming with proper backpressure handling
 * - Efficient batch sequence lookups via SequenceJoinStream
 * - Optional genome metadata enrichment via GenomeMetadataJoinStream
 * - Configurable FASTA headers via request parameters
 * - Falls back to legacy HTTP-based lookups if direct Solr not available
 *
 * Request parameters for custom headers:
 *   - http_fasta_id_fields: comma-separated fields for ID (e.g., 'patric_id,gene')
 *   - http_fasta_id_delimiter: delimiter between ID fields (default: '|')
 *   - http_fasta_description_fields: comma-separated fields for description
 *   - http_fasta_context_fields: comma-separated fields for [context]
 *
 * Genome metadata fields (when genome join is enabled):
 *   Use 'genome_metadata.field_name' syntax to access genome collection fields.
 *   Available fields: genome_name, taxon_id, genome_status, strain,
 *   assembly_accession, bioproject_accession, biosample_accession
 *
 *   Example: http_fasta_context_fields=genome_metadata.strain,genome_metadata.assembly_accession
 */

const debug = require('debug')('p3api-server:media:dna-fasta')
const { downloadFilename } = require('../lib/downloadFilename')
const fastaGenomeFields = require('../lib/fastaGenomeFields')
const LineWrap = require('../util/linewrap')
const { streamWithBackpressure } = require('../util/streamWithBackpressure')
const { registerAgent } = require('../lib/agentStats')
const {
  createFastaHeaderFormatterFromRequest,
  formatLegacyHeader,
  formatLegacyGenomeSequenceHeader
} = require('../util/fastaHeaderFormatter')

// Lazy-loaded dependencies for direct Solr access
// These are optional - we fall back to HTTP if not available
let SequenceJoinStream = null
let GenomeMetadataJoinStream = null
let DirectSolrClient = null
let SolrClusterClient = null
let solrClusterClientInstance = null
let directSolrClientInstance = null

// Legacy imports for fallback mode
const { getSequenceDictByHash } = require('../util/featureSequence')
const { buildPermissionFq } = require('../lib/permissionFilter')
const { userAgent } = require('../lib/userAgent')
const SEQUENCE_BATCH = 200

// For genome metadata lookups via HTTP
const axios = require('axios')
const Config = require('../config')

/**
 * Fetch genome metadata via HTTP API.
 * Similar to getSequenceDictByHash but for genome collection.
 *
 * @param {Array<string>} genomeIds - Genome IDs to fetch
 * @param {Object} req - Express request for auth headers
 * @returns {Promise<Object>} Dictionary mapping genome_id to metadata
 */
async function getGenomeMetadataDict (genomeIds, req) {
  if (genomeIds.length === 0) return {}

  const ids = genomeIds.join(',')
  // Driven by the request, not a hardcoded list. This was a THIRD copy of the default
  // field set (alongside GenomeMetadataJoinStream.DEFAULT_CONFIG and the streaming
  // path), so a field the header asked for was fetched on the streaming path and
  // silently dropped here.
  const fields = fastaGenomeFields.genomeFieldsFor(req, req && req.call_collection).join(',')
  const q = `&in(genome_id,(${ids}))&limit(${genomeIds.length})&select(${fields})`

  const distributeURL = Config.get('distributeURL')
  let url = distributeURL
  if (url.charAt(url.length - 1) !== '/') {
    url += '/'
  }
  url += 'genome/'

  try {
    const response = await axios.post(url, q, {
      headers: {
        accept: 'application/json',
        'User-Agent': userAgent(),
        authorization: (req && req.headers.authorization) ? req.headers.authorization : ''
      }
    })

    const docs = response.data
    return docs.reduce((h, cur) => {
      h[cur.genome_id] = cur
      return h
    }, {})
  } catch (err) {
    debug(`Failed to fetch genome metadata: ${err.message}`)
    return {}
  }
}

/**
 * Initialize direct Solr clients for efficient sequence lookups.
 * Called lazily on first use.
 */
function initializeDirectSolr () {
  if (directSolrClientInstance) {
    return directSolrClientInstance
  }

  try {
    const Config = require('../config')
    const solrUrl = Config.get('solr').url

    if (!solrUrl) {
      debug('No Solr URL configured, using legacy HTTP mode')
      return null
    }

    // Load distributed query components
    SequenceJoinStream = require('../lib/distributed/SequenceJoinStream')
    GenomeMetadataJoinStream = require('../lib/distributed/GenomeMetadataJoinStream')
    DirectSolrClient = require('../lib/distributed/DirectSolrClient')
    SolrClusterClient = require('../lib/distributed/SolrClusterClient')

    // Get TLS options from distributed query config
    const { getConfig } = require('../lib/distributed/DistributedQueryConfig')
    const distributedConfig = getConfig()
    const https = require('https')
    const fs = require('fs')

    const tlsOptions = {}
    if (distributedConfig.ca) {
      if (distributedConfig.ca.startsWith('/') || distributedConfig.ca.startsWith('./')) {
        try {
          tlsOptions.ca = fs.readFileSync(distributedConfig.ca)
          debug(`Loaded CA certificate from: ${distributedConfig.ca}`)
        } catch (err) {
          debug(`Warning: Could not read CA file: ${err.message}`)
        }
      } else {
        tlsOptions.ca = distributedConfig.ca
      }
    }
    if (distributedConfig.rejectUnauthorized === false) {
      tlsOptions.rejectUnauthorized = false
      debug('SSL certificate validation disabled')
    }

    // Registered for /stats: these sequence lookups are the amplification path that
    // Layer 2 of PLAN_SOLR_OVERLOAD_PROTECTION.md caps. The client instance is cached
    // across requests, so this is a per-worker pool, not per-request.
    const httpsAgent = registerAgent('serializer.dnaFasta', new https.Agent({
      keepAlive: true,
      maxSockets: 10,
      ...tlsOptions
    }))

    // Create cluster client (reuse if exists)
    if (!solrClusterClientInstance) {
      solrClusterClientInstance = new SolrClusterClient(solrUrl, {
        agent: solrUrl.startsWith('https:') ? httpsAgent : undefined
      })
    }

    // Create direct client for sequence lookups
    directSolrClientInstance = new DirectSolrClient(solrClusterClientInstance, {
      agent: solrUrl.startsWith('https:') ? httpsAgent : undefined
    })

    debug('Direct Solr client initialized for sequence lookups')
    return directSolrClientInstance
  } catch (err) {
    debug(`Failed to initialize direct Solr client: ${err.message}`)
    return null
  }
}

/**
 * Format a single document as FASTA record.
 *
 * @param {Object} doc - Document with sequence attached
 * @param {Function} headerFormatter - Header formatter function
 * @returns {string} Formatted FASTA record
 */
function formatFastaRecord (doc, headerFormatter) {
  const header = headerFormatter(doc)
  const sequence = doc.sequence ? LineWrap(doc.sequence, 60) : ''
  return header + sequence + '\n'
}

/**
 * Format genome sequence document as FASTA record.
 *
 * @param {Object} doc - Genome sequence document
 * @returns {string} Formatted FASTA record
 */
function formatGenomeSequenceRecord (doc) {
  const header = formatLegacyGenomeSequenceHeader(doc)
  const sequence = doc.sequence ? LineWrap(doc.sequence, 60) : ''
  return header + sequence + '\n'
}

/**
 * Does this request need genome metadata joined in?
 *
 * Delegates to lib/fastaGenomeFields.js, which resolves names against the SAME join
 * registry that `/:collection/fields` reports and JoinEnrichment uses. The previous
 * implementation tested for the literal 'genome_metadata.' substring, so a bare
 * `host_name` -- which is what `/fields` advertises and what select() accepts --
 * triggered no join and was silently dropped from the header.
 */
function needsGenomeJoin (req, collection) {
  return fastaGenomeFields.needsGenomeJoin(req, collection || (req && req.call_collection))
}


/**
 * Serialize genome_feature stream using SequenceJoinStream (new efficient path).
 * Optionally enriches with genome metadata if genome_metadata.* fields are requested.
 */
async function serializeFeatureStreamDirect (stream, res, req, directSolrClient) {
  const headerFormatter = createFastaHeaderFormatterFromRequest(req)

  // Get batch size from config or use default
  const Config = require('../config')
  const joinConfig = Config.get('sequenceJoin') || {}
  const batchSize = joinConfig.batchSize || SEQUENCE_BATCH
  const prefetchBatches = joinConfig.prefetchBatches || 2

  // Determine if we need to join with genome collection
  const includeGenomeMetadata = needsGenomeJoin(req)

  let pipelineStream = stream

  // Add genome metadata join if needed
  if (includeGenomeMetadata && GenomeMetadataJoinStream) {
    debug('Adding genome metadata join to pipeline')
    const genomeJoinStream = new GenomeMetadataJoinStream(directSolrClient, {
      batchSize: 50,
      cacheSize: 100,
      skipHeader: true,
      // Fetch what the HEADER actually asked for, not a hardcoded list. The stream's
      // DEFAULT_CONFIG.genomeFields covers 8 fields; the join registry exposes 35, and
      // the extras resolved to undefined and vanished from the header.
      genomeFields: fastaGenomeFields.genomeFieldsFor(req, req.call_collection),
      user: req.user,
      publicFree: req.publicFree
    })
    pipelineStream = stream.pipe(genomeJoinStream)
  }

  // Create sequence join stream
  const sequenceJoinStream = new SequenceJoinStream(directSolrClient, {
    sequenceField: 'na_sequence_md5',
    batchSize,
    prefetchBatches,
    skipHeader: !includeGenomeMetadata, // Only skip header if genome join didn't already
    user: req.user,
    publicFree: req.publicFree
  })

  pipelineStream = pipelineStream.pipe(sequenceJoinStream)

  // Use streamWithBackpressure to handle output
  await streamWithBackpressure(pipelineStream, res, {
    skipFirstDoc: false, // Join streams already handle header skipping
    transform: (doc) => formatFastaRecord(doc, headerFormatter),
    onEnd: (count) => {
      const stats = sequenceJoinStream.getStats()
      debug(`DNA FASTA complete: ${count} records, ${stats.totalSequences} sequences, ${stats.missingSequences} missing`)
    }
  })
}

/**
 * Serialize genome_feature stream using legacy HTTP batch lookups (fallback).
 */
async function serializeFeatureStreamLegacy (stream, res, req) {
  const headerFormatter = createFastaHeaderFormatterFromRequest(req)
  let isFirstDoc = true
  const buffer = []

  // Process documents with batching
  await new Promise((resolve, reject) => {
    let destroyed = false

    const cleanup = () => {
      if (!destroyed) {
        destroyed = true
        stream.removeAllListeners()
      }
    }

    const flushBuffer = async () => {
      if (buffer.length === 0) return

      const hashes = buffer.map(d => d.na_sequence_md5).filter(h => h)
      let seqhash = {}

      if (hashes.length > 0) {
        try {
          seqhash = await getSequenceDictByHash(hashes, req)
        } catch (err) {
          debug(`Error fetching sequences: ${err.message}`)
        }
      }

      for (const doc of buffer) {
        if (doc.na_sequence_md5 && seqhash[doc.na_sequence_md5]) {
          doc.sequence = seqhash[doc.na_sequence_md5]
        }
        res.write(formatFastaRecord(doc, headerFormatter))
      }

      buffer.length = 0
    }

    stream.on('data', async (doc) => {
      if (destroyed) return

      // Skip first doc (metadata header)
      if (isFirstDoc) {
        isFirstDoc = false
        return
      }

      buffer.push(doc)

      if (buffer.length >= SEQUENCE_BATCH) {
        stream.pause()
        await flushBuffer()
        if (!destroyed) {
          stream.resume()
        }
      }
    })

    stream.on('end', async () => {
      if (destroyed) return
      await flushBuffer()
      cleanup()
      res.end()
      resolve()
    })

    stream.on('error', (err) => {
      cleanup()
      reject(err)
    })

    res.on('close', () => {
      if (!res.writableEnded && !destroyed) {
        cleanup()
        stream.destroy()
      }
    })
  })
}

/**
 * Serialize genome_sequence stream (no join needed, sequences are inline).
 */
async function serializeGenomeSequenceStream (stream, res, req) {
  const headerFormatter = createFastaHeaderFormatterFromRequest(req)

  // Contigs carry genome_id, so they enrich exactly as features do. This path
  // formatted headers but never joined, so /:collection/fields advertised 33 enriched
  // fields on genome_sequence that a FASTA download silently dropped -- both bare and
  // genome_metadata.-prefixed names.
  //
  // Unlike the feature path there is no sequence join to pipe through: contigs carry
  // their own `sequence`, so the genome join is the only stage and the transform reads
  // doc.genome_metadata straight off the enriched document.
  let pipelineStream = stream
  let joined = false
  const directClient = initializeDirectSolr()

  if (needsGenomeJoin(req) && directClient && GenomeMetadataJoinStream) {
    debug('Adding genome metadata join to genome_sequence pipeline')
    const genomeJoinStream = new GenomeMetadataJoinStream(directClient, {
      batchSize: 50,
      cacheSize: 100,
      skipHeader: true,
      genomeFields: fastaGenomeFields.genomeFieldsFor(req, req.call_collection),
      user: req.user,
      publicFree: req.publicFree
    })
    // pipe() does not forward errors; without this a mid-stream join failure becomes an
    // unhandled 'error' event rather than failing the response. Same pattern as
    // middleware/DistributedQuery.js.
    stream.on('error', (err) => {
      console.error(`genome_sequence genome-join upstream error: ${err && err.message}`)
      genomeJoinStream.destroy(err)
    })
    pipelineStream = stream.pipe(genomeJoinStream)
    joined = true
  }

  await streamWithBackpressure(pipelineStream, res, {
    // The join stream consumed the Solr metadata header already (skipHeader: true);
    // letting streamWithBackpressure skip again would drop the FIRST REAL CONTIG. The
    // feature path handles the same handoff at the SequenceJoinStream boundary.
    skipFirstDoc: !joined,
    transform: (doc) => {
      const header = headerFormatter(doc)
      const sequence = doc.sequence ? LineWrap(doc.sequence, 60) : ''
      return header + sequence + '\n'
    }
  })
}

/**
 * Serialize non-streaming results (query mode).
 */
async function serializeQueryResults (docs, res, req) {
  const collection = req.call_collection

  if (collection === 'genome_feature') {
    const headerFormatter = createFastaHeaderFormatterFromRequest(req)
    const numFound = docs.length

    // Enrich with genome metadata if needed
    if (needsGenomeJoin(req) && numFound > 0) {
      const genomeIds = [...new Set(docs.map(d => d.genome_id).filter(id => id))]
      debug(`Query mode: enriching ${numFound} docs with genome metadata for ${genomeIds.length} genomes`)

      const genomeMetadata = await getGenomeMetadataDict(genomeIds, req)

      for (const doc of docs) {
        if (doc.genome_id && genomeMetadata[doc.genome_id]) {
          doc.genome_metadata = genomeMetadata[doc.genome_id]
        }
      }
    }

    // Try direct Solr client first
    const directClient = initializeDirectSolr()

    if (directClient) {
      // Fetch sequences in batches using direct client
      for (let i = 0; i < numFound; i += SEQUENCE_BATCH) {
        const batch = docs.slice(i, Math.min(i + SEQUENCE_BATCH, numFound))
        const hashes = batch.map(d => d.na_sequence_md5).filter(h => h)

        if (hashes.length > 0) {
          try {
            // feature_sequence is publicFree so this resolves to no filter;
            // threaded for uniformity. See PLAN_ENRICHMENT_PERMISSIONS.md.
            const seqDict = await directClient.fetchSequencesByMd5(hashes, {
              permissionFq: buildPermissionFq({
                collection: 'feature_sequence', user: req.user, publicFree: req.publicFree
              }),
              user: req.user
            })
            for (const doc of batch) {
              if (doc.na_sequence_md5 && seqDict[doc.na_sequence_md5]) {
                doc.sequence = seqDict[doc.na_sequence_md5]
              }
            }
          } catch (err) {
            debug(`Direct sequence fetch failed, falling back: ${err.message}`)
            // Fall back to HTTP for this batch
            const seqDict = await getSequenceDictByHash(hashes, req)
            for (const doc of batch) {
              if (doc.na_sequence_md5 && seqDict[doc.na_sequence_md5]) {
                doc.sequence = seqDict[doc.na_sequence_md5]
              }
            }
          }
        }

        // Write batch
        for (const doc of batch) {
          res.write(formatFastaRecord(doc, headerFormatter))
        }
      }
    } else {
      // Legacy HTTP-based sequence fetching
      let sequenceDict = {}

      for (let i = 0; i < numFound; i += SEQUENCE_BATCH) {
        const batch = docs.slice(i, Math.min(i + SEQUENCE_BATCH, numFound))
        const hashes = batch
          .map(d => d.na_sequence_md5)
          .filter(h => h && !sequenceDict[h])

        if (hashes.length > 0) {
          const dict = await getSequenceDictByHash(hashes, req)
          sequenceDict = { ...sequenceDict, ...dict }
        }

        for (const doc of batch) {
          if (doc.na_sequence_md5) {
            doc.sequence = sequenceDict[doc.na_sequence_md5]
          }
          res.write(formatFastaRecord(doc, headerFormatter))
        }
      }
    }
  } else if (collection === 'genome_sequence') {
    const headerFormatter = createFastaHeaderFormatterFromRequest(req)

    // Contigs carry genome_id, so they enrich exactly as features do. This branch
    // formatted headers but never joined, so /:collection/fields advertised 33
    // enriched fields on genome_sequence that a FASTA download silently dropped --
    // both bare and genome_metadata.-prefixed.
    if (needsGenomeJoin(req) && docs.length > 0) {
      const genomeIds = [...new Set(docs.map(d => d.genome_id).filter(id => id))]
      debug(`Query mode: enriching ${docs.length} contigs for ${genomeIds.length} genomes`)
      const genomeMetadata = await getGenomeMetadataDict(genomeIds, req)
      for (const doc of docs) {
        if (doc.genome_id && genomeMetadata[doc.genome_id]) {
          doc.genome_metadata = genomeMetadata[doc.genome_id]
        }
      }
    }

    for (const doc of docs) {
      const header = headerFormatter(doc)
      const sequence = doc.sequence ? LineWrap(doc.sequence, 60) : ''
      res.write(header + sequence + '\n')
    }
  }
}

module.exports = {
  contentType: 'application/dna+fasta',

  serialize: async function (req, res, next) {
    if (req.isDownload) {
      res.attachment(downloadFilename(req, '.fasta'))
    }

    try {
      if (req.call_method === 'stream') {
        const results = await Promise.resolve(res.results)

        if (!results.stream) {
          throw new Error('Expected ReadStream in Serializer')
        }

        const collection = req.call_collection

        if (collection === 'genome_feature') {
          // Try to use direct Solr client for efficient sequence lookups
          const directClient = initializeDirectSolr()

          if (directClient && SequenceJoinStream) {
            debug('Using direct Solr sequence join')
            await serializeFeatureStreamDirect(results.stream, res, req, directClient)
          } else {
            debug('Using legacy HTTP sequence lookup')
            await serializeFeatureStreamLegacy(results.stream, res, req)
          }
        } else if (collection === 'genome_sequence') {
          await serializeGenomeSequenceStream(results.stream, res, req)
        } else {
          // Unknown collection, just end
          res.end()
        }
      } else {
        // Query mode (non-streaming)
        if (res.results?.response?.docs) {
          await serializeQueryResults(res.results.response.docs, res, req)
        }
        res.end()
      }
    } catch (error) {
      debug(`Serialization error: ${error.message}`)
      next(new Error(`Unable to serialize FASTA: ${error.message}`))
    }
  }
}
