/**
 * rpc/proteinFamily.js: the per-genome family cache must not serve one caller's private rows
 * to another. Offline: Redis and the genome_feature fetch are stubbed.
 *
 * The fetch stub models permission scoping: a private genome's rows come back only with the
 * owner's token; a public genome's rows come back for everyone.
 */

const { assert } = require('chai')
const { _makeFamilyDataFetcher: makeFetcher, _tokenKey: tokenKey } = require('../../rpc/proteinFamily')

const PUBLIC = '83332.12'
const PRIVATE = '1234567.89'
const OWNER = 'un=owner@bvbrc|tokenid=aaa|expiry=1|sig=xyz'
const OTHER = 'un=other@bvbrc|tokenid=bbb|expiry=1|sig=xyz'
const ROW = (n) => ({ pgfam_id: `PGF_${n}`, plfam_id: `PLF_${n}`, figfam_id: '', aa_length: n })

function setup () {
  const store = new Map()
  const fetches = []
  const fetcher = makeFetcher({
    cacheGet: async (k) => (store.has(k) ? store.get(k) : null),
    cacheSet: async (k, v) => { store.set(k, v) },
    cacheTouch: async () => {},
    ttl: 60,
    fetchRows: async (genomeId, token) => {
      fetches.push({ genomeId, token })
      if (genomeId === PUBLIC) return [ROW(1), ROW(2)]
      if (genomeId === PRIVATE && token === OWNER) return [ROW(3)]
      return []
    }
  })
  return { store, fetches, fetcher }
}

describe('proteinFamily pfs_ cache scoping', function () {
  it('owner first, then anonymous: the anonymous caller does NOT get the private rows', async function () {
    const { fetcher } = setup()
    assert.deepEqual(await fetcher(PRIVATE, { token: OWNER }), [ROW(3)])
    assert.deepEqual(await fetcher(PRIVATE, {}), [])
  })

  it('owner first, then another user: no private rows', async function () {
    const { fetcher } = setup()
    await fetcher(PRIVATE, { token: OWNER })
    assert.deepEqual(await fetcher(PRIVATE, { token: OTHER }), [])
  })

  it('anonymous first, then owner: the owner still gets their rows', async function () {
    const { fetcher } = setup()
    assert.deepEqual(await fetcher(PRIVATE, {}), [])
    assert.deepEqual(await fetcher(PRIVATE, { token: OWNER }), [ROW(3)])
  })

  it('never writes the shared key from a token-carrying fetch', async function () {
    const { fetcher, store } = setup()
    await fetcher(PRIVATE, { token: OWNER })
    assert.equal(store.get('pfs_a_' + PRIVATE), '[]', 'shared key holds only the anonymous answer')
    assert.equal(store.get(tokenKey(OWNER, PRIVATE)), JSON.stringify([ROW(3)]))
  })

  it('does not store the token itself in a key', async function () {
    const { fetcher, store } = setup()
    await fetcher(PRIVATE, { token: OWNER })
    for (const k of store.keys()) assert.notInclude(k, 'owner@bvbrc')
  })

  it('a public genome is one shared entry for everyone, fetched once', async function () {
    const { fetcher, fetches, store } = setup()
    assert.deepEqual(await fetcher(PUBLIC, { token: OWNER }), [ROW(1), ROW(2)])
    assert.deepEqual(await fetcher(PUBLIC, { token: OTHER }), [ROW(1), ROW(2)])
    assert.deepEqual(await fetcher(PUBLIC, {}), [ROW(1), ROW(2)])
    assert.lengthOf(fetches, 1)
    assert.isNull(fetches[0].token, 'the shared entry was filled anonymously')
    assert.deepEqual([...store.keys()], ['pfs_a_' + PUBLIC])
  })

  it('a private genome is cached per token', async function () {
    const { fetcher, fetches } = setup()
    await fetcher(PRIVATE, { token: OWNER })
    await fetcher(PRIVATE, { token: OWNER })
    // anonymous probe (once, then cached) + one owner fetch (then cached)
    assert.deepEqual(fetches.map((f) => f.token), [null, OWNER])
  })

  it('never reads the old unscoped pfs_<id> key, which may hold leaked private rows', async function () {
    const { fetcher, store } = setup()
    store.set('pfs_' + PRIVATE, JSON.stringify([ROW(3)])) // written by the pre-fix code for the owner
    assert.deepEqual(await fetcher(PRIVATE, {}), [])
  })

  it('rejects a genome id that is not taxon.N, before any fetch', async function () {
    const { fetcher, fetches } = setup()
    for (const bad of ['83332.12+OR+public:false', '*', '', '83332']) {
      try {
        await fetcher(bad, {})
        assert.fail(`accepted ${bad}`)
      } catch (err) {
        assert.match(err.message, /Invalid genome id/)
      }
    }
    assert.lengthOf(fetches, 0)
  })

  it('a failed fetch rejects and caches nothing', async function () {
    const store = new Map()
    const fetcher = makeFetcher({
      cacheGet: async (k) => (store.has(k) ? store.get(k) : null),
      cacheSet: async (k, v) => { store.set(k, v) },
      cacheTouch: async () => {},
      ttl: 60,
      fetchRows: async () => { throw new Error('Unable to retrieve family data for genome 83332.12') }
    })
    try {
      await fetcher(PUBLIC, {})
      assert.fail('resolved')
    } catch (err) {
      assert.match(err.message, /Unable to retrieve/)
    }
    assert.equal(store.size, 0)
  })
})
