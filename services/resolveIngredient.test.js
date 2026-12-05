jest.mock('./ingredientStore')
jest.mock('./spoonacular')

const { findIngredient, writeIngredient } = require('./ingredientStore')
const { fetchIngredient } = require('./spoonacular')
const { resolveIngredient } = require('./resolveIngredient')

const db = {}
const fetched = { id: 20081, name: 'wheat flour', estimatedPrices: { estimatedGramPrice: 0.1 } }

// fresh caches per call so tests don't bleed into each other
const opts = (extra = {}) => ({ apiKey: 'k', negativeCache: new Map(), inFlight: new Map(), ...extra })

beforeEach(() => jest.clearAllMocks())

describe('resolveIngredient', () => {
  test('cache hit → returns cached, never fetches or writes', async () => {
    findIngredient.mockResolvedValue({ id: 1, name: 'cached' })
    const r = await resolveIngredient(db, 'flour', opts())
    expect(r).toEqual({ id: 1, name: 'cached' })
    expect(fetchIngredient).not.toHaveBeenCalled()
    expect(writeIngredient).not.toHaveBeenCalled()
  })

  test('miss + no key → null, never fetches (Phase 1 behavior)', async () => {
    findIngredient.mockResolvedValue(null)
    const r = await resolveIngredient(db, 'flour', { negativeCache: new Map() })
    expect(r).toBeNull()
    expect(fetchIngredient).not.toHaveBeenCalled()
  })

  test('miss + key → fetches and registers BOTH the query and canonical name', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(fetched)
    writeIngredient.mockResolvedValue({ status: 'created' })
    const r = await resolveIngredient(db, 'flour', opts())
    expect(fetchIngredient).toHaveBeenCalledWith('flour', expect.objectContaining({ apiKey: 'k' }))
    expect(writeIngredient).toHaveBeenCalledWith(db, 'flour', fetched)
    expect(writeIngredient).toHaveBeenCalledWith(db, 'wheat flour', fetched) // canonical
    expect(r).toBe(fetched)
  })

  test('does not double-register when query equals canonical name', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(fetched)
    await resolveIngredient(db, 'Wheat Flour', opts())
    expect(writeIngredient).toHaveBeenCalledTimes(1)
  })

  test('concurrent normalized misses share one search and write-back', async () => {
    findIngredient.mockResolvedValue(null)
    writeIngredient.mockResolvedValue({ status: 'created' })
    fetchIngredient.mockImplementation(jest.requireActual('./spoonacular').fetchIngredient)
    let finishSearch
    let startSearch
    const searchStarted = new Promise(resolve => { startSearch = resolve })
    const searchResponse = new Promise(resolve => { finishSearch = resolve })
    const doc = { id: 11215, name: 'garlic', estimatedCost: { value: 1 } }
    const fetchImpl = jest.fn(async url => {
      if (url.includes('search?')) {
        startSearch()
        return searchResponse
      }
      return { ok: true, json: async () => doc }
    })
    const options = opts({ fetchImpl })
    const first = resolveIngredient(db, 'Garlic', options)
    const second = resolveIngredient(db, 'garlic', options)
    await searchStarted
    finishSearch({ ok: true, json: async () => ({ results: [{ id: doc.id }] }) })
    const [a, b] = await Promise.all([first, second])

    expect(fetchImpl.mock.calls.filter(([url]) => url.includes('search?'))).toHaveLength(1)
    expect(a).toMatchObject({ id: doc.id, name: 'garlic' })
    expect(b).toBe(a)
    expect(writeIngredient).toHaveBeenCalledTimes(1)
    expect(writeIngredient).toHaveBeenCalledWith(db, 'Garlic', a)
    expect(options.inFlight.size).toBe(0)
  })

  test('a failed shared fetch returns null and clears the in-flight map', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockImplementation(jest.requireActual('./spoonacular').fetchIngredient)
    let failSearch
    let startSearch
    const searchStarted = new Promise(resolve => { startSearch = resolve })
    const searchResponse = new Promise((resolve, reject) => { failSearch = reject })
    const fetchImpl = jest.fn(() => {
      startSearch()
      return searchResponse
    })
    const options = opts({ fetchImpl })
    const first = resolveIngredient(db, 'Garlic', options)
    const second = resolveIngredient(db, 'garlic', options)
    await searchStarted
    const pending = options.inFlight.get('garlic')
    failSearch(new Error('ECONNRESET'))
    expect(await Promise.all([first, second])).toEqual([null, null])
    expect(pending).toBeInstanceOf(Promise)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(options.inFlight.size).toBe(0)
    expect(writeIngredient).not.toHaveBeenCalled()
  })

  test('miss + key + no Spoonacular match → null, no write', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(null)
    const r = await resolveIngredient(db, 'zzz', opts())
    expect(r).toBeNull()
    expect(writeIngredient).not.toHaveBeenCalled()
  })

  test('an upstream error degrades to null (not a throw / 500)', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockRejectedValue(new Error('Spoonacular rate limit exceeded'))
    const r = await resolveIngredient(db, 'flour', opts())
    expect(r).toBeNull()
    expect(writeIngredient).not.toHaveBeenCalled()
  })

  test('negative cache: a repeated miss does not re-hit Spoonacular', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(null)
    const shared = new Map()
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared })
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared })
    expect(fetchIngredient).toHaveBeenCalledTimes(1) // second call short-circuited
  })

  test('negative cache entry expires', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(null)
    const shared = new Map()
    let clock = 1000
    const now = () => clock
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared, now })
    clock += 11 * 60 * 1000 // past the 10-min TTL
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared, now })
    expect(fetchIngredient).toHaveBeenCalledTimes(2)
  })

  test('a transient upstream failure is cached only briefly (60s short TTL)', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockRejectedValue(new Error('Spoonacular request timed out'))
    const shared = new Map()
    let clock = 1000
    const now = () => clock
    await resolveIngredient(db, 'flour', { apiKey: 'k', negativeCache: shared, now })
    // key-level: a transient failure pins the SHORT TTL exactly (not the 10-min one)
    expect(shared.get('flour')).toBe(1000 + 60 * 1000)
    clock += 90 * 1000 // 90s: past the 60s transient TTL, still inside the 10-min no-match TTL
    await resolveIngredient(db, 'flour', { apiKey: 'k', negativeCache: shared, now })
    expect(fetchIngredient).toHaveBeenCalledTimes(2) // retried — a blip doesn't blackhole it
  })

  test('a genuine no-match is cached long (10-min TTL, outlives the transient window)', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(null)
    const shared = new Map()
    let clock = 1000
    const now = () => clock
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared, now })
    // key-level: a clean no-match pins the LONG TTL exactly (distinguishes it from transient)
    expect(shared.get('zzz')).toBe(1000 + 10 * 60 * 1000)
    clock += 90 * 1000 // past the transient TTL but well within the 10-min no-match TTL
    await resolveIngredient(db, 'zzz', { apiKey: 'k', negativeCache: shared, now })
    expect(fetchIngredient).toHaveBeenCalledTimes(1) // a dead name stays negative-cached
  })

  test('negative cache keys on the normalized name (hyphen/space variants share one entry)', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(null)
    const shared = new Map()
    await resolveIngredient(db, 'all-purpose flour', { apiKey: 'k', negativeCache: shared })
    await resolveIngredient(db, 'all purpose flour', { apiKey: 'k', negativeCache: shared })
    await resolveIngredient(db, 'All  Purpose  Flour', { apiKey: 'k', negativeCache: shared })
    expect(fetchIngredient).toHaveBeenCalledTimes(1) // all collapse to one negative-cache key
    // key-level: prove the single entry is keyed by the normalized form
    expect([...shared.keys()]).toEqual(['all purpose flour'])
  })

  test('canonical write-back dedups hyphen/space variants via normalizeName', async () => {
    findIngredient.mockResolvedValue(null)
    // query and canonical name differ only by a hyphen → same normalized name.
    // The old key (name.toLowerCase().trim()) would double-register; normalizeName
    // collapses both to "all purpose flour", so only one write occurs.
    fetchIngredient.mockResolvedValue({ id: 1, name: 'all purpose flour' })
    writeIngredient.mockResolvedValue({ status: 'created' })
    await resolveIngredient(db, 'all-purpose flour', opts())
    expect(writeIngredient).toHaveBeenCalledTimes(1)
    expect(writeIngredient).toHaveBeenCalledWith(db, 'all-purpose flour', expect.anything())
  })

  test('rejects an over-long name before hitting Spoonacular', async () => {
    findIngredient.mockResolvedValue(null)
    const r = await resolveIngredient(db, 'x'.repeat(201), opts())
    expect(r).toBeNull()
    expect(fetchIngredient).not.toHaveBeenCalled()
  })

  test('a fetched doc lacking an id is not cached or served', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue({ name: 'no id', estimatedPrices: {} })
    const r = await resolveIngredient(db, 'flour', opts())
    expect(writeIngredient).not.toHaveBeenCalled()
    expect(r).toBeNull()
  })

  test('write-back failure does not fail the read', async () => {
    findIngredient.mockResolvedValue(null)
    fetchIngredient.mockResolvedValue(fetched)
    writeIngredient.mockRejectedValue(new Error('conflict'))
    const r = await resolveIngredient(db, 'flour', opts())
    expect(r).toBe(fetched)
  })
})
