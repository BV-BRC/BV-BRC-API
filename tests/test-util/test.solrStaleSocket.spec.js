/**
 * Stale pooled sockets on the Solr path (lib/solrjs, web.js).
 *
 * Production logged `Error Querying SOLR: ... socket hang up` against HAProxy, which
 * closes idle client connections after `timeout http-keep-alive 10s`. The API's agent had
 * no idle expiry, so it could write a request into a socket HAProxy was closing; the
 * request failed and the user got a 500 (nginx: "upstream prematurely closed" / "reset by
 * peer"). Two fixes, both pinned here:
 *
 *   - a request that fails with ECONNRESET/EPIPE on a REUSED socket is retried once, on a
 *     fresh one (never for a fresh socket, a timeout, or an HTTP status);
 *   - the Solr agent closes idle sockets after SOLR_AGENT_IDLE_TIMEOUT_MS (< 10s).
 *
 * Fully offline: local servers only.
 */

const assert = require('chai').assert
const http = require('http')

const Solrjs = require('../../lib/solrjs')
const Web = require('../../web')

const OK_BODY = JSON.stringify({ responseHeader: { status: 0 }, response: { numFound: 1, start: 0, docs: [{ id: 'a' }] } })

// A server that answers the first request on each connection and destroys the
// connection, unanswered, on the second: what a reused socket that HAProxy has just
// closed looks like from the client.
function startResetOnReuse () {
  const stats = { connections: 0, requests: 0 }
  const server = http.createServer((req, res) => {
    stats.requests++
    req.resume()
    req.on('end', () => {
      req.socket._served = (req.socket._served || 0) + 1
      if (req.socket._served > 1) {
        req.socket.destroy()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(OK_BODY)
    })
  })
  server.keepAliveTimeout = 60000
  server.on('connection', () => { stats.connections++ })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, stats, url: `http://127.0.0.1:${server.address().port}/solr/test` })))
}

function stop (server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  return new Promise((resolve) => server.close(() => resolve()))
}

describe('Solrjs stale pooled sockets', () => {
  let srv
  beforeEach(async () => { srv = await startResetOnReuse() })
  afterEach(async () => { await stop(srv.server) })

  it('query() retries once on a fresh socket when a reused socket is reset', async () => {
    const client = new Solrjs(srv.url)
    client.setAgent(new http.Agent({ keepAlive: true, maxSockets: 1 }))
    const first = await client.query('q=*:*')
    assert.equal(first.response.numFound, 1)
    // Second call reuses the pooled socket; the server destroys it unanswered.
    const second = await client.query('q=*:*')
    assert.equal(second.response.numFound, 1)
    assert.equal(srv.stats.connections, 2, 'the retry must use a new connection')
    assert.equal(srv.stats.requests, 3, 'exactly one retry')
  })

  it('get() and getSchema() retry the same way', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const client = new Solrjs(srv.url)
    client.setAgent(agent)
    await client.get('a')
    const got = await client.get('a')
    assert.equal(got.response.numFound, 1)
    // getSchema() lands on the socket the get() retry opened: reset, then retried too.
    const schema = await client.getSchema()
    assert.equal(schema.response.numFound, 1)
    assert.equal(srv.stats.requests, 5, 'get: 1 + (reset, retry); getSchema: (reset, retry)')
    assert.equal(srv.stats.connections, 3)
  })

  it('stream() pages retry the same way (no silent truncation)', async () => {
    const client = new Solrjs(srv.url)
    client.setAgent(new http.Agent({ keepAlive: true, maxSockets: 1 }))
    await client.query('q=*:*') // leave a pooled socket for the stream to reuse
    const { stream } = await client.stream('q=*:*&rows=10&sort=id+asc')
    const docs = await new Promise((resolve, reject) => {
      const out = []
      stream.on('data', (d) => out.push(d))
      stream.on('end', () => resolve(out))
      stream.on('error', reject)
    })
    // header document + one doc
    assert.equal(docs.length, 2)
    assert.deepEqual(docs[1], { id: 'a' })
    assert.equal(srv.stats.requests, 3, 'the stream page was reset once and retried')
  })

  it('does not retry a reset on a fresh socket', async () => {
    const server = http.createServer((req) => { req.socket.destroy() })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    let requests = 0
    server.on('request', () => { requests++ })
    try {
      const client = new Solrjs(`http://127.0.0.1:${server.address().port}/solr/test`)
      client.setAgent(new http.Agent({ keepAlive: true }))
      await client.query('q=*:*').then(() => assert.fail('expected a rejection'), (err) => {
        assert.match(err.message, /Unable to request the database/)
        assert.isFalse(err.staleSocket)
      })
      assert.equal(requests, 1)
    } finally {
      await stop(server)
    }
  })

  it('does not retry a timeout', async () => {
    let requests = 0
    const server = http.createServer(() => { requests++ }) // never answers
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const client = new Solrjs(`http://127.0.0.1:${server.address().port}/solr/test`)
      client.setAgent(new http.Agent({ keepAlive: true }))
      client.timeout = 200
      await client.query('q=*:*').then(() => assert.fail('expected a timeout'), (err) => {
        assert.match(err.message, /timed out/)
      })
      assert.equal(requests, 1)
    } finally {
      await stop(server)
    }
  })

  it('retries at most once', async () => {
    const { retryOnStaleSocket } = Solrjs._testables
    let calls = 0
    const stale = () => { calls++; const e = new Error('reset'); e.staleSocket = true; return Promise.reject(e) }
    await retryOnStaleSocket(stale).then(() => assert.fail('expected a rejection'), () => {})
    assert.equal(calls, 2)
  })
})

describe('Solr agent idle timeout', () => {
  it('defaults below HAProxy\'s 10s http-keep-alive', () => {
    const agent = Web.getSolrAgentForConfig({ keepAlive: true, maxSockets: 8 })
    assert.equal(agent.options.timeout, Web.SOLR_AGENT_IDLE_TIMEOUT_MS)
    assert.isBelow(Web.SOLR_AGENT_IDLE_TIMEOUT_MS, 10000)
    agent.destroy()
  })

  it('a config-supplied timeout wins', () => {
    const agent = Web.getSolrAgentForConfig({ keepAlive: true, timeout: 2500 })
    assert.equal(agent.options.timeout, 2500)
    agent.destroy()
  })

  it('closes idle pooled sockets but does not abort a slow in-flight request', async () => {
    let connections = 0
    const server = http.createServer((req, res) => setTimeout(() => res.end(OK_BODY), req.url.includes('slow') ? 600 : 0))
    server.keepAliveTimeout = 60000
    server.on('connection', () => { connections++ })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const agent = Web.getSolrAgentForConfig({ keepAlive: true, maxSockets: 1, timeout: 200 })
    const get = (path) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path, agent }, (res) => { res.resume(); res.on('end', resolve) }).on('error', reject)
    })
    try {
      await get('/slow') // 600ms > 200ms idle timeout: must still complete
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.equal(Object.values(agent.freeSockets).flat().length, 0, 'idle socket should have been closed')
      await get('/fast')
      assert.equal(connections, 2)
    } finally {
      agent.destroy()
      await stop(server)
    }
  })
})
