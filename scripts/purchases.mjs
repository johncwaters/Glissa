import { addDays, countDaysBetween } from '../lib/calendar-date.mjs'
import { findMedian, formatMoney } from './money-math.mjs'

export const minPurchaseDays = 3
const averageMonthDays = 30.44

export function toMatchText(text) {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`
}

function sumQuantity(rows) {
  return rows.reduce((total, row) => total + row.quantity, 0)
}

function listOrderPurchases(mailsOfOneOrder) {
  const boughtMails = mailsOfOneOrder.filter(({ isRefund }) => !isRefund)
  const refundedItems = mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items)
  const [day] = boughtMails.map((mail) => mail.day).toSorted((firstDay, secondDay) => firstDay.localeCompare(secondDay))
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
  return groupMailsByOrder(ledger).flatMap(listOrderPurchases).filter(({ quantity }) => quantity > 0)
}

function countUnmatchedRefunds(ledger) {
  return groupMailsByOrder(ledger).flatMap((mailsOfOneOrder) => {
    const boughtNames = new Set(listOrderPurchases(mailsOfOneOrder).map(({ name }) => name))
    if (boughtNames.size === 0) return []
    return mailsOfOneOrder.filter(({ isRefund }) => isRefund).flatMap(({ items }) => items).filter(({ name }) => !boughtNames.has(toMatchText(name)))
  }).length
}

export function forecastStaple(staple, purchases) {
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
  const costText = forecast.price === null ? 'price not in the mail' : `${formatMoney(forecast.price)} each, about ${formatMoney(forecast.monthlyCost)} a month`
  return `${label}: ${nextText}, every ${forecast.daysBetween} days, ${costText}, from ${forecast.purchaseCount} purchases since ${forecast.firstDay}, last ${forecast.lastDay}`
}

export function describeStaples(ledger, today) {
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
