/**
 * RQL values reach Solr intact: the contract in Docs/RQL_VALUES.md.
 *
 * Each case builds RQL the way the doc tells clients to (rqlValue / rqlPattern), runs it
 * through the API's real path — ExpandingQuery.ResolveQuery, then the converter — and
 * form-decodes the result the way Solr does (the query is POSTed as
 * application/x-www-form-urlencoded, lib/solrjs/index.js query()). The assertion is on
 * the Lucene query Solr will actually parse, not on the intermediate string.
 *
 * Offline. The live counterpart is scripts/verify-rql-values.js.
 */
const assert = require('chai').assert
const Rql = require('../../lib/solrjs/rql')
const Expander = require('../../ExpandingQuery')

// --- the reference helpers from Docs/RQL_VALUES.md §2, verbatim -----------------------
function rqlEncode (s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function rqlValue (s) { return '%22' + rqlEncode(s) + '%22' }
function rqlPattern (s) {
  return String(s).split(/([*?])/).map((p) => p === '*' ? '%2A' : p === '?' ? '%3F' : rqlEncode(p)).join('')
}

// --- what Solr receives ---------------------------------------------------------------
function formDecode (s) {
  return decodeURIComponent(s.replace(/\+/g, ' '))
}
// Run RQL through the API path and return the decoded Solr `q`.
async function solrQ (rql, collection = 'genome_feature') {
  const resolved = await Expander.ResolveQuery(rql, { req: { headers: {}, queryCache: {} }, res: {} })
  const solr = Rql(resolved === '()' ? '' : resolved).toSolr({ defaultLimit: 25, collection })
  const m = solr.match(/(?:^|&)q=([^&]*)/)
  return m ? formDecode(m[1]) : null
}
// Lucene phrase for a literal value: quotes, with \ and " escaped.
const phrase = (v) => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

// Real genome_feature.product values (alpha, 2026-12-09) for each character class.
const VALUES = {
  'space + comma': 'Transcriptional regulator, AcrR family',
  semicolon: 'Small Subunit Ribosomal RNA; ssuRNA; SSU rRNA',
  slash: 'Oxidoreductase, short-chain dehydrogenase/reductase family',
  colon: 'FIG006045: Sigma factor, ECF subfamily',
  plus: 'Arsenite/antimonite:H+ antiporter ArsB',
  parentheses: 'Ethanolamine ammonia-lyase heavy chain (EC 4.3.1.7)',
  apostrophe: "GTP 3',8-cyclase (EC 4.1.99.22)",
  'square brackets': '3-oxoacyl-[acyl-carrier-protein] synthase, KASII (EC 2.3.1.179)',
  ampersand: 'Penicillin-insensitive transglycosylase (EC 2.4.2.-) & transpeptidase PBP-1C',
  asterisk: 'Proposed precorrin-5* (C1)-methyltransferase',
  'exclamation (constructed)': 'hypothetical! protein',
  'percent (constructed)': '100% identical protein',
  'double quote (constructed)': 'so-called "orphan" kinase',
  'backslash (constructed)': 'path\\like value',
  'non-ASCII (constructed)': 'Grippe Zürich 株',
  'greater-than (real)': 'Inhibitor of vertebrate c-type lysozyme, periplasmic => Ivy',
  'less-than (constructed)': 'activity <5% of wild type',
  'both angles (constructed)': 'A <-> B shuttle'
}

describe('RQL values reach Solr intact (Docs/RQL_VALUES.md)', function () {
  describe('eq(product, rqlValue(v)) -> product:"v"', function () {
    for (const [name, v] of Object.entries(VALUES)) {
      it(name, async function () {
        assert.equal(await solrQ(`eq(product,${rqlValue(v)})`), `product:${phrase(v)}`)
      })
    }
  })

  describe('in(product, (rqlValue(v), "plain")) -> product:("v" OR "plain")', function () {
    for (const [name, v] of Object.entries(VALUES)) {
      it(name, async function () {
        assert.equal(await solrQ(`in(product,(${rqlValue(v)},${rqlValue('plain')}))`),
          `(product:(${phrase(v)} OR "plain"))`)
      })
    }
  })

  describe('ne(product, rqlValue(v)) -> (*:* -product:"v")', function () {
    for (const name of ['parentheses', 'ampersand', 'double quote (constructed)']) {
      it(name, async function () {
        const v = VALUES[name]
        assert.equal(await solrQ(`ne(product,${rqlValue(v)})`), `(*:* -product:${phrase(v)})`)
      })
    }
  })

  describe('values inside and()/or() and genome() stay intact', function () {
    it('and(eq(genome_id,…), eq(product, parentheses))', async function () {
      const v = VALUES.parentheses
      assert.equal(await solrQ(`and(eq(genome_id,83332.12),eq(product,${rqlValue(v)}))`),
        `(genome_id:83332.12 AND product:${phrase(v)})`)
    })
    it('or() of two values with punctuation', async function () {
      const a = VALUES.ampersand
      const b = VALUES.apostrophe
      assert.equal(await solrQ(`or(eq(product,${rqlValue(a)}),eq(product,${rqlValue(b)}))`),
        `(product:${phrase(a)} OR product:${phrase(b)})`)
    })
  })

  describe('genome() join filters reach the join resolver decoded, then encoded once', function () {
    // lib/joinResolver.js findJoins() extracts the filter from the emitted query and
    // countGenomes/fetchGenomeIds/BatchedJoinStream encode it again for their own genome
    // query. If findJoins handed over the transport-encoded text, every escaped character
    // was double-encoded and the count came back 0 — leaving the join to Solr unchecked,
    // past the too-broad refusal (measured on alpha: a 806-genome join was not rewritten).
    const { findJoins } = require('../../lib/joinResolver')
    const joinFilter = (rql) => {
      const solr = Rql(rql).toSolr({ defaultLimit: 25, collection: 'genome_sequence' })
      return findJoins(solr)[0].filter
    }

    it('a quoted multi-word value', function () {
      assert.equal(joinFilter(`genome(eq(host_name,${rqlValue('Homo sapiens')}),eq(genus,Mycobacterium))`),
        '(host_name:"Homo sapiens" AND genus:Mycobacterium)')
    })
    it('a value with parentheses and an ampersand', function () {
      const v = VALUES.ampersand
      assert.equal(joinFilter(`genome(eq(genome_name,${rqlValue(v)}))`), `genome_name:${phrase(v)}`)
    })
    it('the resolver count query carries the filter encoded exactly once', async function () {
      const { countGenomes } = require('../../lib/joinResolver')
      let sent
      await countGenomes(async ({ query }) => { sent = query; return { response: { numFound: 7 } } },
        joinFilter(`genome(eq(host_name,${rqlValue('Homo sapiens')}))`))
      const fq = new URLSearchParams(sent).get('fq')
      assert.equal(fq, 'host_name:"Homo sapiens"', 'Solr must see the plain filter, not %20')
    })
  })

  describe('keyword() text reaches Solr intact (D7)', function () {
    // keyword() is raw Solr syntax. Emitted raw into the form-encoded request, `&` cut the
    // query short, `+` became a space, and a bare `%` broke decoding.
    const enc = (k) => `keyword(${rqlValue.encode ? rqlValue.encode(k) : require('../../lib/rqlEncode').rqlEncode(k)})`
    for (const k of ['A & B', 'H+ antiporter', '100% identical', 'ammonia-lyase (EC 4.3.1.7)', '"penicillin binding"', 'plain words']) {
      it(JSON.stringify(k), async function () {
        assert.equal(await solrQ(enc(k)), k)
      })
    }
  })

  describe('genome(keyword()) joins name a default field (no df inside a crossCollection join)', function () {
    const { findJoins, parseTaxonomicFilter } = require('../../lib/joinResolver')
    const joinFilter = (rql) => findJoins(Rql(rql).toSolr({ defaultLimit: 25, collection: 'genome_sequence' }))[0].filter
    it('a keyword-only genome() filter', function () {
      assert.equal(joinFilter('genome(keyword(H5N1))'), '{!lucene df=text}H5N1')
    })
    it('a keyword combined with a field clause', function () {
      assert.equal(joinFilter('genome(keyword(H5N1),eq(genome_status,Complete))'), '{!lucene df=text}(H5N1 AND genome_status:Complete)')
    })
    it('joins without a keyword are unchanged (the taxonomic rewrite still recognises them)', function () {
      const f = joinFilter('genome(eq(taxon_lineage_ids,2955291),ne(genome_status,Deprecated))')
      assert.equal(f, '(taxon_lineage_ids:2955291 AND (*:* -genome_status:Deprecated))')
      assert.deepEqual(parseTaxonomicFilter(f), { taxonId: '2955291', excludeStatus: 'Deprecated' })
    })
    it('the genome collection itself inlines the filter without a prefix', function () {
      const solr = Rql('genome(keyword(H5N1))').toSolr({ defaultLimit: 25, collection: 'genome' })
      assert.include(solr, '&fq=H5N1')
      assert.notInclude(solr, 'df=text')
    })
  })

  describe('wildcard patterns (Rule A5) stay patterns', function () {
    it('*RNA', async function () {
      assert.equal(await solrQ(`eq(feature_type,${rqlPattern('*RNA')})`), 'feature_type:*RNA')
    })
    it('?RNA', async function () {
      assert.equal(await solrQ(`eq(feature_type,${rqlPattern('?RNA')})`), 'feature_type:?RNA')
    })
    it('* alone', async function () {
      assert.equal(await solrQ('eq(gene,%2A)'), 'gene:*')
    })
    it('a pattern with punctuation on a string field', async function () {
      assert.equal(await solrQ(`eq(feature_id,${rqlPattern('PATRIC.83332.12.NC_000962.CDS.1*')})`),
        'feature_id:PATRIC.83332.12.NC_000962.CDS.1*')
    })
    it('pattern and literal mixed in one in()', async function () {
      assert.equal(await solrQ(`in(feature_type,(${rqlPattern('*RNA')},${rqlValue('CDS')}))`),
        '(feature_type:(*RNA OR "CDS"))')
    })
  })

  it('/capabilities advertises rql_strict_values', function () {
    assert.include(require('../../lib/capabilities').capabilities().features, 'rql_strict_values')
  })

  describe('compatibility: behaviour Docs/RQL_VALUES.md keeps', function () {
    it('D4: unquoted multi-word eq stays an AND of words', async function () {
      assert.equal(await solrQ('eq(product,hypothetical%20protein)'),
        'product:hypothetical AND product:protein')
    })
    it('plain unquoted tokens are unchanged', async function () {
      assert.equal(await solrQ('and(eq(genome_id,83332.12),eq(feature_type,CDS))'),
        '(genome_id:83332.12 AND feature_type:CDS)')
    })
    it('numbers', async function () {
      assert.equal(await solrQ('eq(contigs,1)', 'genome'), 'contigs:1')
    })
  })
})
