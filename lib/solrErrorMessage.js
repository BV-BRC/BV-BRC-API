/**
 * A short, client-safe message from a Solr error object.
 *
 * The main query path used to answer a Solr-rejected query with
 * `A Database Error Occured:` + the whole error object, as text/html. That exposed Java
 * exception classes, internal shard URLs (`Error from server at https://<host>:<port>/solr/
 * <core>/select`), and for some parse errors a multi-kilobyte grammar dump. This keeps
 * the part a client can act on, e.g. "undefined field nosuchfield", or "no field name
 * specified in query and no default specified via 'df' param", and drops the rest. The full
 * object still goes to the server log.
 */
const sanitizeErrorMessage = require('./sanitizeErrorMessage')

function solrErrorMessage (error) {
  let msg = (error && (error.msg || error.message)) || ''
  if (!msg && error) msg = JSON.stringify(error)
  msg = String(msg).split('\n')[0]
    // remote-shard wrapper and the node it names
    .replace(/Error from server at \S+?:\s+/g, '')
    .replace(/-->\s*https?:\/\/\S*?\/solr:\s*/g, '')
    // Java exception class prefixes, possibly repeated
    .replace(/\b(?:[a-z][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error):\s*/g, '')
    // any internal URL that survived
    .replace(/https?:\/\/[^\s/:]+(?::\d+)?(?:\/\S*)?/g, '<server>')
    .trim()
  // Grammar dumps ("Encountered ... Was expecting one of: ...") are noise to a client.
  const cut = msg.indexOf('Was expecting')
  if (cut > 0) msg = msg.slice(0, cut).trim()
  return sanitizeErrorMessage(msg || 'the search backend rejected the query')
}

module.exports = { solrErrorMessage }
