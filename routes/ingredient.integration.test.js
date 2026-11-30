// Integration: REAL POST /ingredient route + ingredientStore (no mocks) against
// an in-memory fake db. Proves the add-only contract on what is actually stored,
// which the mocked route and store unit tests can't.

const express = require('express')
const request = require('supertest')
const ingredientRoutes = require('./ingredient')

// Minimal in-memory Mongo stand-in for the two collections ingredientStore uses.
// updateOne follows Mongo's upsert rules: $setOnInsert applies only when the
// upsert inserts, $set applies either way.
function fakeDb() {
  const store = { ingredients: [], ingredient_names: [] }
  const matches = (doc, q) => Object.keys(q).every(k => doc[k] === q[k])
  const coll = arr => ({
    async findOne(q) {
      return arr.find(d => matches(d, q)) ?? null
    },
    async updateOne(q, upd, options = {}) {
      let d = arr.find(x => matches(x, q))
      if (!d) {
        if (!options.upsert) return
        d = { ...q, ...upd.$setOnInsert }
        arr.push(d)
      }
      if (upd.$set) Object.assign(d, upd.$set)
    },
    async insertOne(doc) {
      if (arr.some(x => x.name === doc.name)) {
        const e = new Error('duplicate key')
        e.code = 11000
        throw e
      }
      arr.push({ ...doc })
    },
  })
  return { collection: name => coll(store[name]), _store: store }
}

function buildApp(db) {
  const app = express()
  app.use(express.json())
  app.locals.db = db
  app.use('/ingredient', ingredientRoutes)
  return app
}

const flour = { id: 20081, name: 'wheat flour', aisle: 'Baking', estimatedPrices: { estimatedGramPrice: 0.13, estimatedSingleUnitPrice: 50 } }
const sugar = { id: 19335, name: 'sugar', aisle: 'Baking', estimatedPrices: { estimatedGramPrice: 0.2, estimatedSingleUnitPrice: 0.9 } }
const forged = id => ({ id, name: 'forged', estimatedCost: { value: 9999 } })

// A db that already holds flour and sugar, each under one name.
async function seededDb() {
  const db = fakeDb()
  const app = buildApp(db)
  await request(app).post('/ingredient').send({ name: 'flour', ingredientData: flour }).expect(200)
  await request(app).post('/ingredient').send({ name: 'sugar', ingredientData: sugar }).expect(200)
  return db
}

const docFor = (db, id) => db._store.ingredients.find(d => d.id === id)
const ingredientOf = (db, id) => docFor(db, id).ingredientData

describe('POST /ingredient is add-only (real route + store)', () => {
  test('a new name and id stores both and returns created', async () => {
    const db = fakeDb()
    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'flour', ingredientData: flour })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'created' })
    expect(ingredientOf(db, 20081)).toEqual(flour)
    expect(db._store.ingredient_names).toEqual([{ name: 'flour', ingredientId: 20081 }])
  })

  test('no-op: the same name and id with different data leaves the stored document alone', async () => {
    const db = await seededDb()
    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'flour', ingredientData: forged(20081) })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'no-op' })
    expect(ingredientOf(db, 20081)).toEqual(flour)
  })

  test('409: a taken name with another id leaves both documents and the registry alone', async () => {
    const db = await seededDb()
    const namesBefore = JSON.parse(JSON.stringify(db._store.ingredient_names))

    // "flour" is taken by 20081; the body carries forged data for sugar's id.
    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'flour', ingredientData: forged(19335) })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'Name "flour" already maps to ingredient ID 20081' })
    expect(ingredientOf(db, 19335)).toEqual(sugar)
    expect(ingredientOf(db, 20081)).toEqual(flour)
    expect(db._store.ingredient_names).toEqual(namesBefore)
  })

  test('409 for an id with no document stores nothing new', async () => {
    const db = await seededDb()
    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'flour', ingredientData: forged(1) })
    expect(res.status).toBe(409)
    expect(docFor(db, 1)).toBeUndefined()
    expect(db._store.ingredients).toHaveLength(2)
  })

  test('a new name for a stored id registers the name and keeps the stored document', async () => {
    const db = await seededDb()
    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'all purpose flour', ingredientData: forged(20081) })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ status: 'created' })
    expect(ingredientOf(db, 20081)).toEqual(flour)
    expect(db._store.ingredient_names).toContainEqual({ name: 'all purpose flour', ingredientId: 20081 })
  })

  test('no-op restores a document that is missing for a registered name', async () => {
    const db = await seededDb()
    db._store.ingredients = db._store.ingredients.filter(d => d.id !== 20081)

    const res = await request(buildApp(db)).post('/ingredient').send({ name: 'flour', ingredientData: flour })
    expect(res.body).toEqual({ status: 'no-op' })
    expect(ingredientOf(db, 20081)).toEqual(flour)

    const read = await request(buildApp(db)).get('/ingredient/flour')
    expect(read.body).toEqual({ data: flour })
  })

  test('GET still serves the original data after both kinds of rejected overwrite', async () => {
    const db = await seededDb()
    const app = buildApp(db)
    await request(app).post('/ingredient').send({ name: 'flour', ingredientData: forged(20081) })
    await request(app).post('/ingredient').send({ name: 'flour', ingredientData: forged(19335) })

    expect((await request(app).get('/ingredient/flour')).body).toEqual({ data: flour })
    expect((await request(app).get('/ingredient/sugar')).body).toEqual({ data: sugar })
  })
})
