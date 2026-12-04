/**
 * http_filename: client-chosen download names (lib/downloadFilename.js +
 * middleware/http-params.js). Offline.
 */
const assert = require('chai').assert
const contentDisposition = require('content-disposition')
const { downloadFilename, sanitizeFilename } = require('../../lib/downloadFilename')
const httpParams = require('../../middleware/http-params')

const req = (name, collection = 'genome_feature') => ({ call_collection: collection, downloadFilename: name })

describe('download filenames', function () {
  describe('default (no http_filename)', function () {
    it('keeps the historical BVBRC_<collection>.<ext> name byte for byte', function () {
      assert.equal(downloadFilename(req(undefined), '.txt'), 'BVBRC_genome_feature.txt')
      assert.equal(downloadFilename(req(undefined, 'genome'), '.gbk'), 'BVBRC_genome.gbk')
    })
  })

  describe('client extension handling', function () {
    it('keeps an extension the format legitimately uses, as the dialog showed it', function () {
      assert.equal(downloadFilename(req('my_table.tsv'), '.txt'), 'my_table.tsv')
      assert.equal(downloadFilename(req('proteins.faa'), '.fasta'), 'proteins.faa')
      assert.equal(downloadFilename(req('genes.FNA'), '.fasta'), 'genes.FNA')
      assert.equal(downloadFilename(req('ann.gff3'), '.gff'), 'ann.gff3')
    })

    it('appends the server extension when the client gave none', function () {
      assert.equal(downloadFilename(req('my table'), '.csv'), 'my table.csv')
    })

    it('never ends in an extension outside the allowlist (reflected file download)', function () {
      assert.equal(downloadFilename(req('setup.bat'), '.txt'), 'setup.bat.txt')
      assert.equal(downloadFilename(req('invoice.exe'), '.fasta'), 'invoice.exe.fasta')
      assert.equal(downloadFilename(req('page.html'), '.csv'), 'page.html.csv')
      // an allowed extension of a DIFFERENT format is not allowed here
      assert.equal(downloadFilename(req('x.faa'), '.txt'), 'x.faa.txt')
    })
  })

  describe('sanitisation', function () {
    it('flattens path separators to _, as the website does', function () {
      assert.equal(downloadFilename(req('results/run1/proteins.faa'), '.fasta'), 'results_run1_proteins.faa')
      assert.equal(downloadFilename(req('../../etc/passwd'), '.txt'), '_.._etc_passwd.txt')
      assert.equal(downloadFilename(req('C:\\temp\\x.tsv'), '.txt'), 'C__temp_x.tsv')
      assert.equal(downloadFilename(req('/home/alice/flu.tsv'), '.txt'), '_home_alice_flu.tsv')
      // no separator survives, so a path can never reach the header
      assert.notMatch(downloadFilename(req('a/b\\c/../d'), '.txt'), /[\\/]/)
    })

    it('replaces reserved and control characters', function () {
      assert.equal(sanitizeFilename('a:b*c?d"e<f>g|h%i&j=k;l,m'), 'a_b_c_d_e_f_g_h_i_j_k_l_m')
      assert.equal(sanitizeFilename('line\r\nbreak'), 'line__break')
    })

    it('strips bidi overrides that disguise an extension', function () {
      // "report<RLO>txt.exe" displays as "reportexe.txt"
      assert.equal(downloadFilename(req('report\u202Etxt.exe'), '.txt'), 'reporttxt.exe.txt')
    })

    it('drops leading dots and falls back when nothing usable is left', function () {
      assert.equal(downloadFilename(req('.hidden.tsv'), '.txt'), 'hidden.tsv')
      assert.equal(downloadFilename(req('...'), '.txt'), 'BVBRC_genome_feature.txt')
      assert.equal(downloadFilename(req('   '), '.txt'), 'BVBRC_genome_feature.txt')
      assert.equal(downloadFilename(req('.tsv'), '.txt'), 'tsv.txt')
    })

    it('caps the base name at 100 characters, keeping the extension', function () {
      const out = downloadFilename(req('a'.repeat(300) + '.tsv'), '.txt')
      assert.equal(out, 'a'.repeat(100) + '.tsv')
    })

    it('keeps non-ASCII names, which content-disposition encodes safely', function () {
      const name = downloadFilename(req('Grippe_Zürich_株.tsv'), '.txt')
      assert.equal(name, 'Grippe_Zürich_株.tsv')
      const header = contentDisposition(name)
      assert.include(header, "filename*=UTF-8''")
      assert.notMatch(header, /[\r\n]/)
    })
  })

  describe('http-params capture', function () {
    function run (url) {
      const r = { url, headers: {} }
      httpParams(r, {}, () => {})
      return r
    }

    it('captures and decodes http_filename, and keeps it out of the query', function () {
      const r = run('/genome_feature/?eq(genome_id,1.1)&http_download=true&http_filename=my%20proteins.faa')
      assert.equal(r.downloadFilename, 'my proteins.faa')
      assert.notInclude(r.url, 'http_filename')
      assert.notProperty(r.headers, 'filename')
      assert.equal(r.headers.download, 'true')
    })

    it('treats + as a space, as form encoding does', function () {
      assert.equal(run('/x/?http_filename=a+b.tsv').downloadFilename, 'a b.tsv')
    })

    it('ignores an undecodable value rather than throwing', function () {
      const r = run('/x/?http_filename=%E0%A4%A')
      assert.isUndefined(r.downloadFilename)
      assert.notInclude(r.url, 'http_filename')
    })
  })
})
