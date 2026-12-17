/**
 * lib/joinResolver.js: (1) a logged-in caller's private genomes must survive the rewrite,
 * (2) the taxon rewrite sends the LIVE id list when it is smaller than the deprecated one.
 *
 * Offline. Two genome stubs model the two lookups the middleware supplies: `queryGenome`
 * answers from the public set (an anonymous internalQuery), `queryGenomePrivate` from the
 * caller's extra genomes. Each evaluates the three filter shapes the resolver sends:
 * the join filter, the deprecated-only filter, and the taxonomy subtree.
 *
 * (1) was a live defect: an owner's taxon query fell from 10,344 to 5,334 features through
 * the resolver (local Solr, 2026-12-17), the difference being their private genome.
 * (2) is the 2026-12 influenza change: Influenza A is now 1,982,744 deprecated vs 371,637
 * live, which blew exclusionMaxIds and turned the lineage into a 400.
 */

const assert = require('chai').assert
const Config = require('../../config')
const jr = require('../../lib/joinResolver')

const TAXON = '11320'
const LIVE_FILTER = `(taxon_lineage_ids:${TAXON} AND !genome_status:Deprecated)`
const JOIN = (filter) =>
  `q=*:*&fq={!join method=crossCollection fromIndex=genome from=genome_id to=genome_id}${filter}&rows=25`

function genomeStub (docs) {
  const calls = []
  const fn = async ({ query }) => {
    calls.push(query)
    const params = new URLSearchParams(query)
    const fq = params.getAll('fq').join(' ')
    let set = docs
    if (/genome_status:Deprecated/.test(fq) && /AND genome_status:/.test(fq)) {
      set = docs.filter((d) => d.deprecated)
    } else if (/!genome_status:Deprecated/.test(fq)) {
      set = docs.filter((d) => !d.deprecated)
    }
    if (params.get('rows') === '0') return { response: { numFound: set.length, docs: [] } }
    if (params.get('cursorMark') === 'END') return { response: { numFound: set.length, docs: [] }, nextCursorMark: 'END' }
    return {
      response: { numFound: set.length, docs: set.map((d) => ({ genome_id: d.id })) },
      nextCursorMark: params.has('cursorMark') ? 'END' : undefined
    }
  }
  fn.calls = calls
  return fn
}

const taxonomyStub = async ({ query }) => {
  const params = new URLSearchParams(query)
  if (params.get('rows') === '0') return { response: { numFound: 2, docs: [] } }
  if (params.get('cursorMark') === 'END') return { response: { numFound: 0, docs: [] }, nextCursorMark: 'END' }
  return { response: { numFound: 2, docs: [{ taxon_id: TAXON }, { taxon_id: '197911' }] }, nextCursorMark: 'END' }
}

const gen = (prefix, n, deprecated) =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}.1`, deprecated }))

function termsList (query, field) {
  const m = new RegExp(`fq=(-?)\\{!terms f=${field} [^}]*\\}([^&]*)`).exec(query)
  return m ? { negated: m[1] === '-', ids: m[2].split(',') } : null
}

describe('join resolver: private genomes and the live-list form', function () {
  let saved

  beforeEach(function () {
    jr.clearCaches()
    saved = Config.get('joinResolution')
  })

  afterEach(function () {
    Config.set('joinResolution', saved)
    jr.clearCaches()
  })

  function setThresholds (extra) {
    Config.set('joinResolution', Object.assign({}, saved, extra))
  }

  describe('a logged-in caller keeps their private genomes', function () {
    it('plain genome_id rewrite: public ids PLUS the caller\'s private ids', async function () {
      const pub = genomeStub(gen('p', 3, false))
      const priv = genomeStub([{ id: 'mine.1', deprecated: false }])
      const r = await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), {
        queryGenome: pub, queryGenomePrivate: priv, scopeKey: 'user:owner'
      })
      const t = termsList(r.query, 'genome_id')
      assert.sameMembers(t.ids, ['p0.1', 'p1.1', 'p2.1', 'mine.1'])
      assert.equal(r.rewrites[0].genomeCount, 4, 'the count includes the private genome')
    })

    it('anonymous: public ids only, and no private lookup is made', async function () {
      const pub = genomeStub(gen('p', 3, false))
      const r = await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), { queryGenome: pub })
      assert.sameMembers(termsList(r.query, 'genome_id').ids, ['p0.1', 'p1.1', 'p2.1'])
    })

    it('one caller\'s private ids are never served to another from the cache', async function () {
      const pub = genomeStub(gen('p', 2, false))
      await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), {
        queryGenome: pub, queryGenomePrivate: genomeStub([{ id: 'alice.1' }]), scopeKey: 'user:alice'
      })
      const bob = await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), {
        queryGenome: pub, queryGenomePrivate: genomeStub([]), scopeKey: 'user:bob'
      })
      const anon = await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), { queryGenome: pub })
      assert.notInclude(bob.query, 'alice.1')
      assert.notInclude(anon.query, 'alice.1')
    })

    it('the public list is fetched once and shared across callers', async function () {
      const pub = genomeStub(gen('p', 2, false))
      for (const u of ['alice', 'bob']) {
        await jr.resolveJoins(JOIN('taxon_lineage_ids:3118655'), {
          queryGenome: pub, queryGenomePrivate: genomeStub([]), scopeKey: `user:${u}`
        })
      }
      // one count + one id fetch, both cached for the second caller
      assert.lengthOf(pub.calls, 2)
    })

    it('exclusion form: the caller\'s private DEPRECATED genome is excluded too', async function () {
      setThresholds({ taxonomicRewrite: true })
      const pub = genomeStub(gen('live', 200000, false).concat(gen('dep', 3, true)))
      const priv = genomeStub([{ id: 'mydep.1', deprecated: true }])
      const r = await jr.resolveJoins(JOIN(LIVE_FILTER), {
        queryGenome: pub, queryGenomePrivate: priv, scopeKey: 'user:owner', queryTaxonomy: taxonomyStub
      })
      const excl = termsList(r.query, 'genome_id')
      assert.isTrue(excl.negated)
      assert.sameMembers(excl.ids, ['dep0.1', 'dep1.1', 'dep2.1', 'mydep.1'])
    })
  })

  describe('the live-list form (deprecated outnumber live)', function () {
    it('Influenza A shape: sends the live genome_id list, not a subtree minus deprecated', async function () {
      setThresholds({ taxonomicRewrite: true, inclusionMaxIds: 400000 })
      // scaled down: 5 live vs 20 deprecated, with the live count over rejectMaxGenomes
      // would need 150k docs; the decision only depends on live < deprecated.
      const pub = genomeStub(gen('live', 5, false).concat(gen('dep', 20, true)))
      const r = await jr.resolveJoins(JOIN(LIVE_FILTER), {
        queryGenome: pub, queryTaxonomy: taxonomyStub, collection: 'genome_sequence'
      })
      assert.equal(r.rewrites[0].strategy, 'live-genome-ids')
      const t = termsList(r.query, 'genome_id')
      assert.isFalse(t.negated)
      assert.sameMembers(t.ids, gen('live', 5, false).map((d) => d.id))
      assert.notInclude(r.query, 'f=taxon_id', 'no subtree needed')
      assert.notInclude(r.query, 'crossCollection')
    })

    it('rescues a taxon whose deprecated list blew exclusionMaxIds and whose live set is over rejectMaxGenomes', async function () {
      // The regression itself, at real proportions of the caps: 371,637 live > 150,000
      // reject, 1,982,744 deprecated > 400,000 exclusion. Scaled: caps shrunk instead.
      setThresholds({ taxonomicRewrite: true, rejectMaxGenomes: 4, exclusionMaxIds: 10, inclusionMaxIds: 10 })
      const pub = genomeStub(gen('live', 6, false).concat(gen('dep', 30, true)))
      const r = await jr.resolveJoins(JOIN(LIVE_FILTER), { queryGenome: pub, queryTaxonomy: taxonomyStub })
      assert.equal(r.rewrites[0].strategy, 'live-genome-ids')
      assert.lengthOf(termsList(r.query, 'genome_id').ids, 6)
    })

    it('includes the caller\'s private live genomes', async function () {
      setThresholds({ taxonomicRewrite: true })
      const pub = genomeStub(gen('live', 3, false).concat(gen('dep', 20, true)))
      const priv = genomeStub([{ id: 'mine.1', deprecated: false }, { id: 'minedep.1', deprecated: true }])
      const r = await jr.resolveJoins(JOIN(LIVE_FILTER), {
        queryGenome: pub, queryGenomePrivate: priv, scopeKey: 'user:owner', queryTaxonomy: taxonomyStub
      })
      const ids = termsList(r.query, 'genome_id').ids
      assert.include(ids, 'mine.1')
      assert.notInclude(ids, 'minedep.1')
    })

    it('is refused, not rewritten, when BOTH lists are over their caps (Negarnaviricota)', async function () {
      setThresholds({ taxonomicRewrite: true, rejectMaxGenomes: 4, exclusionMaxIds: 10, inclusionMaxIds: 5 })
      const pub = genomeStub(gen('live', 7, false).concat(gen('dep', 30, true)))
      try {
        await jr.resolveJoins(JOIN(LIVE_FILTER), { queryGenome: pub, queryTaxonomy: taxonomyStub })
        assert.fail('expected JoinTooBroadError')
      } catch (e) {
        assert.instanceOf(e, jr.JoinTooBroadError)
        assert.equal(e.genomeCount, 7)
      }
    })

    it('keeps the exclusion form when deprecated are the minority (Bacteria shape)', async function () {
      setThresholds({ taxonomicRewrite: true })
      const pub = genomeStub(gen('live', 20, false).concat(gen('dep', 2, true)))
      const r = await jr.resolveJoins(JOIN(LIVE_FILTER), { queryGenome: pub, queryTaxonomy: taxonomyStub })
      assert.equal(r.rewrites[0].strategy, 'taxon-subtree')
      assert.include(r.query, 'f=taxon_id')
      assert.isTrue(termsList(r.query, 'genome_id').negated)
    })

    it('is inert unless taxonomicRewrite is on', async function () {
      setThresholds({ taxonomicRewrite: false, rejectMaxGenomes: 4 })
      const pub = genomeStub(gen('live', 6, false).concat(gen('dep', 30, true)))
      try {
        await jr.resolveJoins(JOIN(LIVE_FILTER), { queryGenome: pub, queryTaxonomy: taxonomyStub })
        assert.fail('expected JoinTooBroadError')
      } catch (e) {
        assert.instanceOf(e, jr.JoinTooBroadError)
      }
    })
  })
})
