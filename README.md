# Prepify Ingredient Parser Service

A lightweight Express service that acts as a read/write cache for Spoonacular ingredient data, backed by MongoDB. The client (not this server) is responsible for calling Spoonacular — this service only stores and retrieves results.

---

## How It Fits In

```
Client
  │
  ├── GET /ingredient/:name  ──────────────────► MongoDB lookup
  │       hit → return data                          │
  │       miss → client calls Spoonacular directly   │
  │               └── POST /ingredient (fire-and-forget write-back)
  │
  └── GET /health
```

The server never calls Spoonacular. It is purely a cache layer.

---

## Getting Started

### Prerequisites

- Node.js 18+
- A MongoDB Atlas cluster (or local MongoDB instance)

### Local Setup

```bash
cd server-ingredients
npm install
cp .env.example .env   # fill in MONGO_URI
npm run dev            # starts with nodemon on port 4001
```

The server will connect to MongoDB, create the required indexes (idempotent), and start listening.

---

## Environment Variables

| Variable   | Required | Default | Description                        |
|------------|----------|---------|------------------------------------|
| `MONGO_URI` | Yes      | —       | MongoDB connection string          |
| `MONGO_DB`  | No       | `prepify` | Database the server selects. Overrides the DB name in `MONGO_URI`'s path. Set to a scratch DB to test without touching production. |
| `PORT`      | No       | `4001`  | Port the server listens on         |
| `KROGER_PRICE_TTL_SECONDS` | No | `172800` (48h) | TTL for cached Kroger prices before MongoDB auto-removes them |

```
# .env
MONGO_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/prepify?retryWrites=true&w=majority
PORT=4001
```

---

## API Reference

Base URL: `http://localhost:4001` (local) or your Railway deployment URL.

---

### GET /health

Health check used by Railway and uptime monitors.

**Response:**
```json
{ "status": "ok", "service": "ingredient-parser" }
```

---

### GET /ingredient/:name

Looks up an ingredient by name. The name is normalized before lookup (see [Name Normalization](#name-normalization)), so `"All-Purpose Flour"`, `"all purpose flour"`, and `"all-purpose flour"` all resolve to the same entry.

Always returns HTTP 200. Returns `data: null` when not found — never a 404.

**Example — found:**
```bash
curl http://localhost:4001/ingredient/flour
```
```json
{
  "data": {
    "id": 20081,
    "name": "wheat flour",
    "image": "flour.png",
    "nutrition": { ... },
    "possibleUnits": ["cup", "g", "oz", "tbsp"],
    "estimatedCost": { "value": 0.13, "unit": "US Cents" },
    "aisle": "Baking"
  }
}
```

**Example — not found:**
```bash
curl http://localhost:4001/ingredient/unobtainium
```
```json
{ "data": null }
```

**Using fetch:**
```js
const res = await fetch(`${INGREDIENT_SERVICE_URL}/ingredient/${encodeURIComponent(name)}`)
const { data } = await res.json()
// data is null (miss) or a raw Spoonacular object (hit)
```

---

### POST /ingredient

Stores an ingredient and registers its name in the name registry. Used as a fire-and-forget write-back after the client fetches from Spoonacular.

No authentication required.

**Request body:**
```json
{
  "name": "flour",
  "ingredientData": {
    "id": 20081,
    "name": "wheat flour",
    "image": "flour.png",
    "nutrition": { ... },
    "possibleUnits": ["cup", "g", "oz"],
    "estimatedCost": { "value": 0.13, "unit": "US Cents" },
    "aisle": "Baking"
  }
}
```

`ingredientData` is the raw Spoonacular response object. The `id` field (Spoonacular ID) must be present.

**Responses:**

| Status | Body | Meaning |
|--------|------|---------|
| 200 | `{ "status": "created" }` | Name registered, ingredient stored |
| 200 | `{ "status": "no-op" }` | Name already mapped to this same ingredient — nothing changed |
| 400 | `{ "error": "..." }` | Missing `name` or `ingredientData.id` |
| 409 | `{ "error": "Name \"flour\" already maps to ingredient ID 12345" }` | Name is taken by a different ingredient |

**Example — write-back after a Spoonacular fetch:**
```js
// Fire and forget — do not await, do not block on errors
fetch(`${INGREDIENT_SERVICE_URL}/ingredient`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: searchedName, ingredientData: spoonacularResult }),
}).catch(() => {})
```

---

## Name Normalization

Every name is normalized the same way before storage or lookup:

```
"All-Purpose Flour " → "all purpose flour"
```

Rules applied in order:
1. Lowercase
2. Trim whitespace
3. Replace hyphens with spaces

This means you can safely register `"all-purpose flour"` and look it up as `"all purpose flour"` — they are the same key. A single name maps to exactly one ingredient ID. The same ingredient can have multiple names registered under it.

---

## Data Model

Two MongoDB collections in the `prepify` database:

### `ingredients`

One document per unique Spoonacular ingredient, keyed by Spoonacular ID.

```json
{
  "_id": ObjectId("..."),
  "id": 20081,
  "ingredientData": {
    "id": 20081,
    "name": "wheat flour",
    "image": "flour.png",
    "nutrition": { ... },
    "possibleUnits": ["cup", "g", "oz"],
    "estimatedCost": { "value": 0.13, "unit": "US Cents" },
    "aisle": "Baking"
  }
}
```

Unique index on `id`.

---

### `ingredient_names`

Global name registry. One document per registered name.

```json
{ "name": "flour",            "ingredientId": 20081 }
{ "name": "all purpose flour","ingredientId": 20081 }
{ "name": "wheat flour",      "ingredientId": 20081 }
```

Multiple names can point to the same `ingredientId`. A name can only point to one `ingredientId`. Unique index on `name`.

Indexes for both collections are created automatically when the server starts.

---

## Kroger Price Cache (v2)

v2 of the client (`@jclind/ingredient-parser-v2`) adds **real Kroger retail
prices**. Because those prices are specific to a store and a moment in time,
they are **not** mixed into the Spoonacular metadata cache above. They live in
their own collection and expire automatically.

### GET /kroger-price/:locationId/:name

Looks up a cached Kroger price for one store (`locationId`) and ingredient name.
The name is normalized the same way as `/ingredient`. Always returns HTTP 200;
`data` is `null` on a miss.

```bash
curl http://localhost:4001/kroger-price/01400943/eggs
```
```json
{
  "data": {
    "locationId": "01400943",
    "store": "Ralphs",
    "matchedProduct": "Kroger Grade A Large Eggs",
    "regular": 3.49,
    "promo": null,
    "perUnit": 0.1938,
    "unit": "ct",
    "fetchedAt": "2026-06-01T00:00:00.000Z"
  }
}
```

### POST /kroger-price

Write-back after the client fetches a live price from Kroger. Fire-and-forget.

**Request body:**
```json
{
  "name": "eggs",
  "priceData": {
    "locationId": "01400943",
    "store": "Ralphs",
    "matchedProduct": "Kroger Grade A Large Eggs",
    "regular": 3.49,
    "promo": null,
    "perUnit": 0.1938,
    "unit": "ct",
    "fetchedAt": "2026-06-01T00:00:00.000Z"
  }
}
```

`priceData.locationId` is required (it is the store partition key). Returns
`{ "status": "ok" }`, or `400` if `name`/`priceData.locationId` is missing.

### `kroger_prices` collection

One document per **(store, ingredient name)** pair — each store keeps a single
current price per name.

```json
{
  "_id": ObjectId("..."),
  "locationId": "01400943",
  "name": "eggs",
  "priceData": { "...the KrogerPriceData above..." },
  "fetchedAt": ISODate("2026-06-01T00:00:00Z")
}
```

Two indexes, both created automatically on startup:

- **Unique** compound index on `{ locationId: 1, name: 1 }` — one current price
  per store per name (writes upsert).
- **TTL** index on `fetchedAt` with `expireAfterSeconds`
  (`KROGER_PRICE_TTL_SECONDS`, default 48h) — MongoDB removes stale prices on
  its own.

> ⚠️ **What you need to change in your MongoDB**
>
> Nothing manual day-to-day — the collection and both indexes are created
> idempotently when the server boots. But note:
>
> 1. **Redeploy the server** so the new `createIndex` calls run; the
>    `kroger_prices` collection and its TTL index won't exist until then.
> 2. The **TTL index requires `fetchedAt` to be a BSON `Date`** (the server
>    writes it as one). If you ever backfill or hand-edit documents, store
>    `fetchedAt` as a Date, not a string, or they will never expire.
> 3. To change how long prices live, set `KROGER_PRICE_TTL_SECONDS` (see
>    Environment Variables). Changing it does **not** retroactively rebuild the
>    TTL index — if you need the new value applied immediately, drop the index
>    once and let the server recreate it on next boot:
>    `db.kroger_prices.dropIndex('fetchedAt_1')`.
> 4. The client's own `krogerCacheTtlMs` (default 24h) governs freshness on
>    reads; the server TTL is just a backstop that garbage-collects old rows.

---

## Code Structure

```
server-ingredients/
├── index.js                     # Entry point: Express setup, MongoDB connect, index creation
├── routes/
│   └── ingredient.js            # GET /ingredient/:name  and  POST /ingredient
└── services/
    ├── ingredientStore.js       # findIngredient() and writeIngredient() — all DB logic
    └── normalizeName.js         # Name normalization function
```

**`index.js`** — Connects to MongoDB, ensures indexes exist, then mounts routes and starts the server. The `db` instance is attached to `app.locals.db` so all routes can access it without importing a global connection.

**`routes/ingredient.js`** — Thin HTTP layer. Validates request shape, calls service functions, maps results to HTTP responses. No DB access directly.

**`services/ingredientStore.js`** — All database logic lives here. `findIngredient` does a two-step lookup: name registry → ingredient collection. `writeIngredient` upserts the ingredient then registers the name, handling conflicts and duplicate key race conditions.

**`services/normalizeName.js`** — Single pure function. Imported by both `ingredientStore.js` (for storage/lookup) and available for client-side use if you need to pre-normalize a name before sending it.

---

## Write Conflict Behavior

When `POST /ingredient` is called with a name that already exists in `ingredient_names`:

- If it maps to the **same** Spoonacular ID → `no-op` (safe to call repeatedly)
- If it maps to a **different** Spoonacular ID → `409 Conflict` (the name is taken)

The unique index on `ingredient_names.name` enforces this at the database level, so even concurrent writes cannot create duplicates. The service handles the resulting duplicate key error (MongoDB error code `11000`) and returns an appropriate response.

---

## Deploying to Railway

1. Create a new Railway project
2. Set the root directory to `server-ingredients/`
3. Add environment variables: `MONGO_URI` and optionally `PORT`
4. Deploy — Railway uses `railway.json` and `npm start` automatically
