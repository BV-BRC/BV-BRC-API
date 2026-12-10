#!/usr/bin/env node
/**
 * verify-rql-values.js — check that RQL values reach Solr intact on a running API.
 *
 * The live counterpart of tests/test-util/test.rql-values.spec.js, for the contract in
 * Docs/RQL_VALUES.md. For each real genome_feature.product value (one per special
 * character class) it compares:
 *
 *   ground truth   a Solr-format query (application/solrquery+x-www-form-urlencoded),
 *                  which skips RQL entirely:  fq=product:"<value, Lucene-escaped>"
 *   RQL eq         eq(product,<rqlValue(value)>)
 *   RQL in         in(product,(<rqlValue(value)>))
 *
 * all scoped to three genomes. It also checks wildcard patterns against Solr-format
 * truth, and that a genome() join with a quoted multi-word value counts correctly AND is
 * rewritten to a {!terms} filter. If it's left as a raw Solr join, the join resolver
 * miscounted it and the too-broad protection never saw it.
 *
 *   node scripts/verify-rql-values.js https://alpha.bv-brc.org/api
 *   node scripts/verify-rql-values.js http://localhost:3001 --verbose
 *
 * Read-only, no dependencies. Exit code = number of failures.
 */

const BASE = (process.argv[2] || '').replace(/\/+$/, '')
const VERBOSE = process.argv.includes('--verbose')
if (!/^https?:\/\//.test(BASE)) {
  console.error('usage: node scripts/verify-rql-values.js <api-base-url> [--verbose]')
  process.exit(2)
}

const UA = 'bvbrc-verify-rql-values/1'
const GENOMES = ['83332.12', '511145.12', '208964.12'] // H37Rv, E. coli K-12, P. aeruginosa PAO1
const SCOPE_RQL = 'or(' + GENOMES.map((g) => `eq(genome_id,${g})`).join(',') + ')'
const SCOPE_SOLR = 'genome_id:(' + GENOMES.join(' OR ') + ')'

// Real values from those genomes (alpha, 2026-12-09), one per character class.
const VALUES = [
  ['space + comma', 'Transcriptional regulator, AcrR family'],
  ['semicolon', 'Small Subunit Ribosomal RNA; ssuRNA; SSU rRNA'],
  ['slash', 'Oxidoreductase, short-chain dehydrogenase/reductase family'],
  ['colon', 'FIG006045: Sigma factor, ECF subfamily'],
  ['plus', 'Arsenite/antimonite:H+ antiporter ArsB'],
  ['parentheses', 'Ethanolamine ammonia-lyase heavy chain (EC 4.3.1.7)'],
  ['apostrophe', "GTP 3',8-cyclase (EC 4.1.99.22)"],
  ['square brackets', '3-oxoacyl-[acyl-carrier-protein] synthase, KASII (EC 2.3.1.179)'],
  ['ampersand', 'Penicillin-insensitive transglycosylase (EC 2.4.2.-) & transpeptidase PBP-1C'],
  ['greater-than', 'Inhibitor of vertebrate c-type lysozyme, periplasmic => Ivy'],
  ['asterisk', 'Proposed precorrin-5* (C1)-methyltransferase @ Cobalt-precorrin-5B (C1)-methyltransferase (EC 2.1.1.195)']
]

// Docs/RQL_VALUES.md §2 helpers, verbatim
function rqlEncode (s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
const rqlValue = (s) => '%22' + rqlEncode(s) + '%22'
const lucenePhrase = (v) => '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

async function request (method, path, { body, contentType, accept = 'application/json' } = {}) {
  const res = await fetch(BASE + path, {
    method,
    body,
    headers: { 'User-Agent': UA, Accept: accept, ...(contentType ? { 'Content-Type': contentType } : {}) }
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, text }
}

async function rqlCount (collection, rql) {
  const r = await request('GET', `/${collection}/?${rql}&limit(1)`)
  if (r.status !== 200) return `HTTP ${r.status}`
  return parseInt((r.headers.get('content-range') || '/-1').split('/').pop(), 10)
}

async function solrCount (collection, q, fq) {
  const body = new URLSearchParams({ q, rows: '0' })
  for (const f of [].concat(fq || [])) body.append('fq', f)
  const r = await request('POST', `/${collection}/`, {
    body: body.toString(),
    contentType: 'application/solrquery+x-www-form-urlencoded',
    accept: 'application/solr+json'
  })
  if (r.status !== 200) return `HTTP ${r.status}`
  return JSON.parse(r.text).response.numFound
}

let failures = 0
function report (ok, label, detail) {
  if (!ok) failures++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
}

async function main () {
  console.log(`verify-rql-values against ${BASE}`)

  console.log('\n== literal values: RQL eq / in vs Solr-format ground truth')
  for (const [cls, v] of VALUES) {
    const truth = await solrCount('genome_feature', SCOPE_SOLR, `product:${lucenePhrase(v)}`)
    const eq = await rqlCount('genome_feature', `and(${SCOPE_RQL},eq(product,${rqlValue(v)}))`)
    const inn = await rqlCount('genome_feature', `and(${SCOPE_RQL},in(product,(${rqlValue(v)})))`)
    report(typeof truth === 'number' && eq === truth && inn === truth, cls.padEnd(16),
      `truth=${truth} eq=${eq} in=${inn}${VERBOSE ? '  ' + JSON.stringify(v) : ''}`)
  }

  console.log('\n== wildcard patterns (Rule A5) vs Solr-format ground truth')
  const g = 'genome_id:83332.12'
  for (const [label, rql, fq] of [
    ['*RNA (string field)', 'eq(feature_type,%2ARNA)', 'feature_type:*RNA'],
    ['?RNA (string field)', 'eq(feature_type,%3FRNA)', 'feature_type:?RNA'],
    ['lyase* (string_ci)', 'eq(product,lyase%2A)', 'product:lyase*'],
    ['gene=* (has value)', 'eq(gene,%2A)', 'gene:*']
  ]) {
    const truth = await solrCount('genome_feature', g, fq)
    const got = await rqlCount('genome_feature', `and(eq(genome_id,83332.12),${rql})`)
    report(typeof truth === 'number' && got === truth, label.padEnd(22), `truth=${truth} rql=${got}`)
  }

  console.log('\n== keyword() text vs Solr-format ground truth (D7)')
  for (const k of ['H+ antiporter', 'transglycosylase & transpeptidase', '"penicillin-binding protein"', 'ammonia-lyase (EC 4.3.1.7)']) {
    const truth = await solrCount('genome_feature', k, SCOPE_SOLR)
    const got = await rqlCount('genome_feature', `and(${SCOPE_RQL},keyword(${rqlEncode(k)}))`)
    report(typeof truth === 'number' && got === truth, JSON.stringify(k).padEnd(38), `truth=${truth} rql=${got}`)
  }

  console.log('\n== genome(keyword()) works across collections (bounded to one genome)')
  // A keyword has no field. Inside a crossCollection join Solr used to answer
  // "no default specified via 'df'". Bounded so the check is cheap however it resolves.
  const kwDirect = await rqlCount('genome_sequence', 'eq(genome_id,155917.5)')
  const kwJoin = await rqlCount('genome_sequence', 'genome(keyword(H5N1),eq(genome_id,155917.5))')
  report(typeof kwDirect === 'number' && kwJoin === kwDirect, 'genome(keyword(H5N1),…)'.padEnd(38), `direct=${kwDirect} via genome()=${kwJoin}`)

  console.log('\n== Solr errors are short JSON, not a raw dump')
  const e = await request('GET', '/genome_feature/?eq(nosuchfield,1)&limit(1)')
  const isJson = /application\/json/.test(e.headers.get('content-type') || '')
  report(e.status === 400 && isJson && !/java\.|cels\.anl\.gov|metadata/.test(e.text), 'undefined field'.padEnd(38),
    `HTTP ${e.status} ${e.headers.get('content-type')} ${e.text.slice(0, 90)}`)

  console.log('\n== genome() join with a quoted multi-word value')
  const filter = `and(eq(host_name,${rqlValue('Homo sapiens')}),eq(genus,Mycobacterium),eq(genome_status,Complete))`
  const ids = JSON.parse((await request('GET', `/genome/?${filter}&select(genome_id)&limit(5000)`)).text).map((d) => d.genome_id)
  const truthBody = `terms(genome_id,(${ids.join(',')}))&limit(1)`
  const t = await request('POST', '/genome_sequence/', { body: truthBody, contentType: 'application/rqlquery+x-www-form-urlencoded' })
  const truth = parseInt((t.headers.get('content-range') || '/-1').split('/').pop(), 10)
  const j = await request('GET', `/genome_sequence/?genome(${filter})&limit(1)`, { accept: 'application/solr+json' })
  if (j.status !== 200) {
    report(false, 'join', `HTTP ${j.status}`)
  } else {
    const b = JSON.parse(j.text)
    const fqs = [].concat(b.responseHeader.params.fq || [])
    const rewritten = fqs.some((f) => f.startsWith('{!terms f=genome_id'))
    const leftAsJoin = fqs.some((f) => f.includes('{!join'))
    report(b.response.numFound === truth, 'join count'.padEnd(22), `truth=${truth} (${ids.length} genomes) got=${b.response.numFound}`)
    report(rewritten && !leftAsJoin, 'join rewritten'.padEnd(22),
      rewritten ? 'to {!terms}' : 'left as a raw Solr join: the resolver miscounted the filter, or joinResolution.rewriteMaxGenomes is set below ' + ids.length)
  }

  console.log(`\n${failures === 0 ? 'ALL OK' : failures + ' FAILURE(S)'}`)
  process.exit(failures)
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(99) })
