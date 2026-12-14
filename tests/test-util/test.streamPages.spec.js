/**
 * Streaming downloads (lib/solrjs stream(), APIMethodHandler streamQuery).
 *
 * A Go SDK benchmark found http_download=true 1.7x slower than 25,000-row cursor paging on
 * production and 4x on alpha: the stream fetched 2,000 rows per Solr request, one after
 * another (100 requests for 200k rows against the SDK's 8). Pinned here:
 *
 *   - the first page is streamChunkSize rows (default 25000, per collection from config);
 *     later pages are sized from the previous page's bytes per row toward
 *     streamTargetPageBytes, capped at streamMaxChunkSize. Rows vary ~1000x in size
 *     (genome_sequence rows are whole contigs), so a fixed row count is either slow or
 *     unbounded in memory;
 *   - the next page is requested BEFORE the current page's docs are emitted (prefetch);
 *   - the cursor mark is form-encoded (base64 '+' must not become a space);
 *   - limits and the leading metadata document are unchanged;
 *   - response bodies are decoded once: a multi-byte UTF-8 character split across network
 *     chunks used to become U+FFFD; an oversized body fails cleanly;
 *   - a streaming query gets the collection's uniqueKey in its sort, which cursorMark
 *     requires (without it the download was HTTP 200 with an empty body).
 *
 * Fully offline: a stub Solr only.
 */

const assert = require('chai').assert
const http = require('http')

const Solrjs = require('../../lib/solrjs')
const { ensureSortHasUniqueKey } = require('../../lib/sortUniqueKey')
const APIMethodHandler = require('../../middleware/APIMethodHandler')

// Stub Solr serving `total` docs {id, pad} by cursor; `pad` is `padBytes` characters, so the
// page size in bytes is controllable. The cursor mark for offset N contains '+', '/' and '='
// so that encoding mistakes corrupt it.
function startStub (total, { padBytes = 0 } = {}) {
  const log = []
  const mark = (n) => `AoE+${n}/x=`
  const pad = 'x'.repeat(padBytes)
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const p = new URLSearchParams(body)
      const rows = Number(p.get('rows'))
      const cm = p.get('cursorMark')
      let offset
      if (cm === '*') offset = 0
      else if (/^AoE\+\d+\/x=$/.test(cm)) offset = Number(cm.slice(4, -3))
      else {
        log.push({ rows, cursorMark: cm, bytes: 0 })
        res.statusCode = 400
        res.end(JSON.stringify({ error: { msg: `Unable to parse 'cursorMark': ${cm}` } }))
        return
      }
      const docs = []
      for (let i = offset; i < Math.min(total, offset + rows); i++) docs.push(padBytes ? { id: i, pad } : { id: i })
      const out = JSON.stringify({
        responseHeader: { status: 0 },
        response: { numFound: total, start: 0, docs },
        nextCursorMark: docs.length ? mark(offset + docs.length) : cm
      })
      log.push({ rows, cursorMark: cm, bytes: Buffer.byteLength(out) })
      res.setHeader('content-type', 'application/json')
      res.end(out)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, log, url: `http://127.0.0.1:${server.address().port}/solr/test`
  })))
}

function stopServer (server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  return new Promise((resolve) => server.close(() => resolve()))
}

async function collect (client, query, onData) {
  const { stream } = await client.stream(query)
  return new Promise((resolve, reject) => {
    const out = []
    stream.on('data', (d) => { out.push(d); if (onData) onData(d, out.length) })
    stream.on('end', () => resolve(out))
    stream.on('error', reject)
  })
}

describe('Solrjs streaming pages', () => {
  let stub
  afterEach(() => stopServer(stub.server))

  it('fetches 25000-row pages by default and emits every doc once, in order', async () => {
    stub = await startStub(60000)
    const out = await collect(new Solrjs(stub.url), '&q=*:*&rows=60000&sort=id+asc')
    assert.deepEqual(stub.log.map((r) => r.rows), [25000, 25000, 10000])
    assert.equal(out.length, 60001, 'header + 60000 docs')
    assert.equal(out[0].response.numFound, 60000, 'leading metadata document')
    for (let i = 0; i < 60000; i++) {
      if (out[i + 1].id !== i) assert.fail(`doc ${i} out of order: ${JSON.stringify(out[i + 1])}`)
    }
  })

  it('uses streamChunkSize for the first page and streamMaxChunkSize as the ceiling', async () => {
    stub = await startStub(5000)
    const client = new Solrjs(stub.url)
    client.streamChunkSize = 500
    client.streamMaxChunkSize = 2000
    const out = await collect(client, '&q=*:*&rows=5000&sort=id+asc')
    assert.deepEqual(stub.log.map((r) => r.rows), [500, 2000, 2000, 500])
    assert.equal(out.length, 5001)
  })

  it('sizes later pages by bytes: large rows shrink the page, small rows grow it', async () => {
    // ~10 KB rows, 100 KB target: the first page is 50 rows (~500 KB), later pages ~10 rows.
    stub = await startStub(200, { padBytes: 10000 })
    const client = new Solrjs(stub.url)
    client.streamChunkSize = 50
    client.streamTargetPageBytes = 100000
    const out = await collect(client, '&q=*:*&rows=200&sort=id+asc')
    assert.equal(out.length, 201)
    assert.equal(stub.log[0].rows, 50)
    for (const r of stub.log.slice(1, -1)) {
      assert.isAtMost(r.rows, 10, `page of ${r.rows} rows is over the byte target`)
      assert.isAtMost(r.bytes, 110000)
    }
    await stopServer(stub.server)

    // Tiny rows from a tiny first page: the next page jumps to the ceiling.
    stub = await startStub(30000)
    const grow = new Solrjs(stub.url)
    grow.streamChunkSize = 10
    const out2 = await collect(grow, '&q=*:*&rows=30000&sort=id+asc')
    assert.equal(out2.length, 30001)
    assert.deepEqual(stub.log.map((r) => r.rows), [10, 25000, 4990])
  })

  it('does not raise rows above the requested limit, and stops at the limit', async () => {
    stub = await startStub(50000)
    const client = new Solrjs(stub.url)
    const small = await collect(client, '&q=*:*&rows=300&sort=id+asc')
    assert.equal(small.length, 301)
    assert.deepEqual(stub.log.map((r) => r.rows), [300])
    stub.log.length = 0
    const mid = await collect(client, '&q=*:*&rows=30000&sort=id+asc')
    assert.equal(mid.length, 30001)
    assert.equal(mid[30000].id, 29999)
    assert.deepEqual(stub.log.map((r) => r.rows), [25000, 5000])
  })

  it('sends the cursor mark intact (form-encoded)', async () => {
    stub = await startStub(60000)
    const out = await collect(new Solrjs(stub.url), '&q=*:*&rows=60000&sort=id+asc')
    assert.equal(out.length, 60001, 'a corrupted cursor mark would end the stream early')
    assert.deepEqual(stub.log.map((r) => r.cursorMark), ['*', 'AoE+25000/x=', 'AoE+50000/x='])
  })

  it('requests the next page before emitting the current one (prefetch)', async () => {
    stub = await startStub(60000)
    const events = []
    const realRequest = http.request
    http.request = function (...args) {
      events.push('request')
      return realRequest.apply(this, args)
    }
    try {
      await collect(new Solrjs(stub.url), '&q=*:*&rows=60000&sort=id+asc', (d) => {
        if (d.id === 0) events.push('first doc of page 1')
        if (d.id === 25000) events.push('first doc of page 2')
      })
    } finally {
      http.request = realRequest
    }
    assert.deepEqual(events, ['request', 'request', 'first doc of page 1', 'request', 'first doc of page 2'])
  })

  it('ends after the header when nothing matches', async () => {
    stub = await startStub(0)
    const out = await collect(new Solrjs(stub.url), '&q=*:*&rows=25000&sort=id+asc')
    assert.equal(out.length, 1)
    assert.equal(stub.log.length, 1)
  })
})

describe('Solrjs response bodies', () => {
  // A server that sends its JSON body in two writes, split inside a multi-byte character.
  let server
  let url
  const text = 'β-lactamase (EC 3.5.2.6) — “class A”'
  before((done) => {
    server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const body = Buffer.from(JSON.stringify({
          responseHeader: { status: 0 },
          response: { numFound: 1, start: 0, docs: [{ id: 'a', product: text }] },
          nextCursorMark: '*'
        }))
        const cut = body.indexOf(Buffer.from('β')) + 1 // between the two bytes of β
        res.setHeader('content-type', 'application/json')
        res.write(body.subarray(0, cut))
        setTimeout(() => res.end(body.subarray(cut)), 20)
      })
    })
    server.listen(0, '127.0.0.1', () => {
      url = `http://127.0.0.1:${server.address().port}/solr/test`
      done()
    })
  })
  after(() => stopServer(server))

  it('query() decodes a multi-byte character split across chunks', async () => {
    const r = await new Solrjs(url).query('q=*:*')
    assert.equal(r.response.docs[0].product, text)
  })

  it('stream() decodes a multi-byte character split across chunks', async () => {
    const out = await collect(new Solrjs(url), '&q=*:*&rows=10&sort=id+asc')
    assert.equal(out[1].product, text)
  })

  it('an oversized response is rejected with a clear error', async () => {
    const saved = process.env.SOLR_MAX_RESPONSE_BYTES
    process.env.SOLR_MAX_RESPONSE_BYTES = '50'
    try {
      await new Solrjs(url).query('q=*:*').then(() => assert.fail('expected a rejection'), (err) => {
        assert.equal(err.code, 'ERESPONSETOOLARGE')
      })
    } finally {
      if (saved === undefined) delete process.env.SOLR_MAX_RESPONSE_BYTES
      else process.env.SOLR_MAX_RESPONSE_BYTES = saved
    }
  })
})

describe('per-collection stream sizing (APIMethodHandler)', () => {
  const sizing = APIMethodHandler._streamSizing
  it('starts genome_sequence tiny and feature_sequence lower than the default', () => {
    assert.equal(sizing('genome_sequence').streamChunkSize, 10)
    assert.equal(sizing('feature_sequence').streamChunkSize, 5000)
  })
  it('leaves other collections on the client default unless configured', () => {
    assert.isUndefined(sizing('subsystem').streamChunkSize)
  })
})

describe('ensureSortHasUniqueKey', () => {
  it('adds a uniqueKey sort when there is none', () => {
    assert.equal(ensureSortHasUniqueKey('&q=x&rows=10', 'genome_feature'), '&q=x&rows=10&sort=feature_id+asc')
  })
  it('appends the uniqueKey to an existing sort', () => {
    assert.equal(ensureSortHasUniqueKey('&q=x&sort=product+asc&rows=10', 'genome_feature'),
      '&q=x&sort=product+asc,feature_id+asc&rows=10')
  })
  it('leaves a sort that already has the uniqueKey alone (any direction, any encoding)', () => {
    assert.equal(ensureSortHasUniqueKey('&q=x&sort=feature_id+desc', 'genome_feature'), '&q=x&sort=feature_id+desc')
    assert.equal(ensureSortHasUniqueKey('&q=x&sort=product%20asc%2Cfeature_id%20asc', 'genome_feature'),
      '&q=x&sort=product%20asc%2Cfeature_id%20asc')
  })
  it('recognises a sort parameter at the start of a Solr-format query', () => {
    assert.equal(ensureSortHasUniqueKey('sort=product+asc&q=x', 'genome_feature'), 'sort=product+asc,feature_id+asc&q=x')
  })
  it('does not mistake a field that merely contains the key name', () => {
    assert.equal(ensureSortHasUniqueKey('&q=x&sort=genome_id+asc', 'genome'), '&q=x&sort=genome_id+asc')
    assert.equal(ensureSortHasUniqueKey('&q=x&sort=genome_ids+asc', 'genome'), '&q=x&sort=genome_ids+asc,genome_id+asc')
  })
  it('returns null for a collection with no known uniqueKey', () => {
    assert.isNull(ensureSortHasUniqueKey('&q=x', 'no_such_collection'))
  })
})
