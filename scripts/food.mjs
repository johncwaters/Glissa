import { addUsageExitCode, isMainModule, readProcessStandardInput, runCommandLine } from './command-line.mjs'

const dataset = { generic: 'Foundation,SR Legacy', branded: 'Branded' }
const nutritionIds = new Set([1003, 1004, 1005, 1008, 1079, 1093, 1235, 1258, 2000, 2047, 2048])
const productFields = 'code,product_name,brands,quantity,countries_tags,ingredients_text_en,ingredients_text,allergens_tags,traces_tags,nova_group,nutriments,last_modified_t'
const nutritionKeys = ['energy-kcal', 'fat', 'saturated-fat', 'carbohydrates', 'fiber', 'sugars', 'added-sugars', 'proteins', 'sodium']

async function readSource(url, fetchImplementation, { productLookup = false } = {}) {
  const response = await fetchImplementation(url, {
    headers: { 'User-Agent': 'Glissa/1.0 (https://github.com/johncwaters/Glissa)' },
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  })
  if (response.status === 429) throw new Error('Food source rate limited. Check the manufacturer instead.')
  const missingProduct = productLookup && response.status === 404
  if (!response.ok && !missingProduct) throw new Error(`Food source unavailable (HTTP ${response.status})`)
  let bytes = 0
  const chunks = []
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > 1024 * 1024) throw new Error('Food response too large to verify')
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (missingProduct && body.status !== 0) throw new Error('Unexpected product response (HTTP 404)')
  return body
}

async function searchUsda(kind, query, fetchImplementation) {
  const url = new URL('https://api.nal.usda.gov/fdc/v1/foods/search')
  url.search = new URLSearchParams({ query, dataType: dataset[kind], requireAllWords: 'true', pageSize: '5', api_key: 'DEMO_KEY' })
  const { foods, totalHits } = await readSource(url, fetchImplementation)
  if (!Array.isArray(foods)) throw new Error('Missing USDA search results')
  if (foods.some((food) => !Number.isSafeInteger(food?.fdcId) || food.fdcId <= 0)) throw new Error('Incomplete USDA citation')
  const candidates = foods.map((food) => ({
    source: `https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients`,
    published: food.publishedDate,
    dataset: food.dataType,
    name: food.description,
    brand: food.brandName || food.brandOwner,
    market: food.marketCountry,
    barcode: food.gtinUpc,
    packageSize: food.packageWeight,
    ingredients: food.ingredients || null,
    basis: food.dataType === 'Branded' ? '100 g or 100 mL' : '100 g',
    nutrients: (food.foodNutrients ?? [])
      .filter(({ nutrientId, value }) => nutritionIds.has(nutrientId) && Number.isFinite(value))
      .map(({ nutrientName, value, unitName }) => ({ name: nutrientName, value, unit: unitName })),
  }))
  return { provider: 'USDA FoodData Central', totalHits, candidates }
}

async function readBarcode(code, fetchImplementation) {
  const url = new URL(`https://world.openfoodfacts.org/api/v2/product/${code}.json`)
  url.searchParams.set('fields', productFields)
  const { product, status } = await readSource(url, fetchImplementation, { productLookup: true })
  const provider = 'Open Food Facts'
  if (status === 0) return { provider, candidates: [] }
  if (!product?.code || product.code.padStart(14, '0') !== code.padStart(14, '0')) throw new Error('Unconfirmed product barcode')
  const nutrients = {}
  for (const key of nutritionKeys) {
    const value = product.nutriments?.[key + '_100g']
    if (Number.isFinite(value)) nutrients[key] = { value, modifier: product.nutriments[key + '_modifier'] }
  }
  return { provider, candidates: [{
    source: `https://world.openfoodfacts.org/product/${product.code}`,
    modifiedUnix: product.last_modified_t,
    barcode: product.code,
    name: product.product_name,
    brand: product.brands,
    market: product.countries_tags,
    packageSize: product.quantity,
    ingredients: product.ingredients_text_en || product.ingredients_text || null,
    allergens: product.allergens_tags,
    traces: product.traces_tags,
    reportedNova: product.nova_group,
    basis: '100 g or 100 mL, grams except energy in kcal',
    nutrients,
  }] }
}

export async function runFoodCommand(args, { readStandardInput = readProcessStandardInput, fetchImplementation = fetch, writeOutput = console.log } = {}) {
  const [kind, flag] = args
  if (args.length !== 2 || flag !== '--stdin' || !(kind === 'barcode' || Object.hasOwn(dataset, kind))) {
    writeOutput('Usage: food.mjs generic|branded|barcode --stdin < query.txt')
    return addUsageExitCode
  }
  const query = (await readStandardInput()).trim()
  const valid = kind === 'barcode' ? /^(?:\d{8}|\d{12,14})$/.test(query)
    : /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&%()+×®™½¼¾/-]{0,199}$/u.test(query)
  if (!valid) throw new Error('Expected one food name or a barcode of 8, 12, 13 or 14 digits')
  const foodSearch = kind === 'barcode' ? await readBarcode(query, fetchImplementation) : await searchUsda(kind, query, fetchImplementation)
  const output = JSON.stringify({ checkedAt: new Date().toISOString(), ...foodSearch })
  if (Buffer.byteLength(output) > 32 * 1024) throw new Error('Food results too large to report completely. Narrow the query.')
  writeOutput(output)
  return 0
}

if (isMainModule(import.meta.url)) await runCommandLine(runFoodCommand)
