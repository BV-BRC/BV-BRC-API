# Admission control metrics in Ganglia

`scripts/admission-ganglia.js` reads `/stats` on an API host and publishes the
admission-pool numbers with `gmetric`. It needs only Node (no npm dependencies) and the
host's existing gmond setup.

## Install (per API host)

```bash
# 1. check gmetric is present and gmond.conf points at the Ganglia server
which gmetric                       # elm: /usr/bin/gmetric, 3.7.2
grep -A4 '^udp_send_channel' /etc/ganglia/gmond.conf   # elm: host = bio-gp.cels.anl.gov, port 8649

# 2. look at what it would send (run it twice: rates need a previous reading)
node scripts/admission-ganglia.js --dry-run
sleep 60; node scripts/admission-ganglia.js --dry-run

# 3. cron, once a minute
* * * * * cd /path/to/p3_api && node scripts/admission-ganglia.js >> /var/log/p3api-ganglia.log 2>&1
```

gmetric is called without destination arguments, so it sends wherever
`/etc/ganglia/gmond.conf`'s `udp_send_channel` points. Metrics appear under the host in the
**`p3api_admission`** group a minute or two after the first send. Each metric has
`tmax 120`/`dmax 600`, so if the cron job stops, the graphs go stale and the metrics
disappear after 10 minutes.

Options: `--url` (default `http://127.0.0.1:13001`; use the port pm2 listens on), `--samples`
(default 15), `--state` (default `~/.p3api-admission-ganglia.json`), `--prefix`
(`p3api_adm_`), `--group`, `--gmetric <path>`, `--dry-run`. The exit code is non-zero if
`/stats` is unreachable or a gmetric call fails, and the reason goes to stderr with a
timestamp.

## Metrics

| metric | meaning |
|---|---|
| `p3api_adm_workers` | distinct worker pids seen this run |
| `p3api_adm_enabled` | 1 if admission is enforcing |
| `p3api_adm_sockets_queued` | requests waiting for a socket in Node's http agents, summed |
| `p3api_adm_<pool>_active` | slots in use, summed over workers |
| `p3api_adm_<pool>_depth` | requests queued for a slot, summed |
| `p3api_adm_<pool>_oldest_wait_ms` | longest current wait, max over workers |
| `p3api_adm_<pool>_admitted_per_min` | admissions, immediate or after queueing |
| `p3api_adm_<pool>_queued_per_min` | arrivals that had to queue |
| `p3api_adm_<pool>_rejected_full_per_min` | 429s because the queue was full |
| `p3api_adm_<pool>_rejected_timeout_per_min` | 429s after waiting `maxWaitMs` |
| `p3api_adm_<pool>_mean_wait_ms` | mean wait of requests admitted after queueing, this interval |

`<pool>` is `heavy` or `interactive`. The `*_per_min` and `mean_wait_ms` metrics need the
wait counters from PR #311. Against an older deployment, the rates still work and
`mean_wait_ms` reads 0.

## How it reads a multi-worker deployment

`/stats` is answered by one pm2 worker per connection and reports only that worker's
pools (see CLAUDE.md, "Pool state is per worker"). The script makes `--samples` requests,
each on a fresh connection so pm2's round-robin spreads them across workers. It keeps the
latest reading per pid and sums across pids. **If `p3api_adm_workers` reads below the real
worker count, raise `--samples`**: the gauges are then an undercount, and the rates miss
that worker for the run.

The counters are cumulative per worker. Each rate is that worker's delta since its own
previous reading, divided by its own interval, then summed across workers. A restarted
worker (new pid, or the same pid with lower uptime) gives no rate until its second
reading. The first run after install sends gauges only.

`active`, `depth` and `oldest_wait_ms` are instantaneous samples taken once a minute, so
a burst that queues and drains between runs shows up in the rates and `mean_wait_ms`, not
in the gauges. The `[Admission] slow wait` log lines cover individual requests.

Sampling `/stats` doesn't occupy an admission slot (`/stats` isn't under `/:dataType/`), so
the script can't perturb what it measures.

## Reading it

- `queued_per_min` > 0 with `rejected_*` at 0: the queue is absorbing bursts, as designed.
- `mean_wait_ms` approaching the pool's `maxWaitMs` (heavy 10 s, interactive 1 s by
  default): close to shedding. `rejected_timeout_per_min` starts next.
- `rejected_full_per_min` without timeouts: short, sharp bursts deeper than the queue.
- `heavy_active` pinned at slots × workers for long periods: downloads are saturating the
  pool. Correlate with Solr host load before raising `heavyMaxConcurrent`.
- `sockets_queued` > 0: the admission pool is larger than the socket pool, which breaks the
  sizing rule in `lib/SolrAdmissionControl.js`.

Offline test: `tests/test-util/test.admission-ganglia.spec.js`.
