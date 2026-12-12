/**
 * Streaming downloads (lib/solrjs stream(), APIMethodHandler streamQuery).
 *
 * A Go SDK benchmark found http_download=true 1.7x slower than 25,000-row cursor paging on
 * production and 4x on alpha. Cause: the stream fetched 2,000 rows per Solr request, one
 * after another, so a 200,000-row download made 100 sequential requests against the SDK's
 * 8, and on alpha each request also carries the ~1 MB hiddenPublicTaxa filter. Pinned here:
 *
 *   - pages are streamChunkSize (default 10000) rows, compared numerically;
 *   - the next page is requested BEFORE the current page's docs are emitted (prefetch);
 *   - the cursor mark is form-encoded (base64 '+' must not become a space);
 *   - limits and the leading metadata document are unchanged;
 *   - a streaming query gets the collection's uniqueKey in its sort, which cursorMark
 *     requires (without it the download was HTTP 200 with an empty body).
 *
 * Fully offline: a stub Solr only.
 */

const assert = require('chai').assert
const http = require('http')

const Solrjs = require('../../lib/solrjs')
const { ensureSortHasUniqueKey } = require('../../lib/sortUniqueKey')

// Stub Solr serving `total` docs {id: 0..total-1} by cursor. The cursor mark for offset N is
// a string containing '+', '/' and '=' so that encoding mistakes corrupt it.
function startStub (total) {
  const log = []
  const mark = (n) => `AoE+${n}/x=`
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const p = new URLSearchParams(body)
      const rows = Number(p.get('rows'))
      const cm = p.get('cursorMark')
      log.push({ rows, cursorMark: cm, sort: p.get('sort') })
      let offset
      if (cm === '*') offset = 0
      else if (/^AoE\+\d+\/x=$/.test(cm)) offset = Number(cm.slice(4, -3))
      else {
        res.statusCode = 400
        res.end(JSON.stringify({ error: { msg: `Unable to parse 'cursorMark' after totem: value must either be '*' or the totem returned by a previous request: ${cm}` } }))
        return
      }
      const docs = []
      for (let i = offset; i < Math.min(total, offset + rows); i++) docs.push({ id: i })
      const next = offset + docs.length
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        responseHeader: { status: 0 },
        response: { numFound: total, start: 0, docs },
        nextCursorMark: docs.length ? mark(next) : cm
      }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, log, url: `http://127.0.0.1:${server.address().port}/solr/test`
  })))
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
  afterEach((done) => {
    if (typeof stub.server.closeAllConnections === 'function') stub.server.closeAllConnections()
    stub.server.close(() => done())
  })

  it('fetches 10000-row pages by default and emits every doc once, in order', async () => {
    stub = await startStub(25000)
    const client = new Solrjs(stub.url)
    const out = await collect(client, '&q=*:*&rows=25000&sort=id+asc')
    assert.deepEqual(stub.log.map((r) => r.rows), [10000, 10000, 10000])
    assert.equal(out.length, 25001, 'header + 25000 docs')
    assert.equal(out[0].response.numFound, 25000, 'leading metadata document')
    for (let i = 0; i < 25000; i++) {
      if (out[i + 1].id !== i) assert.fail(`doc ${i} out of order: ${JSON.stringify(out[i + 1])}`)
    }
  })

  it('honours a per-client streamChunkSize', async () => {
    stub = await startStub(5000)
    const client = new Solrjs(stub.url)
    client.streamChunkSize = 2000
    const out = await collect(client, '&q=*:*&rows=5000&sort=id+asc')
    assert.deepEqual(stub.log.map((r) => r.rows), [2000, 2000, 2000])
    assert.equal(out.length, 5001)
  })

  it('does not raise rows above the requested limit, and stops at the limit', async () => {
    stub = await startStub(50000)
    const client = new Solrjs(stub.url)
    const small = await collect(client, '&q=*:*&rows=300&sort=id+asc')
    assert.equal(small.length, 301)
    assert.deepEqual(stub.log.map((r) => r.rows), [300])
    stub.log.length = 0
    const mid = await collect(client, '&q=*:*&rows=15000&sort=id+asc')
    assert.equal(mid.length, 15001)
    assert.equal(mid[15000].id, 14999)
    assert.deepEqual(stub.log.map((r) => r.rows), [10000, 10000])
  })

  it('sends the cursor mark intact (form-encoded)', async () => {
    stub = await startStub(25000)
    const out = await collect(new Solrjs(stub.url), '&q=*:*&rows=25000&sort=id+asc')
    assert.equal(out.length, 25001, 'a corrupted cursor mark would end the stream early')
    assert.deepEqual(stub.log.map((r) => r.cursorMark), ['*', 'AoE+10000/x=', 'AoE+20000/x='])
  })

  it('requests the next page before emitting the current one (prefetch)', async () => {
    stub = await startStub(25000)
    const events = []
    const realRequest = http.request
    http.request = function (...args) {
      events.push('request')
      return realRequest.apply(this, args)
    }
    try {
      await collect(new Solrjs(stub.url), '&q=*:*&rows=25000&sort=id+asc', (d) => {
        if (d.id === 0) events.push('first doc of page 1')
        if (d.id === 10000) events.push('first doc of page 2')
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
