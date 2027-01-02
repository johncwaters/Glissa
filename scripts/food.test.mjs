import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runFoodCommand } from './food.mjs'
import { listProductLabels } from './purchases.mjs'

async function lookup(kind, query, response, status = 200) {
  let url
  let output
  await runFoodCommand([kind, '--stdin'], {
    readStandardInput: async () => query,
    fetchImplementation: async (request) => {
      url = request
      return Response.json(response, { status })
    },
    writeOutput: (text) => { output = JSON.parse(text) },
  })
  return { url, ...output }
}

test('brand search keeps variants separate, including absent ingredients and measured zeros', async () => {
  const foodSearch = await lookup('branded', 'A & B yogurt 5%\n', { totalHits: 2, foods: [
    { fdcId: 1, description: 'Nonfat', dataType: 'Branded' },
    { fdcId: 2, description: 'Whole milk', dataType: 'Branded', ingredients: 'Cultured milk', foodNutrients: [
      { nutrientId: 1093, nutrientName: 'Sodium', unitName: 'MG', value: 0 },
      { nutrientId: 1003, nutrientName: 'Protein' },
    ] },
  ] })
  assert.equal(foodSearch.url.searchParams.get('query'), 'A & B yogurt 5%')
  assert.equal(foodSearch.url.searchParams.get('dataType'), 'Branded')
  const [first, second] = foodSearch.candidates
  assert.equal(first.ingredients, null)
  assert.equal(second.ingredients, 'Cultured milk')
  assert.match(second.source, /food-details\/2\//)
  assert.deepEqual(second.nutrients, [{ name: 'Sodium', value: 0, unit: 'MG' }])
})

test('generic research works without receipts and distinguishes no results from failure', async () => {
  const foodSearch = await lookup('generic', 'rolled oats', { foods: [], totalHits: 0 })
  assert.equal(foodSearch.url.searchParams.get('dataType'), 'Foundation,SR Legacy')
  assert.deepEqual(foodSearch.candidates, [])
  await assert.rejects(lookup('generic', 'oats', {}, 429), /rate limited/)
  await assert.rejects(lookup('branded', 'yogurt', {}), /Missing USDA/)
  await assert.rejects(lookup('generic', 'oats', { foods: [{}] }), /Incomplete USDA citation/)
  await assert.rejects(lookup('generic', 'oats', { foods: [{ fdcId: 1, ingredients: 'a'.repeat(1_100_000) }] }), /too large/)
})

test('barcodes preserve leading zeros and reject a different product', async () => {
  const code = '012345678905'
  const product = { code, ingredients_text: 'Oats', nova_group: 1, nutriments: { fiber_100g: 0, fiber_serving: 3, sodium_100g: 0.0428, sodium_modifier: '~' } }
  const foodSearch = await lookup('barcode', code, { status: 1, product })
  assert.equal(foodSearch.url.pathname, '/api/v2/product/012345678905.json')
  assert.equal(foodSearch.candidates[0].reportedNova, 1)
  assert.deepEqual(foodSearch.candidates[0].nutrients, { fiber: { value: 0 }, sodium: { value: 0.0428, modifier: '~' } })
  await assert.rejects(lookup('barcode', '3017620422003', { product }), /Unconfirmed/)
  assert.deepEqual((await lookup('barcode', code, { status: 0 }, 404)).candidates, [])
})

test('food CLI refuses a receipt, link or malformed barcode as a lookup', () => {
  const script = fileURLToPath(new URL('./food.mjs', import.meta.url))
  for (const [kind, input] of [['generic', 'oats\norder-id'], ['branded', 'https://example.org'], ['barcode', '123']]) {
    const command = spawnSync(process.execPath, [script, kind, '--stdin'], { input, encoding: 'utf8' })
    assert.equal(command.status, 1)
    assert.match(command.stderr, /Expected one/)
    assert.equal(command.stdout, '')
  }
})

test('product research preserves distinct labels despite equal receipt totals and similar sizes', async () => {
  const receipt = { store: 'Market', total: 6, day: '2026-12-20' }
  const items = (...names) => names.map((name) => ({ name, quantity: 1 }))
  assert.deepEqual(listProductLabels({
    orderMails: [
      { ...receipt, isUsable: true, items: items('Yogurt 1.5 oz', 'Yogurt 1 × 5 oz', 'Item Name Not Found', 'Milk') },
      { ...receipt, isUsable: true, isRefund: true, items: items('MILK') },
    ],
    purchases: [{ ...receipt, items: items('Oats', 'Oats') }],
  }), ['Yogurt 1.5 oz', 'Yogurt 1 × 5 oz', 'Oats'])
  for (const label of ['Yogurt 1 × 5 oz', 'Milk 1/2 gallon', 'M&M’s® Milk Chocolate']) {
    const { url } = await lookup('branded', label, { foods: [] })
    assert.equal(url.searchParams.get('query'), label)
  }
})
