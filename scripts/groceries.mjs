import { addDays, countDaysBetween, isCalendarDate } from '../lib/calendar-date.mjs'
import { addMonths, averageMonthDays, chargeClasses, findMedian, formatMoney, getPeriod, getWeekStart } from './money-math.mjs'
import { groceryDepartmentKeys, groceryDepartmentLabels } from './order-mail.mjs'
import { findActiveStoreRules, toEpochDay, toMatchText } from './purchases.mjs'

const minMatchLagDays = -2
const maxMatchLagDays = 10
const maxPendingReceiptDays = 10
const maxSplitWindowCharges = 10
const baselineWeeks = 12
const baselineMonths = 3
const daysPerWeek = 7
const departmentIndexByKey = Object.fromEntries(groceryDepartmentKeys.map((key, index) => [key, index]))
const nonFoodDepartmentIndex = departmentIndexByKey.nonFood
const otherDepartmentIndex = departmentIndexByKey.other

function toCents(amount) {
  return Math.round(amount * 100)
}

function fromCents(cents) {
  const amount = Math.round(cents) / 100
  return amount === 0 ? 0 : amount
}

function pluralize(count, singular, plural = `${singular}s`) {
  return count === 1 ? singular : plural
}

function normalizeStoreText(text) {
  return toMatchText(text.replace(/['’]/g, ''))
}

function resolveDefaultGroceryCategory(ledger) {
  return ledger.budgets.find((budget) => /grocer/i.test(budget.name))?.categories[0] ?? 'Groceries'
}

function collectKnownGroceryCategories(ledger) {
  const categories = new Set(['groceries'])
  for (const budget of ledger.budgets) {
    if (!/grocer/i.test(budget.name)) continue
    for (const category of budget.categories) categories.add(category.toLowerCase())
  }
  return categories
}

export function listGroceryReceipts(ledger) {
  const seenKeys = new Set()
  const receipts = []
  for (const mail of ledger.orderMails) {
    if (!mail.isUsable || mail.storeKind !== 'grocery' || mail.isRefund) continue
    if (typeof mail.total !== 'number' || mail.total <= 0 || !isCalendarDate(mail.day)) continue
    const receiptKey = `${mail.store} ${mail.orderId}`
    if (seenKeys.has(receiptKey)) continue
    seenKeys.add(receiptKey)
    const hasCardTotal = typeof mail.cardTotal === 'number'
    receipts.push({
      store: mail.store,
      storeMatch: normalizeStoreText(mail.store),
      orderId: mail.orderId,
      day: mail.day,
      epochDay: toEpochDay(mail.day),
      total: mail.total,
      totalCents: toCents(mail.total),
      cardTotal: hasCardTotal ? mail.cardTotal : null,
      cardCents: hasCardTotal ? toCents(mail.cardTotal) : null,
      savings: typeof mail.savings === 'number' && mail.savings > 0 ? mail.savings : 0,
      items: mail.items ?? [],
    })
  }
  return receipts.sort((first, second) => first.day.localeCompare(second.day) || first.orderId.localeCompare(second.orderId))
}

function pickDominantCategory(counts, defaultCategory) {
  let bestCategory = defaultCategory
  let bestCount = 0
  for (const [category, count] of counts) {
    const prefersNew = count > bestCount || (count === bestCount && category.toLowerCase() === defaultCategory.toLowerCase())
    if (!prefersNew) continue
    bestCategory = category
    bestCount = count
  }
  return bestCategory
}

function collectStoreCharges(receipts, classifiedRecords, groceryCategories, defaultCategory) {
  const storeEntries = [...new Map(receipts.map(({ store, storeMatch }) => [store, storeMatch]))].map(([store, storeMatch]) => ({ store, storeMatch }))
  const storeCharges = []
  const categoryCountsByStore = new Map(storeEntries.map(({ store }) => [store, new Map()]))
  for (const record of classifiedRecords) {
    if (record.amount >= 0 || !chargeClasses.has(record.class)) continue
    if (!groceryCategories.has(record.category.toLowerCase())) continue
    const haystack = normalizeStoreText([record.payee, record.note].filter(Boolean).join(' '))
    for (const { store, storeMatch } of storeEntries) {
      if (!haystack.includes(storeMatch)) continue
      storeCharges.push({ record, store, epochDay: toEpochDay(record.day), cents: toCents(-record.amount) })
      const counts = categoryCountsByStore.get(store)
      counts.set(record.category, (counts.get(record.category) ?? 0) + 1)
    }
  }
  const dominantCategoryByStore = new Map(
    [...categoryCountsByStore].map(([store, counts]) => [store, pickDominantCategory(counts, defaultCategory)])
  )
  return { storeCharges, dominantCategoryByStore }
}

function groupChargesByBucket(storeCharges) {
  const chargesByBucket = new Map()
  for (let chargePos = 0; chargePos < storeCharges.length; chargePos += 1) {
    const charge = storeCharges[chargePos]
    const bucketKey = `${charge.store}|${charge.cents}`
    let bucket = chargesByBucket.get(bucketKey)
    if (!bucket) {
      bucket = []
      chargesByBucket.set(bucketKey, bucket)
    }
    bucket.push({ chargePos, epochDay: charge.epochDay })
  }
  for (const bucket of chargesByBucket.values()) {
    bucket.sort((first, second) => first.epochDay - second.epochDay || first.chargePos - second.chargePos)
  }
  return chargesByBucket
}

function groupReceiptsByBucket(receipts, maxReceiptDay) {
  const receiptsByBucket = new Map()
  for (let receiptIndex = 0; receiptIndex < receipts.length; receiptIndex += 1) {
    const receipt = receipts[receiptIndex]
    if (maxReceiptDay && receipt.day > maxReceiptDay) continue
    const targetCents = receipt.cardCents !== null ? receipt.cardCents : receipt.totalCents
    if (targetCents <= 0) continue
    const bucketKey = `${receipt.store}|${targetCents}`
    let bucket = receiptsByBucket.get(bucketKey)
    if (!bucket) {
      bucket = []
      receiptsByBucket.set(bucketKey, bucket)
    }
    bucket.push({ receiptIndex, epochDay: receipt.epochDay })
  }
  return receiptsByBucket
}

function matchBucketPass({ receiptBucket, chargeBucket, minLag, maxLag, state, receipts, storeCharges }) {
  let chargeCursor = 0
  for (const { receiptIndex, epochDay: receiptEpoch } of receiptBucket) {
    if (state.matchedReceipt[receiptIndex] === 1) continue
    const minEpoch = receiptEpoch + minLag
    const maxEpoch = receiptEpoch + maxLag
    while (chargeCursor < chargeBucket.length && chargeBucket[chargeCursor].epochDay < minEpoch) chargeCursor += 1
    let scanCursor = chargeCursor
    while (scanCursor < chargeBucket.length && chargeBucket[scanCursor].epochDay <= maxEpoch) {
      const { chargePos } = chargeBucket[scanCursor]
      const chargeRecord = storeCharges[chargePos].record
      if (state.matchedCharge[chargePos] === 0 && !state.matchedDayByRecordId.has(chargeRecord.id)) {
        state.matchedReceipt[receiptIndex] = 1
        state.matchedCharge[chargePos] = 1
        state.matchedDayByRecordId.set(chargeRecord.id, receipts[receiptIndex].day)
        state.matchedCount += 1
        chargeCursor = scanCursor + 1
        break
      }
      scanCursor += 1
    }
  }
}

function findSplitSubset(candidates, targetCents) {
  const limit = 1 << candidates.length
  let bestSubset = null
  for (let mask = 3; mask < limit; mask += 1) {
    if ((mask & (mask - 1)) === 0) continue
    let sum = 0
    const subset = []
    for (let bit = 0; bit < candidates.length; bit += 1) {
      if ((mask & (1 << bit)) === 0) continue
      sum += candidates[bit].cents
      subset.push(candidates[bit])
      if (sum > targetCents) break
    }
    if (sum !== targetCents) continue
    if (!bestSubset || subset.length < bestSubset.length) bestSubset = subset
  }
  return bestSubset
}

function matchSplitCardReceipts({ receipts, storeCharges, maxReceiptDay, state }) {
  const chargesByStore = new Map()
  for (let chargePos = 0; chargePos < storeCharges.length; chargePos += 1) {
    if (state.matchedCharge[chargePos] === 1) continue
    const charge = storeCharges[chargePos]
    let list = chargesByStore.get(charge.store)
    if (!list) {
      list = []
      chargesByStore.set(charge.store, list)
    }
    list.push({ chargePos, epochDay: charge.epochDay, cents: charge.cents })
  }
  for (let receiptIndex = 0; receiptIndex < receipts.length; receiptIndex += 1) {
    if (state.matchedReceipt[receiptIndex] === 1) continue
    const receipt = receipts[receiptIndex]
    if (maxReceiptDay && receipt.day > maxReceiptDay) continue
    const targetCents = receipt.cardCents !== null ? receipt.cardCents : receipt.totalCents
    if (targetCents <= 0) continue
    const storeList = chargesByStore.get(receipt.store)
    if (!storeList) continue
    const inWindow = storeList
      .filter(({ chargePos, epochDay, cents }) =>
        state.matchedCharge[chargePos] === 0 && !state.matchedDayByRecordId.has(storeCharges[chargePos].record.id)
        && cents < targetCents && epochDay >= receipt.epochDay + minMatchLagDays && epochDay <= receipt.epochDay + maxMatchLagDays
      )
      .slice(0, maxSplitWindowCharges)
    const split = findSplitSubset(inWindow, targetCents)
    if (!split) continue
    state.matchedReceipt[receiptIndex] = 1
    for (const { chargePos } of split) {
      state.matchedCharge[chargePos] = 1
      state.matchedDayByRecordId.set(storeCharges[chargePos].record.id, receipt.day)
      state.matchedCount += 1
    }
  }
}

export function reconcileGroceryReceipts(ledger, classifiedRecords, maxReceiptDay = ledger.lastSyncedOn) {
  const receipts = listGroceryReceipts(ledger)
  const groceryCategories = collectKnownGroceryCategories(ledger)
  const defaultCategory = resolveDefaultGroceryCategory(ledger)
  if (receipts.length === 0) {
    return { receipts, storeCharges: [], groceryCategories, defaultCategory, dominantCategoryByStore: new Map(), matchedReceipt: new Uint8Array(0), matchedCharge: new Uint8Array(0), matchedDayByRecordId: new Map(), matchedCount: 0 }
  }
  const { storeCharges, dominantCategoryByStore } = collectStoreCharges(receipts, classifiedRecords, groceryCategories, defaultCategory)
  const chargesByBucket = groupChargesByBucket(storeCharges)
  const receiptsByBucket = groupReceiptsByBucket(receipts, maxReceiptDay)
  const state = { matchedReceipt: new Uint8Array(receipts.length), matchedCharge: new Uint8Array(storeCharges.length), matchedDayByRecordId: new Map(), matchedCount: 0 }
  for (const [bucketKey, receiptBucket] of receiptsByBucket) {
    const chargeBucket = chargesByBucket.get(bucketKey)
    if (!chargeBucket) continue
    matchBucketPass({ receiptBucket, chargeBucket, minLag: 0, maxLag: maxMatchLagDays, state, receipts, storeCharges })
    matchBucketPass({ receiptBucket, chargeBucket, minLag: minMatchLagDays, maxLag: -1, state, receipts, storeCharges })
  }
  matchSplitCardReceipts({ receipts, storeCharges, maxReceiptDay, state })
  return { receipts, storeCharges, groceryCategories, defaultCategory, dominantCategoryByStore, ...state }
}

export function alignBudgetRecords(ledger, classifiedRecords, today, reconciliation) {
  const { receipts, dominantCategoryByStore, defaultCategory, matchedReceipt, matchedDayByRecordId } = reconciliation
  const redatedRecords = classifiedRecords.map((record) => {
    const matchedDay = matchedDayByRecordId.get(record.id)
    return matchedDay ? { ...record, day: matchedDay } : record
  })
  if (!ledger.lastSyncedOn) return { alignedRecords: redatedRecords, pendingRecords: [] }
  const storeTextsPaidByRule = findActiveStoreRules(ledger)
  const minPendingDay = addDays(today, -maxPendingReceiptDays)
  const pendingRecords = []
  for (let receiptIndex = 0; receiptIndex < receipts.length; receiptIndex += 1) {
    if (matchedReceipt[receiptIndex] === 1) continue
    const receipt = receipts[receiptIndex]
    if (receipt.day < minPendingDay || receipt.day > today) continue
    if (storeTextsPaidByRule.some((storeText) => storeText.includes(receipt.storeMatch))) continue
    const pendingAmount = receipt.cardTotal ?? receipt.total
    if (typeof pendingAmount !== 'number' || pendingAmount <= 0) continue
    pendingRecords.push({
      id: `pending-receipt:${receipt.store}:${receipt.orderId}`,
      day: receipt.day,
      category: dominantCategoryByStore.get(receipt.store) ?? defaultCategory,
      amount: -pendingAmount,
      class: 'spending',
      isTransferByRule: false,
      isPendingReceipt: true,
    })
  }
  return { alignedRecords: [...redatedRecords, ...pendingRecords], pendingRecords }
}

function monthIndexBetween(startMonth, targetMonth) {
  const [startYear, startMonthNumber] = startMonth.split('-').map(Number)
  const [targetYear, targetMonthNumber] = targetMonth.split('-').map(Number)
  return (targetYear - startYear) * 12 + (targetMonthNumber - startMonthNumber)
}

function accumulatePeriodBuckets(groceryRecords, today) {
  const currentWeek = getPeriod('week', today)
  const windowStartWeek = addDays(currentWeek.start, -daysPerWeek * baselineWeeks)
  const windowStartEpoch = toEpochDay(windowStartWeek)
  const currentMonth = today.slice(0, 7)
  const currentMonthPeriod = getPeriod('month', today)
  const firstBaselineMonth = addMonths(currentMonth, -baselineMonths)
  const weekSpendCents = new Float64Array(baselineWeeks + 1)
  const weekTrips = new Int32Array(baselineWeeks + 1)
  const monthSpendCents = new Float64Array(baselineMonths + 1)
  let oldestDay = null
  for (const record of groceryRecords) {
    if (oldestDay === null || record.day < oldestDay) oldestDay = record.day
    const spentCents = toCents(-record.amount)
    if (record.day >= windowStartWeek && record.day <= currentWeek.end) {
      const weekSlot = Math.floor((toEpochDay(record.day) - windowStartEpoch) / daysPerWeek)
      if (weekSlot >= 0 && weekSlot <= baselineWeeks) {
        weekSpendCents[weekSlot] += spentCents
        if (record.amount < 0) weekTrips[weekSlot] += 1
      }
    }
    const monthSlot = monthIndexBetween(firstBaselineMonth, record.day.slice(0, 7))
    if (monthSlot >= 0 && monthSlot <= baselineMonths) monthSpendCents[monthSlot] += spentCents
  }
  return { currentWeek, windowStartWeek, currentMonth, currentMonthPeriod, firstBaselineMonth, weekSpendCents, weekTrips, monthSpendCents, oldestDay }
}

function describeWeeklyPace(buckets, pendingRecords, groceryCategories, today) {
  const oldestFullWeekStart = getWeekStart(buckets.oldestDay)
  const fullWeekTotals = []
  let fullWeekTrips = 0
  for (let weekSlot = 0; weekSlot < baselineWeeks; weekSlot += 1) {
    if (addDays(buckets.windowStartWeek, weekSlot * daysPerWeek) < oldestFullWeekStart) continue
    fullWeekTotals.push(fromCents(buckets.weekSpendCents[weekSlot]))
    fullWeekTrips += buckets.weekTrips[weekSlot]
  }
  const currentWeekSpent = fromCents(buckets.weekSpendCents[baselineWeeks])
  const currentWeekTrips = buckets.weekTrips[baselineWeeks]
  const daysLeft = Math.max(0, countDaysBetween(today, buckets.currentWeek.end))
  const weeklyAverage = fullWeekTotals.length > 0 ? fromCents(toCents(fullWeekTotals.reduce((sum, value) => sum + value, 0) / fullWeekTotals.length)) : null
  const projectedWeek = weeklyAverage !== null ? fromCents(toCents(currentWeekSpent + (weeklyAverage / daysPerWeek) * daysLeft)) : null
  const pendingInWeek = pendingRecords.filter((row) => row.day >= buckets.currentWeek.start && row.day <= buckets.currentWeek.end && groceryCategories.has(row.category.toLowerCase()))
  const pendingTotal = fromCents(pendingInWeek.reduce((sum, row) => sum + toCents(-row.amount), 0))
  const pendingNote = pendingInWeek.length > 0 ? ` (includes ${formatMoney(pendingTotal)} in ${pendingInWeek.length} ${pluralize(pendingInWeek.length, 'receipt')} not in Wallet yet)` : ''
  const forecastNote = projectedWeek !== null ? `, projected about ${formatMoney(projectedWeek)} at recent pace (${daysLeft} days left)` : ''
  const lines = [`This week (${buckets.currentWeek.start} to ${buckets.currentWeek.end}): ${formatMoney(currentWeekSpent)} across ${currentWeekTrips} ${pluralize(currentWeekTrips, 'trip')}${pendingNote}${forecastNote}`]
  if (fullWeekTotals.length >= 2) {
    const weeklyMedian = fromCents(toCents(findMedian(fullWeekTotals)))
    lines.push(`Recent weekly pace (${fullWeekTotals.length} full weeks): average ${formatMoney(weeklyAverage)}, median ${formatMoney(weeklyMedian)}, ${(fullWeekTrips / fullWeekTotals.length).toFixed(1)} trips a week`)
  }
  return { lines, weeklyAverage }
}

function getMonthlyDailyRate(monthlyAverage, weeklyAverage) {
  if (monthlyAverage !== null) return monthlyAverage / averageMonthDays
  return weeklyAverage !== null ? weeklyAverage / daysPerWeek : null
}

function describeMonthlyPace(buckets, weeklyAverage, today) {
  const oldestMonth = buckets.oldestDay.slice(0, 7)
  const fullMonthTotals = []
  for (let monthSlot = 0; monthSlot < baselineMonths; monthSlot += 1) {
    if (addMonths(buckets.firstBaselineMonth, monthSlot) < oldestMonth) continue
    fullMonthTotals.push(fromCents(buckets.monthSpendCents[monthSlot]))
  }
  const currentMonthSpent = fromCents(buckets.monthSpendCents[baselineMonths])
  const daysLeft = Math.max(0, countDaysBetween(today, buckets.currentMonthPeriod.end))
  const monthlyAverage = fullMonthTotals.length > 0 ? fromCents(toCents(fullMonthTotals.reduce((sum, value) => sum + value, 0) / fullMonthTotals.length)) : null
  const dailyRate = getMonthlyDailyRate(monthlyAverage, weeklyAverage)
  const projectedMonth = dailyRate !== null ? fromCents(toCents(currentMonthSpent + dailyRate * daysLeft)) : null
  const forecastNote = projectedMonth !== null ? `, projected about ${formatMoney(projectedMonth)} (${daysLeft} days left)` : ''
  const averageNote = fullMonthTotals.length > 0 ? `; average of last ${fullMonthTotals.length} full ${pluralize(fullMonthTotals.length, 'month')} ${formatMoney(monthlyAverage)}` : ''
  return `This month (${buckets.currentMonth}): ${formatMoney(currentMonthSpent)} so far${forecastNote}${averageNote}`
}

function describeReceiptCoverage(reconciliation, alignedRecords, pendingRecords, groceryCategories, totalSpentCents) {
  const { receipts, storeCharges, matchedCharge, matchedCount } = reconciliation
  const earliestReceiptDay = receipts[0].day
  const storeChargeIds = new Set(storeCharges.map(({ record }) => record.id))
  const storeChargesInSpan = storeCharges.filter(({ record }, chargePos) => matchedCharge[chargePos] === 1 || record.day >= earliestReceiptDay).length
  const otherGroceryInSpan = alignedRecords.filter((record) =>
    !record.isPendingReceipt && !record.isTransferByRule && record.amount < 0 && chargeClasses.has(record.class)
    && groceryCategories.has(record.category.toLowerCase()) && record.day >= earliestReceiptDay && !storeChargeIds.has(record.id)
  ).length
  const storeNames = [...new Set(receipts.map(({ store }) => store))].join(', ')
  const pendingNote = pendingRecords.length > 0 ? `, plus ${pendingRecords.length} pending ${pluralize(pendingRecords.length, 'receipt')}` : ''
  const otherStoreNote = otherGroceryInSpan > 0 ? `; ${otherGroceryInSpan} other grocery ${pluralize(otherGroceryInSpan, 'charge')} in Wallet without itemized receipts` : ''
  const coverageDetail = storeChargesInSpan > 0
    ? `: ${matchedCount} of ${storeChargesInSpan} ${storeNames} charges in Wallet matched${pendingNote}${otherStoreNote}`
    : `${pendingRecords.length > 0 ? `: ${pendingRecords.length} pending ${pluralize(pendingRecords.length, 'receipt')}` : ''}${otherStoreNote}`
  return `Itemized receipts (${receipts.length} ${pluralize(receipts.length, 'trip')} since ${earliestReceiptDay}, ${formatMoney(fromCents(totalSpentCents))})${coverageDetail}`
}

function describeItemizedMix(departmentCents) {
  const positiveDepartmentCents = new Float64Array(departmentCents.length)
  let itemizedCents = 0
  for (let index = 0; index < departmentCents.length; index += 1) {
    const positiveCents = Math.max(0, departmentCents[index])
    positiveDepartmentCents[index] = positiveCents
    itemizedCents += positiveCents
  }
  if (itemizedCents <= 0) return []
  const nonFoodCents = positiveDepartmentCents[nonFoodDepartmentIndex]
  const foodCents = itemizedCents - nonFoodCents
  const nonFoodPercent = Math.round((nonFoodCents / itemizedCents) * 100)
  const departmentParts = groceryDepartmentKeys
    .map((key, index) => ({ label: groceryDepartmentLabels[key], cents: positiveDepartmentCents[index] }))
    .filter(({ cents }) => cents > 0)
    .sort((first, second) => second.cents - first.cents)
    .map(({ label, cents }) => `${label} ${formatMoney(fromCents(cents))} (${Math.round((cents / itemizedCents) * 100)}%)`)
  return [
    `Itemized mix: Food ${formatMoney(fromCents(foodCents))} (${100 - nonFoodPercent}%), Non-food ${formatMoney(fromCents(nonFoodCents))} (${nonFoodPercent}%)`,
    ...(departmentParts.length > 0 ? [`By department: ${departmentParts.join(', ')}`] : []),
  ]
}

function describeReceiptBreakdown(reconciliation, alignedRecords, pendingRecords, groceryCategories) {
  const { receipts } = reconciliation
  if (receipts.length === 0) return []
  const departmentCents = new Float64Array(groceryDepartmentKeys.length)
  let totalSpentCents = 0
  let totalSavingsCents = 0
  for (const receipt of receipts) {
    totalSpentCents += receipt.totalCents
    totalSavingsCents += toCents(receipt.savings)
    for (const item of receipt.items) {
      if (typeof item.lineTotal !== 'number') continue
      departmentCents[departmentIndexByKey[item.department] ?? otherDepartmentIndex] += toCents(item.lineTotal)
    }
  }
  const lines = [
    describeReceiptCoverage(reconciliation, alignedRecords, pendingRecords, groceryCategories, totalSpentCents),
    ...describeItemizedMix(departmentCents),
  ]
  if (totalSavingsCents > 0) {
    const savingsPercent = Math.round((totalSavingsCents / (totalSpentCents + totalSavingsCents)) * 100)
    lines.push(`Store savings on itemized receipts: ${formatMoney(fromCents(totalSavingsCents))} (${savingsPercent}% off regular prices)`)
  }
  return lines
}

export function describeGroceries(ledger, alignedRecords, pendingRecords, today, reconciliation) {
  const { groceryCategories } = reconciliation
  const groceryRecords = ledger.lastSyncedOn
    ? alignedRecords.filter((record) => !record.isTransferByRule && groceryCategories.has(record.category.toLowerCase()))
    : []
  if (groceryRecords.length === 0 && reconciliation.receipts.length === 0) return []
  const paceLines = []
  if (groceryRecords.length > 0) {
    const buckets = accumulatePeriodBuckets(groceryRecords, today)
    const { lines: weeklyLines, weeklyAverage } = describeWeeklyPace(buckets, pendingRecords, groceryCategories, today)
    paceLines.push(...weeklyLines, describeMonthlyPace(buckets, weeklyAverage, today))
  }
  return [...paceLines, ...describeReceiptBreakdown(reconciliation, alignedRecords, pendingRecords, groceryCategories)]
}
