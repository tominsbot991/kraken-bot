'use strict';

/**
 * MONI isolated paper execution engine.
 * This module never imports Kraken or any live-order client.
 * All prices passed to this module are EUR market prices.
 */

const DEFAULTS = Object.freeze({
  initialBalanceEur: 50,
  maxPositionEur: 2,
  feeRate: 0.0026,
  slippageRate: 0.0005,
  stopLossPct: 0.15,
  firstTargetPct: 0.30,
  firstTargetSellFraction: 0.50,
});

function positiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(name + ' must be a positive number');
  return n;
}

class PaperEngine {
  constructor(options = {}) {
    this.config = { ...DEFAULTS, ...options };
    for (const key of ['initialBalanceEur', 'maxPositionEur']) {
      positiveNumber(this.config[key], key);
    }
    for (const key of ['feeRate', 'slippageRate', 'stopLossPct', 'firstTargetPct']) {
      const n = Number(this.config[key]);
      if (!Number.isFinite(n) || n < 0 || n >= 1) throw new Error(key + ' must be between 0 and 1');
    }
    this.cashEur = this.config.initialBalanceEur;
    this.positions = {};
    this.trades = [];
    this.realizedPnlEur = 0;
    this.createdAt = Date.now();
  }

  openPosition(asset, marketPriceEur, stakeEur) {
    const symbol = String(asset || '').trim().toUpperCase();
    if (!/^[A-Z0-9._-]{1,20}$/.test(symbol) || symbol === 'EUR') {
      throw new Error('Invalid asset symbol');
    }
    const market = positiveNumber(marketPriceEur, 'marketPriceEur');
    const stake = positiveNumber(stakeEur, 'stakeEur');
    if (this.positions[symbol]) throw new Error('Position already exists for ' + symbol);
    if (stake > this.config.maxPositionEur + 1e-9) throw new Error('Position exceeds maxPositionEur');
    if (stake > this.cashEur + 1e-9) throw new Error('Insufficient paper cash');

    const fillPrice = market * (1 + this.config.slippageRate);
    const quantity = stake / (fillPrice * (1 + this.config.feeRate));
    const fee = stake - quantity * fillPrice;
    this.cashEur -= stake;
    this.positions[symbol] = {
      asset: symbol,
      entryMarketPriceEur: market,
      entryFillPriceEur: fillPrice,
      quantity,
      remainingCostEur: stake,
      originalCostEur: stake,
      entryFeeEur: fee,
      openedAt: Date.now(),
      firstTargetTaken: false,
      highestMarketPriceEur: market,
    };
    const trade = this._record('BUY', symbol, market, fillPrice, quantity, fee, -stake, 'paper_entry');
    return { position: { ...this.positions[symbol] }, trade, cashEur: this.cashEur };
  }

  processPrice(asset, marketPriceEur) {
    const symbol = String(asset || '').trim().toUpperCase();
    const market = positiveNumber(marketPriceEur, 'marketPriceEur');
    const p = this.positions[symbol];
    if (!p) return { action: 'HOLD', reason: 'no_open_position' };

    p.highestMarketPriceEur = Math.max(p.highestMarketPriceEur, market);
    const returnPct = market / p.entryFillPriceEur - 1;

    if (returnPct <= -this.config.stopLossPct) {
      const closed = this.closePosition(symbol, market, 'stop_loss');
      return { action: 'STOP_LOSS', returnPct, ...closed };
    }

    if (!p.firstTargetTaken && returnPct >= this.config.firstTargetPct) {
      const fraction = this.config.firstTargetSellFraction;
      if (!(fraction > 0 && fraction < 1)) throw new Error('firstTargetSellFraction must be between 0 and 1');
      const sold = this._sellFraction(symbol, market, fraction, 'first_profit_target');
      p.firstTargetTaken = true;
      return { action: 'PARTIAL_TAKE_PROFIT', returnPct, ...sold };
    }

    return {
      action: 'HOLD',
      returnPct,
      unrealizedPnlEur: this._unrealizedPnl(p, market),
      position: { ...p },
    };
  }

  closePosition(asset, marketPriceEur, reason = 'manual_exit') {
    const symbol = String(asset || '').trim().toUpperCase();
    if (!this.positions[symbol]) throw new Error('No open position for ' + symbol);
    const result = this._sellFraction(symbol, marketPriceEur, 1, reason);
    return { ...result, closed: true };
  }

  _sellFraction(symbol, marketPriceEur, fraction, reason) {
    const p = this.positions[symbol];
    const market = positiveNumber(marketPriceEur, 'marketPriceEur');
    if (!(fraction > 0 && fraction <= 1)) throw new Error('fraction must be in (0, 1]');
    const quantity = p.quantity * fraction;
    const allocatedCost = p.remainingCostEur * fraction;
    const fillPrice = market * (1 - this.config.slippageRate);
    const gross = quantity * fillPrice;
    const fee = gross * this.config.feeRate;
    const proceeds = gross - fee;
    const pnl = proceeds - allocatedCost;

    this.cashEur += proceeds;
    this.realizedPnlEur += pnl;
    p.quantity -= quantity;
    p.remainingCostEur -= allocatedCost;
    const trade = this._record('SELL', symbol, market, fillPrice, quantity, fee, pnl, reason, proceeds);

    const closed = p.quantity <= 1e-12;
    if (closed) delete this.positions[symbol];
    return { trade, realizedPnlEur: pnl, cashEur: this.cashEur, closed };
  }

  _unrealizedPnl(position, marketPriceEur) {
    const exitFill = marketPriceEur * (1 - this.config.slippageRate);
    const estimatedProceeds = position.quantity * exitFill * (1 - this.config.feeRate);
    return estimatedProceeds - position.remainingCostEur;
  }

  _record(side, asset, marketPriceEur, fillPriceEur, quantity, feeEur, pnlEur, reason, proceedsEur = null) {
    const trade = {
      id: this.trades.length + 1,
      timestamp: Date.now(),
      side,
      asset,
      marketPriceEur,
      fillPriceEur,
      quantity,
      feeEur,
      pnlEur,
      proceedsEur,
      reason,
    };
    this.trades.push(trade);
    return trade;
  }

  getSnapshot(prices = {}) {
    const openPositions = Object.values(this.positions).map(p => {
      const market = Number(prices[p.asset]);
      const mark = Number.isFinite(market) && market > 0 ? market : p.entryMarketPriceEur;
      return {
        ...p,
        marketPriceEur: mark,
        unrealizedPnlEur: this._unrealizedPnl(p, mark),
      };
    });
    const unrealizedPnlEur = openPositions.reduce((sum, p) => sum + p.unrealizedPnlEur, 0);
    return {
      mode: 'PAPER_ONLY',
      realTradingEnabled: false,
      initialBalanceEur: this.config.initialBalanceEur,
      cashEur: this.cashEur,
      realizedPnlEur: this.realizedPnlEur,
      unrealizedPnlEur,
      equityEur: this.cashEur + openPositions.reduce((sum, p) => sum + p.remainingCostEur + p.unrealizedPnlEur, 0),
      openPositions,
      trades: this.trades.slice(),
    };
  }
}

module.exports = { PaperEngine, DEFAULTS };
