#!/usr/bin/env node
/**
 * verify-rql-exact.js — check exact() against real data on a running API.
 *
 * For each real genome_feature.product value it pages through every candidate row (a
 * superset: rows containing the value's words), counts whole-value matches client-side,
 * case-insensitively and case-sensitively, and compares those counts with
 *   exact(product,<rqlValue(v)>,ci)   and   exact(product,<rqlValue(v)>)   (cs default)
 * scoped to three genomes. It also checks exact() inside a genome() join, that eq() is
 * looser than exact() where the data says it should be, and that misuse is a 400.
 *
 *   node scripts/verify-rql-exact.js https://alpha.bv-brc.org/api
 *
 * Read-only, no dependencies. Exit code = number of failures. Needs a server whose
 * /capabilities lists rql_exact.
 */

const BASE = (process.argv[2] || '').replace(/\/+$/, '')
if (!/^https?:\/\//.test(BASE)) {
  console.error('usage: node scripts/verify-rql-exact.js <api-base-url>')
  process.exit(2)
}
const UA = 'bvbrc-verify-rql-exact/1'
const GENOMES = ['83332.12', '511145.12', '208964.12']
const SCOPE_RQL = 'or(' + GENOMES.map((g) => `eq(genome_id,${g})`).join(',') + ')'
const SCOPE_SOLR = 'genome_id:(' + GENOMES.join(' OR ') + ')'

// Docs/RQL_VALUES.md §2
const rqlEncode = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const rqlValue = (s) => '%22' + rqlEncode(s) + '%22'

const VALUES = [
  'hypothetical protein',
  'Transcriptional regulator', //  two spellings in the data: case matters
  'transcriptional regulator',
  'DNA-binding protein', //        eq() matches 43 rows here, exact() 1
  "GTP 3',8-cyclase (EC 4.1.99.22)",
  'Penicillin-insensitive transglycosylase (EC 2.4.2.-) & transpeptidase PBP-1C',
  'Arsenite/antimonite:H+ antiporter ArsB',
  'Inhibitor of vertebrate c-type lysozyme, periplasmic => Ivy'
]

async function request (method, path, { body, contentType, accept = 'application/json' } = {}) {
  const res = await fetch(BASE + path, { method, body, headers: { 'User-Agent': UA, Accept: accept, ...(contentType ? { 'Content-Type': contentType } : {}) } })
  return { status: res.status, headers: res.headers, text: await res.text() }
}
async function rqlCount (collection, rql) {
  const r = await request('GET', `/${collection}/?${rql}&limit(1)`)
  if (r.status !== 200) return `HTTP ${r.status} ${r.text.slice(0, 120)}`
  return parseInt((r.headers.get('content-range') || '/-1').split('/').pop(), 10)
}
async function solr (params) {
  const r = await request('POST', '/genome_feature/', {
    body: new URLSearchParams(params).toString(),
    contentType: 'application/solrquery+x-www-form-urlencoded',
    accept: 'application/solr+json'
  })
  if (r.status !== 200) throw new Error(`HTTP ${r.status} ${r.text.slice(0, 160)}`)
  return JSON.parse(r.text).response
}
async function candidates (v) {
  const words = v.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2).slice(0, 3)
  const fq = words.map((w) => `product:${w}`).join(' AND ')
  const docs = []
  for (let start = 0; ; start += 5000) {
    const p = await solr([['q', SCOPE_SOLR], ['fq', fq], ['rows', '5000'], ['start', String(start)], ['fl', 'product'], ['sort', 'feature_id asc']])
    docs.push(...p.docs)
    if (start + 5000 >= p.numFound) return docs
  }
}

let failures = 0
function report (ok, label, detail) {
  if (!ok) failures++
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
}

async function main () {
  const caps = JSON.parse((await request('GET', '/capabilities')).text)
  console.log(`verify-rql-exact against ${BASE}`)
  if (!(caps.features || []).includes('rql_exact')) {
    report(false, 'rql_exact advertised', 'this server has no exact(); nothing else to check')
    process.exit(failures)
  }

  console.log('\n== exact() vs client-side whole-value counts (ci and cs)')
  for (const v of VALUES) {
    const docs = await candidates(v)
    const ci = docs.filter((d) => (d.product || '').toLowerCase() === v.toLowerCase()).length
    const cs = docs.filter((d) => d.product === v).length
    const gotCi = await rqlCount('genome_feature', `and(${SCOPE_RQL},exact(product,${rqlValue(v)},ci))`)
    const gotCs = await rqlCount('genome_feature', `and(${SCOPE_RQL},exact(product,${rqlValue(v)}))`)
    report(gotCi === ci && gotCs === cs, JSON.stringify(v).slice(0, 50).padEnd(52), `ci ${gotCi}/${ci}  cs ${gotCs}/${cs}`)
  }

  console.log('\n== eq() is a phrase match; exact() is not')
  const eqN = await rqlCount('genome_feature', `and(${SCOPE_RQL},eq(product,${rqlValue('DNA-binding protein')}))`)
  const exN = await rqlCount('genome_feature', `and(${SCOPE_RQL},exact(product,${rqlValue('DNA-binding protein')},ci))`)
  report(typeof eqN === 'number' && typeof exN === 'number' && exN < eqN, 'DNA-binding protein', `eq=${eqN} exact=${exN}`)

  console.log('\n== inside genome() (field types from the genome collection)')
  const g = '83332.12'
  const name = JSON.parse((await request('GET', `/genome/?eq(genome_id,${g})&select(genome_name)`)).text)[0].genome_name
  const direct = await rqlCount('genome_sequence', `eq(genome_id,${g})`)
  const joined = await rqlCount('genome_sequence', `and(eq(genome_id,${g}),genome(exact(genome_name,${rqlValue(name)})))`)
  report(typeof direct === 'number' && joined === direct, `genome(exact(genome_name,…))`, `direct=${direct} via join=${joined}`)

  console.log('\n== misuse is a 400 with a message')
  for (const [rql, re] of [
    ['exact(feature_type,CDS,ci)', /case-sensitive string field/],
    ['exact(aa_length,100)', /not a string field/],
    ['exact(nosuchfield,x)', /unknown field/],
    ['exact(product,%22x%22,bogus)', /cs\|ci/]
  ]) {
    const r = await request('GET', `/genome_feature/?and(eq(genome_id,${g}),${rql})&limit(1)`)
    report(r.status === 400 && re.test(r.text), rql.padEnd(30), `HTTP ${r.status} ${r.text.slice(0, 100)}`)
  }

  console.log(`\n${failures === 0 ? 'ALL OK' : failures + ' FAILURE(S)'}`)
  process.exit(failures)
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(99) })
