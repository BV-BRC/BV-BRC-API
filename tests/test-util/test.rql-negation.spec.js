/**
 * RQL negation must be self-contained so it works nested inside or().
 *
 * not(x) used to emit a bare `NOT x` and ne(f,v) a bare `!f:v`. Lucene only adds the
 * match-all a pure negation needs at the top level; nested in an or() a bare negation
 * becomes a MUST_NOT on the whole group. Measured on alpha (2026-12-08), on a set of one
 * HA contig plus one unlabelled contig:
 *   or(in(segment,(HA)),not(exists(segment)))         0 rows, 2 correct
 *   or(eq(segment,HA),ne(genome_id,<the HA genome>))  0 rows, 2 correct
 */
const assert = require('chai').assert
const Rql = require('../../lib/solrjs/rql')
const { parseTaxonomicFilter } = require('../../lib/joinResolver')

const q = (rql) => Rql(rql).toSolr({ defaultLimit: 25, collection: 'genome_sequence' }).replace(/&rows=\d+$/, '')

describe('RQL negation', function () {
  it('not() is self-contained', function () {
    assert.equal(q('not(exists(segment))'), '&q=(*:* NOT segment:*)')
  })

  it('not() nested in or() keeps the positive branch', function () {
    assert.equal(q('or(in(segment,(HA)),not(exists(segment)))'),
      '&q=((segment:(HA)) OR (*:* NOT segment:*))')
  })

  it('ne() is self-contained, alone and nested', function () {
    assert.equal(q('ne(a,1)'), '&q=(*:* -a:1)')
    assert.equal(q('or(eq(x,1),ne(genome_status,Deprecated))'),
      '&q=(x:1 OR (*:* -genome_status:Deprecated))')
  })

  it('and() with a negation still means "and not"', function () {
    assert.equal(q('and(eq(x,1),ne(genome_status,Deprecated))'),
      '&q=(x:1 AND (*:* -genome_status:Deprecated))')
  })

  it('the website anchored form still works unchanged', function () {
    assert.equal(q('and(eq(sequence_id,*),not(exists(segment)))'),
      '&q=(sequence_id:* AND (*:* NOT segment:*))')
  })

  it('no bare negation survives inside a group', function () {
    for (const rql of ['or(eq(a,1),not(eq(b,2)))', 'or(eq(a,1),ne(b,2))', 'and(or(ne(a,1),eq(b,2)),eq(c,3))']) {
      assert.notMatch(q(rql), /\((?:NOT |!)|OR (?:NOT |!)|AND !/, rql)
    }
  })

  describe('joinResolver keeps recognising the deprecated exclusion', function () {
    // genome(eq(taxon_lineage_ids,N),ne(genome_status,Deprecated)) is the shape the
    // taxonomic rewrite exists for. If ne()'s output and TAXONOMIC_RE drift apart, the
    // rewrite silently stops and broad taxa fall back to the genome_id path (join_too_broad).
    it('accepts the new ne() form', function () {
      assert.deepEqual(parseTaxonomicFilter('(taxon_lineage_ids:2955291 AND (*:* -genome_status:Deprecated))'),
        { taxonId: '2955291', excludeStatus: 'Deprecated' })
    })

    it('matches exactly what genome() now emits', function () {
      const solr = Rql('genome(eq(taxon_lineage_ids,2955291),ne(genome_status,Deprecated))')
        .toSolr({ defaultLimit: 25, collection: 'genome_sequence' })
      const filter = decodeURIComponent(solr.match(/fromIndex=genome[^}]*\}([^&]*)/)[1])
      assert.deepEqual(parseTaxonomicFilter(filter), { taxonId: '2955291', excludeStatus: 'Deprecated' })
    })

    it('still accepts the older forms', function () {
      assert.equal(parseTaxonomicFilter('(taxon_lineage_ids:2 AND !genome_status:Deprecated)').excludeStatus, 'Deprecated')
      assert.equal(parseTaxonomicFilter('taxon_lineage_ids:2 AND -genome_status:Deprecated').excludeStatus, 'Deprecated')
    })
  })
})
