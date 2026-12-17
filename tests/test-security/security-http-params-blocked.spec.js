/**
 * http-params must REFUSE query text its XSS guard rejects, never drop it.
 *
 * A GET query string carrying RQL has no `=`, so the whole RQL expression is the
 * "parameter name" the guard inspects. Dropping it removed the client's filter and the
 * request ran unfiltered: a GenomeGroup path with an apostrophe returned every genome.
 */
const assert = require('chai').assert
const httpParams = require('../../middleware/http-params')

function run (url) {
  const req = { url, headers: {} }
  const res = {
    statusCode: null,
    body: null,
    status (c) { this.statusCode = c; return this },
    json (b) { this.body = b; return this }
  }
  let nexted = false
  httpParams(req, res, () => { nexted = true })
  return { req, res, nexted }
}

describe('http-params blocked query text', function () {
  for (const [label, url] of [
    ['bare apostrophe in an RQL value', "/genome/?in(genome_id,GenomeGroup(%2Fu%2Fhome%2FGenome%20Groups%2Fbob's%20genomes))"],
    ['bare apostrophe in eq()', "/genome_feature/?eq(product,GTP%203',8-cyclase)"],
    ['bare double quote', '/genome/?eq(genome_name,"x")'],
    ['bare < or >', '/genome/?eq(product,a<b)'],
    ['semicolon', '/genome/?eq(product,a;b)']
  ]) {
    it(`400, not an unfiltered request: ${label}`, function () {
      const { res, nexted } = run(url)
      assert.isFalse(nexted, 'must not continue without the filter')
      assert.equal(res.statusCode, 400)
      assert.match(res.body.message, /percent-encoded/)
      assert.notInclude(res.body.message, 'bob', 'must not echo the input')
    })
  }

  it('correctly encoded RQL passes through unchanged', function () {
    const { req, nexted } = run('/genome_feature/?eq(product,%22GTP%203%27%2C8-cyclase%22)&limit(1)')
    assert.isTrue(nexted)
    assert.include(req._parsedUrl.query, 'eq(product,%22GTP%203%27%2C8-cyclase%22)')
  })

  it('ordinary http_* parameters still work', function () {
    const { req, nexted } = run('/genome/?eq(genome_id,83332.12)&http_download=true')
    assert.isTrue(nexted)
    assert.equal(req.headers.download, 'true')
  })
})
