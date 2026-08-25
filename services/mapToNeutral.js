// Projects a stored ingredient doc (raw Spoonacular / v1-enriched shape) into the
// v2 vendor-neutral wire shape. Pure and defensive: the storage layer is untouched;
// this is purely a read-time projection used by the /v2 route.
//
// Note on image: we return the bare filename, not a resolved CDN URL, so the
// client keeps control of the image size (a display concern).

const asString = v => (typeof v === 'string' ? v : null)
const asFiniteNumber = v =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

// A real nutrition blob is a non-array object with a `nutrients` array. Anything
// else (an array, `{}`, a string) is rejected so the neutral `nutrition` field
// is honestly either a usable object or null.
const asNutrition = n =>
  n && typeof n === 'object' && !Array.isArray(n) && Array.isArray(n.nutrients)
    ? n
    : null

// Spoonacular's `estimatedSingleUnitPrice` comes from an `/information?amount=1`
// call, which prices one of the *ingredient's own default unit*. For countable
// things that unit is the item (one egg, one onion) and the number is a real
// per-item price. For bulk goods the default unit IS a gram, so the call returns
// the per-gram price and we'd be handing clients a per-gram figure labelled
// per-unit. A 20-ingredient probe on 2026-08-25 made the tell exact: salsa,
// flour, yogurt, black beans, soy sauce and every other bulk ingredient came
// back with the two values identical to the cent, while egg (24 vs 0.55), onion
// (24.2 vs 0.22) and chicken breast (200.39 vs 0.89) never matched.
//
// Downstream this was a ~236x undercount: `1 1/3 cup salsa` priced as 1.33
// *grams* and rendered as $0.01. The consuming package gained its own guard in
// 2.1.0, but the wire shape should be honest on its own, and dropping it here
// also fixes every already-cached document without a re-fetch.
//
// A genuine per-item price that happens to equal the per-gram price is possible
// and costs us one omitted estimate. That's the safe direction to be wrong in.
function normalizePerUnit(perGramCents, perUnitCents) {
  if (perGramCents === undefined || perUnitCents === undefined) return perUnitCents
  return perUnitCents === perGramCents ? undefined : perUnitCents
}

function mapToNeutral(raw) {
  if (!raw || typeof raw !== 'object') return null

  const ep = raw.estimatedPrices || {}
  const cost = raw.estimatedCost || {}

  const perGramCents = asFiniteNumber(ep.estimatedGramPrice) ?? asFiniteNumber(cost.value)

  return {
    name: asString(raw.name) ?? asString(raw.originalName) ?? '',
    category: asString(raw.aisle),
    imageFilename: asString(raw.image),
    possibleUnits: Array.isArray(raw.possibleUnits)
      ? raw.possibleUnits.filter(u => typeof u === 'string')
      : [],
    nutrition: asNutrition(raw.nutrition),
    estimatedPrices: {
      // v1 enrichment writes estimatedPrices (two Spoonacular calls:
      // amount=1&unit=grams and amount=1). Fall back to estimatedCost.value for
      // the per-gram price — for the grams-fetched doc that value IS per-gram
      // cents (verified: it equals estimatedGramPrice on live data).
      perGramCents,
      perUnitCents: normalizePerUnit(
        perGramCents,
        asFiniteNumber(ep.estimatedSingleUnitPrice)
      ),
    },
  }
}

module.exports = { mapToNeutral }
