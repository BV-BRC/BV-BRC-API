/**
 * RQL range operators: gt/ge/lt/le, the FIQL shorthand, and between().
 *
 * The legacy emitter had the Solr brackets SWAPPED ([ ] inclusive, { } exclusive):
 * gt behaved as >=, ge as >, lt as <=, le as <. Clients depend on that, so the fix is
 * behind config rql.strictRangeOperators (default off). These tests pin BOTH modes and
 * the switch between them; the old string assertions in lib/solrjs/rql.test.js pinned
 * the swap as if it were intended, which is how it survived.
 *
 * The live counterpart, which checks each operator against a Solr-format count on real
 * data, is scripts/verify-range-operators.js.
 *
 * Offline.
 */
const assert = require('chai').assert
const Rql = require('../../lib/solrjs/rql')

const q = (rql) => decodeURIComponent(Rql(rql).toSolr({ defaultLimit: 25 }).match(/(?:^|&)q=([^&]*)/)[1])
const withMode = (strict, fn) => () => {
  const before = Rql.strictRangeOperators()
  Rql.setStrictRangeOperators(strict)
  try { fn() } finally { Rql.setStrictRangeOperators(before) }
}

describe('RQL range operators (Docs/RQL_RANGE_OPERATORS.md)', function () {
  it('defaults to legacy (strictRangeOperators off)', function () {
    assert.isFalse(Rql.strictRangeOperators())
  })

  describe('strict: mathematical meaning', function () {
    const cases = [
      ['gt(f,8)', 'f:{8 TO *}', '> 8'],
      ['ge(f,8)', 'f:[8 TO *]', '>= 8'],
      ['lt(f,8)', 'f:{* TO 8}', '< 8'],
      ['le(f,8)', 'f:[* TO 8]', '<= 8'],
      ['f>8', 'f:{8 TO *}', 'FIQL >'],
      ['f>=8', 'f:[8 TO *]', 'FIQL >='],
      ['f<8', 'f:{* TO 8}', 'FIQL <'],
      ['f<=8', 'f:[* TO 8]', 'FIQL <='],
      ['f=gt=8', 'f:{8 TO *}', 'FIQL =gt='],
      ['f=le=8', 'f:[* TO 8]', 'FIQL =le=']
    ]
    for (const [rql, solr, label] of cases) {
      it(`${label}: ${rql} -> ${solr}`, withMode(true, () => assert.equal(q(rql), solr)))
    }
    it('dates', withMode(true, () => {
      assert.equal(q('gt(completion_date,date:2020-01-01T00:00:00Z)'), 'completion_date:{2020-01-01T00:00:00.000Z TO *}')
      assert.equal(q('le(completion_date,date:2020-01-01T00:00:00Z)'), 'completion_date:[* TO 2020-01-01T00:00:00.000Z]')
    }))
    it('inside genome() joins', withMode(true, () => {
      const solr = Rql('genome(gt(collection_year,2000),lt(collection_year,2020))').toSolr({ defaultLimit: 25 })
      assert.include(solr, '(collection_year:{2000 TO *} AND collection_year:{* TO 2020})')
    }))
  })

  describe('legacy: the swapped brackets, kept bit-for-bit until the switch is on', function () {
    const cases = [
      ['gt(f,8)', 'f:[8 TO *]'],
      ['ge(f,8)', 'f:{8 TO *}'],
      ['lt(f,8)', 'f:[* TO 8]'],
      ['le(f,8)', 'f:{* TO 8}'],
      ['f>=8', 'f:{8 TO *}']
    ]
    for (const [rql, solr] of cases) {
      it(`${rql} -> ${solr}`, withMode(false, () => assert.equal(q(rql), solr)))
    }
  })

  describe('between() is inclusive in both modes (the migration target for clients)', function () {
    for (const strict of [false, true]) {
      const mode = strict ? 'strict' : 'legacy'
      it(`${mode}: closed, open-upper, open-lower`, withMode(strict, () => {
        assert.equal(q('between(f,2,8)'), 'f:[2 TO 8]')
        assert.equal(q('between(f,8,*)'), 'f:[8 TO *]')
        assert.equal(q('between(f,*,8)'), 'f:[* TO 8]')
      }))
    }
  })

  describe('the API\'s own range queries do not depend on the switch', function () {
    // routes/JBrowse.js overlap clause and scripts/replay-queries.js used lt/gt; both now
    // use between() so flipping the switch cannot move them.
    const fs = require('fs')
    const path = require('path')
    for (const f of ['routes/JBrowse.js', 'scripts/replay-queries.js']) {
      it(f, function () {
        const src = fs.readFileSync(path.join(__dirname, '../..', f), 'utf8')
          .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
        assert.notMatch(src, /['"(,](gt|ge|lt|le)\(/, 'emit between() for an inclusive bound instead')
      })
    }
  })

  describe('/capabilities', function () {
    const { capabilities } = require('../../lib/capabilities')
    it('omits rql_strict_range in legacy mode', withMode(false, () => {
      assert.notInclude(capabilities().features, 'rql_strict_range')
    }))
    it('lists rql_strict_range in strict mode', withMode(true, () => {
      assert.include(capabilities().features, 'rql_strict_range')
    }))
  })
})
