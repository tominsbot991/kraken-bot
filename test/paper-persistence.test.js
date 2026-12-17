const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PaperTrader } = require('../src/paper-trading/engine');

function temporaryStatePath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'moni-paper-'));
  return { directory, file: path.join(directory, 'paper_trading.json') };
}

test('paper portfolio and trade history survive a restart', t => {
  const { directory, file } = temporaryStatePath();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const first = new PaperTrader({ startingBalanceEUR: 1000, persistencePath: file });
  first.buy('BTC', 250, 50000);
  const expectedCash = first.cashEUR;
  const expectedQuantity = first.positions.BTC;

  const restarted = new PaperTrader({ startingBalanceEUR: 50, persistencePath: file });
  assert.equal(restarted.cashEUR, expectedCash);
  assert.equal(restarted.positions.BTC, expectedQuantity);
  assert.equal(restarted.trades.length, 1);
  assert.equal(restarted.snapshot({ BTC: 60000 }).tradeCount, 1);
});

test('corrupt persisted state fails closed instead of resetting virtual funds', t => {
  const { directory, file } = temporaryStatePath();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, '{not valid json', 'utf8');
  assert.throws(() => new PaperTrader({ persistencePath: file }), /corrupt.*refusing to reset/i);
});

test('invalid persisted balances are rejected', t => {
  const { directory, file } = temporaryStatePath();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({
    version: 1, cashEUR: -10, feeRate: 0.0026, slippageRate: 0.0005,
    positions: {}, trades: []
  }), 'utf8');
  assert.throws(() => new PaperTrader({ persistencePath: file }), /invalid persisted virtual cash balance/i);
});
