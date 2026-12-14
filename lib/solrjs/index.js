const debug = require('debug')('solrjs')
const { userAgent } = require('../userAgent')
const { solrHttpError } = require('../solrHttpError')
const EventEmitter = require('events').EventEmitter
const declare = require('dojo-declare/declare')
const Readable = require('event-stream').readable
const Http = require('http')
const Https = require('https')
const URL = require('url').URL
const { sanitizeUrl } = require('../distributed/utils')
const limitRe = /(&rows=)(\d*)/

function getMethodAndAuthFromURL(url, agent) {
    const parsedUrl = new URL(url)

    const obj = parsedUrl.protocol === "http:" ? Http : Https;
    const auth = parsedUrl.password ? `${parsedUrl.username}:${parsedUrl.password}` : '';
    //    debug(`have obj with proto ${obj.globalAgent.protocol}`);
    const ret = {
	auth: auth,
	protocol: parsedUrl.protocol
    }
    if (agent) {
	ret.agent = agent;
    }

    // debug(`returning ${JSON.stringify([obj, ret],undefined,2)}`)
    return [obj, ret];
}

// Arm a wall-clock deadline on an outbound Solr request.
//
// Without a deadline, a connection that is accepted but never answered — classically a
// pooled keepAlive socket the far side has already dropped, which leaves no FIN —
// hangs until the OS tears down the TCP connection. Measured at ~166s in the
// GenBank investigation (Docs/GENBANK_DOWNLOAD_PERFORMANCE.md); long enough that
// Cloudflare's 100s origin limit fires first and the user sees a 524.
//
// A stale socket cannot be detected before use: TCP offers no liveness check
// without sending data. This timer *is* the detection mechanism.
//
// THIS IS A PLAIN setTimeout, NOT req.setTimeout, AND THAT IS THE POINT.
// `req.setTimeout` installs a socket inactivity timer, which does not start until the
// agent has assigned a socket. When the pool is saturated — `maxSockets` is 8 on the main
// path — a request waits in `agent.requests` with no timer running at all. Measured: with
// maxSockets 1 against a black-hole server, a queued request carrying a 1000ms
// req.setTimeout was still pending after 4001ms and its callback never fired. Worst case
// was therefore (unbounded queue wait) + timeout. Node's http.Agent exposes no cap on that
// queue (no maxQueue/maxPending option exists), so the wait really is unbounded.
//
// Armed at request *creation*, one number covers queue wait, connect, TLS, write, and the
// response body. Same approach as util/http.js's armDeadline (3fc64ead); see
// Docs/ADMISSION_CONTROL_STATUS-2026-10.md for the measurements.
//
// The timer MUST be cleared on every settle path. mocha runs without --exit, so a leaked
// 120s timer stalls an entire suite rather than failing one test. Cleanup hangs off the
// request's 'close' event, which fires on a normal response, on destroy, and on a
// connection error alike (verified) — one hook instead of patching every resolve/reject.
//
// No-ops when timeoutMs is falsy (0 or undefined), so callers that have not opted in
// behave exactly as before, and `timeout: 0` still means "wait indefinitely".
//
// THE DEADLINE MUST REJECT, NOT ONLY DESTROY. Relying on `req.destroy(err)` to surface
// through the caller's `req.on('error')` works only once a socket has been assigned: a
// request still sitting in `agent.requests` has no socket, and destroying it emits **no**
// 'error' event at all (verified). The promise would then stay pending until the hog
// ahead of it finally released the socket — measured at 59.9s for a 1000ms deadline, i.e.
// precisely the unbounded queue wait this change exists to eliminate. So `reject` is
// passed in and called directly; the destroy still happens, to release the socket.
//
// @param {Object}   req        ClientRequest to bound
// @param {number}   timeoutMs  Deadline in ms; falsy means none
// @param {Function} reject     The enclosing promise's reject
function armTimeout (req, timeoutMs, reject) {
  if (!timeoutMs) {
    return
  }
  const timer = setTimeout(() => {
    const err = new Error(`Solr request timed out after ${timeoutMs}ms`)
    err.code = 'ETIMEDOUT'
    if (typeof reject === 'function') {
      reject(err)
    }
    req.destroy(err)
  }, timeoutMs)
  // Do not let a pending deadline hold the event loop open on its own.
  if (typeof timer.unref === 'function') {
    timer.unref()
  }
  req.once('close', () => clearTimeout(timer))
}

// Stale pooled sockets.
//
// The agent is keepAlive, and HAProxy closes idle client connections after its own
// `timeout http-keep-alive` (10s on haproxy.theseed.org). If the API writes a request
// into a pooled socket at the moment HAProxy closes it, the request fails with
// ECONNRESET ("socket hang up") or EPIPE, and `req.reusedSocket` is true. Production
// logged exactly that as `Error Querying SOLR: ... socket hang up`, and nginx logged the
// same requests as `upstream prematurely closed` / `reset by peer`.
//
// Two defenses. web.js gives the agent an idle timeout shorter than HAProxy's, so the
// API normally closes an idle socket first. And a request that fails this way on a
// REUSED socket is retried once, on a fresh one: everything this client sends is a read
// (select, get, schema), so a retry is safe even if Solr saw the first attempt. A failure
// on a fresh socket, a timeout, or any HTTP status is never retried.
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE'])

function requestError (req, err) {
  const e = new Error(`Unable to request the database. ${err}`)
  e.code = err && err.code
  e.staleSocket = !!(req.reusedSocket && err && STALE_SOCKET_CODES.has(err.code))
  return e
}

function retryOnStaleSocket (attempt) {
  return attempt().catch((err) => {
    if (!err || !err.staleSocket) throw err
    debug(`retrying once after a stale pooled socket (${err.code})`)
    return attempt()
  })
}

// Response bodies.
//
// Bodies are collected as Buffers and decoded once. They used to be built with
// `rawData += chunk.toString()`, which decodes each network chunk separately: a multi-byte
// UTF-8 character split across two chunks became two U+FFFD replacement characters in the
// parsed document (e.g. a product name with a Greek letter). Collecting Buffers also gives
// the size in bytes, which _streamQuery uses to size its pages, and lets an oversized
// response fail with a clear error instead of V8's ~512 MB string-length RangeError.
const maxResponseBytes = () => Number(process.env.SOLR_MAX_RESPONSE_BYTES) || 400 * 1024 * 1024
const PAGE_BYTES = Symbol('pageBytes')

function collectBody (res, req, reject) {
  const chunks = []
  const body = { bytes: 0, aborted: false }
  const limit = maxResponseBytes()
  res.on('data', (chunk) => {
    if (body.aborted) return
    body.bytes += chunk.length
    if (body.bytes > limit) {
      body.aborted = true
      const err = new Error(`Solr response exceeded ${limit} bytes`)
      err.code = 'ERESPONSETOOLARGE'
      reject(err)
      req.destroy(err)
      return
    }
    chunks.push(chunk)
  })
  body.text = () => Buffer.concat(chunks, body.bytes).toString('utf8')
  return body
}

const snippet = (text) => (text.length > 500 ? text.slice(0, 500) + '...' : text)

function subQuery (reqObj, options, body, timeoutMs) {
  return retryOnStaleSocket(() => new Promise((resolve, reject) => {
    const req = reqObj.request(options, (res) => {
      const received = collectBody(res, req, reject)
      res.on('end', () => {
        if (received.aborted) return
        const rawData = received.text()
        // Only overload statuses are turned into rejections here. Solr reports ordinary
        // query errors in a JSON body (often with a 4xx), and middleware/APIMethodHandler
        // inspects `results.error` to produce its own 400 — rejecting every non-2xx would
        // reroute that into the generic error handler and change existing behavior. 429
        // and 503 are different: there is no useful body, and the caller needs the status
        // to avoid hammering a node that is shedding load. See lib/solrHttpError.js.
        if (res.statusCode === 429 || res.statusCode === 503) {
          reject(solrHttpError(res, rawData))
          return
        }
        try {
          const parsed = JSON.parse(rawData)
          if (parsed && typeof parsed === 'object') parsed[PAGE_BYTES] = received.bytes
          resolve(parsed)
        } catch {
          reject(new Error(`Unable to parse the stream response.`))
        }
      })
      res.on('error', (err) => {
        reject(new Error(`Unable to receive a response. ${err}`))
      })
    })
    armTimeout(req, timeoutMs, reject)
    req.on('error', (err) => {
      reject(requestError(req, err))
    })
    req.write(body)
    req.end()
  }))
}

module.exports = declare([EventEmitter], {
  constructor: function (url, options) {
    debug('Instantiate SOLRjs Client at ' + url)
    this.url = url
    this.options = options
    this.agent = undefined
  },

  setAgent: function (agent) {
    this.agent = agent
  },

  setHeaders: function (headers) {
    this.customHeaders = headers
  },
  // Page sizing for streaming (downloads).
  //
  // streamChunkSize is the FIRST page's row count; after that each page is sized from the
  // previous one's bytes per row so it lands near streamTargetPageBytes, between 1 and
  // streamMaxChunkSize rows (Solr cursors allow rows to change between pages). Rows vary
  // ~1000x in size: a genome_sequence row is a whole contig (a few KB for a draft, 4-10 MB
  // for a complete chromosome), a subsystem row is ~200 bytes. A fixed row count is either
  // slow for small rows (2000 made a 200k-row download 100 sequential requests, measured 4x
  // slower than 25,000-row cursor paging on alpha) or unbounded in memory for large ones.
  // middleware/APIMethodHandler sets these per collection from config.
  streamChunkSize: 25000,
  streamMaxChunkSize: 25000,
  streamTargetPageBytes: 32 * 1024 * 1024,
  maxStreamSize: 250000,

  // Rows for the next page, from the page just received.
  _nextPageRows: function (pageBytes, pageDocs, currentRows) {
    const max = Math.max(1, Number(this.streamMaxChunkSize) || 25000)
    if (!pageBytes || !pageDocs) return Math.min(currentRows, max)
    const perRow = pageBytes / pageDocs
    const target = Number(this.streamTargetPageBytes) || 32 * 1024 * 1024
    return Math.max(1, Math.min(max, Math.floor(target / perRow)))
  },

  // Stream a query as a cursor walk: emits a metadata header document, then every doc, then
  // 'end'. The next page is requested BEFORE the current page's docs are emitted, so Solr
  // works on page N+1 while page N is being serialized and written (at most one page ahead).
  _streamQuery: function (query, stream, callback, currentCount, totalReqLimit) {
    totalReqLimit = Number(totalReqLimit)
    if (!limitRe.test(query)) query += `&rows=${totalReqLimit}`
    const firstRows = Math.max(1, Number(this.streamChunkSize) || 25000)

    const parsedUrl = new URL(this.url)
    const [reqObj, reqOpts] = getMethodAndAuthFromURL(this.url, this.agent)
    const requestOptions = {
      ...reqOpts,
      method: 'POST',
      headers: {
        accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': userAgent(),
        ...this.customHeaders
      },
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: `${parsedUrl.pathname}/select`
    }
    const fetchPage = (cursorMark, rows) => {
      // Cursor marks are base64 and may contain '+', which form decoding turns into a space.
      const qbody = `${query.replace(limitRe, `&rows=${rows}`)}&start=0&wt=json&cursorMark=${encodeURIComponent(cursorMark)}`
      debug(`Stream call: ${qbody}`)
      const p = subQuery(reqObj, requestOptions, qbody, this.timeout)
      p.catch(() => {}) // awaited below; never an unhandled rejection while a page is emitted
      return p
    }
    const finish = () => {
      stream.emit('end')
      callback()
    }

    const run = async () => {
      let cursorMark = '*'
      let rows = Math.min(firstRows, totalReqLimit)
      let pending = fetchPage(cursorMark, Math.max(rows, 1))
      for (;;) {
        const data = await pending
        if (cursorMark === '*') {
          if (!data.response) {
            debug('No Response Body')
            return finish()
          }
          const header = { response: {} }
          if (data.responseHeader) header.responseHeader = data.responseHeader
          Object.keys(data.response).forEach((key) => {
            if (key !== 'docs') header.response[key] = data.response[key]
          })
          stream.emit('data', header)
        }
        if (data.response && data.response.numFound < totalReqLimit) {
          totalReqLimit = data.response.numFound
        }
        const docs = (data.response && data.response.docs) || []
        const n = Math.max(0, Math.min(docs.length, totalReqLimit - currentCount))
        const next = data.nextCursorMark
        const more = n > 0 && next && next !== cursorMark && currentCount + n < totalReqLimit
        if (more) {
          rows = Math.min(this._nextPageRows(data[PAGE_BYTES], docs.length, rows), totalReqLimit - (currentCount + n))
          debug(`stream page: ${docs.length} docs, ${data[PAGE_BYTES]} bytes; next rows=${rows}`)
          pending = fetchPage(next, rows) // prefetch before emitting this page
        }
        for (let i = 0; i < n; i++) stream.emit('data', docs[i])
        currentCount += n
        if (!more) return finish()
        cursorMark = next
      }
    }
    run().catch((err) => {
      console.error(`Unable to complete stream query: ${err}`)
      finish()
    })
  },

  stream: function (query, options) {
    return new Promise((resolve, reject) => {
      var _self = this
      var limitMatch = query.match(limitRe)
      var totalReqLimit = this.maxStreamSize

      if (limitMatch && limitMatch[2] !== '') {
        totalReqLimit = Number(limitMatch[2])
      }

      const es = new Readable(function (count, callback) {
        _self._streamQuery(query, this, callback, 0, totalReqLimit)
      })

      resolve({ stream: es })
    })
  },

  query: function (query, options) {
    return retryOnStaleSocket(() => new Promise((resolve, reject) => {
      const parsedUrl = new URL(this.url)
      const qbody = `${query}&wt=json`
      debug(`Query call: ${qbody} `)
      // debug(`${parsedUrl.host}/${parsedUrl.path}/select?${qbody}`)

	const [reqObj, reqOpts] = getMethodAndAuthFromURL(this.url, this.agent)

	// console.log(`${reqObj.globalAgent.protocol} and ${JSON.stringify(reqOpts)}`);
	const req = reqObj.request({
	    ...reqOpts,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': userAgent(),
          ...this.customHeaders
        },
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: `${parsedUrl.pathname}/select`
      }, (res) => {
        const received = collectBody(res, req, reject)
        res.on('end', () => {
          if (received.aborted) return
          const rawResponseData = received.text()
          // Overload statuses reject with the code intact; see the matching comment in
          // subQuery(). Other non-2xx responses keep resolving with their parsed body so
          // middleware/APIMethodHandler's `results.error` handling is unchanged.
          if (res.statusCode === 429 || res.statusCode === 503) {
            reject(solrHttpError(res, rawResponseData))
            return
          }
          try {
            const parsed = JSON.parse(rawResponseData)
            resolve(parsed)
          } catch {
            reject(new Error(`Unable to parse the query response. ${snippet(rawResponseData)}`))
          }
        })
        res.on('error', (err) => {
          reject(new Error(`Unable to receive a response. ${err}`))
        })
      })
      // Per-call `options.timeout` overrides the client-level `this.timeout`.
      armTimeout(req, (options && options.timeout) || this.timeout, reject)
      req.on('error', (err) => {
        reject(requestError(req, err))
      })
      req.write(qbody)
      req.end()
    }))
  },

  get: function (id) {
    return retryOnStaleSocket(() => new Promise((resolve, reject) => {
      let prop = 'id'
      if ((id instanceof Array) && (id.length > 0)) {
        if (id.length === 1) {
          id = encodeURIComponent(id[0])
        } else {
          prop = 'ids'
          id = id.map((i) => {
            return encodeURIComponent(i)
          }).join(',')
        }
      } else {
        id = encodeURIComponent(id)
      }

      const [reqObj, reqOpts] = getMethodAndAuthFromURL(this.url, this.agent)

      debug(`GET call: ${sanitizeUrl(this.url)}/get?${prop}=${id}`)
      const req = reqObj.get(`${this.url}/get?${prop}=${id}`, {
          headers: {
          accept: 'application/json',
          'User-Agent': userAgent(),
          ...this.customHeaders
        },
	  ...reqOpts,

      }, (res) => {
        const received = collectBody(res, req, reject)
        res.on('end', () => {
          if (received.aborted) return
          const rawResponseData = received.text()
          if (res.statusCode === 429 || res.statusCode === 503) {
            reject(solrHttpError(res, rawResponseData))
            return
          }
          try {
            const parsed = JSON.parse(rawResponseData)
            resolve(parsed)
          } catch {
            reject(new Error(`Unable to parse the get response. ${snippet(rawResponseData)}`))
          }
        })
        res.on('error', (err) => {
          reject(new Error(`Unable to receive a response. ${err}`))
        })
      })
      armTimeout(req, this.timeout, reject)
      req.on('error', (err) => {
        reject(requestError(req, err))
      })
    }))
  },

  getSchema: function () {
    return retryOnStaleSocket(() => new Promise((resolve, reject) => {
      debug(`Schema call: ${sanitizeUrl(this.url)}/schema`)
      const req = Http.get(`${this.url}/schema`, {
        headers: {
          accept: 'application/json'
        },
        agent: this.agent
      }, (res) => {
        const received = collectBody(res, req, reject)
        res.on('end', () => {
          if (received.aborted) return
          const rawResponseData = received.text()
          if (res.statusCode === 429 || res.statusCode === 503) {
            reject(solrHttpError(res, rawResponseData))
            return
          }
          try {
            const parsed = JSON.parse(rawResponseData)
            resolve(parsed)
          } catch {
            reject(new Error(`Unable to parse the schema response. ${snippet(rawResponseData)}`))
          }
        })
        res.on('error', (err) => {
          reject(new Error(`Unable to receive a response. ${err}`))
        })
      })
      armTimeout(req, this.timeout, reject)
      req.on('error', (err) => {
        reject(requestError(req, err))
      })
    }))
  }
})

// Exported for tests only — see tests/test-util/test.solrTimeout.spec.js. armTimeout is
// a module-private function, but the "timeout: 0 disables the deadline" property cannot be
// asserted behaviorally without leaving a request pending forever, which would keep mocha
// alive (the suite runs without --exit).
module.exports._testables = { armTimeout, requestError, retryOnStaleSocket }
