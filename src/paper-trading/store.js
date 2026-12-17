const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;

function validateState(state) {
  if (!state || state.version !== SCHEMA_VERSION) throw new Error('Unsupported or invalid paper-trading state version');
  if (!Number.isFinite(state.cashEUR) || state.cashEUR < 0) throw new Error('Invalid persisted virtual cash balance');
  if (!state.positions || typeof state.positions !== 'object' || Array.isArray(state.positions)) throw new Error('Invalid persisted positions');
  for (const [asset, quantity] of Object.entries(state.positions)) {
    if (!/^[A-Z0-9]{2,12}$/.test(asset) || !Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Invalid persisted position');
    }
  }
  if (!Array.isArray(state.trades)) throw new Error('Invalid persisted trade history');
  if (!Number.isFinite(state.feeRate) || state.feeRate < 0) throw new Error('Invalid persisted fee rate');
  if (!Number.isFinite(state.slippageRate) || state.slippageRate < 0 || state.slippageRate >= 1) {
    throw new Error('Invalid persisted slippage rate');
  }
  return state;
}

function loadState(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let state;
    try {
      state = JSON.parse(raw);
    } catch {
      throw new Error('Paper-trading state file is corrupt; refusing to reset virtual funds');
    }
    return validateState(state);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function saveState(filePath, state) {
  validateState(state);
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

module.exports = { SCHEMA_VERSION, loadState, saveState, validateState };
