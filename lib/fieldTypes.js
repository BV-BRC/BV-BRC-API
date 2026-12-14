/**
 * fieldTypes — per-collection Solr field types, available synchronously to the RQL
 * converter.
 *
 * lib/solrjs/rql.js's toSolr() is synchronous, but exact() must know a field's type:
 * a string_ci field (SortableTextField) is matched through its lowercased whole-value
 * term plus, for case-sensitive matching, its docValues; a plain string field is matched
 * by a term query. So every path that converts RQL first calls
 * `await ensureForQuery(rql, collection)`, which loads the schema of each collection the
 * query can reference (the target, and `genome` when a genome() clause is present). The
 * converter then reads the cache synchronously through `lookup()`.
 *
 * Only queries that contain exact() pay for this; everything else returns immediately.
 * Schemas are cached per collection and refreshed after REFRESH_MS; a failed refresh
 * keeps the previous copy.
 */
const Solrjs = require('./solrjs')
const Config = require('../config')
const Web = require('../web')
const debug = require('debug')('p3api-server:fieldTypes')

const REFRESH_MS = 6 * 60 * 60 * 1000
const DEFAULT_MAX_CHARS_FOR_DOCVALUES = 1024 // SortableTextField default

const cache = new Map() //   collection -> { fields: Map(name -> info), loadedAt }
const inflight = new Map() // collection -> Promise

let agent = null
function getAgent () {
  if (!agent) agent = Web.getSolrAgent()
  return agent
}

/**
 * Reduce a schema response to what exact() needs, per field.
 *
 * @param {Object} schema - `{ schema: { fields, fieldTypes } }` or `{ fields, fieldTypes }`
 * @returns {Map<string, {type: string, kind: 'string'|'string_ci'|'other',
 *   multiValued: boolean, docValues: boolean, maxCharsForDocValues: number}>}
 */
function describe (schema) {
  const root = (schema && schema.schema) || schema || {}
  const types = new Map((root.fieldTypes || []).map((t) => [t.name, t]))
  const out = new Map()
  for (const f of root.fields || []) {
    const t = types.get(f.type) || {}
    const pick = (k, dflt) => (f[k] !== undefined ? f[k] : t[k] !== undefined ? t[k] : dflt)
    out.set(f.name, {
      type: f.type,
      kind: kindOf(t),
      multiValued: pick('multiValued', false) === true,
      docValues: pick('docValues', false) === true,
      maxCharsForDocValues: Number(pick('maxCharsForDocValues', DEFAULT_MAX_CHARS_FOR_DOCVALUES)),
      // Whether `fl=*` returns the field: stored, or docValues served as stored (the
      // default for schema version >= 1.6).
      returned: pick('stored', true) === true ||
        (pick('docValues', false) === true && pick('useDocValuesAsStored', true) !== false)
    })
  }
  return out
}

// 'string_ci' = a SortableTextField indexed as one KeywordTokenizer token, lowercased,
// with WordDelimiter preserveOriginal (so the whole lowercased value is itself a term).
// Recognised by structure rather than by name alone, so a renamed copy still qualifies
// and a differently-built type of the same name does not.
function kindOf (t) {
  if (!t || !t.class) return 'other'
  if (/(^|\.)StrField$/.test(t.class)) return 'string'
  if (!/(^|\.)SortableTextField$/.test(t.class)) return 'other'
  const a = t.indexAnalyzer || t.analyzer || {}
  const keyword = a.tokenizer && /KeywordTokenizerFactory$/.test(a.tokenizer.class || '')
  const filters = a.filters || []
  const lower = filters.some((x) => /LowerCaseFilterFactory$/.test(x.class || ''))
  const wdgf = filters.find((x) => /WordDelimiter(Graph)?FilterFactory$/.test(x.class || ''))
  const preserves = !wdgf || String(wdgf.preserveOriginal) === '1' || wdgf.preserveOriginal === true
  return keyword && lower && preserves ? 'string_ci' : 'other'
}

async function fetchSchema (collection) {
  const client = new Solrjs(Config.get('solr').url + '/' + collection)
  client.setAgent(getAgent())
  client.timeout = 30000
  return client.getSchema()
}

/**
 * Load (or refresh) one collection's field types. Concurrent callers share one fetch.
 */
function load (collection) {
  const entry = cache.get(collection)
  if (entry && Date.now() - entry.loadedAt < REFRESH_MS) return Promise.resolve(entry)
  if (inflight.has(collection)) return inflight.get(collection)
  const p = fetchSchema(collection)
    .then((schema) => {
      const root = schema && (schema.schema || schema)
      if (!root || !Array.isArray(root.fields)) throw new Error('response has no schema fields')
      const fresh = { fields: describe(typeof schema === 'string' ? JSON.parse(schema) : schema), loadedAt: Date.now() }
      cache.set(collection, fresh)
      debug(`loaded ${fresh.fields.size} field types for ${collection}`)
      return fresh
    })
    .catch((err) => {
      debug(`schema load for ${collection} failed: ${err.message}`)
      if (entry) return entry // keep serving the previous copy
      throw new Error(`exact(): could not load field types for ${collection}`)
    })
    .finally(() => inflight.delete(collection))
  inflight.set(collection, p)
  return p
}

const EXACT_RE = /(^|[^A-Za-z0-9_])exact\(/
const GENOME_RE = /(^|[^A-Za-z0-9_])genome\(/

/**
 * Make the field types every exact() in `rql` may need available to lookup().
 * A no-op unless the query contains exact().
 */
async function ensureForQuery (rql, collection) {
  if (typeof rql !== 'string' || !EXACT_RE.test(rql)) return
  const collections = new Set([collection])
  if (GENOME_RE.test(rql)) collections.add('genome')
  await Promise.all([...collections].filter(Boolean).map(load))
}

/**
 * @returns {Object|undefined|null} field info; undefined if the collection is loaded but
 *   has no such field; null if the collection's types have not been loaded.
 */
function lookup (collection, field) {
  const entry = cache.get(collection)
  if (!entry) return null
  return entry.fields.get(field)
}

/**
 * @returns {string[]|null} names of the fields `fl=*` returns for `collection`, in schema
 *   order; null if the collection's schema has not been loaded.
 */
function returnedFields (collection) {
  const entry = cache.get(collection)
  if (!entry) return null
  const out = []
  for (const [name, info] of entry.fields) if (info.returned) out.push(name)
  return out
}

// Tests: install a schema without Solr.
function _setForTest (collection, schema) {
  cache.set(collection, { fields: describe(schema), loadedAt: Date.now() })
}
function _clearForTest () { cache.clear() }

module.exports = { ensureForQuery, lookup, load, returnedFields, describe, kindOf, _setForTest, _clearForTest }
