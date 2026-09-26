const { normalizeName } = require('./normalizeName')

// Kroger prices are store- and time-specific, so unlike Spoonacular metadata
// they are partitioned by locationId (the store) + normalized ingredient name.
// Docs carry a `fetchedAt` Date that a TTL index uses to auto-expire them; the
// package also re-checks freshness against its own krogerCacheTtlMs.

async function findKrogerPrice(db, locationId, name) {
  const normalized = normalizeName(name)
  const doc = await db
    .collection('kroger_prices')
    .findOne({ locationId, name: normalized })
  return doc ? doc.priceData : null
}

async function writeKrogerPrice(db, locationId, name, priceData) {
  const normalized = normalizeName(name)
  await db.collection('kroger_prices').updateOne(
    { locationId, name: normalized },
    {
      $set: {
        locationId,
        name: normalized,
        priceData,
        // Stored as a Date (not the ISO string) so the TTL index can act on it.
        fetchedAt: new Date(),
      },
    },
    { upsert: true }
  )
  return { status: 'ok' }
}

module.exports = { findKrogerPrice, writeKrogerPrice }
