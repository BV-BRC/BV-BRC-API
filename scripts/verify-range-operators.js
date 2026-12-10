#!/usr/bin/env node
/**
 * verify-range-operators.js — check RQL gt/ge/lt/le/between against real data.
 *
 * For each operator it compares the RQL count with a Solr-format count
 * (application/solrquery+x-www-form-urlencoded, which skips RQL) of the range that the
 * operator SHOULD mean in the mode the server reports:
 *
 *   strict (GET /capabilities lists rql_strict_range):  gt >, ge >=, lt <, le <=
 *   legacy (the default):                                gt >=, ge >, lt <=, le <
 *
 * between() is inclusive in both. The boundary value is chosen so that rows sit exactly
 * on it — otherwise every comparison passes whatever the brackets say, which is how the
 * swap went unnoticed. Scoped to one genus so every query is cheap.
 *
 *   node scripts/verify-range-operators.js https://alpha.bv-brc.org/api
 *   node scripts/verify-range-operators.js http://localhost:3001 --expect=strict
 *
 * --expect=strict|legacy fails the run if the server is in the other mode (use it after
 * flipping rql.strictRangeOperators). Read-only, no dependencies. Exit code = failures.
 */

const BASE = (process.argv[2] || '').replace(/\/+$/, '')
const EXPECT = (process.argv.find((a) => a.startsWith('--expect=')) || '').split('=')[1]
if (!/^https?:\/\//.test(BASE)) {
  console.error('usage: node scripts/verify-range-operators.js <api-base-url> [--expect=strict|legacy]')
  process.exit(2)
}

const UA = 'bvbrc-verify-range-operators/1'
const SCOPE_RQL = 'eq(genus,Mycobacterium)'
const SCOPE_SOLR = 'genus:Mycobacterium'
const FIELD = 'contigs'
const X = 8 // ~90 Mycobacterium genomes have exactly 8 contigs

async function request (method, path, { body, contentType, accept = 'application/json' } = {}) {
  const res = await fetch(BASE + path, {
    method,
    body,
    headers: { 'User-Agent': UA, Accept: accept, ...(contentType ? { 'Content-Type': contentType } : {}) }
  })
  return { status: res.status, headers: res.headers, text: await res.text() }
}

async function rqlCount (rql) {
  const r = await request('GET', `/genome/?and(${SCOPE_RQL},${rql})&limit(1)`)
  if (r.status !== 200) return `HTTP ${r.status}`
  return parseInt((r.headers.get('content-range') || '/-1').split('/').pop(), 10)
}

async function solrCount (fq) {
  const r = await request('POST', '/genome/', {
    body: new URLSearchParams({ q: SCOPE_SOLR, fq, rows: '0' }).toString(),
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
  const caps = JSON.parse((await request('GET', '/capabilities')).text)
  const strict = (caps.features || []).includes('rql_strict_range')
  const mode = strict ? 'strict' : 'legacy'
  console.log(`verify-range-operators against ${BASE} — server reports ${mode} range semantics`)
  if (EXPECT) report(EXPECT === mode, `--expect=${EXPECT}`, `server is ${mode}`)

  const onBoundary = await solrCount(`${FIELD}:${X}`)
  report(typeof onBoundary === 'number' && onBoundary > 0, 'rows on the boundary', `${FIELD}=${X}: ${onBoundary}`)

  // [operator, Solr range it means in strict mode, in legacy mode]
  const ranges = {
    gt: [`{${X} TO *]`, `[${X} TO *]`],
    ge: [`[${X} TO *]`, `{${X} TO *]`],
    lt: [`[* TO ${X}}`, `[* TO ${X}]`],
    le: [`[* TO ${X}]`, `[* TO ${X}}`]
  }
  console.log(`\n== ${mode} operators vs Solr-format truth`)
  for (const [op, [s, l]] of Object.entries(ranges)) {
    const range = strict ? s : l
    const truth = await solrCount(`${FIELD}:${range}`)
    const got = await rqlCount(`${op}(${FIELD},${X})`)
    report(typeof truth === 'number' && got === truth, `${op}(${FIELD},${X})`.padEnd(16), `${FIELD}:${range} truth=${truth} rql=${got}`)
  }

  console.log('\n== between() is inclusive in either mode')
  for (const [rql, range] of [[`between(${FIELD},${X},*)`, `[${X} TO *]`], [`between(${FIELD},*,${X})`, `[* TO ${X}]`], [`between(${FIELD},2,${X})`, `[2 TO ${X}]`]]) {
    const truth = await solrCount(`${FIELD}:${range}`)
    const got = await rqlCount(rql)
    report(typeof truth === 'number' && got === truth, rql.padEnd(22), `truth=${truth} rql=${got}`)
  }

  console.log(`\n${failures === 0 ? 'ALL OK' : failures + ' FAILURE(S)'}`)
  process.exit(failures)
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(99) })
