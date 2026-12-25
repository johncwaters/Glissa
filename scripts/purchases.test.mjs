import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createConfigDirectoryWithHomeTimeZone, createTemporaryDirectoryRemovedAfterTest, withTemporaryDirectory } from './fixture-test-helpers.mjs'
import { isMoneyMessageDue, runMoneyCommand } from './money.mjs'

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
    await runInside({ environment, run, catchUpOnMail })
  })
}

test('staples are forecast from order mail in two mailboxes, without refunds, adverts, repeats, forged or flooding mail, or a printed product name', async () => {
  await withPurchases(async ({ run, catchUpOnMail }) => {
    await run(['set', 'staple', '--stdin'], { input: { name: 'Paper towels', words: ['paper towels'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Dog food', words: ['dog food'] } })
    await run(['set', 'staple', '--stdin'], { input: { name: 'Soap', words: ['hand soap', 'body wash'] } })
    await run(['sync'])
    assert.match(await run(['report']), /order mail read through: personal 2025-11-30; home 2025-11-30/)
    await catchUpOnMail()
    const report = await run(['report'])
    assert.match(report, /order mail read through: personal 2026-12-22; home 2026-12-22\nOrder mails that could not be used: 2\nChewy refunds are not read/)
    assert.match(report, /Paper towels \(paper towels\): next about 2027-01-21, every 80 days, \$12\.00 each, about \$9\.13 a month, from 3 purchases since 2026-08-14, last 2026-11-02/)
    assert.match(report, /Dog food \(dog food\): next about 2027-01-01, every 31 days, price not known, from 3 purchases since 2026-10-01/)
    assert.match(report, /Soap \(hand soap, body wash\): purchases on record 1, 3 needed for a date/)
    assert.doesNotMatch(report, /Acme/)
  })
})

test('a mail failure keeps the Wallet read and leaves the unread stretch for the next run', async () => {
  await withPurchases(async ({ environment, run }) => {
    const workingMailCommand = environment.GLISSA_MAIL_SEARCH_COMMAND
    environment.GLISSA_MAIL_SEARCH_COMMAND = '/bin/false'
    assert.match(await run(['sync']), /Read 0 accounts/)
    assert.match(await run(['report']), /Wallet last read 2026-12-22[^]*order mail read through: personal never, last read failed/)
    environment.GLISSA_MAIL_SEARCH_COMMAND = workingMailCommand
    await run(['sync'])
    assert.match(await run(['report']), /order mail read through: personal 2025-11-30/)
  })
})

test('store orders with no charge in Wallet are reported by count and total, without refunded orders, and a card payment is not taken for a charge', async () => {
  await withPurchases(async ({ run, catchUpOnMail }) => {
    await catchUpOnMail()
    const records = [
      ['2026-08-10', 'Groceries', 'Market'], ['2026-08-20', 'Shopping', 'TARGET 0042'], ['2026-11-03', 'Transfer', 'Target card payment'],
      ['2026-09-30', 'Pets', 'Chewy.com'], ['2026-11-03', 'Pets', 'Chewy.com'], ['2026-12-04', 'Pets', 'Chewy.com'],
    ].map(createCharge)
    await run(['sync'], { records })
    const report = await run(['report'])
    assert.match(report, /Target orders with no charge in Wallet within 14 days: 2 since 2026-09-23, worth \$80\.00, not in any spending figure/)
    assert.doesNotMatch(report, /Chewy orders with no charge/)
    assert.match(report, /2026-11: income \$0\.00, spending \$40\.00/)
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
