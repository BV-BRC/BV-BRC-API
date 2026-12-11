/**
 * Strict RQL value encoding (Docs/RQL_VALUES.md, Rule A2), shared by the server code
 * that re-serializes RQL (ExpandingQuery) and the converter that emits Solr
 * (lib/solrjs/rql.js).
 *
 * `encodeURIComponent` is NOT enough: it leaves `! ' ( ) *` bare, and `( )` and `'` are
 * RQL syntax. A value re-serialized with it and parsed again has its parentheses read as
 * an operator call. That was defect D1: `(EC 4.3.1.7)` in a product name -> 400 or 0 rows,
 * and an unquoted apostrophe value matched every document in the collection.
 *
 * No requires: this sits under lib/solrjs and ExpandingQuery, both deep in the load graph.
 */

/**
 * Percent-encode everything except A-Z a-z 0-9 - _ . ~
 *
 * @param {*} s
 * @returns {string}
 */
function rqlEncode (s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

// --- D2: `<` / `>` inside quoted values ----------------------------------------------
//
// The rql library rewrites %3C/%3E (and bare < >) into comparison operators before it
// tokenizes (a FIQL shorthand), even inside quotes. `periplasmic => Ivy` became gt(...).
// So before each parse, angle brackets INSIDE a quoted value (%22...%22) are swapped for
// two private-use code points the parser does not know, and restoreAngles() puts them
// back where values are emitted to Solr (lib/solrjs/rql.js). Outside quotes nothing
// changes, so the FIQL shorthand keeps working for clients that use it.
//
// Limitation: a value that itself contains an encoded double quote can shift the span
// pairing; such a value with angle brackets may not be protected. Both together is rare.
const LT = '\uE000'
const GT = '\uE001'

function protectQuotedAngles (rql) {
  if (typeof rql !== 'string' || !/%22/i.test(rql)) return rql
  return rql.replace(/%22(.*?)%22/gi, function (m, inner) {
    return '%22' + inner
      .replace(/%3C/gi, '%EE%80%80').replace(/</g, '%EE%80%80')
      .replace(/%3E/gi, '%EE%80%81').replace(/>/g, '%EE%80%81') + '%22'
  })
}

function restoreAngles (s) {
  return typeof s === 'string' ? s.replace(/\uE000/g, '<').replace(/\uE001/g, '>') : s
}

module.exports = { rqlEncode, protectQuotedAngles, restoreAngles, LT, GT }
