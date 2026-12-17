/**
 * routes/distributedQueryRouter.js must not be mounted.
 *
 * Its POST / ran caller-supplied Solr queries against any configured collection with
 * no permission filter and no SolrQuerySanitizer. On alpha, one anonymous request
 * returned a private genome. app.js starts a listener on require, so this checks the
 * source rather than the running app.
 */
const assert = require('chai').assert
const fs = require('fs')
const path = require('path')

describe('distributed-query test harness is not mounted', function () {
  const app = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8')
  // ignore comments, which explain why it is absent
  const code = app.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')

  it('app.js does not require distributedQueryRouter', function () {
    assert.notMatch(code, /require\(['"]\.\/routes\/distributedQueryRouter['"]\)/)
  })

  it('app.js does not mount /test/distributed-query', function () {
    assert.notInclude(code, '/test/distributed-query')
  })
})
