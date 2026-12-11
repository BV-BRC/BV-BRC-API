/**
 * http_target_filter: a filter on the TARGET records of a cross-collection download,
 * e.g. only some segments' contigs of each genome. Offline (pre-flight and Solr stubbed).
 */

const assert = require('chai').assert
const CrossCollectionSource = require('../../middleware/CrossCollectionSource')
const CrossCollectionSourceStream = require('../../lib/CrossCollectionSourceStream')
const DirectSolrClient = require('../../lib/distributed/DirectSolrClient')
const httpParams = require('../../middleware/http-params')
const { capabilities } = require('../../lib/capabilities')

const publicFree = ['taxonomy', 'feature_sequence', 'protein_feature']
const sourceParams = (extra = {}) => ({ http_source_collection: 'genome', http_source_link_field: 'genome_id', ...extra })

function mockRes () {
  return {
    statusCode: null,
    body: null,
    status (code) { this.statusCode = code; return this },
    json (payload) { this.body = payload; return this }
  }
}

async function run (req) {
  const res = mockRes()
  let nexted = false
  await CrossCollectionSource(req, res, () => { nexted = true })
  return { res, nexted }
}

describe('http_target_filter', function () {
  let preflightCalls
  let preflightImpl
  const realPreflight = CrossCollectionSource.hooks.preflight

  beforeEach(function () {
    preflightCalls = []
    preflightImpl = async () => ({ response: { numFound: 0 } })
    CrossCollectionSource.hooks.preflight = async (args) => { preflightCalls.push(args); return preflightImpl(args) }
  })
  afterEach(function () { CrossCollectionSource.hooks.preflight = realPreflight })

  const req = (filter, extra = {}) => ({
    call_collection: 'genome_sequence',
    sourceParams: sourceParams(filter === undefined ? {} : { http_target_filter: filter }),
    _originalRql: 'eq(taxon_lineage_ids,11320)',
    publicFree,
    user: 'alice',
    ...extra
  })

  describe('CrossCollectionSource', function () {
    it('absent: behaviour unchanged, no pre-flight, empty targetFq', async function () {
      const r = req(undefined)
      const { nexted } = await run(r)
      assert.isTrue(nexted)
      assert.deepEqual(r._crossSource.targetFq, [])
      assert.lengthOf(preflightCalls, 0)
    })

    it('parses against the TARGET and records the fq', async function () {
      const r = req('in(segment,(PB2,HA))')
      const { nexted } = await run(r)
      assert.isTrue(nexted)
      assert.deepEqual(r._crossSource.targetFq, ['(segment:(PB2 OR HA))'])
      // the source side is untouched by the target filter
      assert.notInclude(JSON.stringify([r._crossSource.sourceQ, r._crossSource.sourceFq]), 'segment')
    })

    it('pre-flights the target with the filter, as the caller', async function () {
      await run(req('in(segment,(HA))'))
      assert.lengthOf(preflightCalls, 1)
      assert.equal(preflightCalls[0].collection, 'genome_sequence')
      assert.deepEqual(preflightCalls[0].fq, ['(segment:(HA))'])
      assert.equal(preflightCalls[0].req.user, 'alice')
    })

    it('handles a negation nested in or() (the segment "or unlabelled" form)', async function () {
      const r = req('or(in(segment,(HA)),not(exists(segment)))')
      await run(r)
      assert.deepEqual(r._crossSource.targetFq, ['((segment:(HA)) OR (*:* NOT segment:*))'])
    })

    it('keeps quoted values with spaces and punctuation intact (real segment names)', async function () {
      // 'M; medium', 'S RNA', 'NS1, NS2 Polyprotein Partial CDS' all exist on alpha.
      const r = req('in(segment,(%22M%3B%20medium%22,%22NS1%2C%20NS2%22,HA))')
      await run(r)
      assert.deepEqual(r._crossSource.targetFq, ['(segment:("M; medium" OR "NS1, NS2" OR HA))'])
    })

    it('400 when sent without the source params', async function () {
      const r = { call_collection: 'genome_sequence', sourceParams: { http_target_filter: 'in(segment,(HA))' } }
      const { res, nexted } = await run(r)
      assert.isFalse(nexted)
      assert.equal(res.statusCode, 400)
      assert.match(res.body.message, /requires http_source_collection/)
    })

    for (const [filter, op] of [
      ['in(segment,(HA))&select(segment)', 'select'],
      ['and(in(segment,(HA)),sort(+segment))', 'sort'],
      ['in(segment,(HA))&limit(10)', 'limit'],
      ['facet((field,segment))', 'facet'],
      ['genome(eq(genome_status,Complete))', 'genome'],
      ['or(eq(segment,HA),join(genome,eq(a,1),genome_id))', 'join']
    ]) {
      it(`400 for ${op}() — it is a filter only — and no pre-flight`, async function () {
        const { res, nexted } = await run(req(filter))
        assert.isFalse(nexted)
        assert.equal(res.statusCode, 400)
        assert.include(res.body.message, `${op}()`)
        assert.lengthOf(preflightCalls, 0)
      })
    }

    it('400 for unparseable RQL, before any pre-flight', async function () {
      const { res } = await run(req('in(segment,(HA)'))
      assert.equal(res.statusCode, 400)
      assert.lengthOf(preflightCalls, 0)
    })

    it('400 when the pre-flight reports a client error (unknown field), never streams', async function () {
      preflightImpl = async () => {
        const e = new Error('undefined field nosuchfield')
        e.statusCode = 400
        throw e
      }
      const r = req('eq(nosuchfield,1)')
      const { res, nexted } = await run(r)
      assert.isFalse(nexted, 'must stop before the download pipeline')
      assert.equal(res.statusCode, 400)
      assert.include(res.body.message, 'http_target_filter was rejected')
      assert.isUndefined(r._crossSource)
    })

    it('400 when the REAL pre-flight sanitizer finds a smuggled parameter (no Solr contacted)', async function () {
      // %26 decodes to & inside the generated fq. internalQuery runs SolrQuerySanitizer
      // before any Solr request, so this exercises the real path offline.
      CrossCollectionSource.hooks.preflight = realPreflight
      const r = req('eq(segment,HA%26shards%3Devil)')
      const { res, nexted } = await run(r)
      assert.isFalse(nexted)
      assert.equal(res.statusCode, 400)
      assert.include(res.body.message, 'prohibited')
    })

    it('502 (not 400) when the pre-flight fails server-side', async function () {
      preflightImpl = async () => { const e = new Error('Solr down'); e.statusCode = 503; throw e }
      const { res, nexted } = await run(req('in(segment,(HA))'))
      assert.isFalse(nexted)
      assert.equal(res.statusCode, 502)
    })
  })

  describe('default pre-flight goes through internalQuery (sanitizer + permission scoping)', function () {
    it('sends the filter as fq, rows=0, as the caller', async function () {
      const internal = require('../../lib/internalQuery')
      const real = internal.internalQuery
      let seen
      internal.internalQuery = async (opts) => { seen = opts; return { response: { numFound: 3 } } }
      try {
        await realPreflight({ collection: 'genome_sequence', fq: ['(segment:(HA))'], req: { user: 'alice', publicFree } })
      } finally { internal.internalQuery = real }
      assert.equal(seen.collection, 'genome_sequence')
      assert.equal(seen.queryType, 'solr')
      assert.equal(seen.user, 'alice')
      assert.include(seen.query, 'rows=0')
      assert.include(seen.query, '&fq=' + encodeURIComponent('(segment:(HA))'))
    })
  })

  describe('http-params', function () {
    it('captures http_target_filter with the source params, decoded once, never in the query', function () {
      const filter = 'in(segment,(%22M%3B%20medium%22,HA))'
      const r = { url: '/genome_sequence/?http_download=true&http_source_collection=genome&http_source_link_field=genome_id&http_target_filter=' + encodeURIComponent(filter), headers: {} }
      httpParams(r, {}, () => {})
      assert.equal(r.sourceParams.http_target_filter, filter)
      assert.notInclude(r.url, 'http_target_filter')
      assert.notProperty(r.headers, 'target')
    })
  })

  describe('CrossCollectionSourceStream passes it to every target fetch', function () {
    it('applies targetFq on fetchByIds alongside the permission filter', async function () {
      const fetchCalls = []
      const solr = {
        async queryWithCursor (collection, params) {
          return { response: { docs: [{ genome_id: 'gA' }, { genome_id: 'gB' }], numFound: 2 }, nextCursorMark: params.cursorMark }
        },
        async fetchByIds (collection, field, values, options) {
          fetchCalls.push(options)
          return [{ genome_id: 'gA', sequence_id: 'gA.1', segment: 'HA' }]
        }
      }
      const out = []
      const stream = new CrossCollectionSourceStream({
        solrClient: solr,
        sourceCollection: 'genome',
        targetCollection: 'genome_sequence',
        linkField: 'genome_id',
        targetFq: ['(segment:(HA))'],
        emitHeader: false,
        ctx: { user: 'alice', publicFree }
      })
      await new Promise((resolve, reject) => {
        stream.on('data', (d) => out.push(d)).on('end', resolve).on('error', reject)
      })
      assert.lengthOf(out, 1)
      assert.deepEqual(fetchCalls[0].extraFq, ['(segment:(HA))'])
      assert.include(fetchCalls[0].permissionFq, 'owner:alice')
    })
  })

  describe('DirectSolrClient.fetchByIds', function () {
    it('adds each extraFq as its own fq param, after the terms and permission filters', async function () {
      const client = new DirectSolrClient({}, {})
      let body
      client._selectReplica = async () => 'http://replica/solr/genome_sequence_shard1_replica_n1'
      client._request = async (url, opts) => { body = new URLSearchParams(opts.body); return { response: { docs: [] } } }
      await client.fetchByIds('genome_sequence', 'genome_id', ['gA'], {
        permissionFq: 'public:true', extraFq: ['(segment:(HA))', 'sequence_type:chromosome']
      })
      assert.deepEqual(body.getAll('fq'), ['{!terms f=genome_id}gA', 'public:true', '(segment:(HA))', 'sequence_type:chromosome'])
    })
  })

  describe('/capabilities advertises it', function () {
    it('lists http_target_filter and cross_collection_download when cross-collection is enabled', function () {
      const c = capabilities()
      assert.include(c.features, 'http_target_filter')
      assert.include(c.features, 'cross_collection_download')
      assert.include(c.features, 'rql_nested_negation')
      assert.include(c.features, 'http_filename')
      assert.equal(c.service, 'bvbrc-api')
      assert.isString(c.version)
    })
  })
})
