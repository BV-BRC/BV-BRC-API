/**
 * Column list for the tabular serializers (TSV, CSV, Excel) when the request has no
 * select().
 *
 * They used to take the columns from the FIRST document's keys. Solr omits a field a
 * document has no value for, so a field missing from the first row was dropped from every
 * row: HTTP 200, a plausible file, whole columns of real data gone. A 40-genome subsystem
 * download lost `gene` (7,549 values) and `refseq_locus_tag` (30,699) this way, on
 * production, on every run. With an unordered distributed merge the first row varies, so
 * the column set varied from run to run as well.
 *
 * The columns are now the fields the collection's schema returns for `fl=*`, unioned with
 * the first document's keys (dynamic fields, anything the schema list misses). They are
 * sorted alphabetically with `_`-prefixed fields (`_version_`) last, which is the order
 * Solr returns fields in, so a header whose first row had every field is unchanged.
 *
 * If the schema cannot be loaded, this falls back to the first document's keys, i.e. the
 * old behaviour, and logs it. An explicit select() is always used as given.
 */
const FieldTypes = require('./fieldTypes')

/** Load the schema the column list needs. Never rejects. */
async function prepareColumns (req) {
  if (req.fieldSelection || !req.call_collection) return
  try {
    await FieldTypes.load(req.call_collection)
  } catch (err) {
    console.error(`[tabularColumns] schema for ${req.call_collection} unavailable; columns from the first row only: ${err.message}`)
  }
}

/**
 * @param {Object} req
 * @param {Object|undefined} firstDoc first result document, if any
 * @returns {string[]} column names
 */
function columnsFor (req, firstDoc) {
  if (req.fieldSelection) return req.fieldSelection
  const keys = firstDoc ? Object.keys(firstDoc) : []
  const schema = (req.call_collection && FieldTypes.returnedFields(req.call_collection)) || []
  const names = new Set([...schema, ...keys])
  const plain = [...names].filter((n) => !n.startsWith('_')).sort()
  // Internal fields keep the first document's order, then any the schema adds.
  const internal = [...new Set([...keys, ...schema])].filter((n) => n.startsWith('_'))
  return plain.concat(internal)
}

module.exports = { prepareColumns, columnsFor }
