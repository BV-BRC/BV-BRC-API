/**
 * exact(field,value[,cs|ci]) — whole-value equality, evaluated inside Solr.
 *
 * Field types come from lib/fieldTypes.js; here they are installed from fixtures that
 * copy alpha's real definitions (string_ci is the genome_feature schema's type, verbatim
 * in the parts that matter). The assertions are on the Lucene query Solr receives,
 * i.e. after form-decoding. The live counterpart is scripts/verify-rql-exact.js.
 *
 * Offline.
 */
const assert = require('chai').assert
const Rql = require('../../lib/solrjs/rql')
const FieldTypes = require('../../lib/fieldTypes')

const STRING_CI = {
  name: 'string_ci',
  class: 'solr.SortableTextField',
  docValues: true,
  indexAnalyzer: {
    tokenizer: { class: 'solr.KeywordTokenizerFactory' },
    filters: [
      { class: 'solr.LowerCaseFilterFactory' },
      { class: 'solr.WordDelimiterGraphFilterFactory', preserveOriginal: '1', catenateAll: '1', generateWordParts: '1' },
      { class: 'solr.FlattenGraphFilterFactory' }
    ]
  }
}
const SCHEMA_FEATURE = {
  schema: {
    fieldTypes: [
      STRING_CI,
      { name: 'string', class: 'solr.StrField', docValues: true },
      { name: 'text_general', class: 'solr.TextField', indexAnalyzer: { tokenizer: { class: 'solr.StandardTokenizerFactory' } } },
      { name: 'pint', class: 'solr.IntPointField', docValues: true },
      { name: 'string_ci_nodv', class: 'solr.SortableTextField', docValues: false, indexAnalyzer: STRING_CI.indexAnalyzer }
    ],
    fields: [
      { name: 'product', type: 'string_ci' },
      { name: 'gene', type: 'string_ci' },
      { name: 'feature_type', type: 'string' },
      { name: 'go', type: 'string_ci', multiValued: true },
      { name: 'text', type: 'text_general' },
      { name: 'aa_length', type: 'pint' },
      { name: 'legacy_name', type: 'string_ci_nodv' }
    ]
  }
}
const SCHEMA_GENOME = {
  schema: {
    fieldTypes: [STRING_CI, { name: 'string', class: 'solr.StrField' }],
    fields: [{ name: 'genome_name', type: 'string_ci' }, { name: 'genome_status', type: 'string' }]
  }
}

const rqlEncode = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const rqlValue = (s) => '%22' + rqlEncode(s) + '%22'
const formDecode = (s) => decodeURIComponent(s.replace(/\+/g, ' '))
const solr = (rql, collection = 'genome_feature') => Rql(rql).toSolr({ defaultLimit: 25, collection })
const q = (rql, collection) => formDecode(solr(rql, collection).match(/(?:^|&)q=([^&]*)/)[1])

describe('exact() (Docs/RQL_EXACT.md)', function () {
  before(function () {
    FieldTypes._clearForTest()
    FieldTypes._setForTest('genome_feature', SCHEMA_FEATURE)
    FieldTypes._setForTest('genome', SCHEMA_GENOME)
  })
  after(function () { FieldTypes._clearForTest() })

  describe('field type classification (lib/fieldTypes.js)', function () {
    it('string_ci by structure, StrField as string, others as other', function () {
      assert.equal(FieldTypes.lookup('genome_feature', 'product').kind, 'string_ci')
      assert.equal(FieldTypes.lookup('genome_feature', 'feature_type').kind, 'string')
      assert.equal(FieldTypes.lookup('genome_feature', 'text').kind, 'other')
      assert.equal(FieldTypes.lookup('genome_feature', 'aa_length').kind, 'other')
      assert.isTrue(FieldTypes.lookup('genome_feature', 'go').multiValued)
      assert.equal(FieldTypes.lookup('genome_feature', 'product').maxCharsForDocValues, 1024)
    })
    it('unknown field is undefined; unloaded collection is null', function () {
      assert.isUndefined(FieldTypes.lookup('genome_feature', 'nosuch'))
      assert.isNull(FieldTypes.lookup('never_loaded', 'product'))
    })
  })

  describe('string_ci, case-insensitive (ci): one term query on the lowercased value', function () {
    it('quoted value', function () {
      assert.equal(q(`exact(product,${rqlValue('Transcriptional Regulator')},ci)`),
        '_query_:"{!term f=product}transcriptional regulator"')
    })
    it('punctuation survives: ( ) \' , & + %', function () {
      const v = "GTP 3',8-cyclase (EC 4.1.99.22) & co + 100%"
      assert.equal(q(`exact(product,${rqlValue(v)},ci)`), `_query_:"{!term f=product}${v.toLowerCase()}"`)
    })
    it('" and \\ are escaped for the enclosing _query_ quotes', function () {
      assert.equal(q(`exact(product,${rqlValue('so-called "orphan" \\ kinase')},ci)`),
        '_query_:"{!term f=product}so-called \\"orphan\\" \\\\ kinase"')
    })
    it('lowercases like Java (one code point at a time)', function () {
      assert.equal(q(`exact(product,${rqlValue('İSTANBUL Σ')},ci)`), '_query_:"{!term f=product}istanbul σ"')
    })
    it('works on a multi-valued string_ci field', function () {
      assert.equal(q(`exact(go,${rqlValue('GO:0005524|ATP binding')},ci)`), '_query_:"{!term f=go}go:0005524|atp binding"')
    })
  })

  describe('string_ci, case-sensitive (cs, the default): term + docValues check', function () {
    it('default mode is cs', function () {
      assert.equal(q(`exact(product,${rqlValue('Transcriptional regulator')})`),
        '(_query_:"{!term f=product}transcriptional regulator" AND ' +
        '_query_:"{!frange l=1 u=1 cache=false}if(eq(product,\'Transcriptional regulator\'),1,0)")')
    })
    it('explicit cs equals the default', function () {
      assert.equal(q(`exact(product,${rqlValue('X y')},cs)`), q(`exact(product,${rqlValue('X y')})`))
    })
    it("' and \\ are escaped twice: function literal, then _query_", function () {
      const out = q(`exact(product,${rqlValue("GTP 3',8 \\ x")})`)
      // function literal: 'GTP 3\',8 \\ x'  ->  inside _query_ quotes every \ doubles
      assert.include(out, "if(eq(product,'GTP 3\\\\',8 \\\\\\\\ x'),1,0)")
    })
    it('values past maxCharsForDocValues check case on the stored prefix', function () {
      const v = 'A'.repeat(1030)
      const out = q(`exact(product,${rqlValue(v)})`)
      assert.include(out, `{!term f=product}${'a'.repeat(1030)}`)
      assert.include(out, `eq(product,'${'A'.repeat(1024)}')`)
      assert.notInclude(out, `'${'A'.repeat(1025)}'`)
    })
    it('a 517-character value is one term (no 256-character split)', function () {
      const v = 'x'.repeat(517)
      assert.include(q(`exact(product,${rqlValue(v)},ci)`), `{!term f=product}${v}"`)
    })
  })

  describe('plain string fields', function () {
    it('cs: a term query with the value unchanged', function () {
      assert.equal(q('exact(feature_type,CDS)'), '_query_:"{!term f=feature_type}CDS"')
    })
    it('ci is refused: string fields have no case-insensitive form', function () {
      assert.throws(() => solr('exact(feature_type,CDS,ci)'), /case-sensitive string field/)
    })
  })

  describe('composes like any other operator', function () {
    it('inside and() with other clauses', function () {
      assert.equal(q(`and(eq(genome_id,83332.12),exact(product,${rqlValue('hypothetical protein')},ci))`),
        '(genome_id:83332.12 AND _query_:"{!term f=product}hypothetical protein")')
    })
    it('inside or()', function () {
      assert.equal(q(`or(exact(product,${rqlValue('a b')},ci),exact(product,${rqlValue('c')},ci))`),
        '(_query_:"{!term f=product}a b" OR _query_:"{!term f=product}c")')
    })
    it('inside not()', function () {
      assert.equal(q(`not(exact(product,${rqlValue('a b')},ci))`), '(*:* NOT _query_:"{!term f=product}a b")')
    })
    it('inside genome(): field types come from the genome collection', function () {
      const out = formDecode(solr(`genome(exact(genome_name,${rqlValue('Mycobacterium tuberculosis H37Rv')},ci))`, 'genome_sequence'))
      assert.include(out, '{!join method=crossCollection fromIndex=genome from=genome_id to=genome_id}_query_:"{!term f=genome_name}mycobacterium tuberculosis h37rv"')
    })
    it('a genome() field is not looked up in the outer collection', function () {
      // genome_name exists only in the genome fixture
      assert.throws(() => solr(`exact(genome_name,${rqlValue('x')},ci)`), /unknown field genome_name/)
    })
    it('the genome collection itself inlines it', function () {
      assert.include(formDecode(solr(`genome(exact(genome_status,Complete))`, 'genome')), '&fq=_query_:"{!term f=genome_status}Complete"')
    })
  })

  describe('refusals are client errors with a useful message', function () {
    const cases = [
      ['exact(text,foo)', /not a string field/],
      ['exact(aa_length,100)', /not a string field/],
      ['exact(nosuch,x)', /unknown field nosuch/],
      [`exact(go,${'%22a%22'})`, /multi-valued/],
      [`exact(legacy_name,${'%22a%22'})`, /no docValues/],
      ['exact(product,%22%22)', /non-empty value/],
      ['exact(product,%22a%22,xx)', /cs\|ci/],
      ['exact(product)', /cs\|ci/],
      ['exact(product,a,ci,extra)', /cs\|ci/]
    ]
    for (const [rql, re] of cases) {
      it(rql, function () { assert.throws(() => solr(rql), re) })
    }
    it('types not loaded for the collection', function () {
      assert.throws(() => solr('exact(product,%22a%22)', 'never_loaded'), /not loaded/)
    })
    it('a field name cannot smuggle local params', function () {
      assert.throws(() => Rql('exact(product%20v%3Dx,a)').toSolr({ collection: 'genome_feature' }), /field name/)
    })
  })

  describe('loading from Solr (stub server)', function () {
    const http = require('http')
    const Config = require('../../config')
    let server, base, hits, savedUrl
    before(function (done) {
      savedUrl = Config.get('solr').url
      hits = {}
      server = http.createServer((req, res) => {
        const coll = req.url.split('/')[1]
        hits[coll] = (hits[coll] || 0) + 1
        if (coll === 'broken') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"error":{"msg":"no such core"}}') }
        res.writeHead(200, { 'content-type': 'application/json' })
        setTimeout(() => res.end(JSON.stringify(SCHEMA_FEATURE)), 20)
      }).listen(0, '127.0.0.1', () => {
        base = 'http://127.0.0.1:' + server.address().port
        Config.set('solr:url', base)
        done()
      })
    })
    after(function (done) {
      Config.set('solr:url', savedUrl)
      server.close(done)
    })

    it('ensureForQuery loads the target and, for genome(), the genome collection', async function () {
      FieldTypes._clearForTest()
      await FieldTypes.ensureForQuery('genome(exact(genome_name,%22x%22))', 'stub_a')
      assert.equal(FieldTypes.lookup('stub_a', 'product').kind, 'string_ci')
      assert.isNotNull(FieldTypes.lookup('genome', 'product'))
    })
    it('concurrent callers share one fetch', async function () {
      FieldTypes._clearForTest()
      hits = {}
      await Promise.all([1, 2, 3, 4].map(() => FieldTypes.ensureForQuery('exact(product,%22x%22)', 'stub_b')))
      assert.equal(hits.stub_b, 1)
    })
    it('an error body is not cached as an empty schema', async function () {
      FieldTypes._clearForTest()
      let err
      try { await FieldTypes.ensureForQuery('exact(product,%22x%22)', 'broken') } catch (e) { err = e }
      assert.match(err && err.message, /could not load field types for broken/)
      assert.isNull(FieldTypes.lookup('broken', 'product'))
    })
    after(function () {
      FieldTypes._clearForTest()
      FieldTypes._setForTest('genome_feature', SCHEMA_FEATURE)
      FieldTypes._setForTest('genome', SCHEMA_GENOME)
    })
  })

  describe('ensureForQuery is a no-op without exact()', function () {
    it('does not touch Solr', async function () {
      await FieldTypes.ensureForQuery('eq(product,%22x%22)', 'some_collection_without_types')
      assert.isNull(FieldTypes.lookup('some_collection_without_types', 'product'))
    })
  })
})
