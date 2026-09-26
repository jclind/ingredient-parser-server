const express = require('express')
const {
  findKrogerPrice,
  writeKrogerPrice,
} = require('../services/krogerPriceStore')

const router = express.Router()

// GET /kroger-price/:locationId/:name → { data: KrogerPriceData | null }
router.get('/:locationId/:name', async (req, res) => {
  try {
    const data = await findKrogerPrice(
      req.app.locals.db,
      req.params.locationId,
      req.params.name
    )
    res.json({ data })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /kroger-price  body: { name, priceData } (priceData.locationId required)
router.post('/', async (req, res) => {
  try {
    const { name, priceData } = req.body

    if (!name || !priceData || !priceData.locationId) {
      return res
        .status(400)
        .json({ error: 'name and priceData (with locationId) are required' })
    }

    const result = await writeKrogerPrice(
      req.app.locals.db,
      priceData.locationId,
      name,
      priceData
    )
    res.json({ status: result.status })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
