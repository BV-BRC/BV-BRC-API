const debug = require('debug')('p3api-server:http-params')
const URL = require('url')

// Whitelist of allowed headers that can be set via query parameters
const ALLOWED_HEADERS = ['accept', 'range', 'content-type', 'download']

// Sanitize header values to prevent XSS
function sanitizeHeaderValue (value) {
  if (!value) return ''
  // Remove any HTML tags and dangerous characters
  return String(value).replace(/[<>"'&]/g, '')
}

// Validate parameter names to prevent XSS via parameter names
function isValidParameterName (name) {
  // Allow RQL syntax: eq(field,value), and(eq(...),eq(...)), etc.
  // Also allow: alphanumeric, underscore, hyphen, dot, parentheses, comma, asterisk, colon, slash, percent
  // Block dangerous characters: <, >, ", ', &, semicolon
  // This regex allows RQL queries while blocking XSS attempts
  return !/[<>"'&;]/.test(name)
}

module.exports = function (req, res, next) {
  req._parsedUrl = URL.parse(req.url, false, false)

  if (req._parsedUrl.query) {
    var parsed = {}
    let blocked = false
    if (typeof req._parsedUrl.query === 'string') {
      var q = req._parsedUrl.query
      q.split('&').forEach(function (qp) {
        var parts = qp.split('=')
        var paramName = parts[0]

        // Validate parameter name to prevent XSS
        if (!isValidParameterName(paramName)) {
          console.warn(`[SECURITY] Blocked invalid parameter name: ${paramName.substring(0, 50)}`)
          blocked = true
          return
        }

        parsed[paramName] = parts[1] || ''
      })
    }

    // Refuse, never skip. A GET query string carrying RQL has no `=`, so the WHOLE RQL
    // expression is the "parameter name" here. Skipping it dropped the client's filter and
    // the request continued with none: q=*:*, every row in the collection. A bare `'`, which
    // encodeURIComponent leaves unencoded, was enough. Measured 2026-12-09: a GenomeGroup path
    // containing an apostrophe returned all 17,143,789 genomes; a product value with one
    // returned all 8.97B features. The message deliberately does not echo the input (the
    // reason this check exists).
    if (blocked) {
      return res.status(400).json({
        status: 400,
        message: 'The query contains characters that must be percent-encoded: < > " \' ; ' +
          '(e.g. \' as %27). See Docs/RQL_VALUES.md in the BV-BRC API for the encoding rules.'
      })
    }

    debug('req.url', req.url, parsed)

    if (parsed) {
      // Store http_fasta_* params separately before processing
      // These are used by FASTA serializers and should not go to Solr
      req.fastaParams = {}

      // Store http_genbank_* params separately before processing
      // These are used by Genbank serializer and should not go to Solr
      req.genbankParams = {}

      // Store http_source_* params separately before processing.
      // These describe a cross-collection *source* scope and are consumed by
      // CrossCollectionSource; they must not reach Solr. Values are validated
      // against a server allowlist there — capturing them here is not trust.
      req.sourceParams = {}

      // Store http_filter_* params separately. These are query-planning hints consumed by
      // JoinResolution (http_filter_cache declares whether the caller will page through
      // the same filter), not headers, and must not reach Solr.
      req.filterParams = {}

      Object.keys(parsed).forEach((key) => {
        if (key.match(/^http_fasta_/)) {
          // Store FASTA params for serializer access
          req.fastaParams[key] = decodeURIComponent(parsed[key])
          delete parsed[key]
          return
        }

        if (key.match(/^http_genbank_/)) {
          // Store Genbank params for serializer access
          req.genbankParams[key] = decodeURIComponent(parsed[key])
          delete parsed[key]
          return
        }

        // http_target_filter rides along with the source params: it only means anything
        // in a cross-collection download, and CrossCollectionSource validates it there.
        if (key.match(/^http_(source|target)_/)) {
          // Store cross-collection source params for CrossCollectionSource
          req.sourceParams[key] = decodeURIComponent(parsed[key])
          delete parsed[key]
          return
        }

        if (key === 'http_filename') {
          // Client-chosen download filename. Consumed by lib/downloadFilename.js, which
          // sanitises it and constrains the extension; never a header, never sent to Solr.
          try {
            req.downloadFilename = decodeURIComponent(parsed[key].replace(/\+/g, ' '))
          } catch (e) {
            debug(`ignoring undecodable http_filename: ${e.message}`)
          }
          delete parsed[key]
          return
        }

        if (key.match(/^http_filter_/)) {
          // Store query-planning hints for JoinResolution
          req.filterParams[key] = decodeURIComponent(parsed[key])
          delete parsed[key]
          return
        }

        if (key.match(/^http_/)) {
          const header = key.split('_')[1]

          // Only process headers that are in the whitelist
          if (!ALLOWED_HEADERS.includes(header.toLowerCase())) {
            debug(`Blocked attempt to set unauthorized header: ${header}`)
            delete parsed[key]
            return
          }

          // Sanitize the header value to prevent XSS
          const rawValue = decodeURIComponent(parsed[key])
          const sanitizedValue = sanitizeHeaderValue(rawValue)

          // Log if sanitization changed the value (potential attack)
          if (rawValue !== sanitizedValue) {
            console.warn(`[SECURITY] Sanitized potentially malicious header value for ${header}: ${rawValue}`)
          }

          req.headers[header] = sanitizedValue
          delete parsed[key]
        }
      })

      const keys = Object.keys(parsed)
      if (keys.length < 1) {
        req._parsedUrl.search = ''
      } else {
        const search = keys.map((key) => {
          if (!parsed[key]) {
            return key
          } else {
            return key + '=' + parsed[key]
          }
        }).join('&')
        req._parsedUrl.search = search
      }

      req._parsedUrl.path = req._parsedUrl.pathname + ((req._parsedUrl.search.charAt(0) === '?') ? req._parsedUrl.search : ('?' + req._parsedUrl.search))
      req._parsedUrl.href = req._parsedUrl.path
      req.url = URL.format(req._parsedUrl)
      req._parsedUrl.query = req._parsedUrl.search
      debug('set req.query to ', req._parsedUrl.search)
    }
  } else {
    req._parsedUrl.query = ''
  }

  debug('End http-params Middleware: ', req._parsedUrl, req._parsedUrl.query)

  next()
}
