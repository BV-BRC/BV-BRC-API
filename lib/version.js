/**
 * What is running: the release number, the exact tree, and when this process started.
 *
 * Resolved once at module load. Backs GET /version, the outbound User-Agent
 * (lib/userAgent.js) and /capabilities' informational `version`.
 *
 *   version     package.json — the release number, set by the Release/Hotfix workflows
 *   tag         the tag HEAD is exactly at (`git describe --tags --exact-match`), else null
 *   describe    `git describe --tags --always --dirty`, e.g. v2.0.0-3-g1a2b3c4d
 *   commit      `git rev-parse HEAD`
 *   dirty       describe ends in -dirty (uncommitted changes in the deployed checkout)
 *   started_at  process start
 *   node        process.version
 *
 * Deployments that are not a git checkout (a container image) set BVBRC_API_VERSION
 * (replaces `describe`; also the tag when it is exactly vX.Y.Z) and BVBRC_API_COMMIT.
 *
 * Every value is sanitized: they reach remote hosts in the User-Agent and clients in
 * the JSON. Must not require anything that requires lib/userAgent.js (it requires us).
 *
 * See PLAN_RELEASE_VERSIONING.md §4.
 */

const { execFileSync } = require('child_process')
const path = require('path')

const REPO_ROOT = path.join(__dirname, '..')

function sanitize (value) {
  return String(value).replace(/[^A-Za-z0-9._+-]/g, '-')
}

/**
 * Run a git command in the checkout; null on any failure. Never lets versioning
 * break startup (not a checkout, git missing, no tags, shallow clone).
 */
function runGit (args) {
  try {
    const out = execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim()
    return out || null
  } catch (err) {
    return null
  }
}

function packageVersion () {
  try {
    return require('../package.json').version || null
  } catch (err) {
    return null
  }
}

/**
 * @param {Object} [opts] - injection points for tests
 * @param {Object} [opts.env=process.env]
 * @param {Function} [opts.git=runGit] - (args) => string|null
 * @param {string|null} [opts.pkgVersion]
 * @param {Date} [opts.now]
 * @returns {{version: string, tag: string|null, describe: string, commit: string|null,
 *            dirty: boolean, started_at: string, node: string}}
 */
function resolveVersionInfo (opts = {}) {
  const env = opts.env || process.env
  const git = opts.git || runGit
  const pkg = 'pkgVersion' in opts ? opts.pkgVersion : packageVersion()
  const version = pkg ? sanitize(pkg) : 'unknown'

  const envVersion = env.BVBRC_API_VERSION && env.BVBRC_API_VERSION.trim()
  const envCommit = env.BVBRC_API_COMMIT && env.BVBRC_API_COMMIT.trim()

  let describe, tag
  if (envVersion) {
    describe = sanitize(envVersion)
    tag = /^v\d+\.\d+\.\d+$/.test(describe) ? describe : null
  } else {
    const described = git(['describe', '--tags', '--always', '--dirty'])
    describe = described ? sanitize(described) : version
    const exact = described ? git(['describe', '--tags', '--exact-match']) : null
    tag = exact ? sanitize(exact) : null
  }

  // Full SHA only; anything else (a branch name, garbage) is not a commit.
  const rawCommit = envCommit || (envVersion ? null : git(['rev-parse', 'HEAD']))
  const commit = rawCommit && /^[0-9a-f]{7,64}$/i.test(rawCommit) ? rawCommit.toLowerCase() : null

  return {
    version,
    tag,
    describe,
    commit,
    dirty: describe.endsWith('-dirty'),
    started_at: (opts.now || new Date(Date.now() - process.uptime() * 1000)).toISOString(),
    node: process.version
  }
}

const INFO = Object.freeze(resolveVersionInfo())

function versionInfo () {
  return INFO
}

function versionHandler (req, res) {
  res.set('Cache-Control', 'no-cache')
  res.json({ service: 'bvbrc-api', ...INFO })
}

module.exports = { versionInfo, versionHandler, resolveVersionInfo, sanitize }
