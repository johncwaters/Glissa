import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'
import { averageMonthDays, chargeClasses, classifyRecords, findMedian, formatMoney, matchesRule } from './money-math.mjs'

const millisecondsPerDay = 86_400_000
const minPurchaseDays = 3
const maxListedPurchases = 5
const maxDaysUntilCharge = 14
const maxDaysChargedBeforeMail = 2
const missingItemMatchText = ' item name not found'

export function toMatchText(text) {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`
}

export function toEpochDay(calendarDate) {
  return Math.round(Date.parse(`${calendarDate}T00:00:00Z`) / millisecondsPerDay)
}

function roundCents(amount) {
  return Math.round(amount * 100) / 100
}

function sumQuantity(rows) {
  return rows.reduce((total, row) => total + row.quantity, 0)
}

function findEarliestDay(rows) {
  let earliestDay = null
  for (const row of rows) {
    if (earliestDay === null || row.day < earliestDay) earliestDay = row.day
  }
  return earliestDay
}

function listOrderPurchases(mailsOfOneOrder, productKey = toMatchText) {
  const boughtMails = mailsOfOneOrder.filter(({ isRefund }) => !isRefund)
  const refundedItems = mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items)
  const refundsByName = Map.groupBy(refundedItems, ({ name }) => productKey(name))
  const day = findEarliestDay(boughtMails)
  const itemsByName = Map.groupBy(boughtMails.flatMap(({ mailId, items }) => items.map((item) => ({ ...item, mailId }))), ({ name }) => productKey(name))
  return [...itemsByName].map(([name, items]) => {
    const quantityByMail = [...Map.groupBy(items, ({ mailId }) => mailId).values()].map(sumQuantity)
    const refundedQuantity = sumQuantity(refundsByName.get(name) ?? [])
    return { name, label: items[0].name, day, quantity: Math.max(...quantityByMail) - refundedQuantity, price: items.find(({ price }) => price !== null)?.price ?? null }
  })
}

function groupMailsByOrder({ orderMails }) {
  return [...Map.groupBy(orderMails.filter(({ isUsable }) => isUsable), ({ store, orderId }) => `${store} ${orderId}`).values()]
}

function getDayTotalKey(day, total) {
  return typeof total === 'number' ? `${day}|${Math.round(total * 100)}` : null
}

function listOrderSummaries(ledger) {
  return groupMailsByOrder(ledger)
    .map((mailsOfOneOrder) => mailsOfOneOrder.filter(({ isRefund }) => !isRefund))
    .filter((boughtMails) => boughtMails.length > 0)
    .map((boughtMails) => ({
      store: boughtMails[0].store,
      storeMatch: toMatchText(boughtMails[0].store),
      day: findEarliestDay(boughtMails),
      total: boughtMails.find(({ total }) => typeof total === 'number')?.total ?? null,
    }))
}

function listPurchases(ledger) {
  const ordersByDayTotal = Map.groupBy(listOrderSummaries(ledger).filter(({ total }) => typeof total === 'number'), ({ day, total }) => getDayTotalKey(day, total))
  const isAlreadyInMail = ({ store, day, total }) =>
    (ordersByDayTotal.get(getDayTotalKey(day, total)) ?? []).some(({ storeMatch }) => toMatchText(store).includes(storeMatch))
  const statedPurchases = ledger.purchases
    .filter((purchase) => !isAlreadyInMail(purchase))
    .flatMap(({ day, items }) => items.map(({ name, quantity, price = null }) => ({ name: toMatchText(name), day, quantity, price })))
  return [...groupMailsByOrder(ledger).flatMap((order) => listOrderPurchases(order)).filter(({ quantity }) => quantity > 0), ...statedPurchases]
    .filter(({ name }) => name !== missingItemMatchText)
}

export function listProductLabels(ledger) {
  const orders = groupMailsByOrder(ledger).flatMap((order) => listOrderPurchases(order, (name) => name.toLowerCase()))
  const stated = ledger.purchases.flatMap(({ items }) => items)
  return [...new Set([...orders, ...stated]
    .filter(({ name, quantity }) => quantity > 0 && toMatchText(name) !== missingItemMatchText)
    .map(({ label, name }) => label ?? name))]
}

function countUnmatchedRefunds(ledger) {
  return groupMailsByOrder(ledger).flatMap((mailsOfOneOrder) => {
    const boughtNames = new Set(listOrderPurchases(mailsOfOneOrder).map(({ name }) => name))
    if (boughtNames.size === 0) return []
    return mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items).filter(({ name }) => !boughtNames.has(toMatchText(name)))
  }).length
}

export function findActiveStoreRules(ledger) {
  return ledger.rules
    .filter((rule) => rule.store && chargeClasses.has(rule.treatAs) && ledger.records.some((record) => matchesRule(rule, record)))
    .map(({ store }) => toMatchText(store))
}

export function getRecordMatchText(record, accountNameById) {
  return toMatchText([record.payee, record.note, accountNameById.get(record.accountId)].filter(Boolean).join(' '))
}

function indexStoreChargeDays(stores, classifiedRecords, accounts) {
  const accountNameById = new Map(accounts.map(({ id, name }) => [id, name]))
  const storeEntries = stores.map((store) => ({ store, matchText: toMatchText(store), daySet: new Set() }))
  for (const record of classifiedRecords) {
    if (record.amount >= 0 || !chargeClasses.has(record.class)) continue
    const haystack = getRecordMatchText(record, accountNameById)
    const epochDay = toEpochDay(record.day)
    for (const entry of storeEntries) {
      if (haystack.includes(entry.matchText)) entry.daySet.add(epochDay)
    }
  }
  return new Map(storeEntries.map(({ store, daySet }) => [store, daySet]))
}

function hasChargeInWindow(chargeDaySet, orderDay) {
  const orderEpochDay = toEpochDay(orderDay)
  for (let offset = -maxDaysChargedBeforeMail; offset <= maxDaysUntilCharge; offset += 1) {
    if (chargeDaySet.has(orderEpochDay + offset)) return true
  }
  return false
}

function hasNonPositivePayableAmount({ cardTotal, total }) {
  const payable = cardTotal ?? total
  return typeof payable === 'number' && payable <= 0
}

function findOrdersWithoutCharge(ledger, classifiedRecords) {
  const oldestRecordDay = findEarliestDay(ledger.records)
  if (!oldestRecordDay || !ledger.lastSyncedOn) return []
  const storeTextsPaidByRule = findActiveStoreRules(ledger)
  const orders = groupMailsByOrder(ledger)
    .filter((mailsOfOneOrder) => listOrderPurchases(mailsOfOneOrder).some(({ quantity }) => quantity > 0))
    .map((mailsOfOneOrder) => mailsOfOneOrder.filter(({ isRefund }) => !isRefund))
    .filter((boughtMails) => !boughtMails.every(hasNonPositivePayableAmount))
    .map((boughtMails) => ({ store: boughtMails[0].store, day: findEarliestDay(boughtMails), total: boughtMails.find(({ total }) => total !== null)?.total ?? null }))
    .filter(({ day }) => day >= oldestRecordDay && addDays(day, maxDaysUntilCharge) <= ledger.lastSyncedOn)
    .filter(({ store }) => !storeTextsPaidByRule.some((storeText) => storeText.includes(toMatchText(store))))
  const chargeDaysByStore = indexStoreChargeDays([...new Set(orders.map(({ store }) => store))], classifiedRecords, ledger.accounts)
  return orders.filter(({ store, day }) => !hasChargeInWindow(chargeDaysByStore.get(store), day))
}

function describeOrdersWithoutCharge(ledger, classifiedRecords) {
  return [...Map.groupBy(findOrdersWithoutCharge(ledger, classifiedRecords), ({ store }) => store)].map(([store, orders]) => {
    const pricedOrders = orders.filter(({ total }) => total !== null)
    const unpricedText = pricedOrders.length < orders.length ? ` plus ${orders.length - pricedOrders.length} with no total in the mail` : ''
    return `${store} orders with no charge in Wallet within ${maxDaysUntilCharge} days: ${orders.length} since ${findEarliestDay(orders)}, worth ${formatMoney(pricedOrders.reduce((sum, { total }) => sum + total, 0))}${unpricedText}, not in any spending figure`
  })
}

function estimateStaplePrice(matchedPurchases) {
  const pricedPurchases = matchedPurchases.filter((purchase) => purchase.price !== null)
  if (pricedPurchases.length === 0) return null
  if (pricedPurchases.length >= minPurchaseDays) return roundCents(findMedian(pricedPurchases.map(({ price }) => price)))
  return pricedPurchases.toSorted((firstPurchase, secondPurchase) => secondPurchase.day.localeCompare(firstPurchase.day))[0].price
}

function forecastStaple(staple, purchasesByProductName) {
  const matchTexts = staple.words.map(toMatchText)
  const matchedPurchases = []
  for (const [productName, productPurchases] of purchasesByProductName) {
    if (matchTexts.some((matchText) => productName.includes(matchText))) matchedPurchases.push(...productPurchases)
  }
  const purchasesByDay = Map.groupBy(matchedPurchases, ({ day }) => day)
  const days = [...purchasesByDay.keys()].sort((firstDay, secondDay) => firstDay.localeCompare(secondDay))
  if (days.length < minPurchaseDays) return { purchaseCount: days.length }
  const quantityOn = (day) => sumQuantity(purchasesByDay.get(day))
  const daysPerUnit = findMedian(days.slice(1).map((day, dayIndex) => countDaysBetween(days[dayIndex], day) / quantityOn(days[dayIndex])))
  const lastDay = days.at(-1)
  const daysBetween = Math.max(1, Math.round(daysPerUnit * quantityOn(lastDay)))
  const price = estimateStaplePrice(matchedPurchases)
  return {
    purchaseCount: days.length, firstDay: days[0], lastDay, daysBetween, nextDay: addDays(lastDay, daysBetween), price,
    monthlyCost: price === null ? null : roundCents((price / daysPerUnit) * averageMonthDays),
  }
}

function describeStaple(staple, forecast, today) {
  const label = `${staple.name} (${staple.words.join(', ')})`
  if (!forecast.nextDay) return `${label}: purchases on record ${forecast.purchaseCount}, ${minPurchaseDays} needed for a date`
  const nextText = forecast.nextDay < today ? `was due about ${forecast.nextDay}` : `next about ${forecast.nextDay}`
  const costText = forecast.price === null ? 'price not known' : `${formatMoney(forecast.price)} each, about ${formatMoney(forecast.monthlyCost)} a month`
  return `${label}: ${nextText}, every ${forecast.daysBetween} days, ${costText}, from ${forecast.purchaseCount} purchases since ${forecast.firstDay}, last ${forecast.lastDay}`
}

function describeForecasts(ledger, today) {
  if (ledger.staples.length === 0) return ['No staple is named.']
  const purchasesByProductName = Map.groupBy(listPurchases(ledger), ({ name }) => name)
  const forecasts = ledger.staples.map((staple) => forecastStaple(staple, purchasesByProductName))
  const pricedForecasts = forecasts.filter(({ monthlyCost }) => typeof monthlyCost === 'number')
  const unmatchedRefundCount = countUnmatchedRefunds(ledger)
  const monthlyTotal = pricedForecasts.reduce((total, { monthlyCost }) => total + monthlyCost, 0)
  return [
    ...ledger.staples.map((staple, stapleIndex) => describeStaple(staple, forecasts[stapleIndex], today)),
    ...(pricedForecasts.length > 0 ? [`${pricedForecasts.length} of ${forecasts.length} staples have a known price: about ${formatMoney(monthlyTotal)} a month`] : []),
    ...(unmatchedRefundCount > 0 ? [`Refunded items not taken back, because no item on their order has that name: ${unmatchedRefundCount}`] : []),
  ]
}

export function getPurchaseName({ day, total }) {
  return `${day} ${total.toFixed(2)}`
}

export function describeSimilarPurchases(ledger, { name: savedName, store: savedStore, day: savedDay, total: savedTotal }) {
  const similarNames = ledger.purchases.filter(({ name, day, total }) => name !== savedName && (day === savedDay || total === savedTotal)).map(({ name }) => name)
  const matchingMailOrder = listOrderSummaries(ledger).find(({ store, day, total }) =>
    toMatchText(savedStore).includes(toMatchText(store)) && day === savedDay && (total === null || Math.round(total * 100) === Math.round(savedTotal * 100))
  )
  const notes = []
  if (matchingMailOrder) notes.push(`Already read from ${matchingMailOrder.store} mail for ${matchingMailOrder.day}; remove this manual copy if it is the same receipt.`)
  if (similarNames.length > 0) notes.push(`Already saved with that day or total: ${similarNames.slice(-maxListedPurchases).join(', ')}. Remove one that is this receipt read wrong.`)
  return notes.length > 0 ? ` ${notes.join(' ')}` : ''
}

function describeSavedPurchases(ledger) {
  if (ledger.purchases.length === 0) return []
  const names = ledger.purchases.map(({ name }) => name).sort((firstName, secondName) => secondName.localeCompare(firstName))
  return [`Receipts and stated purchases saved: ${names.length}, newest ${names.slice(0, maxListedPurchases).join(', ')}`]
}

export function describeStaples(ledger, today, classifiedRecords = classifyRecords(ledger)) {
  return [...describeForecasts(ledger, today), ...describeSavedPurchases(ledger), ...describeOrdersWithoutCharge(ledger, classifiedRecords)]
}
