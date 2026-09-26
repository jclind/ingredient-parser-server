require('dotenv').config()
const express = require('express')
const cors = require('cors')
const { MongoClient } = require('mongodb')
const ingredientRoutes = require('./routes/ingredient')
const krogerPriceRoutes = require('./routes/krogerPrice')

const app = express()
const PORT = process.env.PORT || 4001

// How long a cached Kroger price lives before Mongo auto-removes it. Defaults to
// 48h so stale store prices clear themselves even if a client never re-fetches.
const KROGER_PRICE_TTL_SECONDS =
  Number(process.env.KROGER_PRICE_TTL_SECONDS) || 48 * 60 * 60

app.use(cors())
app.use(express.json())

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'ingredient-parser' }))

app.use('/ingredient', ingredientRoutes)
app.use('/kroger-price', krogerPriceRoutes)

const MONGO_URI = process.env.MONGO_URI

MongoClient.connect(MONGO_URI)
  .then(async (client) => {
    const db = client.db(process.env.MONGO_DB || 'prepify')
    app.locals.db = db

    await db.collection('ingredients').createIndex({ id: 1 }, { unique: true })
    await db.collection('ingredient_names').createIndex({ name: 1 }, { unique: true })

    // v2: per-store Kroger price cache. Unique on (store, ingredient) so each
    // store keeps one current price per name; TTL index auto-expires stale rows.
    await db
      .collection('kroger_prices')
      .createIndex({ locationId: 1, name: 1 }, { unique: true })
    await db
      .collection('kroger_prices')
      .createIndex({ fetchedAt: 1 }, { expireAfterSeconds: KROGER_PRICE_TTL_SECONDS })

    console.log('Connected to MongoDB')
    app.listen(PORT, () => {
      console.log(`Ingredient parser service running on port ${PORT}`)
    })
  })
  .catch((err) => {
    console.error('Failed to connect to MongoDB:', err.message)
    process.exit(1)
  })
