// Exercises the REAL index.js wiring (not a hand-copied replica): the POST-only
// write limiter, the 64kb body cap, and the JSON error handler. index.js guards
// its Mongo connect/listen behind `require.main === module`, so requiring it here
// yields the configured app with no network side effects.

const request = require('supertest')

jest.mock('./services/ingredientStore')
const { findIngredient, writeIngredient } = require('./services/ingredientStore')

// The write limiter reads env at module load — set a low cap BEFORE requiring app.
process.env.WRITE_RATE_LIMIT_MAX = '2'
process.env.WRITE_RATE_LIMIT_WINDOW_MS = '60000'

const app = require('./index')
app.locals.db = {} // DB work is delegated to the mocked store

const flourData = { id: 20081, name: 'wheat flour', estimatedCost: { value: 0.13 } }

beforeEach(() => jest.clearAllMocks())

describe('index.js real wiring', () => {
  test('POST /ingredient is rate-limited at the real mount, GET is not', async () => {
    writeIngredient.mockResolvedValue({ status: 'created' })
    findIngredient.mockResolvedValue(null)
    const post = () =>
      request(app).post('/ingredient').send({ name: 'flour', ingredientData: flourData })

    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(429) // 3rd POST exceeds WRITE_RATE_LIMIT_MAX=2

    // GET reads are never subject to the write limiter, even once POSTs are blocked.
    expect((await request(app).get('/ingredient/flour')).status).toBe(200)
  })

  test('POST body over the 64kb cap → 413 JSON, handler never runs', async () => {
    writeIngredient.mockResolvedValue({ status: 'created' })
    const big = { id: 1, blob: 'x'.repeat(70 * 1024) } // ~70kb > 64kb cap
    const res = await request(app)
      .post('/ingredient')
      .send({ name: 'flour', ingredientData: big })
    expect(res.status).toBe(413)
    expect(res.body).toHaveProperty('error') // JSON shape, not Express's HTML page
    expect(writeIngredient).not.toHaveBeenCalled() // rejected before the handler
  })

  test('malformed JSON body → 400 JSON', async () => {
    const res = await request(app)
      .post('/ingredient')
      .set('Content-Type', 'application/json')
      .send('{ not valid json')
    expect(res.status).toBe(400)
    expect(res.body).toHaveProperty('error')
  })

  test('GET /health is unaffected by the write limiter and body cap', async () => {
    app.locals.db = okDb()
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'ok', service: 'ingredient-parser' })
  })
})

// ─── /health reflects real cache readability ─────────────────────────────────

// A db whose ingredient_names.findOne behaves however the test needs.
function dbWhere(findOne) {
  return { collection: () => ({ findOne }) }
}
const okDb = () => dbWhere(() => Promise.resolve(null))

describe('GET /health probes the database', () => {
  const original = app.locals.db
  afterEach(() => {
    app.locals.db = original
  })

  test('200 ok when the cache is readable', async () => {
    app.locals.db = dbWhere(() => Promise.resolve({ _id: 'x' }))
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('ok')
  })

  test('an empty cache is healthy, not degraded (freshly pointed cluster)', async () => {
    app.locals.db = dbWhere(() => Promise.resolve(null))
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('ok')
  })

  // THE REGRESSION. The cluster this service used was terminated while it kept
  // answering /health with a static 200, so nothing revealed that every lookup
  // was failing. A static health check passes this test's scenario; a real one
  // must not.
  test('503 degraded when the database is unreachable', async () => {
    app.locals.db = dbWhere(() =>
      Promise.reject(new Error('tlsv1 alert internal error'))
    )
    const res = await request(app).get('/health')
    expect(res.status).toBe(503)
    expect(res.body.status).toBe('degraded')
    // Still reports identity + key visibility, which is what you want mid-incident.
    expect(res.body).toMatchObject({ service: 'ingredient-parser' })
    expect(typeof res.body.spoonacular).toBe('boolean')
  })

  test('503 degraded before the DB is initialised', async () => {
    app.locals.db = undefined
    const res = await request(app).get('/health')
    expect(res.status).toBe(503)
    expect(res.body.status).toBe('degraded')
  })

  test('503 degraded when the probe hangs past its timeout', async () => {
    app.locals.db = dbWhere(() => new Promise(() => {})) // never settles
    const res = await request(app).get('/health')
    expect(res.status).toBe(503)
    expect(res.body.status).toBe('degraded')
  }, 10000)
})
