const { findKrogerPrice, writeKrogerPrice } = require('./krogerPriceStore')

function makeDb(priceDoc = null) {
  const coll = {
    findOne: jest.fn().mockResolvedValue(priceDoc),
    updateOne: jest.fn().mockResolvedValue({}),
  }
  return { db: { collection: () => coll }, coll }
}

const eggPrice = {
  locationId: '01400943',
  store: 'Ralphs',
  matchedProduct: 'Kroger Grade A Large Eggs',
  regular: 3.49,
  promo: null,
  perUnit: 0.1938,
  unit: 'ct',
  fetchedAt: '2026-06-01T00:00:00.000Z',
}

describe('findKrogerPrice', () => {
  test('returns priceData on a store + name hit', async () => {
    const { db } = makeDb({ priceData: eggPrice })
    const result = await findKrogerPrice(db, '01400943', 'eggs')
    expect(result).toEqual(eggPrice)
  })

  test('returns null on a miss', async () => {
    const { db } = makeDb(null)
    expect(await findKrogerPrice(db, '01400943', 'eggs')).toBeNull()
  })

  test('partitions by locationId and normalizes the name', async () => {
    const { db, coll } = makeDb(null)
    await findKrogerPrice(db, '01400943', 'Large-Eggs ')
    expect(coll.findOne).toHaveBeenCalledWith({
      locationId: '01400943',
      name: 'large eggs',
    })
  })
})

describe('writeKrogerPrice', () => {
  test('upserts keyed by store + normalized name and stamps a Date', async () => {
    const { db, coll } = makeDb(null)
    await writeKrogerPrice(db, '01400943', 'Large-Eggs', eggPrice)

    const [filter, update, opts] = coll.updateOne.mock.calls[0]
    expect(filter).toEqual({ locationId: '01400943', name: 'large eggs' })
    expect(opts).toEqual({ upsert: true })
    expect(update.$set.priceData).toEqual(eggPrice)
    expect(update.$set.fetchedAt).toBeInstanceOf(Date)
  })
})
