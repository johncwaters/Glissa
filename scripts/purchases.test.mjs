import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createConfigDirectoryWithHomeTimeZone, createTemporaryDirectoryRemovedAfterTest, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { isMoneyMessageDue, runMoneyCommand } from './money.mjs'
import { addOrderMails, createEmptyOrderMail, readOrderMails } from './order-mail.mjs'

process.env.GLISSA_CONFIG_DIR = createConfigDirectoryWithHomeTimeZone('America/Denver', ['personal', 'home'])
process.env.GLISSA_LOG_FILE = join(createTemporaryDirectoryRemovedAfterTest('glissa-purchases-log-'), 'glissa.jsonl')

const now = new Date('2026-12-22T17:00:00Z')
const maxStretches = 9
const towels = 'Acme Paper Towels - 6 Rolls &amp; Holder'
const dogFood = 'Acme Dog Food, 30 lb'
const fakeMailCommandSource = `
const { readFileSync } = require('node:fs')
const mails = JSON.parse(readFileSync(__dirname + '/mails.json', 'utf8'))
const commandArguments = process.argv.slice(2)
const query = commandArguments[commandArguments.indexOf('search') + 1]
const mailbox = commandArguments[commandArguments.indexOf('--account') + 1]
const maxResults = Number(commandArguments[commandArguments.indexOf('--max') + 1])
const secondsOf = (operator, missing) => Number(new RegExp(operator + ':(\\\\d+)').exec(query)?.[1] ?? missing)
const answerSearch = () => ({ messages: mails.filter(({ at }) => at / 1000 >= secondsOf('after', 0) && at / 1000 < secondsOf('before', Infinity)).toSorted((first, second) => second.at - first.at).slice(0, maxResults).map(({ id, subject, at }) => ({ id: mailbox + ' ' + id, subject, internalDateIso: new Date(at).toISOString() })) })
const answerGet = () => {
  const mail = mails.find(({ id }) => mailbox + ' ' + id === commandArguments[commandArguments.indexOf('get') + 1])
  const headers = [{ name: 'Message-ID', value: mail.id }, { name: 'Authentication-Results', value: mail.authentication }, { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=target.com' }]
  return { message: { payload: { mimeType: 'multipart/alternative', headers, parts: [{ mimeType: 'text/html', body: { data: Buffer.from(mail.html).toString('base64url') } }] } } }
}
console.log(JSON.stringify(commandArguments.includes('search') ? answerSearch() : answerGet()))
`

function createItemHtml({ name, quantity, price }) {
  return `<tr><td><img src="x" alt="${name}"></td><td><a>${name}</a><br>Sold and shipped by Acme</td></tr><tr><td>Qty: ${quantity}</td></tr>${price ? `<tr><td>$${price} / ea</td></tr>` : ''}`
}

function createOrderMail({ day, subject, orderId, total, items, domain = 'oe1.target.com', verdict = 'pass' }) {
  const advertHtml = '<tr><td>Perfect pairings</td></tr><tr><td><img alt="Acme Paper Towels - Sale"></td><td>Acme Paper Towels - Sale<br>$9.99</td></tr>'
  return {
    id: `${orderId}-${day}-${subject}`, subject, at: Date.parse(`${day}T18:00:00Z`),
    authentication: `mx.google.com;\r\n spf=pass (google.com: domain of a@${domain} designates 192.0.2.1 as permitted sender) smtp.mailfrom=a@${domain};\r\n dmarc=${verdict} (p=REJECT sp=REJECT dis=NONE) header.from=${domain}`,
    html: `<html><head><style>Qty: 9</style></head><body><table><tr><td>Order #${orderId}</td></tr>${total ? `<tr><td>Order total</td></tr><tr><td>$${total}</td></tr>` : ''}${items.map(createItemHtml).join('')}${advertHtml}</table></body></html>`,
  }
}

function createTargetOrder(day, orderId, items, total = '40.00') {
  return createOrderMail({ day, subject: `Thanks for shopping with us! Here's your order #:${orderId}.`, orderId, total, items })
}

function createChewyMails(day, orderId) {
  const autoship = { day, orderId, total: '80.00', items: [{ name: dogFood, quantity: 1 }], domain: 'chewy.com' }
  return [createOrderMail({ ...autoship, subject: "We're getting your Autoship order ready" }), createOrderMail({ ...autoship, subject: 'Part of your order is on the way!' })]
}

function createAlbertsonsReceiptHtml({ receiptDate, sections, subtotal, savings = null, tax = '0.00', total, tenders = [{ label: 'Card ending in 1234', amount: total }], ref = null, authTime = '12:30 PM' }) {
  const sectionRows = sections.flatMap(({ department, items }) => [
    `<tr><td>${department}</td></tr>`,
    ...items.map(({ name, lineTotal, quantity = 1, regularPrice = null }) =>
      `<tr><td>${name}</td><td>$${lineTotal}</td></tr><tr><td>Quantity: ${quantity}</td></tr>${regularPrice ? `<tr><td>Regular Price $${regularPrice}</td></tr>` : ''}`),
  ]).join('')
  const tenderRows = tenders.map(({ label, amount }) => `<tr><td>${label}</td></tr><tr><td>Amount</td><td>$${amount}</td></tr>`).join('')
  const refRows = ref ? `<tr><td>Reference Number</td><td>${ref}</td></tr>` : ''
  return `<html><body><table><tr><td>Thanks for shopping with Albertsons!</td></tr><tr><td>Here is your receipt from ${receiptDate}.</td></tr><tr><td>Order Details</td><td>Total Price</td></tr>${sectionRows}<tr><td>Total Items (1)</td><td>$${subtotal}</td></tr>${savings ? `<tr><td>Total Savings</td><td>-$${savings}</td></tr>` : ''}<tr><td>Subtotal</td><td>$${subtotal}</td></tr><tr><td>Sales Tax</td><td>$${tax}</td></tr><tr><td>Total</td><td>$${total}</td></tr><tr><td>Transaction Details</td></tr>${tenderRows}${refRows}<tr><td>Authorization Time</td><td>${authTime}</td></tr><tr><td>For Customer Support</td></tr></table></body></html>`
}

function createAlbertsonsMail({ id, sentDay, domain = 'p.albertsons.com', verdict = 'pass', ...receipt }) {
  return {
    id, subject: 'Your Receipt From Albertsons', at: Date.parse(`${sentDay}T20:00:00Z`),
    authentication: `mx.google.com; dmarc=${verdict} (p=REJECT sp=REJECT dis=NONE) header.from=${domain}`,
    html: createAlbertsonsReceiptHtml(receipt),
  }
}

const mails = [
  createTargetOrder('2026-08-14', '912000000000001', [{ name: towels, quantity: 2, price: '12' }, { name: 'Acme Hand Soap', quantity: 1, price: '4.5' }]),
  createOrderMail({ day: '2026-08-20', subject: 'Your refund is on its way!', orderId: '912000000000001', items: [{ name: towels.toUpperCase().replace('&AMP;', '&amp;'), quantity: 1 }], domain: 'oe.target.com' }),
  createTargetOrder('2026-09-23', '912000000000002', [{ name: towels, quantity: 1, price: '12' }]),
  createTargetOrder('2026-10-05', '912000000000003', [{ name: towels, quantity: 1, price: '12' }]),
  createOrderMail({ day: '2026-10-08', subject: 'Your refund is on its way!', orderId: '912000000000003', items: [{ name: towels, quantity: 1 }], domain: 'oe.target.com' }),
  createOrderMail({ day: '2026-10-20', subject: "Here's your order", orderId: '912000000000004', items: [{ name: towels, quantity: 1, price: '12' }], verdict: 'fail' }),
  createTargetOrder('2026-11-02', '912000000000005', [{ name: towels, quantity: 2, price: '12' }]),
  createOrderMail({ day: '2026-11-04', subject: 'Items have arrived from order #912000000000005!', orderId: '912000000000005', items: [{ name: towels, quantity: 2 }] }),
  ...createChewyMails('2026-10-01', '1200000001'), ...createChewyMails('2026-11-01', '1200000002'), ...createChewyMails('2026-12-01', '1200000003'),
  createAlbertsonsMail({ id: 'alb-1', sentDay: '2026-12-22', receiptDate: '11/16/2026', subtotal: '8.98', savings: '1.00', total: '8.98', ref: 'REF1001', sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '8.98', quantity: 2, regularPrice: '4.99' }] }] }),
  createAlbertsonsMail({ id: 'alb-2', sentDay: '2026-12-22', receiptDate: '11/24/2026', subtotal: '12.60', savings: '2.40', total: '12.60', ref: 'REF1002', sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '4.49', quantity: 1, regularPrice: '4.99' }] }, { department: 'PRODUCE', items: [{ name: 'Item Name Not Found', lineTotal: '8.11', quantity: 1 }] }] }),
  createAlbertsonsMail({ id: 'alb-2-dup', sentDay: '2026-12-22', receiptDate: '11/24/2026', subtotal: '12.60', savings: '2.40', total: '12.60', ref: 'REF1002', sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '4.49', quantity: 1, regularPrice: '4.99' }] }] }),
  createAlbertsonsMail({ id: 'alb-3', sentDay: '2026-12-22', receiptDate: '11/28/2026', subtotal: '1.99', total: '1.99', ref: 'REF1003', tenders: [{ label: 'Other', amount: '1.99' }], sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '1.99', quantity: 1, regularPrice: '4.99' }] }, { department: 'GROC NONEDIBLE', items: [{ name: 'Acme Foil Pan', lineTotal: '0.00', quantity: 1, regularPrice: '3.49' }] }] }),
  createAlbertsonsMail({ id: 'alb-forged', sentDay: '2026-12-22', receiptDate: '12/01/2026', subtotal: '5.00', total: '5.00', ref: 'REF9999', verdict: 'fail', sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '5.00', quantity: 1 }] }] }),
  ...Array.from({ length: 250 }, (_, floodIndex) => createOrderMail({ day: `2026-11-1${floodIndex % 5}`, subject: `Your order ${floodIndex}`, orderId: '1', items: [], domain: 'evil.example' })),
]

function createCharge([day, categoryName, note], chargeIndex) {
  return { id: `charge-${chargeIndex}`, recordDate: `${day}T00:00:00.000Z`, recordType: 'expense', category: { name: categoryName }, note, accountId: 'card', amount: { currencyCode: 'USD', value: -40 } }
}

function createFakeWallet(records) {
  return async () => async (toolName) => ({ get_client_profile: { syncState: 'complete' }, get_accounts: { accounts: [], total: 0 }, get_records: { records } })[toolName]
}

async function withPurchases(runInside) {
  await withTemporaryDirectory('glissa-purchases-', async (stateDirectory) => {
    const mailCommandPath = join(stateDirectory, 'fake-mail.cjs')
    await writeFile(mailCommandPath, `#!${process.execPath}\n${fakeMailCommandSource}`, { mode: 0o755 })
    await writeFile(join(stateDirectory, 'mails.json'), JSON.stringify(mails))
    const environment = { GLISSA_STATE_DIR: stateDirectory, GLISSA_DATA_DIR: stateDirectory, GLISSA_CONFIG_DIR: process.env.GLISSA_CONFIG_DIR, GLISSA_MAIL_SEARCH_COMMAND: mailCommandPath }
    const run = async (commandArguments, { input, records = [] } = {}) => {
      const outputLines = []
      await runMoneyCommand(commandArguments, { environment, now, openWallet: createFakeWallet(records), readStandardInput: async () => JSON.stringify(input), writeOutput: (line) => outputLines.push(line) })
      return outputLines.join('\n')
    }
    const catchUpOnMail = async () => {
      for (let stretch = 1; stretch <= maxStretches; stretch += 1) await isMoneyMessageDue({ environment, now, openWallet: createFakeWallet([]) })
    }
    await runInside({ environment, stateDirectory, run, catchUpOnMail })
  })
}

test('staples are forecast from order mail in two mailboxes, without refunds, adverts, repeats, forged or flooding mail, or a printed product name', async () => {
  await withPurchases(async ({ environment, stateDirectory, run, catchUpOnMail }) => {
    await run(['set', 'staple', '--stdin'], { input: { name: 'Paper towels', words: ['paper towels'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Dog food', words: ['dog food'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Soap', words: ['hand soap', 'body wash'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Milk', words: ['whole milk'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Missing', words: ['item name not found'] } })
    await run(['sync'])
    assert.match(await run(['report']), /order mail read through: personal 2025-11-30; home 2025-11-30/)
    await catchUpOnMail()
    const report = await run(['report'])
    assert.match(report, /order mail read through: personal 2026-12-22; home 2026-12-22\nOrder mails that could not be used: 4\nChewy refunds are not read[^\n]*\nAlbertsons refunds are not read/)
    assert.match(report, /Paper towels \(paper towels\): next about 2027-01-21, every 80 days, \$12\.00 each, about \$9\.13 a month, from 3 purchases since 2026-08-14, last 2026-11-02/)
    assert.match(report, /Dog food \(dog food\): next about 2027-01-01, every 31 days, price not known, from 3 purchases since 2026-10-01/)
    assert.match(report, /Soap \(hand soap, body wash\): purchases on record 1, 3 needed for a date/)
    assert.match(report, /Milk \(whole milk\): was due about 2026-12-02, every 4 days, \$4\.49 each, about \$34\.17 a month, from 3 purchases since 2026-11-16, last 2026-11-28/)
    assert.match(report, /Missing \(item name not found\): purchases on record 0, 3 needed for a date/)
    assert.doesNotMatch(report, /Acme/)
    const laterReceipt = createAlbertsonsMail({ id: 'alb-same-day', sentDay: '2026-12-22', receiptDate: '12/22/2026', subtotal: '4.49', total: '4.49', ref: 'REF1004', sections: [{ department: 'REFRIG/FROZEN', items: [{ name: 'Acme Dairy Whole Milk', lineTotal: '4.49', quantity: 1 }] }] })
    await writeFile(join(stateDirectory, 'mails.json'), JSON.stringify([...mails, laterReceipt]))
    await isMoneyMessageDue({ environment, now: new Date('2026-12-22T18:00:00Z'), openWallet: createFakeWallet([]) })
    assert.match(await run(['report']), /Milk \(whole milk\): .*from 4 purchases since 2026-11-16, last 2026-12-22/)
  })
})

test('a mail failure keeps the Wallet read and leaves the unread stretch for the next run', async () => {
  await withPurchases(async ({ environment, stateDirectory, run }) => {
    const workingMailCommand = environment.GLISSA_MAIL_SEARCH_COMMAND
    environment.GLISSA_MAIL_SEARCH_COMMAND = '/bin/false'
    assert.match(await run(['sync']), /Read 0 accounts/)
    assert.match(await run(['report']), /Wallet last read 2026-12-22[^]*order mail read through: personal never, last read failed/)
    environment.GLISSA_MAIL_SEARCH_COMMAND = workingMailCommand
    await run(['sync'])
    assert.match(await run(['report']), /order mail read through: personal 2025-11-30/)

    const flakyMailCommandPath = join(stateDirectory, 'flaky-mail.cjs')
    const countPath = join(stateDirectory, 'flaky-counts.json')
    const twoOrders = [
      { ...createTargetOrder('2026-11-12', '912000000000102', [{ name: towels, quantity: 1, price: '12' }]), id: 'rl-2' },
      { ...createTargetOrder('2026-11-10', '912000000000101', [{ name: towels, quantity: 1, price: '12' }]), id: 'rl-1' },
    ]
    await writeFile(join(stateDirectory, 'flaky-mails.json'), JSON.stringify(twoOrders))
    await writeFile(countPath, JSON.stringify({}))
    const flakyScript = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const dir = path.dirname(process.argv[1])
const flakyMails = JSON.parse(fs.readFileSync(path.join(dir, 'flaky-mails.json'), 'utf8'))
const countsPath = path.join(dir, 'flaky-counts.json')
const counts = JSON.parse(fs.readFileSync(countsPath, 'utf8'))
const command = args[args.indexOf('gmail') + 1]
const key = command === 'get' ? 'get:' + args[args.indexOf('get') + 1] : 'search'
counts[key] = (counts[key] || 0) + 1
fs.writeFileSync(countsPath, JSON.stringify(counts))
if (key === 'get:rl-1' && counts[key] === 1) {
  process.stderr.write('Google API error (403 rateLimitExceeded): Quota exceeded\\n')
  process.exit(1)
}
if (key === 'get:rl-2') {
  process.stderr.write('Google API error (403 rateLimitExceeded): Quota exceeded\\n')
  process.exit(1)
}
if (command === 'messages') {
  const found = flakyMails.map(({ id, subject, at }) => ({ id, subject, internalDateIso: new Date(at).toISOString() }))
  process.stdout.write(JSON.stringify({ messages: found }))
  process.exit(0)
}
const mail = flakyMails.find((entry) => entry.id === args[args.indexOf('get') + 1])
process.stdout.write(JSON.stringify({ message: { payload: { headers: [{ name: 'Authentication-Results', value: mail.authentication }, { name: 'Message-Id', value: '<' + mail.id + '@target.com>' }], mimeType: 'text/html', body: { data: Buffer.from(mail.html).toString('base64url') } } } }))
`
    await writeFile(flakyMailCommandPath, flakyScript, { mode: 0o755 })
    const rateLimitEnv = { ...environment, GLISSA_CONFIG_DIR: createConfigDirectoryWithHomeTimeZone('America/Denver', ['personal']), GLISSA_MAIL_SEARCH_COMMAND: flakyMailCommandPath }
    const initialLedger = { ...createEmptyOrderMail(), mailboxes: { personal: { readThrough: '2026-11-01', hasFailed: false } } }
    const firstRead = await readOrderMails({ environment: rateLimitEnv, ledger: initialLedger, today: '2026-12-22', timeZone: 'America/Denver', retryBackoffMs: [0, 0] })
    assert.equal(firstRead.mailboxes.personal.hasFailed, true)
    assert.equal(firstRead.mailboxes.personal.readThrough, '2026-11-01')
    assert.deepEqual(firstRead.orderMails.map((mail) => mail.mailId), ['rl-1'])
    const updatedLedger = addOrderMails(initialLedger, firstRead)
    const countsAfterFirst = JSON.parse(await readFile(countPath, 'utf8'))
    assert.equal(countsAfterFirst['get:rl-1'], 2)
    assert.equal(countsAfterFirst['get:rl-2'], 3)
    await readOrderMails({ environment: rateLimitEnv, ledger: updatedLedger, today: '2026-12-22', timeZone: 'America/Denver', retryBackoffMs: [0] })
    const countsAfterSecond = JSON.parse(await readFile(countPath, 'utf8'))
    assert.equal(countsAfterSecond['get:rl-1'], 2)
  })
})

test('store orders with no charge in Wallet are reported by count and total, without refunded orders, and a card payment is not taken for a charge', async () => {
  await withPurchases(async ({ run, catchUpOnMail }) => {
    await catchUpOnMail()
    const records = [
      ['2026-08-10', 'Groceries', 'Market'], ['2026-08-20', 'Shopping', 'TARGET 0042'], ['2026-11-03', 'Transfer', 'Target card payment'],
      ['2026-09-30', 'Pets', 'Chewy.com'], ['2026-11-03', 'Pets', 'Chewy.com'], ['2026-12-04', 'Pets', 'Chewy.com'],
      ['2026-11-19', 'Groceries', 'ALBERTSONS #0614'],
    ].map(createCharge)
    await run(['sync'], { records })
    const report = await run(['report'])
    assert.match(report, /Target orders with no charge in Wallet within 14 days: 2 since 2026-09-23, worth \$80\.00, not in any spending figure/)
    assert.match(report, /Albertsons orders with no charge in Wallet within 14 days: 1 since 2026-11-24, worth \$12\.60, not in any spending figure/)
    assert.doesNotMatch(report, /Chewy orders with no charge/)
    assert.match(report, /2026-11: income \$0\.00, spending \$80\.00/)
    await run(['set', 'rule', '--stdin'], { input: { name: 'Target card payments', note: 'no such note', treatAs: 'spending', store: 'Target RedCard' } })
    assert.match(await run(['report']), /Target orders with no charge/)
    await run(['set', 'rule', '--stdin'], { input: { name: 'Target card payments', note: 'target card payment' } })
    assert.doesNotMatch(await run(['report']), /Target orders with no charge/)
  })
})

test('a store receipt counts toward the same forecast once however often it is sent, until it is removed', async () => {
  await withPurchases(async ({ run, catchUpOnMail }) => {
    await run(['set', 'staple', '--stdin'], { input: { name: 'Soap', words: ['hand soap'] } })
    await catchUpOnMail()
    const receipt = { store: 'Target', day: '2026-10-13', total: 21.5, items: [{ name: 'hand soap', quantity: 2 }, { name: 'Acme Lamp', quantity: 1, price: 12 }] }
    await run(['set', 'purchase', '--stdin'], { input: receipt })
    assert.equal(await run(['set', 'purchase', '--stdin'], { input: { ...receipt, store: 'TARGET Store $(T-1)' } }), 'Saved the purchase 2026-10-13 21.50.')
    assert.match(await run(['set', 'purchase', '--stdin'], { input: { ...receipt, total: 27.5 } }), /Saved the purchase 2026-10-13 27\.50\. Already saved with that day or total: 2026-10-13 21\.50\./)
    await run(['remove', 'purchase', '2026-10-13 27.50'])
    await run(['set', 'staple', '--stdin'], { input: { name: 'Milk', words: ['whole milk'] } })
    const duplicateAlbertsonsReply = await run(['set', 'purchase', '--stdin'], { input: { store: 'ALBERTSONS #0614', day: '2026-11-24', total: 12.6, items: [{ name: 'whole milk', quantity: 1, price: 4.49 }] } })
    assert.match(duplicateAlbertsonsReply, /Already read from Albertsons mail for 2026-11-24/)
    assert.match(await run(['report']), /Milk \(whole milk\): was due about 2026-12-02, every 4 days, \$4\.49 each, about \$34\.17 a month, from 3 purchases since 2026-11-16, last 2026-11-28/)
    await run(['remove', 'purchase', '2026-11-24 12.60'])
    await run(['set', 'purchase', '--stdin'], { input: { store: 'Corner Shop', day: '2026-12-10', total: 3.25, items: [{ name: 'Hand Soap', quantity: 1, price: 3.25 }] } })
    const report = await run(['report'])
    assert.match(report, /Soap \(hand soap\): next about 2027-01-24, every 45 days, \$3\.25 each, about \$2\.22 a month, from 3 purchases since 2026-08-14, last 2026-12-10/)
    assert.doesNotMatch(report, /Acme/)
    await assert.rejects(run(['set', 'purchase', '--stdin'], { input: { ...receipt, day: '2027-10-13' } }), /today or earlier/)
    await assert.rejects(run(['set', 'purchase', '--stdin'], { input: { ...receipt, items: [{ name: 'hand soap', quantity: 1000 }] } }), /whole number from 1 to 999/)
    assert.match(report, /Receipts and stated purchases saved: 2, newest 2026-12-10 3\.25, 2026-10-13 21\.50/)
    await run(['remove', 'purchase', '2026-10-13 21.50'])
    assert.match(await run(['report']), /Soap \(hand soap\): purchases on record 2, 3 needed for a date/)
  })
})
