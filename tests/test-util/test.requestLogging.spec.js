const assert = require('chai').assert
const notFoundHandler = require('../../lib/requestLogging')
const { notFoundLine } = notFoundHandler

// The 404 handler used to console.error the whole request object: hundreds of lines per
// hit, including the Authorization header. These pin the one-line, header-free form.
describe('notFoundHandler', function () {
  const TOKEN = 'un=someone@patricbrc.org|tokenid=abc|sig=SECRETSIG'
  const req = () => ({
    method: 'GET',
    originalUrl: '/wp-admin/setup.php?http_authorization=' + encodeURIComponent(TOKEN) + '&x=1',
    headers: { authorization: TOKEN, cookie: 'session=SECRETCOOKIE', 'x-request-id': 'plum-abc123' }
  })

  function capture (fn) {
    const orig = console.error
    const out = []
    console.error = (...args) => out.push(args)
    try { fn() } finally { console.error = orig }
    return out
  }

  it('logs exactly one string argument on one line', function () {
    const res = { setHeader () {}, status () {}, send () {}, end () {} }
    const out = capture(() => notFoundHandler(req(), res, () => {}))
    assert.lengthOf(out, 1)
    assert.lengthOf(out[0], 1, 'must not pass the request object to console.error')
    assert.isString(out[0][0])
    assert.notInclude(out[0][0], '\n')
  })

  it('never includes headers, the token, or the query string', function () {
    const line = notFoundLine(req())
    assert.notInclude(line, 'SECRETSIG')
    assert.notInclude(line, 'SECRETCOOKIE')
    assert.notInclude(line, 'http_authorization')
    assert.notInclude(line, '?')
  })

  it('records method, path and request id', function () {
    const line = notFoundLine(req())
    assert.match(line, /404 no route: GET \/wp-admin\/setup\.php rid=plum-abc123$/)
  })

  it('neutralises newlines and caps the path length', function () {
    const line = notFoundLine({ method: 'GET', originalUrl: '/a\r\nINJECTED' + 'x'.repeat(1000), headers: {} })
    assert.notInclude(line, '\n')
    assert.isBelow(line.length, 400)
  })

  it('tolerates a bare request', function () {
    assert.match(notFoundLine({}), /404 no route: - {2}rid=-$/)
  })

  it('still answers 404 JSON', function () {
    const got = {}
    const res = {
      setHeader: (k, v) => { got[k] = v },
      status: (c) => { got.status = c },
      send: (b) => { got.body = b },
      end: () => { got.ended = true }
    }
    capture(() => notFoundHandler(req(), res, () => {}))
    assert.equal(got.status, 404)
    assert.equal(got['Content-Type'], 'application/json')
    assert.deepEqual(got.body, { status: 404, message: 'Not Found' })
    assert.isTrue(got.ended)
  })
})

describe('redactUrl (access-log :url)', function () {
  const { redactUrl } = require('../../lib/requestLogging')

  it('redacts http_authorization wherever it appears', function () {
    assert.equal(redactUrl('/jbrowse/genome/1.2/refseqs?http_authorization=un%3Dx%7Csig%3DS'),
      '/jbrowse/genome/1.2/refseqs?http_authorization=REDACTED')
    assert.equal(redactUrl('/genome/?eq(a,b)&http_authorization=T&http_accept=x'),
      '/genome/?eq(a,b)&http_authorization=REDACTED&http_accept=x')
  })

  it('is case-insensitive and also covers a bare authorization param', function () {
    assert.equal(redactUrl('/x?HTTP_AUTHORIZATION=T'), '/x?HTTP_AUTHORIZATION=REDACTED')
    assert.equal(redactUrl('/x?a=1&authorization=T'), '/x?a=1&authorization=REDACTED')
  })

  it('leaves other parameters and lookalikes alone', function () {
    const u = '/genome/?eq(genome_name,authorization)&http_accept=application/json&x_authorization_note=1'
    assert.equal(redactUrl(u), u)
  })
})

describe('solrRejectLine', function () {
  const { solrRejectLine } = require('../../lib/requestLogging')
  const TOKEN = 'un=someone@patricbrc.org|tokenid=abc|sig=SECRETSIG'
  const req = {
    url: '/?eq(genome_id,1.2)&http_authorization=' + encodeURIComponent(TOKEN),
    call_collection: 'genome_feature',
    user: 'someone@patricbrc.org',
    headers: { authorization: TOKEN, cookie: 'session=SECRETCOOKIE', 'x-request-id': 'grape-1' }
  }
  const results = { responseHeader: { status: 400 }, error: { code: 400, msg: 'undefined field foo\nline2' } }

  it('is one line with no headers or token', function () {
    const line = solrRejectLine(req, results)
    assert.notInclude(line, '\n')
    assert.notInclude(line, 'SECRETSIG')
    assert.notInclude(line, 'SECRETCOOKIE')
    assert.include(line, 'http_authorization=REDACTED')
  })

  it('records status, collection, user, rid and the Solr message', function () {
    const line = solrRejectLine(req, results)
    assert.include(line, 'status=400')
    assert.include(line, 'collection=genome_feature')
    assert.include(line, 'user=someone@patricbrc.org')
    assert.include(line, 'rid=grape-1')
    assert.include(line, 'msg="undefined field foo line2"')
  })

  it('caps a huge URL and tolerates a bare request', function () {
    assert.isBelow(solrRejectLine({ url: '/?' + 'x'.repeat(100000) }, {}).length, 2700)
    assert.match(solrRejectLine({}, undefined), /user=<unauth> rid=- msg="" url=$/)
  })
})

// The site that dumped every header on a Solr 400 must stay a single string argument.
describe('APIMethodHandler Solr-error logging', function () {
  it('does not pass req.headers to console', function () {
    const src = require('fs').readFileSync(require.resolve('../../middleware/APIMethodHandler'), 'utf8')
    assert.notMatch(src, /console\.\w+\([^)]*req\.headers/)
    assert.include(src, 'console.error(solrRejectLine(req, results))')
  })
})
