/**
 * User-Agent for outbound HTTP requests
 *
 * Every request this service makes to another host should identify itself. Until
 * now none did, which had a concrete cost: Cloudflare treats UA-less clients as
 * bots and returns a 403 challenge page. That silently broke token validation
 * (`bv-brc-auth` fetches the signing key over HTTP and got HTML instead of JSON), so
 * every authenticated request degraded to anonymous with no error anywhere.
 *
 * The `bvbrc-<component>/<version>` form is allowlisted in the BV-BRC Cloudflare
 * rules. Keep that prefix — a UA that does not match it may be challenged.
 *
 * Version resolution, in order:
 *   1. BVBRC_API_VERSION env var — for deploys that are not a git checkout
 *   2. `git describe --tags --always --dirty` — the normal case; the service runs
 *      from a checkout, so this yields the exact tree (e.g. `1.9.4`, or
 *      `1.9.2-254-gdf4dd12e` when HEAD is past the last tag)
 *   3. package.json version — last resort
 *
 * Resolved once at startup, by lib/version.js (which also backs GET /version).
 * `git describe` costs ~40ms, which is fine at startup and would not be per request.
 *
 * Cloudflare accepts a v-prefixed tag (`bvbrc-api/v2.0.0-3-g1a2b3c4d`; checked
 * 2026-12-17 against user.patricbrc.org and www.bv-brc.org), so the describe
 * string is used verbatim.
 */

const { versionInfo, resolveVersionInfo, sanitize } = require('./version')

const COMPONENT = 'bvbrc-api'

/**
 * Strip anything that cannot appear in a User-Agent token.
 *
 * RFC 9110 product-version is a `token`; whitespace and separators would split
 * the header or invalidate it. Guards against a stray tag name breaking the UA
 * (and, since the value reaches a remote host, against header injection).
 * Shared with lib/version.js, which sanitizes every field it reports.
 *
 * @param {string} value
 * @returns {string}
 */
const sanitizeVersion = sanitize

/**
 * Resolve the version string afresh (env -> git describe -> package.json).
 * The service itself uses the value resolved once at startup by lib/version.js.
 *
 * @returns {string}
 */
function resolveVersion () {
  return resolveVersionInfo().describe
}

const VERSION = versionInfo().describe
const USER_AGENT = `${COMPONENT}/${VERSION}`

/**
 * The User-Agent string for outbound requests.
 *
 * @returns {string} e.g. 'bvbrc-api/1.9.2-254-gdf4dd12e'
 */
function userAgent () {
  return USER_AGENT
}

/**
 * Merge the User-Agent into an existing headers object without clobbering an
 * explicit caller-supplied one.
 *
 * @param {Object} [headers] - Existing headers
 * @returns {Object} New headers object including User-Agent
 */
function withUserAgent (headers = {}) {
  const hasUA = Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')
  if (hasUA) return { ...headers }
  return { ...headers, 'User-Agent': USER_AGENT }
}

module.exports = {
  userAgent,
  withUserAgent,
  USER_AGENT,
  VERSION,
  COMPONENT,
  // exported for tests
  sanitizeVersion,
  resolveVersion
}
