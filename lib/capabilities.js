/**
 * GET /capabilities — what this API deployment supports, for client feature detection.
 *
 * Clients cannot detect a request feature by trying it: middleware/http-params.js silently
 * drops `http_*` parameters it does not know, so an older API appears to accept a new
 * parameter and then ignores it. A cross-collection download sent to production before
 * the alpha->master merge answers HTTP 200 with zero bytes (measured 2026-12-08). Clients
 * fetch this once, check for the feature they need, and fall back when it is absent,
 * including when this endpoint itself 404s (an API that predates it).
 *
 * Contract:
 *   - `features` is a list of stable string names. A name is only ever ADDED when a feature
 *     ships, and it means the feature is usable on this deployment, not merely present
 *     in the code. Config-gated features are listed only when switched on.
 *   - Never remove or rename a name while clients may depend on it.
 *   - `version` is informational (git describe of the deployed checkout). Do not branch on
 *     it; branch on `features`.
 */

const Config = require('../config')
const { VERSION } = require('./userAgent')

// Unconditional request features, each with what a client may rely on.
const STATIC_FEATURES = [
  'http_filename', //                     ?http_filename= names a download (lib/downloadFilename.js)
  'http_fasta_header', //                 FASTA header format strings
  'http_fasta_description_delimiter',
  'http_fasta_strict', //                 400 on unknown template fields
  'fields_capabilities', //               /<collection>/fields reports returnable/filterable/sortable/facetable
  'rql_nested_negation', //              not()/ne() work nested inside or()
  'rql_strict_values', //                values with ( ) ' ! & < > " % reach Solr intact (Docs/RQL_VALUES.md)
  'rql_exact' //                         exact(field,value[,cs|ci]) whole-value equality (Docs/RQL_EXACT.md)
]

function crossCollectionEnabled () {
  const configured = Config.get('crossCollectionDownload') || {}
  return configured.enabled !== false
}

/**
 * @returns {{ service: string, version: string, features: string[] }}
 */
function capabilities () {
  const features = STATIC_FEATURES.slice()
  if (require('./solrjs/rql').strictRangeOperators()) {
    features.push('rql_strict_range') //          gt/ge/lt/le have their mathematical meaning
  }
  if (crossCollectionEnabled()) {
    features.push('cross_collection_download') // http_source_collection / http_source_link_field
    features.push('http_target_filter') //        filter on the target of a cross-collection download
  }
  return { service: 'bvbrc-api', version: VERSION, features: features.sort() }
}

function capabilitiesHandler (req, res) {
  res.set('Cache-Control', 'public, max-age=300')
  res.json(capabilities())
}

module.exports = { capabilities, capabilitiesHandler, STATIC_FEATURES }
