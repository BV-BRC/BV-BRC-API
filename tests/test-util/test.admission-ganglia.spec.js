/**
 * scripts/admission-ganglia.js: metric computation from per-worker /stats readings.
 * Fully offline; gmetric is never called.
 */
const assert = require('chai').assert
const { computeMetrics } = require('../../scripts/admission-ganglia')

function pool (o = {}) {
  return {
    active: 0,
    depth: 0,
    oldest_wait_ms: 0,
    admitted_total: 0,
    queued_total: 0,
    rejected_queue_full_total: 0,
    rejected_timeout_total: 0,
    waited_admitted_total: 0,
    wait_ms_total: 0,
    ...o
  }
}
function worker (pid, uptime, heavy, interactive, extra = {}) {
  return { pid, uptime_s: uptime, sockets_queued_total: 0, admission: { enabled: true, heavy: pool(heavy), interactive: pool(interactive) }, ...extra }
}
const byName = (ms) => Object.fromEntries(ms.map((m) => [m.name, m.value]))

describe('admission-ganglia computeMetrics', () => {
  const T0 = 1000000000000
  const MIN = 60000

  it('first run: gauges only, no rates', () => {
    const m = byName(computeMetrics({ 1: worker(1, 100, { active: 2, depth: 1, oldest_wait_ms: 300 }, {}) }, null, T0))
    assert.strictEqual(m.workers, 1)
    assert.strictEqual(m.enabled, 1)
    assert.strictEqual(m.heavy_active, 2)
    assert.strictEqual(m.heavy_depth, 1)
    assert.strictEqual(m.heavy_oldest_wait_ms, 300)
    assert.notProperty(m, 'heavy_admitted_per_min')
  })

  it('sums gauges and per-worker rates across workers; mean wait from totals', () => {
    const prev = {
      at: T0,
      workers: {
        1: { ...worker(1, 100, { admitted_total: 10, queued_total: 2, waited_admitted_total: 2, wait_ms_total: 1000 }, {}), _seenAt: T0 },
        2: { ...worker(2, 100, { admitted_total: 5 }, {}), _seenAt: T0 }
      }
    }
    const cur = {
      1: worker(1, 160, { active: 3, depth: 2, oldest_wait_ms: 900, admitted_total: 20, queued_total: 6, rejected_queue_full_total: 1, waited_admitted_total: 5, wait_ms_total: 4000 }, {}),
      2: worker(2, 160, { active: 1, oldest_wait_ms: 200, admitted_total: 9, rejected_timeout_total: 2 }, {})
    }
    const m = byName(computeMetrics(cur, prev, T0 + 2 * MIN))
    assert.strictEqual(m.workers, 2)
    assert.strictEqual(m.heavy_active, 4)
    assert.strictEqual(m.heavy_depth, 2)
    assert.strictEqual(m.heavy_oldest_wait_ms, 900, 'max, not sum')
    assert.strictEqual(m.heavy_admitted_per_min, 7) // (10 + 4) / 2
    assert.strictEqual(m.heavy_queued_per_min, 2)
    assert.strictEqual(m.heavy_rejected_full_per_min, 0.5)
    assert.strictEqual(m.heavy_rejected_timeout_per_min, 1)
    assert.strictEqual(m.heavy_mean_wait_ms, 1000) // 3000 ms over 3 queued admissions
    assert.strictEqual(m.interactive_mean_wait_ms, 0)
  })

  it('uses each pid\'s own baseline time', () => {
    // pid 1 was missed last run, so its baseline is two runs (2 min) old.
    const prev = { at: T0 + MIN, workers: { 1: { ...worker(1, 100, { admitted_total: 0 }, {}), _seenAt: T0 } } }
    const m = byName(computeMetrics({ 1: worker(1, 220, { admitted_total: 20 }, {}) }, prev, T0 + 2 * MIN))
    assert.strictEqual(m.heavy_admitted_per_min, 10)
  })

  it('ignores a restarted worker (pid reused with lower uptime) and new pids', () => {
    const prev = { at: T0, workers: { 1: { ...worker(1, 5000, { admitted_total: 900 }, {}), _seenAt: T0 } } }
    const cur = { 1: worker(1, 30, { admitted_total: 4 }, {}), 2: worker(2, 30, { admitted_total: 7 }, {}) }
    const m = byName(computeMetrics(cur, prev, T0 + MIN))
    assert.notProperty(m, 'heavy_admitted_per_min', 'no baseline anywhere -> no rate')
    assert.strictEqual(m.workers, 2)
  })

  it('tolerates a deployment without the wait counters', () => {
    const old = (pid, up, adm) => {
      const w = worker(pid, up, { admitted_total: adm }, {})
      delete w.admission.heavy.wait_ms_total
      delete w.admission.heavy.waited_admitted_total
      return w
    }
    const prev = { at: T0, workers: { 1: { ...old(1, 100, 0), _seenAt: T0 } } }
    const m = byName(computeMetrics({ 1: old(1, 160, 6) }, prev, T0 + MIN))
    assert.strictEqual(m.heavy_admitted_per_min, 6)
    assert.strictEqual(m.heavy_mean_wait_ms, 0)
  })
})
