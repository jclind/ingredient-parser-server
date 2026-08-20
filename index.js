require('dotenv').config()
const express = require('express')
const cors = require('cors')
const { MongoClient } = require('mongodb')
const ingredientRoutes = require('./routes/ingredient')
const ingredientV2Routes = require('./routes/ingredientV2')
const { rateLimit } = require('./services/rateLimit')

const app = express()
const PORT = process.env.PORT || 4001

// Behind Railway's edge proxy — trust the first hop so req.ip reflects the real
// client (X-Forwarded-For), which the rate limiter keys on.
app.set('trust proxy', 1)

app.use(cors())
// Only POST /ingredient carries a body (a single ingredient doc, a few KB at
// most). Cap it well below the 100kb default so an oversized poison payload is
// rejected by the parser before it reaches a handler.
app.use(express.json({ limit: '64kb' }))

// Rate-limit writes to the shared cache (POST /ingredient) without throttling
// the cheap cached reads (GET). The v1 client write-back has no auth, so this is
// the volume guard against cache-write spam. Tunable via env.
const writeLimiter = rateLimit({
  windowMs: Number(process.env.WRITE_RATE_LIMIT_WINDOW_MS) || 60_000,
  max: Number(process.env.WRITE_RATE_LIMIT_MAX) || 60,
})

// Reports 200 { status: 'ok' } only when this process can actually READ the
// cache, and 503 { status: 'degraded' } otherwise.
//
// It used to be a static 200. That hid a real outage: the service connected to
// Mongo fine at boot, the cluster was terminated weeks later, and /health kept
// answering 200 while every GET /v2/ingredient/:name hung for 30s and then 500'd
// with a TLS handshake error. Nothing alerted, and the Prepify client that
// depends on this service just silently lost ingredient prices and images.
// Connect-time success says nothing about the state of the database now.
//
// The probe is a real query rather than a `ping`, for the same reason: a ping can
// be answered by a cluster that can no longer serve queries (Prepify hit exactly
// that, see its app.js). `ingredient_names` is the collection every lookup starts
// from, so if it is unreadable this service cannot do its job. The empty filter
// with an _id projection is O(1), and a null result (cold, empty cache) is
// healthy — a freshly pointed cluster must not report degraded.
//
// `spoonacular` stays a boolean, never the key itself: it says whether this
// process can see SPOONACULAR_API_KEY, i.e. whether server-side fetch is active.
app.get('/health', async (req, res) => {
  const base = {
    service: 'ingredient-parser',
    spoonacular: !!process.env.SPOONACULAR_API_KEY,
  }
  let timer
  try {
    const db = req.app.locals.db
    if (!db) throw new Error('db not initialised')
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('health probe timeout')), 2000)
    })
    await Promise.race([
      db.collection('ingredient_names').findOne({}, { projection: { _id: 1 } }),
      timeout,
    ])
    res.json({ status: 'ok', ...base })
  } catch (err) {
    res.status(503).json({ status: 'degraded', ...base })
  } finally {
    clearTimeout(timer)
  }
})

app.use(
  '/ingredient',
  (req, res, next) => (req.method === 'POST' ? writeLimiter(req, res, next) : next()),
  ingredientRoutes
)
// Rate-limit the paid /v2 path (Spoonacular-backed). Tunable via env.
app.use(
  '/v2/ingredient',
  rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
    max: Number(process.env.RATE_LIMIT_MAX) || 120,
  }),
  ingredientV2Routes
)

// Centralized error handler — keep the API's JSON { error } shape for body-parser
// failures (oversized body → 413, malformed JSON → 400) rather than Express's
// default HTML error page. Must be registered after the routes.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' })
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body' })
  console.error(`[error] ${err.message}`)
  res.status(err.status || 500).json({ error: 'Internal server error' })
})

const MONGO_URI = process.env.MONGO_URI

// This service owns its data and no longer borrows Prepify's database.
//
// It used to call client.db('prepify'), a leftover from the v1 in-process era
// when the package wrote to whatever Mongo it was handed. That put `ingredients`
// and `ingredient_names` inside the consuming app's database, where they looked
// like stray Prepify collections that nobody dared delete. Both are this
// service's own cache. Overridable so a deploy can point at a differently-named
// database without a code change.
const DB_NAME = process.env.MONGO_DB_NAME || 'ingredient_parser'

async function start() {
  try {
    // Fail fast. The driver defaults to a 30s server-selection window, so an
    // unreachable cluster made every request hang for the full 30s before
    // erroring (measured against the terminated cluster on 2026-08-20: 30.2s).
    // Five seconds is well past a healthy Atlas handshake and short enough that
    // a caller gets a real error instead of a stalled page.
    const client = await MongoClient.connect(MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
    })
    const db = client.db(DB_NAME)
    app.locals.db = db

    await db.collection('ingredients').createIndex({ id: 1 }, { unique: true })
    await db.collection('ingredient_names').createIndex({ name: 1 }, { unique: true })

    console.log(`Connected to MongoDB (db: ${DB_NAME})`)
    app.listen(PORT, () => {
      console.log(`Ingredient parser service running on port ${PORT}`)
    })
  } catch (err) {
    console.error('Failed to connect to MongoDB:', err.message)
    process.exit(1)
  }
}

// Connect + listen only when run directly (`node index.js`). When required by a
// test, just export the configured app so the real wiring can be exercised.
if (require.main === module) start()

module.exports = app
