/**
 * lib/version.js and GET /version.
 *
 * The route tests start the real app in a child process (app.js listens on require, and
 * loading it in-process would leave handles that stall mocha, which runs without --exit).
 * They go through the app on purpose: a test that calls the handler directly passes even
 * when /:dataType/ shadows the route and 404s it, which is the /capabilities lesson.
 */

const { assert } = require('chai')
const { spawn } = require('child_process')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')

const { resolveVersionInfo, sanitize } = require('../../lib/version')

const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'

// A git stub answering from a table keyed by the argument list.
function fakeGit (answers) {
  return (args) => {
    const key = args.join(' ')
    return key in answers ? answers[key] : null
  }
}

describe('lib/version', function () {
  describe('resolveVersionInfo', function () {
    it('reports an exact tag on a tagged checkout', function () {
      const v = resolveVersionInfo({
        env: {},
        pkgVersion: '2.0.0',
        git: fakeGit({
          'describe --tags --always --dirty': 'v2.0.0',
          'describe --tags --exact-match': 'v2.0.0',
          'rev-parse HEAD': SHA
        })
      })
      assert.include(v, { version: '2.0.0', tag: 'v2.0.0', describe: 'v2.0.0', commit: SHA, dirty: false })
      assert.equal(v.node, process.version)
      assert.match(v.started_at, /^\d{4}-\d\d-\d\dT/)
    })

    it('has no tag past a tag, and describe says how far', function () {
      const v = resolveVersionInfo({
        env: {},
        pkgVersion: '2.0.0',
        git: fakeGit({
          'describe --tags --always --dirty': 'v2.0.0-3-g1a2b3c4d',
          'rev-parse HEAD': SHA
        })
      })
      assert.isNull(v.tag)
      assert.equal(v.describe, 'v2.0.0-3-g1a2b3c4d')
      assert.isFalse(v.dirty)
    })

    it('flags a dirty checkout', function () {
      const v = resolveVersionInfo({
        env: {},
        pkgVersion: '2.0.0',
        git: fakeGit({
          'describe --tags --always --dirty': 'v2.0.0-dirty',
          'describe --tags --exact-match': 'v2.0.0',
          'rev-parse HEAD': SHA
        })
      })
      assert.isTrue(v.dirty)
      assert.equal(v.tag, 'v2.0.0')
    })

    it('falls back to package.json without git', function () {
      const v = resolveVersionInfo({ env: {}, pkgVersion: '2.0.0', git: () => null })
      assert.include(v, { version: '2.0.0', tag: null, describe: '2.0.0', commit: null, dirty: false })
    })

    it('uses BVBRC_API_VERSION and BVBRC_API_COMMIT without consulting git', function () {
      let called = false
      const v = resolveVersionInfo({
        env: { BVBRC_API_VERSION: 'v2.1.0', BVBRC_API_COMMIT: SHA.toUpperCase() },
        pkgVersion: '2.1.0',
        git: () => { called = true; return 'should-not-be-used' }
      })
      assert.isFalse(called)
      assert.include(v, { describe: 'v2.1.0', tag: 'v2.1.0', commit: SHA })
    })

    it('does not call an env version a tag unless it is exactly vX.Y.Z', function () {
      const v = resolveVersionInfo({ env: { BVBRC_API_VERSION: 'v2.1.0-4-gabcdef1' }, pkgVersion: '2.1.0', git: () => null })
      assert.isNull(v.tag)
      assert.isNull(v.commit)
    })

    it('ignores a blank BVBRC_API_VERSION', function () {
      const v = resolveVersionInfo({
        env: { BVBRC_API_VERSION: '   ' },
        pkgVersion: '2.0.0',
        git: fakeGit({ 'describe --tags --always --dirty': 'v2.0.0', 'describe --tags --exact-match': 'v2.0.0' })
      })
      assert.equal(v.describe, 'v2.0.0')
    })

    it('sanitizes a hostile tag name and rejects a non-hex commit', function () {
      const v = resolveVersionInfo({
        env: { BVBRC_API_COMMIT: 'main; rm -rf /' },
        pkgVersion: '2.0.0',
        git: fakeGit({
          'describe --tags --always --dirty': 'v2.0.0\r\nX-Injected: yes',
          'describe --tags --exact-match': '<script>alert(1)</script>'
        })
      })
      assert.notMatch(v.describe, /[^A-Za-z0-9._+-]/)
      assert.notMatch(v.tag, /[^A-Za-z0-9._+-]/)
      assert.isNull(v.commit)
    })

    it('sanitize keeps ordinary versions intact', function () {
      assert.equal(sanitize('v2.0.0-3-g1a2b3c4d-dirty'), 'v2.0.0-3-g1a2b3c4d-dirty')
      assert.equal(sanitize('1.0 evil'), '1.0-evil')
    })
  })

  describe('GET /version through the app', function () {
    this.timeout(30000)

    let child, port, tmp

    function freePort () {
      return new Promise((resolve, reject) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
          const p = s.address().port
          s.close(() => resolve(p))
        })
        s.on('error', reject)
      })
    }

    function get (urlPath) {
      return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (c) => { body += c })
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
        }).on('error', reject)
      })
    }

    before(async function () {
      port = await freePort()
      // An empty config, so a developer's p3api.conf (Solr, Redis) is never touched.
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p3api-version-'))
      fs.writeFileSync(path.join(tmp, 'empty.conf'), '{}')
      const env = { ...process.env, P3_API_CONFIG: path.join(tmp, 'empty.conf'), BVBRC_API_VERSION: 'v9.8.7', BVBRC_API_COMMIT: SHA }
      child = spawn(process.execPath, ['app.js', `--http_port=${port}`], {
        cwd: path.join(__dirname, '..', '..'),
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let output = ''
      child.stdout.on('data', (d) => { output += d })
      child.stderr.on('data', (d) => { output += d })

      const deadline = Date.now() + 25000
      for (;;) {
        if (child.exitCode !== null) throw new Error(`app exited early:\n${output.slice(-2000)}`)
        try {
          await get('/health')
          return
        } catch (e) {
          if (Date.now() > deadline) throw new Error(`app did not start:\n${output.slice(-2000)}`)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      }
    })

    after(function () {
      if (child && child.exitCode === null) child.kill('SIGKILL')
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
    })

    it('is routed (not swallowed by /:dataType/) and reports the running release', async function () {
      const res = await get('/version')
      assert.equal(res.status, 200, res.body)
      assert.match(res.headers['content-type'], /application\/json/)
      assert.equal(res.headers['cache-control'], 'no-cache')
      const v = JSON.parse(res.body)
      assert.include(v, { service: 'bvbrc-api', tag: 'v9.8.7', describe: 'v9.8.7', commit: SHA, dirty: false })
      assert.equal(v.version, require('../../package.json').version)
      assert.hasAllKeys(v, ['service', 'version', 'tag', 'describe', 'commit', 'dirty', 'started_at', 'node'])
    })

    it('agrees with /capabilities', async function () {
      const caps = JSON.parse((await get('/capabilities')).body)
      assert.equal(caps.version, 'v9.8.7')
    })
  })
})
