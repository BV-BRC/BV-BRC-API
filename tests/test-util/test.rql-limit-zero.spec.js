/**
 * Regression: RQL limit(0) must send rows=0 to Solr.
 *
 * toSolr tested `if (normalized.limit)`, so limit(0) emitted no &rows= at all;
 * Limiter then saw a query without rows and applied DEFAULT_LIMIT (25). Callers
 * that ask for zero rows (facet-only queries, the website's download preflight)
 * fetched 25 documents they never read.
 */

const assert = require('chai').assert
const Rql = require('../../lib/solrjs/rql')
const Limiter = require('../../middleware/Limiter')

const OPTS = { maxRequestLimit: 25000, defaultLimit: 25, collection: 'genome_feature' }
const toSolr = (rql, opts = OPTS) => Rql(rql).toSolr(opts)
const rowsOf = (q) => { const m = q.match(/&rows=(\d+)/); return m ? Number(m[1]) : null }

function runLimiter (q) {
  const req = { call_params: [q], call_collection: 'genome_feature', headers: {}, requestId: 'test' }
  const res = { set () {}, setHeader () {} }
  return new Promise((resolve, reject) => {
    try { Limiter(req, res, () => resolve(req.call_params[0])) } catch (e) { reject(e) }
  })
}

describe('RQL limit(0)', function () {
  it('emits rows=0', function () {
    assert.equal(rowsOf(toSolr('eq(genome_id,123)&limit(0)')), 0)
  })

  it('keeps the offset with limit(0,N)', function () {
    const q = toSolr('eq(genome_id,123)&limit(0,50)')
    assert.equal(rowsOf(q), 0)
    assert.include(q, '&start=50')
  })

  it('still applies the default when there is no limit()', function () {
    assert.equal(rowsOf(toSolr('eq(genome_id,123)')), 25)
  })

  it('leaves positive limits unchanged', function () {
    assert.equal(rowsOf(toSolr('eq(genome_id,123)&limit(1)')), 1)
    assert.equal(rowsOf(toSolr('eq(genome_id,123)&limit(30000)')), 25000)
  })

  it('works alongside a facet', function () {
    const q = toSolr('eq(genome_id,123)&limit(0)&facet((field,host_common_name),(mincount,1))')
    assert.equal(rowsOf(q), 0)
    assert.include(q, 'facet=true')
  })

  it('survives Limiter as rows=0 rather than the default', async function () {
    const out = await runLimiter(toSolr('eq(genome_id,123)&limit(0)'))
    assert.equal(rowsOf(out), 0)
  })
})
