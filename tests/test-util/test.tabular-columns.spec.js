/**
 * Regression: TSV/CSV/Excel without select() must not drop fields the FIRST row lacks.
 *
 * The serializers took their columns from Object.keys(firstDoc). Solr omits a field a
 * document has no value for, so a field absent from row 1 vanished from every row: HTTP
 * 200, a plausible file, whole columns gone (a 40-genome subsystem download lost `gene`
 * and `refseq_locus_tag` on production). Columns now come from the schema
 * (lib/tabularColumns.js).
 */

const assert = require('chai').assert
const { Readable, PassThrough } = require('stream')
const NodeXlsx = require('node-xlsx')
const FieldTypes = require('../../lib/fieldTypes')
const tsv = require('../../media/tsv')
const csv = require('../../media/csv')
const excel = require('../../media/excel')
const { columnsFor } = require('../../lib/tabularColumns')

const COLL = 'tabular_test'
// Schema: `gene` and `user_read` exist but row 1 has neither; `text` is not returned.
const SCHEMA = {
  fields: [
    { name: '_version_', type: 'plong', stored: false, docValues: true },
    { name: 'id', type: 'string', stored: true },
    { name: 'gene', type: 'string', stored: true },
    { name: 'product', type: 'string', stored: true },
    { name: 'user_read', type: 'string', stored: true },
    { name: 'text', type: 'text', stored: false }
  ],
  fieldTypes: [{ name: 'string' }, { name: 'plong' }, { name: 'text' }]
}
const ROW1 = { id: 'a', product: 'p1', _version_: 1 }
const ROW2 = { id: 'b', gene: 'dnaA', product: 'p2', _version_: 2 }

function mockRes () {
  const res = new PassThrough()
  res.writableEnded = false
  const end = res.end.bind(res)
  res.end = (...a) => { res.writableEnded = true; return end(...a) }
  res.attachment = () => {}
  res.set = () => {}
  res.status = () => res
  return res
}

function docStream (docs) {
  let i = 0
  return new Readable({ objectMode: true, read () { this.push(i < docs.length ? docs[i++] : null) } })
}

// Run a serializer and collect its output as a Buffer.
function serialize (serializer, req, results) {
  return new Promise((resolve, reject) => {
    const res = mockRes()
    res.results = results
    const chunks = []
    res.on('data', (c) => chunks.push(Buffer.from(c)))
    res.on('end', () => resolve(Buffer.concat(chunks)))
    serializer.serialize(req, res, (err) => (err ? reject(err) : resolve(Buffer.concat(chunks))))
  })
}

const req = (extra) => ({ call_collection: COLL, call_method: 'query', ...extra })
const queryResults = (docs) => ({ response: { docs } })
const streamResults = (docs) => Promise.resolve({ stream: docStream([{ response: {} }, ...docs]) })

describe('tabular serializers without select()', function () {
  beforeEach(function () { FieldTypes._setForTest(COLL, SCHEMA) })
  afterEach(function () { FieldTypes._clearForTest() })

  it('columnsFor: schema fields, alphabetical, internal fields last, unreturned omitted', function () {
    assert.deepEqual(columnsFor(req(), ROW1), ['gene', 'id', 'product', 'user_read', '_version_'])
  })

  it('columnsFor: an explicit select() is used as given', function () {
    assert.deepEqual(columnsFor(req({ fieldSelection: ['product', 'id'] }), ROW1), ['product', 'id'])
  })

  it('columnsFor: keeps first-row fields the schema list lacks (dynamic fields)', function () {
    assert.include(columnsFor(req(), { ...ROW1, extra_dyn_s: 'x' }), 'extra_dyn_s')
  })

  it('columnsFor: no schema loaded falls back to the first row', function () {
    FieldTypes._clearForTest()
    assert.deepEqual(columnsFor(req(), ROW1), ['id', 'product', '_version_'])
  })

  it('TSV query: keeps a field the first row lacks', async function () {
    const out = (await serialize(tsv, req(), queryResults([ROW1, ROW2]))).toString().split('\n')
    assert.equal(out[0], 'gene\tid\tproduct\tuser_read\t_version_')
    assert.equal(out[2], '"dnaA"\t"b"\t"p2"\t\t2')
  })

  it('TSV stream: keeps a field the first row lacks', async function () {
    const out = (await serialize(tsv, req({ call_method: 'stream' }), streamResults([ROW1, ROW2]))).toString().split('\n')
    assert.equal(out[0], 'gene\tid\tproduct\tuser_read\t_version_')
    assert.equal(out[2], '"dnaA"\t"b"\t"p2"\t\t2')
  })

  it('CSV stream: keeps a field the first row lacks', async function () {
    const out = (await serialize(csv, req({ call_method: 'stream' }), streamResults([ROW1, ROW2]))).toString().split('\n')
    assert.equal(out[0], 'gene,id,product,user_read,_version_')
    assert.equal(out[2], '"dnaA","b","p2",,2')
  })

  it('Excel: keeps a field the first row lacks', async function () {
    const buf = await serialize(excel, req(), queryResults([ROW1, ROW2]))
    const rows = NodeXlsx.parse(buf)[0].data
    assert.deepEqual(rows[0], ['gene', 'id', 'product', 'user_read', '_version_'])
    assert.equal(rows[2][0], 'dnaA')
  })

  it('TSV query with select(): unchanged', async function () {
    const out = (await serialize(tsv, req({ fieldSelection: ['id', 'product'] }), queryResults([ROW1, ROW2]))).toString().split('\n')
    assert.equal(out[0], 'id\tproduct')
    assert.equal(out[2], '"b"\t"p2"')
  })

  it('a schema that cannot be loaded falls back to the first row instead of failing', async function () {
    FieldTypes._clearForTest()
    const load = FieldTypes.load
    FieldTypes.load = () => Promise.reject(new Error('solr down'))
    const err = console.error
    console.error = () => {}
    try {
      const out = (await serialize(tsv, req(), queryResults([ROW1, ROW2]))).toString().split('\n')
      assert.equal(out[0], 'id\tproduct\t_version_')
    } finally { FieldTypes.load = load; console.error = err }
  })
})
