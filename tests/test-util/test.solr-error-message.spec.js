/**
 * Solr errors reach clients as a short, actionable message: no Java classes, internal
 * shard URLs or grammar dumps (lib/solrErrorMessage.js, used by APIMethodHandler).
 */
const assert = require('chai').assert
const { solrErrorMessage } = require('../../lib/solrErrorMessage')

describe('solrErrorMessage', function () {
  it('keeps the actionable part of a remote-shard error and drops hosts and Java classes', function () {
    const m = solrErrorMessage({
      msg: 'Error from server at https://butternut.cels.anl.gov:15983/solr/genome_sequence_shard9_replica_t101/select: ' +
        'java.io.IOException: java.io.IOException: --> https://balsam.cels.anl.gov:15883/solr:' +
        "no field name specified in query and no default specified via 'df' param"
    })
    assert.equal(m, 'no field name specified in query and no default specified via df param')
    assert.notMatch(m, /cels\.anl\.gov|java\.|IOException|https?:/)
  })

  it('passes a plain message through', function () {
    assert.equal(solrErrorMessage({ msg: 'undefined field nosuchfield' }), 'undefined field nosuchfield')
  })

  it('cuts a grammar dump at "Was expecting"', function () {
    const m = solrErrorMessage({ msg: "org.apache.solr.search.SyntaxError: Cannot parse 'product:(abc': Encountered \"<EOF>\" at line 1, column 12.\nWas expecting one of:\n    <AND> ...\n    <OR> ..." })
    assert.equal(m, 'Cannot parse product:(abc: Encountered EOF at line 1, column 12.')
  })

  it('never returns markup and stays short', function () {
    const m = solrErrorMessage({ msg: 'undefined field <script>alert(1)</script>' + 'x'.repeat(500) })
    assert.notMatch(m, /[<>"'&]/)
    assert.isAtMost(m.length, 200)
  })

  it('has a fallback for an empty error', function () {
    assert.equal(solrErrorMessage({}), '{}')
    assert.equal(solrErrorMessage(null), 'the search backend rejected the query')
  })
})
