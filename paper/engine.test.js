'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PaperEngine } = require('./engine');

test('starts with €50 paper cash and no live-trading capability', () => {
  const engine = new PaperEngine();
  const snapshot = engine.getSnapshot();
  assert.equal(snapshot.cashEur, 50);
  assert.equal(snapshot.mode, 'PAPER_ONLY');
  assert.equal(snapshot.realTradingEnabled, false);
});

test('enforces €2 maximum initial position and available cash', () => {
  const engine = new PaperEngine();
  assert.throws(() => engine.openPosition('BTC', 50000, 2.01), /exceeds maxPositionEur/);
  assert.throws(() => engine.openPosition('BTC', 50000, 51), /exceeds maxPositionEur/);
  assert.equal(engine.cashEur, 50);
});

test('charges entry and exit fees and adverse slippage', () => {
  const engine = new PaperEngine();
  const opened = engine.openPosition('BTC', 50000, 2);
  assert.ok(opened.position.entryFillPriceEur > 50000);
  const closed = engine.closePosition('BTC', 50000);
  assert.ok(closed.trade.fillPriceEur < 50000);
  assert.ok(engine.cashEur < 50);
  assert.ok(engine.realizedPnlEur < 0);
});

test('takes one partial profit at +30%', () => {
  const engine = new PaperEngine();
  engine.openPosition('SOL', 100, 2);
  const result = engine.processPrice('SOL', 131);
  assert.equal(result.action, 'PARTIAL_TAKE_PROFIT');
  assert.equal(result.closed, false);
  assert.ok(engine.positions.SOL.quantity > 0);
  assert.equal(engine.positions.SOL.firstTargetTaken, true);
  assert.equal(engine.processPrice('SOL', 132).action, 'HOLD');
});

test('closes remaining position at -15% stop-loss', () => {
  const engine = new PaperEngine();
  engine.openPosition('ETH', 100, 2);
  const result = engine.processPrice('ETH', 84);
  assert.equal(result.action, 'STOP_LOSS');
  assert.equal(result.closed, true);
  assert.equal(engine.positions.ETH, undefined);
});

test('rejects invalid prices and duplicate positions', () => {
  const engine = new PaperEngine();
  assert.throws(() => engine.openPosition('BTC', 0, 2), /positive number/);
  engine.openPosition('BTC', 50000, 2);
  assert.throws(() => engine.openPosition('BTC', 51000, 1), /already exists/);
});

test('trade ledger records fees, fills, and reasons', () => {
  const engine = new PaperEngine();
  engine.openPosition('ADA', 0.5, 2);
  engine.closePosition('ADA', 0.55, 'manual_exit');
  assert.equal(engine.trades.length, 2);
  assert.equal(engine.trades[1].reason, 'manual_exit');
  assert.ok(engine.trades.every(t => t.feeEur >= 0));
});
