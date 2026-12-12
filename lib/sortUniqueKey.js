/**
 * Make a Solr query's sort usable for cursorMark paging.
 *
 * Solr refuses a cursor unless the sort includes the collection's uniqueKey as a tie
 * breaker ("Cursor functionality requires a sort containing a uniqueKey field tie
 * breaker"). Used by RQLQueryParser for cursor() queries and by APIMethodHandler for
 * streaming downloads, which page with cursors internally: a download sent without a
 * suitable sort() used to come back as HTTP 200 with an empty body, because the stream's
 * error path ends the stream instead of failing the request.
 */
const Config = require('../config')

/**
 * @param {string} solrQuery - form-encoded Solr parameters (`&q=...&sort=...`)
 * @param {string} collection
 * @returns {string|null} the query with the uniqueKey appended to (or set as) the sort,
 *   unchanged if already present; null if the collection's uniqueKey is unknown
 */
function ensureSortHasUniqueKey (solrQuery, collection) {
  const uniqueKey = (Config.get('collectionUniqueKeys') || {})[collection]
  if (!uniqueKey) {
    return null // collection not in map, cannot support cursors
  }

  const sortPattern = /((?:^|&)sort=)([^&]*)/
  const sortMatch = solrQuery.match(sortPattern)

  if (!sortMatch) {
    // No sort specified, add sort by unique key
    return solrQuery + '&sort=' + uniqueKey + '+asc'
  }

  const sortClause = sortMatch[2]
  // Sort fields look like: field+asc,field2+desc or field asc,field2 desc (maybe %20/%2C)
  let decoded = sortClause.replace(/\+/g, ' ')
  try { decoded = decodeURIComponent(decoded) } catch (e) { /* leave as is */ }
  const sortFields = decoded.split(',').map(function (s) {
    return s.trim().split(/\s+/)[0]
  })

  if (sortFields.indexOf(uniqueKey) === -1) {
    // Append unique key to existing sort
    return solrQuery.replace(sortPattern, '$1' + sortClause + ',' + uniqueKey + '+asc')
  }

  return solrQuery
}

module.exports = { ensureSortHasUniqueKey }
