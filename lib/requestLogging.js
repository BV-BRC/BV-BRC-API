// Request-logging helpers: the terminal 404 handler and access-log URL redaction.
//
// notFoundHandler: terminal 404 for requests no router matched.
//
// It used to be `console.error('Unable to find router.', req)`, which dumped the whole
// IncomingMessage -- hundreds of lines per request, INCLUDING every header. Two problems:
//
//   * Volume. Scanners and typos hit this constantly. On production (2026-12-16) the
//     p3-api error logs had reached 46-55 GB per worker, and in a sampled 20 MB about
//     647k lines were these dumps. That helped fill /disks on elm to 100%.
//   * Credentials. A request carrying an Authorization header (or a cookie) to a
//     wrong path wrote the token to the log in full.
//
// Now: one line, no headers, query string stripped (a query can carry a token via
// http_authorization). The access log already records the request itself.

function notFoundLine (req) {
  const url = String((req && (req.originalUrl || req.url)) || '')
  const path = url.split('?')[0].slice(0, 300).replace(/[\r\n]/g, ' ')
  const method = (req && req.method) || '-'
  const rid = (req && ((req.headers && req.headers['x-request-id']) || req.requestId)) || '-'
  return `[${new Date().toISOString()}] 404 no route: ${method} ${path} rid=${rid}`
}

function notFoundHandler (req, res, next) {
  console.error(notFoundLine(req))
  res.setHeader('Content-Type', 'application/json')
  res.status(404)
  res.send({
    'status': 404,
    'message': 'Not Found'
  })
  res.end()
}

// For the access log's :url. JBrowse (and other GET clients) send the user's token as
// ?http_authorization=..., and morgan's built-in :url logged it verbatim: on production
// 2026-12-16 the last 1 GB of p3-api-web's log alone held 283 such lines. Redact the value.
function redactUrl (url) {
  return String(url || '').replace(/([?&](?:http_)?authorization=)[^&#]*/gi, '$1REDACTED')
}

// For a query Solr answered with an error object (usually a 400). This used to be
// console.error(url, req.headers, results): every header -- Authorization and Cookie
// included -- plus the whole Solr response, ~40 lines per rejected query. On production
// p3-api-web's error logs held Authorization lines from it on 2026-12-17, after #319 had
// fixed the 404 dump. Now one line: redacted, capped URL, request id, collection, user,
// and Solr's own message.
function oneLine (s, max) {
  return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, max)
}

function solrRejectLine (req, results) {
  const r = req || {}
  const err = (results && results.error) || {}
  const rid = (r.headers && r.headers['x-request-id']) || r.requestId || '-'
  const user = r.user ? oneLine(r.user, 100) : '<unauth>'
  return `[${new Date().toISOString()}] Solr rejected query: status=${err.code || '-'}` +
    ` collection=${r.call_collection || '-'} user=${user} rid=${oneLine(rid, 100)}` +
    ` msg=${JSON.stringify(oneLine(err.msg, 500))}` +
    ` url=${oneLine(redactUrl(r.originalUrl || r.url), 2000)}`
}

module.exports = notFoundHandler
module.exports.notFoundLine = notFoundLine
module.exports.redactUrl = redactUrl
module.exports.solrRejectLine = solrRejectLine
