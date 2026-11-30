const { normalizeName } = require('./normalizeName')

async function findIngredient(db, name) {
  const normalized = normalizeName(name)
  const nameDoc = await db.collection('ingredient_names').findOne({ name: normalized })
  if (!nameDoc) return null

  const doc = await db.collection('ingredients').findOne({ id: nameDoc.ingredientId })
  return doc ? doc.ingredientData : null
}

// Returns { status: 'created' | 'no-op' | 'conflict', message? }
//
// Add-only. POST /ingredient has no auth, so a write can add an ingredient or a
// new name for one, but it never replaces a stored document. The name check runs
// first, so a conflict writes nothing. $setOnInsert only takes effect when the
// upsert inserts, so an existing document for this id stays as it is.
async function writeIngredient(db, name, ingredientData) {
  const { id } = ingredientData
  const normalized = normalizeName(name)

  const existing = await db.collection('ingredient_names').findOne({ name: normalized })

  if (existing && existing.ingredientId !== id) {
    return {
      status: 'conflict',
      message: `Name "${normalized}" already maps to ingredient ID ${existing.ingredientId}`,
    }
  }

  // Runs for no-op too, so a registered name whose document went missing gets
  // one back instead of missing on every read.
  await db.collection('ingredients').updateOne(
    { id },
    { $setOnInsert: { ingredientData } },
    { upsert: true }
  )

  if (existing) return { status: 'no-op' }

  try {
    await db.collection('ingredient_names').insertOne({ name: normalized, ingredientId: id })
    return { status: 'created' }
  } catch (err) {
    // Race condition: another request inserted the same name between our findOne and insertOne
    if (err.code === 11000) {
      const raceDoc = await db.collection('ingredient_names').findOne({ name: normalized })
      if (raceDoc && raceDoc.ingredientId === id) return { status: 'no-op' }
      return {
        status: 'conflict',
        message: `Name "${normalized}" already maps to ingredient ID ${raceDoc?.ingredientId}`,
      }
    }
    throw err
  }
}

module.exports = { findIngredient, writeIngredient }
