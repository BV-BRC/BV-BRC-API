const debug = require('debug')('p3api-server:ProteinFamily')
const { requestUrlForUrl, httpGet, httpRequest } = require('../util/http')
const Config = require('../config')

/*  Here we use a http agent because we are hitting the local server */
const http = require('http')
const agent = new http.Agent({
  keepAlive: true,
  maxSockets: 1
})


const redis = require('redis')
const redisOptions = Config.get('redis')
// Created on first use, not at load: an open client keeps a process (and mocha, which runs
// without --exit) alive, and loading this module for its tests must not need Redis.
let redisInstance = null
function redisClient () {
  if (!redisInstance) redisInstance = redis.createClient(redisOptions)
  return redisInstance
}
const RedisTTL = 60 * 60 * 24 // sec

function fetchFamilyDescriptionBatch (familyIdList) {
  return new Promise((resolve, reject) => {
    const familyRefHash = {}

    redisClient().mget(familyIdList, async (err, replies) => {
      if (err) {
        reject(new Error(`Unable to read family description from redis: ${err}`))
        return
      }
      const missingIds = []
      replies.forEach((reply, i) => {
        if (reply == null) {
          missingIds.push(familyIdList[i])
        } else {
          redisClient().expire(familyIdList[i], RedisTTL)
          familyRefHash[familyIdList[i]] = reply
        }
      })

      if (missingIds.length === 0) {
        resolve(familyRefHash)
      } else {
        httpRequest({
          port: Config.get('http_port'),
          agent: agent,
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/solrquery+x-www-form-urlencoded'
          },
          path: '/protein_family_ref/'
        }, `q=family_id:(${missingIds.join(' OR ')})&fl=family_id,family_product&rows=${missingIds.length}`).then((body) => {
          try {
            const parsed = JSON.parse(body)
            parsed.forEach(family => {
              redisClient().set(family.family_id, family.family_product, 'EX', RedisTTL)
              familyRefHash[family.family_id] = family.family_product
            })
          } catch (perr) {
            reject(new Error('Error Parsing JSON response from solr: ' + perr))
            return
          }

          resolve(familyRefHash)
        }, (error) => {
          reject(error)
        })
      }
    })
  })
}

async function fetchFamilyDescriptions (familyIdList) {
  const fetchSize = 3000
  const steps = Math.ceil(familyIdList.length / fetchSize)
  const allRequests = []
  const qSt = Date.now()

  for (let i = 0; i < steps; i++) {
    const subFamilyIdList = familyIdList.slice(i * fetchSize, Math.min((i + 1) * fetchSize, familyIdList.length))

    allRequests.push(fetchFamilyDescriptionBatch(subFamilyIdList))
  }

  debug('protein_family_ref checking cache took', (Date.now() - qSt) / 1000, 's')

  try {
    const body = await Promise.all(allRequests)
    debug('protein_family_ref took', (Date.now() - qSt) / 1000, 's')

    return body.reduce((r, b) => {
      return Object.assign(r, b)
    }, {})
  } catch (err) {
    return err
  }
}

/*
 * Per-genome family rows, cached in Redis — WITHOUT serving one caller's private rows to another.
 *
 * The cache used to be keyed on 'pfs_' + genomeId alone while the fetch that filled it ran
 * with the caller's token. An owner viewing a private genome therefore published its rows to
 * every later caller, anonymous included, for 24 h (sliding); and an anonymous request could
 * cache an empty answer that the owner then received for their own genome.
 *
 * Now:
 *   1. The SHARED key 'pfs_a_<genomeId>' is only ever written by an ANONYMOUS fetch, so it holds
 *      exactly what anyone may see (hiddenPublicTaxa and publicOwners apply to that fetch as
 *      to any anonymous query). A non-empty shared entry is served to every caller: all
 *      features of a genome carry that genome's permissions, so a logged-in user sees the same
 *      rows. Public genomes — nearly all — share one entry across all users.
 *   2. An empty shared answer means private, hidden or nonexistent. A caller with a token then
 *      fetches with it, cached under 'pfs_u_<sha256(token)>_<genomeId>': readable only by a
 *      holder of the same token (which the inner request validates). Hashing avoids trusting
 *      the unvalidated user name inside the token and keeps the token out of Redis.
 *
 * Do NOT let a token-carrying fetch write the shared key, even when its rows look public:
 * a user with access to a hidden-taxon genome would publish it.
 *
 * Exported as a factory (makeFamilyDataFetcher) so the policy is testable offline.
 */
const crypto = require('crypto')

const GENOME_ID_RE = /^\d+\.\d+$/

// 'pfs_a_', not the old 'pfs_': entries under the old key may hold private rows written by a
// token-carrying fetch, and the sliding TTL keeps a popular one alive indefinitely. A new
// prefix means nothing reads them again, so they expire within RedisTTL of the deploy.
function sharedKey (genomeId) {
  return 'pfs_a_' + genomeId
}

function tokenKey (token, genomeId) {
  const h = crypto.createHash('sha256').update(String(token)).digest('hex')
  return `pfs_u_${h}_${genomeId}`
}

/**
 * @param {Object} deps
 * @param {Function} deps.cacheGet - async (key) => string|null
 * @param {Function} deps.cacheSet - async (key, value, ttlSec) => void
 * @param {Function} deps.cacheTouch - async (key, ttlSec) => void
 * @param {Function} deps.fetchRows - async (genomeId, token|null) => Array
 * @param {number} deps.ttl - seconds
 * @returns {Function} async (genomeId, options) => Array
 */
function makeFamilyDataFetcher ({ cacheGet, cacheSet, cacheTouch, fetchRows, ttl }) {
  async function cached (key, load) {
    const hit = await cacheGet(key)
    if (hit != null) {
      cacheTouch(key, ttl).catch(() => {})
      return JSON.parse(hit)
    }
    const rows = await load()
    await cacheSet(key, JSON.stringify(rows), ttl)
    return rows
  }

  return async function fetchFamilyDataByGenomeId (genomeId, options = {}) {
    genomeId = String(genomeId)
    // Also keeps client input out of the Solr q= below.
    if (!GENOME_ID_RE.test(genomeId)) {
      throw new Error(`Invalid genome id: ${genomeId.slice(0, 40)}`)
    }

    const publicRows = await cached(sharedKey(genomeId), () => fetchRows(genomeId, null))
    if (publicRows.length > 0 || !options.token) return publicRows

    return cached(tokenKey(options.token, genomeId), () => fetchRows(genomeId, options.token))
  }
}

function redisCall (method, ...args) {
  return new Promise((resolve, reject) => {
    redisClient()[method](...args, (err, reply) => err ? reject(new Error(`redis ${method}: ${err}`)) : resolve(reply))
  })
}

async function fetchRowsViaApi (genomeId, token) {
  debug(`fetching family rows for ${genomeId} (${token ? 'with' : 'without'} token)`)
  const res = await httpGet({
    port: Config.get('http_port'),
    agent: agent,
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/solrquery+x-www-form-urlencoded',
      'Authorization': token || ''
    },
    path: `/genome_feature/?q=genome_id:${genomeId}+AND+annotation:PATRIC+AND+feature_type:CDS&rows=25000&fl=pgfam_id,plfam_id,figfam_id,aa_length`
  })
  let body
  try {
    body = JSON.parse(res)
  } catch (err) {
    throw new Error(`Unable to retrieve family data for genome ${genomeId}`)
  }
  if (!Array.isArray(body)) {
    throw new Error(`Unable to retrieve family data for genome ${genomeId}`)
  }
  return body
}

const fetchFamilyDataByGenomeId = makeFamilyDataFetcher({
  cacheGet: (key) => redisCall('get', key),
  cacheSet: (key, value, ttl) => redisCall('set', key, value, 'EX', ttl),
  cacheTouch: (key, ttl) => redisCall('expire', key, ttl),
  fetchRows: fetchRowsViaApi,
  ttl: RedisTTL
})

async function fetchFamilyData (familyType, genomeIdList, options) {
  const familyIdField = familyType + '_id'

  const qSt = Date.now()
  const body = []
  for (let i = 0, len = genomeIdList.length; i < len; i++) {
    body[i] = await fetchFamilyDataByGenomeId(genomeIdList[i], options)
  }

  debug('fetching family data took ', (Date.now() - qSt) / 1000, 's')

  const totalFamilyIdDict = {}

  body.forEach((data, i) => {
    const genomeId = genomeIdList[i]

    data.forEach(row => {
      const fid = row[familyIdField]
      if (fid === '' || fid === undefined) return

      if (totalFamilyIdDict.hasOwnProperty(fid)) {
        if (totalFamilyIdDict[fid].hasOwnProperty(genomeId)) {
          totalFamilyIdDict[fid][genomeId].push(row['aa_length'])
        } else {
          // has fid, but not genome id
          totalFamilyIdDict[fid][genomeId] = [row['aa_length']]
        }
      } else {
        totalFamilyIdDict[fid] = {}
        totalFamilyIdDict[fid][genomeId] = [row['aa_length']]
      }
    })
  })
  return totalFamilyIdDict
}

async function processProteinFamily (pfState, options) {
  // moved from MemoryStore implementation.
  const familyType = pfState['familyType']
  const genomeIds = pfState.genomeIds

  try {
    const totalFamilyIdDict = await fetchFamilyData(familyType, genomeIds, options)
    const familyIdList = Object.keys(totalFamilyIdDict)

    const familyRefHash = await fetchFamilyDescriptions(familyIdList)

    const qSt = Date.now()
    const data = []
    familyIdList.sort().forEach(familyId => {
      const proteins = genomeIds.map(genomeId => {
        return totalFamilyIdDict[familyId][genomeId]
      })
        .filter(row => row !== undefined)
        .reduce((total, proteins) => {
          return total.concat(proteins)
        }, [])

      const aa_length_max = Math.max.apply(Math, proteins)
      const aa_length_min = Math.min.apply(Math, proteins)
      const aa_length_sum = proteins.reduce((total, val) => total + val, 0)
      const aa_length_mean = aa_length_sum / proteins.length
      const aa_length_variance = proteins.map(val => Math.pow(val - aa_length_mean, 2))
        .reduce((total, val) => total + val, 0) / proteins.length
      const aa_length_std = Math.sqrt(aa_length_variance)

      // debug(proteins, aa_length_mean, aa_length_variance, aa_length_std);

      const genomeString = genomeIds.map(genomeId => {
        if (totalFamilyIdDict[familyId].hasOwnProperty(genomeId)) {
          const hexCount = (totalFamilyIdDict[familyId][genomeId].length).toString(16)
          return (hexCount.length === 1) ? `0${hexCount}` : hexCount
        } else {
          return '00'
        }
      }).join('')

      const row = {
        family_id: familyId,
        feature_count: proteins.length,
        genome_count: Object.keys(totalFamilyIdDict[familyId]).length,
        aa_length_std: aa_length_std,
        aa_length_max: aa_length_max,
        aa_length_mean: aa_length_mean,
        aa_length_min: aa_length_min,
        description: familyRefHash[familyId],
        genomes: genomeString
      }
      data.push(row)
    })

    debug('processing protein family data took ', (Date.now() - qSt) / 1000, 's')

    return data
  } catch (err) {
    return err
  }
}

module.exports = {
  // exported for tests
  _makeFamilyDataFetcher: makeFamilyDataFetcher,
  _tokenKey: tokenKey,
  requireAuthentication: false,
  validate: function (params) {
    const pfState = params[0]
    return pfState && pfState.genomeIds.length > 0
  },
  execute: async function (params) {
    return new Promise((resolve, reject) => {
      const pfState = params[0]
      const opts = params[1]

      processProteinFamily(pfState, opts).then((result) => {
        resolve(result)
      }, (err) => {
        reject(new Error(`Unable to process protein family queries. ${err}`))
      })
    })
  }
}
