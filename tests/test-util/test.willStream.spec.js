const assert = require('chai').assert
const { willStream, checkIfStreaming } = require('../../middleware/stream')

// DistributedQuery classifies requests with willStream() before checkIfStreaming runs,
// so the predicate and the middleware must agree exactly.
describe('stream.willStream()', function () {
  const cases = [
    [{ call_method: 'query', isDownload: true, headers: { accept: 'application/json' } }, true],
    [{ call_method: 'query', isDownload: true, headers: { accept: 'text/csv' } }, true],
    [{ call_method: 'query', isDownload: true, headers: {} }, true],
    [{ call_method: 'query', isDownload: true, headers: { accept: 'application/vnd.openxmlformats' } }, false],
    [{ call_method: 'query', isDownload: false, headers: { accept: 'application/json' } }, false],
    [{ call_method: 'get', isDownload: true, headers: { accept: 'application/json' } }, false]
  ]

  cases.forEach(([req, expected], i) => {
    it(`case ${i}: ${JSON.stringify(req)} -> ${expected}`, function () {
      assert.equal(willStream(req), expected)
      const r = { ...req, headers: { ...req.headers } }
      checkIfStreaming(r, {}, () => {})
      assert.equal(r.call_method === 'stream', expected, 'checkIfStreaming must agree')
    })
  })
})
