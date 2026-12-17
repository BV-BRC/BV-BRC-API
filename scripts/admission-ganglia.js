#!/usr/bin/env node
/**
 * Publish admission-control pool metrics to Ganglia via gmetric.
 *
 * Run from cron once a minute on each API host:
 *
 *   * * * * * node /path/to/p3_api/scripts/admission-ganglia.js >> /var/log/p3api-ganglia.log 2>&1
 *
 * Options:
 *   --url <base>        API to sample (default http://127.0.0.1:13001)
 *   --samples <n>       /stats requests per run (default 15), see WORKERS below
 *   --state <file>      previous-run counters (default $HOME/.p3api-admission-ganglia.json)
 *   --prefix <p>        metric name prefix (default p3api_adm_)
 *   --group <g>         Ganglia group (default p3api_admission)
 *   --gmetric <path>    gmetric binary (default: gmetric on PATH)
 *   --dry-run           print the metrics instead of sending them
 *
 * gmetric is called with no destination arguments, so it sends where the host's
 * /etc/ganglia/gmond.conf udp_send_channel points, i.e. to the existing Ganglia server.
 *
 * WORKERS. /stats is answered by whichever pm2 worker gets the connection, and its pool
 * numbers are that worker's alone. Each sample uses a fresh connection (no keep-alive) so
 * pm2's round-robin spreads them across workers; the latest reading per pid is kept and
 * the pools are summed. Raise --samples if p3api_adm_workers reads lower than the real
 * worker count.
 *
 * RATES. The /stats counters are cumulative per worker. Rates are deltas against the
 * previous run's reading for the same pid, so a restarted worker (new pid, or lower
 * uptime) contributes nothing until its second run. The first run after install only
 * records state and sends the gauges.
 *
 * Metrics, per pool (heavy, interactive):
 *   <pool>_active, <pool>_depth          gauges summed over workers
 *   <pool>_oldest_wait_ms                max over workers
 *   <pool>_admitted_per_min              admissions (immediate + after queueing)
 *   <pool>_queued_per_min                arrivals that had to queue
 *   <pool>_rejected_full_per_min         429, queue full
 *   <pool>_rejected_timeout_per_min      429, waited maxWaitMs without a slot
 *   <pool>_mean_wait_ms                  mean wait of requests admitted after queueing,
 *                                        over the interval (0 if none queued)
 * plus workers, enabled (0/1), and sockets_queued (Node agent queue, summed).
 */

const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')

const POOLS = ['heavy', 'interactive']

function parseArgs (argv) {
  const opts = {
    url: 'http://127.0.0.1:13001',
    samples: 15,
    state: path.join(os.homedir(), '.p3api-admission-ganglia.json'),
    prefix: 'p3api_adm_',
    group: 'p3api_admission',
    gmetric: 'gmetric',
    dryRun: false
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--url') opts.url = next()
    else if (a === '--samples') opts.samples = parseInt(next(), 10)
    else if (a === '--state') opts.state = next()
    else if (a === '--prefix') opts.prefix = next()
    else if (a === '--group') opts.group = next()
    else if (a === '--gmetric') opts.gmetric = next()
    else if (a === '--dry-run') opts.dryRun = true
    else throw new Error(`unknown option ${a}`)
  }
  return opts
}

function fetchStats (base) {
  // Append to the base path: new URL('/stats', base) would drop a path like /api.
  const url = new URL(base.replace(/\/+$/, '') + '/stats')
  const lib = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.get(url, { agent: false, headers: { 'User-Agent': 'bvbrc-api-ganglia/1' }, timeout: 5000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (err) {
          reject(new Error(`/stats returned non-JSON (HTTP ${res.statusCode})`))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('/stats timed out')))
    req.on('error', reject)
  })
}

/** Latest /stats reading per pid. Readings without admission data are ignored. */
async function sampleWorkers (base, samples) {
  const byPid = {}
  let lastErr = null
  for (let i = 0; i < samples; i++) {
    try {
      const s = await fetchStats(base)
      if (s && s.pid && s.admission) byPid[s.pid] = s
    } catch (err) {
      lastErr = err
    }
  }
  if (Object.keys(byPid).length === 0) {
    throw lastErr || new Error('no /stats reading carried admission data')
  }
  return byPid
}

/**
 * Turn the current per-pid readings plus the previous run's state into metrics.
 * Pure, so it can be tested offline.
 *
 * @param {Object} current - { pid: statsPayload }
 * @param {Object|null} previous - { at: ms, workers: { pid: statsPayload } }
 * @param {number} now - ms
 * @returns {Array<{name, value, units}>} names without prefix
 */
function computeMetrics (current, previous, now) {
  const metrics = []
  const workers = Object.values(current)
  const prevWorkers = (previous && previous.workers) || {}

  metrics.push({ name: 'workers', value: workers.length, units: 'workers' })
  metrics.push({ name: 'enabled', value: workers.some((w) => w.admission.enabled) ? 1 : 0, units: 'bool' })
  metrics.push({ name: 'sockets_queued', value: sum(workers.map((w) => w.sockets_queued_total || 0)), units: 'requests' })

  for (const pool of POOLS) {
    const cur = workers.map((w) => w.admission[pool]).filter(Boolean)
    metrics.push({ name: `${pool}_active`, value: sum(cur.map((p) => p.active)), units: 'requests' })
    metrics.push({ name: `${pool}_depth`, value: sum(cur.map((p) => p.depth)), units: 'requests' })
    metrics.push({ name: `${pool}_oldest_wait_ms`, value: Math.max(0, ...cur.map((p) => p.oldest_wait_ms || 0)), units: 'ms' })

    // Rates are summed per worker, each over its own interval: a pid missed by the last
    // run's sampling keeps an older baseline, so one shared interval would inflate it.
    const d = { admitted: 0, queued: 0, full: 0, timeout: 0, waited: 0, waitMs: 0, n: 0 }
    for (const [pid, w] of Object.entries(current)) {
      const prev = prevWorkers[pid]
      // Same pid but lower uptime means the pid was reused by a new process.
      if (!prev || !prev.admission || !prev.admission[pool] || (prev.uptime_s || 0) > (w.uptime_s || 0)) continue
      const min = (now - (prev._seenAt || previous.at)) / 60000
      if (!(min > 0)) continue
      const c = w.admission[pool]
      const p = prev.admission[pool]
      d.n++
      d.admitted += delta(c.admitted_total, p.admitted_total) / min
      d.queued += delta(c.queued_total, p.queued_total) / min
      d.full += delta(c.rejected_queue_full_total, p.rejected_queue_full_total) / min
      d.timeout += delta(c.rejected_timeout_total, p.rejected_timeout_total) / min
      d.waited += delta(c.waited_admitted_total, p.waited_admitted_total)
      d.waitMs += delta(c.wait_ms_total, p.wait_ms_total)
    }
    // No worker with a baseline (first run, or all restarted): send no rates rather than
    // a misleading zero.
    if (d.n === 0) continue
    metrics.push({ name: `${pool}_admitted_per_min`, value: round(d.admitted), units: 'req/min' })
    metrics.push({ name: `${pool}_queued_per_min`, value: round(d.queued), units: 'req/min' })
    metrics.push({ name: `${pool}_rejected_full_per_min`, value: round(d.full), units: 'req/min' })
    metrics.push({ name: `${pool}_rejected_timeout_per_min`, value: round(d.timeout), units: 'req/min' })
    metrics.push({ name: `${pool}_mean_wait_ms`, value: d.waited > 0 ? Math.round(d.waitMs / d.waited) : 0, units: 'ms' })
  }
  return metrics
}

// Counters predating the wait fields are undefined; a negative delta means a reset.
function delta (c, p) {
  if (typeof c !== 'number' || typeof p !== 'number') return 0
  return Math.max(0, c - p)
}
function sum (xs) { return xs.reduce((a, b) => a + (b || 0), 0) }
function round (x) { return Math.round(x * 100) / 100 }

function sendMetric (opts, m) {
  const args = [
    '--name', opts.prefix + m.name,
    '--value', String(m.value),
    '--type', 'float',
    '--units', m.units,
    '--group', opts.group,
    '--slope', 'both',
    '--tmax', '120',
    '--dmax', '600'
  ]
  if (opts.dryRun) {
    console.log(`${opts.prefix + m.name} ${m.value} ${m.units}`)
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    execFile(opts.gmetric, args, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`gmetric ${m.name}: ${err.message} ${stderr || ''}`.trim()))
      else resolve()
    })
  })
}

function readState (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    return null
  }
}

function writeState (file, state) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state))
  fs.renameSync(tmp, file)
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const now = Date.now()
  const current = await sampleWorkers(opts.url, opts.samples)
  const previous = readState(opts.state)
  const metrics = computeMetrics(current, previous, now)

  // Keep pids not seen this run, so a worker missed by sampling still has a baseline
  // next time; drop them once their reading is over an hour old.
  const workers = {}
  if (previous && previous.workers) {
    for (const [pid, w] of Object.entries(previous.workers)) {
      if (w._seenAt && now - w._seenAt < 3600000) workers[pid] = w
    }
  }
  for (const [pid, w] of Object.entries(current)) workers[pid] = { ...w, _seenAt: now }
  writeState(opts.state, { at: now, workers })

  const failures = []
  for (const m of metrics) {
    try {
      await sendMetric(opts, m)
    } catch (err) {
      failures.push(err.message)
    }
  }
  if (failures.length) {
    console.error(`[${new Date().toISOString()}] admission-ganglia: ${failures.length} gmetric failure(s): ${failures[0]}`)
    process.exitCode = 1
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[${new Date().toISOString()}] admission-ganglia: ${err.message}`)
    process.exitCode = 1
  })
}

module.exports = { computeMetrics, parseArgs }
