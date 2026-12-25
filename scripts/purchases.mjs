import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'
import { averageMonthDays, chargeClasses, classifyRecords, findMedian, formatMoney, matchesRule } from './money-math.mjs'

const minPurchaseDays = 3
const maxListedPurchases = 5
const maxDaysUntilCharge = 14
const maxDaysChargedBeforeMail = 2

export function toMatchText(text) {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`
}

function sumQuantity(rows) {
  return rows.reduce((total, row) => total + row.quantity, 0)
}

function findEarliestDay(rows) {
  return rows.map(({ day }) => day).toSorted((firstDay, secondDay) => firstDay.localeCompare(secondDay))[0]
}

function listOrderPurchases(mailsOfOneOrder) {
  const boughtMails = mailsOfOneOrder.filter(({ isRefund }) => !isRefund)
  const refundedItems = mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items)
  const day = findEarliestDay(boughtMails)
  const itemsByName = Map.groupBy(boughtMails.flatMap(({ mailId, items }) => items.map((item) => ({ ...item, mailId }))), ({ name }) => toMatchText(name))
  return [...itemsByName].map(([name, items]) => {
    const quantityByMail = [...Map.groupBy(items, ({ mailId }) => mailId).values()].map(sumQuantity)
    const refundedQuantity = sumQuantity(refundedItems.filter((item) => toMatchText(item.name) === name))
    return { name, day, quantity: Math.max(...quantityByMail) - refundedQuantity, price: items.find(({ price }) => price !== null)?.price ?? null }
  })
}

function groupMailsByOrder({ orderMails }) {
  return [...Map.groupBy(orderMails.filter(({ isUsable }) => isUsable), ({ store, orderId }) => `${store} ${orderId}`).values()]
}

function listPurchases(ledger) {
  const statedPurchases = ledger.purchases.flatMap(({ day, items }) => items.map(({ name, quantity, price = null }) => ({ name, day, quantity, price })))
  return [...groupMailsByOrder(ledger).flatMap(listOrderPurchases).filter(({ quantity }) => quantity > 0), ...statedPurchases]
}

function countUnmatchedRefunds(ledger) {
  return groupMailsByOrder(ledger).flatMap((mailsOfOneOrder) => {
    const boughtNames = new Set(listOrderPurchases(mailsOfOneOrder).map(({ name }) => name))
    if (boughtNames.size === 0) return []
    return mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items).filter(({ name }) => !boughtNames.has(toMatchText(name)))
  }).length
}

function listChargeDays(ledger, store) {
  const accountNameById = new Map(ledger.accounts.map(({ id, name }) => [id, name]))
  return classifyRecords(ledger)
    .filter((record) => record.amount < 0 && chargeClasses.has(record.class))
    .filter(({ payee, note, accountId }) => toMatchText([payee, note, accountNameById.get(accountId)].filter(Boolean).join(' ')).includes(toMatchText(store)))
    .map(({ day }) => day)
}

function findOrdersWithoutCharge(ledger) {
  const oldestRecordDay = findEarliestDay(ledger.records)
  if (!oldestRecordDay || !ledger.lastSyncedOn) return []
  const storeTextsPaidByRule = ledger.rules
    .filter((rule) => rule.store && chargeClasses.has(rule.treatAs) && ledger.records.some((record) => matchesRule(rule, record)))
    .map(({ store }) => toMatchText(store))
  const orders = groupMailsByOrder(ledger)
    .filter((mailsOfOneOrder) => listOrderPurchases(mailsOfOneOrder).some(({ quantity }) => quantity > 0))
    .map((mailsOfOneOrder) => mailsOfOneOrder.filter(({ isRefund }) => !isRefund))
    .map((boughtMails) => ({ store: boughtMails[0].store, day: findEarliestDay(boughtMails), total: boughtMails.find(({ total }) => total !== null)?.total ?? null }))
    .filter(({ day }) => day >= oldestRecordDay && addDays(day, maxDaysUntilCharge) <= ledger.lastSyncedOn)
    .filter(({ store }) => !storeTextsPaidByRule.some((storeText) => storeText.includes(toMatchText(store))))
  const chargeDaysByStore = new Map([...new Set(orders.map(({ store }) => store))].map((store) => [store, listChargeDays(ledger, store)]))
  return orders.filter(({ store, day }) => !chargeDaysByStore.get(store).some((chargeDay) => chargeDay >= addDays(day, -maxDaysChargedBeforeMail) && chargeDay <= addDays(day, maxDaysUntilCharge)))
}

function describeOrdersWithoutCharge(ledger) {
  return [...Map.groupBy(findOrdersWithoutCharge(ledger), ({ store }) => store)].map(([store, orders]) => {
    const pricedOrders = orders.filter(({ total }) => total !== null)
    const unpricedText = pricedOrders.length < orders.length ? ` plus ${orders.length - pricedOrders.length} with no total in the mail` : ''
    return `${store} orders with no charge in Wallet within ${maxDaysUntilCharge} days: ${orders.length} since ${findEarliestDay(orders)}, worth ${formatMoney(pricedOrders.reduce((sum, { total }) => sum + total, 0))}${unpricedText}, not in any spending figure`
  })
}

function forecastStaple(staple, purchases) {
  const matchTexts = staple.words.map(toMatchText)
  const matchedPurchases = purchases.filter(({ name }) => matchTexts.some((matchText) => toMatchText(name).includes(matchText)))
  const purchasesByDay = Map.groupBy(matchedPurchases, ({ day }) => day)
  const days = [...purchasesByDay.keys()].sort((firstDay, secondDay) => firstDay.localeCompare(secondDay))
  if (days.length < minPurchaseDays) return { purchaseCount: days.length }
  const quantityOn = (day) => sumQuantity(purchasesByDay.get(day))
  const daysPerUnit = findMedian(days.slice(1).map((day, dayIndex) => countDaysBetween(days[dayIndex], day) / quantityOn(days[dayIndex])))
  const lastDay = days.at(-1)
  const daysBetween = Math.max(1, Math.round(daysPerUnit * quantityOn(lastDay)))
  const price = matchedPurchases.toSorted((firstPurchase, secondPurchase) => secondPurchase.day.localeCompare(firstPurchase.day)).find((purchase) => purchase.price !== null)?.price ?? null
  return {
    purchaseCount: days.length, firstDay: days[0], lastDay, daysBetween, nextDay: addDays(lastDay, daysBetween), price,
    monthlyCost: price === null ? null : Math.round((price / daysPerUnit) * averageMonthDays * 100) / 100,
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
  const purchases = listPurchases(ledger)
  const forecasts = ledger.staples.map((staple) => forecastStaple(staple, purchases))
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

export function describeSimilarPurchases(ledger, { name: savedName, day: savedDay, total: savedTotal }) {
  const similarNames = ledger.purchases.filter(({ name, day, total }) => name !== savedName && (day === savedDay || total === savedTotal)).map(({ name }) => name)
  if (similarNames.length === 0) return ''
  return ` Already saved with that day or total: ${similarNames.slice(-maxListedPurchases).join(', ')}. Remove one that is this receipt read wrong.`
}

function describeSavedPurchases(ledger) {
  if (ledger.purchases.length === 0) return []
  const names = ledger.purchases.map(({ name }) => name).sort((firstName, secondName) => secondName.localeCompare(firstName))
  return [`Receipts and stated purchases saved: ${names.length}, newest ${names.slice(0, maxListedPurchases).join(', ')}`]
}

export function describeStaples(ledger, today) {
  return [...describeForecasts(ledger, today), ...describeSavedPurchases(ledger), ...describeOrdersWithoutCharge(ledger)]
}
