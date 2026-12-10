var debug = require('debug')('solrjs:rql')
const RQLQuery = require('rql/query').Query
const parser = require('rql/parser')

RQLQuery.prototype.infinity = 9999999999
RQLQuery.prototype.toSolr = function (opts) {
  opts = opts || {}
  var normalized = this.normalize({
    primaryKey: '_id',
    map: {
      ge: 'gte',
      le: 'lte'
    },
    known: ['lt', 'lte', 'gt', 'gte', 'ne', 'in', 'nin', 'not', 'mod', 'all', 'size', 'exists', 'type', 'elemMatch']
  })
  debug('normalized: ', normalized)
  var sq = (this.name === 'and'
    ? serializeArgs(this.args, ' AND ')
    : queryToSolr(this))

  if (!sq) { sq = '*:*' }

  if (normalized.limit) {
    var l = (normalized.limit === Infinity) ? (opts.defaultLimit || this.infinity) : normalized.limit
    if (l > opts.maxRequestLimit) { l = opts.maxRequestLimit }
    sq += '&rows=' + l
  }

  if (normalized.skip) {
    sq += '&start=' + normalized.skip
  }

  if (normalized.select && (normalized.select.length > 0)) {
    sq += '&fl=' + normalized.select.join(',')
  }

  if (normalized.sortObj) {
    var so = {}
    for (var prop in normalized.sortObj) {
      so[prop] = (normalized.sortObj[prop] > 0) ? 'asc' : 'desc'
    }
    sq += '&sort=' + Object.keys(so).map(function (prop) {
      return prop + ' ' + so[prop]
    }).join(', ')
  }

  if (normalized.facets && (normalized.facets.length > 0)) {
    sq += '&facet=true'
    normalized.facets.forEach(function (facet) {
      if (facet instanceof Array) {
        sq += '&facet.' + facet[0] + '=' + facet[1]
      } else {
        sq += '&facet.field=' + facet
      }
    })
  }

  if (normalized.groupings && (normalized.groupings.length > 0)) {
    sq += '&group=true'
    normalized.groupings.forEach(function (group) {
      if (group instanceof Array) {
        sq += '&group.' + group[0] + '=' + group[1]
      } else {
        sq += '&group.field=' + group
      }
    })
  }

  if (normalized.json) {
    Object.keys(normalized.json).forEach(function (k) {
      sq += '&json.' + k + '=' + normalized.json[k]
    })
  }

  if (normalized.genome && normalized.genome.length > 0) {
    var joinToColumnName = 'genome_id'
    var parts = []
    normalized.genome.forEach((a) => {
      switch (a.name) {
        // process special ops
        case 'to':
          joinToColumnName = a.args[0]
          break
        default:
          parts.push(queryToSolr(a, {}))
          break
      }
    })

    var joinFilter = parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`

    // A keyword() term has no field. Queried directly, the genome collection's request
    // handler supplies df=text. Inside a crossCollection join the filter runs without that
    // default, and Solr answers "no field name specified … no default specified via 'df'".
    // So the join's filter names the default field itself, and only when a keyword is
    // present: every other join stays byte-identical, so lib/joinResolver.js's
    // TAXONOMIC_RE keeps matching.
    var joinHasKeyword = normalized.genome.some(containsKeyword)

    if (opts.collection === 'genome') {
      // When querying the genome collection itself, the genome() filter can be
      // applied directly as an fq — no cross-collection join needed since the
      // genome collection already has all the fields being filtered on.
      console.log(`[GenomeSelfJoin] inlining filter=${joinFilter} (no join needed for genome collection)`)
      sq += '&fq=' + joinFilter
    } else {
      var joinQuery = `&fq={!join method=crossCollection fromIndex=genome from=genome_id to=${joinToColumnName}}` +
        (joinHasKeyword ? '{!lucene df=text}' : '') + joinFilter
      console.log(`[CrossCollectionJoin] filter=${joinFilter} joinTo=${joinToColumnName} collection=${opts.collection || 'unknown'}`)
      sq += joinQuery
    }
  }

  // Emit {!terms} filter queries for terms() operator.
  //
  // cache=false is deliberate, and it is not a micro-optimization. Caching the
  // filter makes Solr materialize its DocSet up front and then drive iteration
  // from the *scored* query, checking each hit against that set. That is fine
  // when the id list is the only clause, but terms() vacates q=, so a query
  // that also carries an ordinary clause degrades badly:
  //
  //   in(feature_type,(...)) & in(feature_id,(6000 ids))
  //     -> q=(feature_type:(...)) AND (feature_id:(a OR b ...))   one boolean,
  //        Solr leads with the selective id clause
  //   in(feature_type,(...)) & terms(feature_id,(6000 ids))
  //     -> q=(feature_type:(...))  fq={!terms f=feature_id}...    Solr scores
  //        ~the whole core and filters afterwards
  //
  // Measured on the production cluster, 6000 ids plus feature_type:(mat_peptide
  // OR CDS), rows held constant (min-of-2 QTime): both-in() 2418 ms, cached
  // terms 3952 ms, terms with cache=false 676 ms. Uncached, the terms query is
  // an ordinary scorer in the intersection and — being far more selective —
  // leads it. Note the cached figure did not improve on a repeat of the same id
  // list: the cost is the scoring, not building the filter, so a filterCache hit
  // does not rescue it.
  //
  // Standalone (no co-occurring clause) the two are a wash: 33/31, 74/80,
  // 178/174 ms at n=100/500/1500, min-of-5 with a fresh id list per rep. So this
  // gives up nothing in the simple case, and it stops one-shot id lists from
  // evicting genuinely reusable entries from the filterCache.
  //
  // The remaining trade is a client that re-sends an identical terms() filter
  // while paging; that pays for the cache. No such caller exists today — the web
  // grid pages with in(), and terms() must be written explicitly by the client.
  if (normalized.terms && normalized.terms.length > 0) {
    normalized.terms.forEach(function (t) {
      sq += '&fq={!terms f=' + t.field + ' cache=false}' + t.values.join(',')
    })
  }

  return '&q=' + sq
}

/* recursively iterate over query terms calling 'fn' for each term */
RQLQuery.prototype.walk = function (fn, options) {
  options = options || {}
  function walk (name, terms) {
    terms = terms || []

    switch (name) {
      case 'genome':
        debug('special fn, genome. stop recursive travel.')
        fn.call(this, name, terms)
        break
      default:
        var i = 0
        var l = terms.length
        var term, args, func, newTerm
        for (; i < l; i++) {
          term = terms[i]
          if (term == null) {
            term = {}
          }
          func = term.name
          args = term.args
          if (!func || !args) {
            continue
          }
          if (args[0] instanceof RQLQuery) {
            walk.call(this, func, args)
          } else {
            newTerm = fn.call(this, func, args)
            if (newTerm && newTerm.name && newTerm.ags) {
              terms[i] = newTerm
            }
          }
        }
        break
    }
  }
  walk.call(this, this.name, this.args)
}

RQLQuery.prototype.normalize = function (options) {
  options = options || {}
  options.primaryKey = options.primaryKey || 'id'
  options.map = options.map || {}
  var result = {
    original: this,
    sort: [],
    skip: 0,
    limit: Infinity,
    select: [],
    values: false,
    facets: [],
    groupings: [],
    json: {},
    genome: [],
    terms: [],
    fq: []
  }
  var plusMinus = {
    // [plus, minus]
    sort: [1, -1],
    select: [1, 0]
  }
  function normal (func, args) {
    // cache some parameters
    if (func === 'sort' || func === 'select') {
      result[func] = args
      var pm = plusMinus[func]
      result[func + 'Arr'] = result[func].map(function (x) {
        if (x instanceof Array) x = x.join('.')
        var o = {}
        var a = /([-+]*)(.+)/.exec(x)
        o[a[2]] = pm[(a[1].charAt(0) === '-') * 1]
        return o
      })
      result[func + 'Obj'] = {}
      result[func].forEach(function (x) {
        if (x instanceof Array) x = x.join('.')
        var a = /([-+]*)(.+)/.exec(x)
        result[func + 'Obj'][a[2]] = pm[(a[1].charAt(0) === '-') * 1]
      })
    } else if (func === 'limit') {
      // validate limit() args to be numbers, with sane defaults
      var limit = args
      result.skip = +limit[1] || 0
      limit = +limit[0] || 0
      if (options.hardLimit && limit > options.hardLimit) { limit = options.hardLimit }
      result.limit = limit
      result.needCount = true
    } else if (func === 'values') {
      // N.B. values() just signals we want array of what we select()
      result.values = true
    } else if (func === 'eq') {
      // cache primary key equality -- useful to distinguish between .get(id) and .query(query)
      var t = typeof args[1]
      // if ((args[0] instanceof Array ? args[0][args[0].length-1] : args[0]) === options.primaryKey && ['string','number'].indexOf(t) >= 0) {
      if (args[0] === options.primaryKey && (t === 'string' || t === 'number')) {
        result.pk = String(args[1])
      }
    } else if (func === 'facet') {
      result.facets = result.facets.concat(args)
    } else if (func === 'group') {
      result.groupings = result.groupings.concat(args)
    } else if (func === 'json') {
      result.json[args[0]] = ''
      for (var i = 1; i < args.length; i++) {
        result.json[args[0]] = result.json[args[0]] + args[i]
      }
    } else if (func === 'terms') {
      // terms(field,(val1,val2,...)) — store for {!terms} filter emission
      result.terms.push({ field: args[0], values: args[1] })
    } else if (func === 'genome') {
      result.genome = result.genome.concat(args)
    }

    // cache search conditions
    // if (options.known[func])
    // map some functions
    // if (options.map[func]) {
    //       func = options.map[func];
    // }
  }
  this.walk(normal)
  return result
}

function encodeString (s) {
  if (typeof s === 'string') {
    s = encodeURIComponent(s)

    if (s.match(/[()]/)) {
      s = s.replace('(', '%28').replace(')', '%29')
    }

    s = s.replace(/%3A/g, ':')
    s = s.replace(/%22/g, '"')
    s = s.replace(/\\+/g, '%2B')

    if (s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
      // console.log("Use quotes here");
      s = '"' + s.slice(1, s.length - 1).replace('"', '%22') + '"'
    } else {
      s = s.replace('"', '%22')
    }
  }
  return s
}

exports.encodeValue = function (val) {
  // console.log("ENOCDE VALUE: ", val);
  var encoded
  if (val === null) val = 'null'

  if (val && val !== parser.converters['default']('' + (
    (val.toISOString) ? val.toISOString() : val.toString()
  ))) {
    var type = typeof val
    if (val instanceof RegExp) {
      // TODO: control whether to we want simpler glob() style
      val = val.toString()
      var i = val.lastIndexOf('/')
      type = val.substring(i).indexOf('i') >= 0 ? 're' : 'RE'
      val = encodeString(val.substring(1, i))
      encoded = true
    }
    if (type === 'object' && val && val.getTime) {
      type = 'epoch'
      val = val.getTime()
      encoded = true
    }
    if (type === 'string') {
      val = encodeString(val)
      encoded = true
    }
    val = [type, val].join(':')
  }

  if (!encoded && typeof val === 'string') val = encodeString(val)

  return val
}

function serializeArgs (array, delimiter) {
  debug('serializeArgs Array: ', array, delimiter)
  var results = []
  for (var i = 0, l = array.length; i < l; i++) {
    if (array[i]) {
      var x = queryToSolr(array[i])
      if (x) {
        results.push(x)
      }
    }
  }
  return results.join(delimiter)
}

function queryToSolr (part, options) {
  options = options || {}
  if (part instanceof Array) {
    return '(' + serializeArgs(part, ',') + ')'
  } else if (part instanceof Date) {
    return part.toISOString()
  }

  if (part && part.name && part.args) {
    if (_handlerMap[part.name]) {
      return _handlerMap[part.name](part, options)
    }
    // An operator node (has name + args) with no handler is a malformed query,
    // e.g. "keyword(x)>(field,val)" parses to a bogus "keywordgt" node. Without
    // this guard it falls through to encodeValue and is serialized as a literal
    // value ("object:keywordgt(...)"), which Solr rejects with the opaque
    // "undefined field object". Fail fast with an actionable message instead;
    // RQLQueryParser's catch turns a thrown error into a sanitized 400.
    throw new Error('Query Syntax Error: unknown operator ' + part.name)
  }

  return exports.encodeValue(part)
}

// Every caller parses through this wrapper so angle brackets inside quoted values survive
// the rql library's FIQL rewrite (D2; see lib/rqlEncode.js). Callers only ever call the
// export as a function: Rql(string).toSolr(...).
module.exports = function Rql (query, parameters) {
  return RQLQuery(protectQuotedAngles(query), parameters)
}

// --- Range operator semantics (see the ge/gt/le/lt handlers) --------------------------
// false = legacy swapped brackets (gt is >=, ge is >, lt is <=, le is <).
// true  = correct (gt >, ge >=, lt <, le <=). Set once at startup from
// config rql.strictRangeOperators (app.js); module-wide, so every toSolr() caller —
// RQLQueryParser, internalQuery, CrossCollectionSource — agrees.
var strictRange = false
module.exports.setStrictRangeOperators = function (on) { strictRange = !!on }
module.exports.strictRangeOperators = function () { return strictRange }

// The open end keeps the same bracket as the bound; Solr ignores it for '*'.
function rangeLower (query, open) {
  var close = open === '[' ? ']' : '}'
  return query.args[0] + ':' + open + queryToSolr(query.args[1]) + ' TO *' + close
}
function rangeUpper (query, close) {
  var open = close === ']' ? '[' : '{'
  return query.args[0] + ':' + open + '* TO ' + queryToSolr(query.args[1]) + close
}

// --- Value emission (Docs/RQL_VALUES.md, defect D3) -----------------------------------
//
// eq/ne/in used to emit values three different ways: eq left them percent-encoded, in
// emitted the decoded text raw (so `&` split the Solr request and `+` became a space —
// the query is POSTed form-encoded), and nothing escaped `"` or `\` inside a phrase.
// Now one rule, applied to the decoded string the parser produced:
//
//   quoted  "…"  -> a Lucene phrase with \ and " escaped, transport-encoded once
//   unquoted     -> the token as before (wildcards, numbers and D4 word-splitting are
//                   unchanged), transport-encoded once
//
// Transport encoding is strict (rqlEncode); Solr form-decodes it back exactly.
var { rqlEncode, protectQuotedAngles, restoreAngles } = require('../rqlEncode')

function containsKeyword (node) {
  if (!node || typeof node !== 'object') return false
  if (node.name === 'keyword') return true
  return Array.isArray(node.args) && node.args.some(containsKeyword)
}

function isQuotedString (v) {
  return typeof v === 'string' && v.length >= 2 && v.charAt(0) === '"' && v.charAt(v.length - 1) === '"'
}

function solrPhrase (quoted) {
  var inner = restoreAngles(quoted.slice(1, -1)).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return rqlEncode('"' + inner + '"')
}

function solrToken (v) {
  // encodeURIComponent, as before, so `*` and `?` stay bare wildcards for Solr
  return encodeURIComponent(v)
}

function solrListValue (v) {
  if (isQuotedString(v)) return solrPhrase(v)
  if (typeof v === 'string') return solrToken(v)
  if (v instanceof Date) return v.toISOString()
  return String(v)
}

var handlers = [
  ['and', function (query, options) {
    var parts = []
    query.args.forEach(function (a) {
      var p = queryToSolr(a, options)
      if (p) {
        parts.push(p)
      }
    })
    parts = parts.filter(function (p) {
      return !!p
    })

    // Every child was consumed elsewhere (into fq/fl/rows/sort) — e.g.
    // and(genome(...),select(f),limit(5)), where genome() becomes an fq and
    // select/limit become fl/rows. Returning '()' here yields a literal `q=()`,
    // which Solr rejects with "Cannot parse '()'". Return empty so the caller's
    // `if (!sq) sq = '*:*'` guard applies.
    if (parts.length === 0) {
      return ''
    }
    if (parts.length === 1) {
      return parts[0]
    }
    return '(' + parts.join(' AND ') + ')'
  }],

  ['or', function (query, options) {
    var parts = []
    query.args.forEach(function (a) {
      parts.push(queryToSolr(a, options))
    })

    parts = parts.filter(function (p) {
      return !!p
    })

    // Same empty-group guard as 'and' above — '()' is not a parseable Solr query.
    if (parts.length === 0) {
      return ''
    }
    if (parts.length === 1) {
      return parts[0]
    }
    return '(' + parts.join(' OR ') + ')'
  }],

  ['eq', function (query, options) {
    if (typeof query.args[1] === 'string') {
      var field0 = query.args[0]
      if (isQuotedString(query.args[1])) return field0 + ':' + solrPhrase(query.args[1])
      // D4 (kept for compatibility): an unquoted multi-word value is an AND of words.
      return query.args[1].split(' ').map(function (v) {
        return field0 + ':' + solrToken(v)
      }).join(' AND ')
    }
    var parts = [query.args[0]]
    parts.push(queryToSolr(query.args[1], options))
    var val = decodeURIComponent(parts[1])
    var field = parts[0]

    if (val.charAt(0) === '"') {
      return parts.join(':')
    } else {
      var vals = val.split(' ')
      return vals.map(function (v) {
        return field + ':' + encodeURIComponent(v)
      }).join(' AND ')
    }
  }],
  ['ne', function (query, options) {
    if (typeof query.args[1] === 'string') {
      var f = query.args[0]
      if (isQuotedString(query.args[1])) return '(*:* -' + f + ':' + solrPhrase(query.args[1]) + ')'
      return '(*:* ' + query.args[1].split(/\s+/).map(function (v) {
        return '-' + f + ':' + solrToken(v)
      }).join(' ') + ')'
    }
    var parts = [query.args[0]]
    parts.push(queryToSolr(query.args[1], options))

    var val = decodeURIComponent(parts[1])
    var field = parts[0]

    // Emitted as a self-contained `(*:* -clause)`, never a bare `!clause`. A bare negation
    // only works where Lucene adds the match-all for it (top level); nested in an or() it
    // becomes a MUST_NOT on the whole group, so `or(eq(a,1),ne(b,2))` matched nothing.
    // Measured on alpha 2026-12-08: 0 rows where 2 were correct. lib/joinResolver.js's
    // TAXONOMIC_RE recognises this form; keep the two in step.
    if (val.charAt(0) === '"') {
      return '(*:* -' + parts.join(':') + ')'
    } else {
      var vals = val.split(/\s+/)

      return '(*:* ' + vals.map(function (v) {
        return '-' + field + ':' + encodeURIComponent(v)
      }).join(' ') + ')'
    }
  }],

  ['exists', function (query, options) {
    return query.args[0] + ':*'
  }],

  // ['match', function (query, options) {
  //   return query.args.join(':/') + '/'
  // }],

  // Range comparisons. Solr's [ ] is inclusive and { } exclusive. The legacy emitter
  // (inherited from the upstream solrjs module) had the brackets SWAPPED: gt behaved as
  // >=, ge as >, lt as <=, le as <. Clients came to depend on that — the website's
  // single-bound search fallbacks use gt/lt to mean "at least"/"at most" — so the fix
  // is config-gated (rql.strictRangeOperators) and stays off until those clients have
  // moved their inclusive filters to between(), which is inclusive either way.
  // See Docs/RQL_RANGE_OPERATORS.md. between() is unaffected.
  ['ge', function (query, options) {
    return rangeLower(query, strictRange ? '[' : '{')
  }],

  ['gt', function (query, options) {
    return rangeLower(query, strictRange ? '{' : '[')
  }],

  ['le', function (query, options) {
    return rangeUpper(query, strictRange ? ']' : '}')
  }],

  ['lt', function (query, options) {
    return rangeUpper(query, strictRange ? '}' : ']')
  }],

  ['between', function (query, options) {
    return query.args[0] + ':[' + queryToSolr(query.args[1]) + ' TO ' + queryToSolr(query.args[2]) + ']'
  }],

  // ['field', function (query, options) {
  //   return '(_val_:' + query.args[0] + ')'
  // }],

  // ['qf', function (query, options) {
  //   if (!options.qf) { options.qf = [] }
  //   options.qf.push(queryToSolr(query.args[0], options))
  // }],

  ['fq', function (query, options) {
    if (!options.fq) { options.fq = [] }
    options.fq.push(queryToSolr(query.args[0], options))
  }],

  ['not', function (query, options) {
    // `(*:* NOT x)` rather than a bare `NOT x`, for the reason given on ne() above:
    // `or(in(segment,(HA)),not(exists(segment)))` returned 0 rows instead of 2.
    return '(*:* NOT ' + queryToSolr(query.args[0], options) + ')'
  }],

  ['in', function (query, options) {
    if (query.args[1] === undefined || query.args[1].length === 0) {
      throw Error(`Query Syntax Error: ${query}`)
    }
    return '(' + query.args[0] + ':(' + query.args[1].map(solrListValue).join(' OR ') + '))'
  }],

  // terms(field,(val1,val2,...)) — efficient Solr terms filter using hash set
  // Use instead of in() for large value lists (hundreds+)
  // Generates: &fq={!terms f=field cache=false}val1,val2,...
  // Handled in normalize(); this handler is a no-op during the walk phase.
  ['terms', function (query, options) {
  }],

  ['keyword', function (query, options) {
    // Transport-encoded like every other value (D7, Docs/RQL_VALUES.md). keyword() text is
    // raw Solr syntax, and the query is POSTed form-encoded: emitted raw, `&` cut the query
    // short, `+` became a space, and a bare `%` broke decoding. Solr form-decodes this back
    // to exactly the text the client sent.
    return rqlEncode(query.args[0])
  }],

  // ['distinct', function (query, options) {
  //   if (!options.distinct) {
  //     options.distinct = []
  //   }

  //   options.distinct.push(query.args)
  // }],

  ['json', function (query, options) {
    if (!options.json) {
      options.json = {}
    }
    options.json[query.args[0]] = ''

    for (var i = 0; i < query.args.length; i++) {
      options.json[query.args[0]] = options.json[query.args[0]] + query.args[i]
    }
  }],

  ['facet', function (query, options) {
    if (!options.facets) {
      options.facets = []
    }

    function existingFacetProps (tprop) {
      for (var i = 0; i < options.facets.length; ++i) {
        if (options.facets[i]['field'] === tprop) {
          return true
        }
      }
      return false
    }
    query.args.forEach(function (facet) {
      var facetProp = facet[0]
      var facetVal = facet[1]

      if (facetProp === 'sort') {
        var dir = (facetVal.charAt(0) === '+') ? 'ASC' : 'DESC'
        facetVal = facetVal.substr(1) + ' ' + dir
      }
      if (facetVal instanceof Array) {
        facetVal = facetVal.join(',')
      }
      var f = { field: facetProp, value: facetVal }
      options.facets.push(f)
    })
    if (!existingFacetProps('mincount')) {
      options.facets.push({ field: 'mincount', value: 1 })
    }
    if (!existingFacetProps('limit')) {
      options.facets.push({ field: 'limit', value: 500 })
    }
  }],

  ['group', function (query, options) {
    if (!options.groupings) {
      options.groupings = []
    }

    function existingGroupingsProps (tprop) {
      for (var i = 0; i < options.groupings.length; ++i) {
        if (options.groupings[i]['field'] === tprop) {
          return true
        }
      }
      return false
    }
    query.args.forEach(function (group) {
      var groupProp = group[0]
      var groupVal = group[1]

      if (groupProp === 'sort') {
        var dir = (groupVal.charAt(0) === '+') ? 'ASC' : 'DESC'
        groupVal = groupVal.substr(1) + ' ' + dir
      }
      if (groupVal instanceof Array) {
        groupVal = groupVal.join(',')
      }
      var f = { field: groupProp, value: groupVal }
      options.groupings.push(f)
    })
    if (!existingGroupingsProps('mincount')) {
      options.groupings.push({ field: 'mincount', value: 1 })
    }
    if (!existingGroupingsProps('limit')) {
      options.groupings.push({ field: 'limit', value: 500 })
    }
  }],

  // genome(and(eq(taxon_lineage_ids,1234),eq(genome_status,Complete)))
  //   => fq={!join fromIndex=genomes from=genome_id to=genome_id}(taxon_lineage_ids:1234 AND genome_status:Complete)
  ['genome', function (query, options) {
    if (!options.genome) { options.genome = [] }
  }],

  // ['cursor', function (query, options) {
  // }],
  // ['values', function (query, options) {
  //   options.values = query.args[0]
  // }],

  ['select', function (query, options) {
  }],

  ['sort', function (query, options) {
  }],

  ['limit', function (query, options) {
  }]
]
var _handlerMap = {}
handlers.forEach(function (h) {
  _handlerMap[h[0]] = h[1]
})
