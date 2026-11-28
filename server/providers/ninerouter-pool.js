const { callNineRouter } = require('./ninerouter');

/**
 * Multi-API Key Pool for 9Router
 * - Holds multiple API keys (NINEROUTER_API_KEY_1, NINEROUTER_API_KEY_2, ...)
 * - Concurrency limit per key (default 2-3 concurrent requests)
 * - Auto-rotate to idle key when current key is rate-limited or errors
 * - Prefer key with lowest active count (idle-first)
 */

class KeyEntry {
  constructor(apiKey, name, concurrencyLimit = 3, cooldownMs = 60000) {
    this.apiKey = apiKey;
    this.name = name || `key-${apiKey.slice(-8)}`;
    this.concurrencyLimit = concurrencyLimit;
    this.activeCount = 0;
    this.totalRequests = 0;
    this.errorCount = 0;
    this.lastErrorAt = 0;
    this.cooldownUntil = 0;
    this.cooldownMs = cooldownMs;
  }

  get isAvailable() {
    return this.activeCount < this.concurrencyLimit && Date.now() >= this.cooldownUntil;
  }

  get idleScore() {
    const agePenalty = Date.now() - this.lastErrorAt;
    const recentErrorPenalty = agePenalty < 60000 ? this.errorCount * 10 : 0;
    return this.activeCount + recentErrorPenalty;
  }

  acquire() {
    if (!this.isAvailable) return false;
    this.activeCount += 1;
    this.totalRequests += 1;
    return true;
  }

  release({ success = true } = {}) {
    if (this.activeCount > 0) this.activeCount -= 1;
    if (!success) {
      this.errorCount += 1;
      this.lastErrorAt = Date.now();
      this.cooldownUntil = Date.now() + this.cooldownMs;
    }
  }
}

class MultiKeyPool {
  constructor(keys = [], concurrencyLimit = 3, cooldownMs = 60000) {
    this.keys = keys.map((key, index) => new KeyEntry(
      key,
      `NINEROUTER_API_KEY_${index + 1}`,
      concurrencyLimit,
      cooldownMs
    ));
    this.waiters = new Set();
  }

  static fromEnv(prefix = 'NINEROUTER_API_KEY', concurrencyLimit = 3, cooldownMs = 60000) {
    const keys = [];
    let index = 1;
    while (process.env[`${prefix}_${index}`]) {
      keys.push(process.env[`${prefix}_${index}`]);
      index += 1;
    }
    if (keys.length === 0 && process.env[prefix]) {
      keys.push(process.env[prefix]);
    }
    return new MultiKeyPool(keys, concurrencyLimit, cooldownMs);
  }

  get size() {
    return this.keys.length;
  }

  pick() {
    const available = this.keys.filter((key) => key.isAvailable);
    if (available.length === 0) return null;

    available.sort((left, right) => left.idleScore - right.idleScore);
    return available[0];
  }

  waitForAvailability(deadline) {
    const now = Date.now();
    const remainingMs = deadline - now;
    if (remainingMs <= 0) {
      const error = new Error('Timed out waiting for an available 9Router API key');
      error.code = 'KEY_WAIT_TIMEOUT';
      error.retryable = true;
      throw error;
    }

    const nextCooldownUntil = this.keys.reduce((earliest, key) => {
      if (key.cooldownUntil <= now) return earliest;
      return earliest === null ? key.cooldownUntil : Math.min(earliest, key.cooldownUntil);
    }, null);
    const delayMs = Math.max(1, Math.min(
      remainingMs,
      nextCooldownUntil ? nextCooldownUntil - now : remainingMs
    ));

    return new Promise((resolve) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          resolve();
        },
        timer: null
      };
      waiter.timer = setTimeout(waiter.resolve, delayMs);
      this.waiters.add(waiter);
    });
  }

  notifyWaiters() {
    for (const waiter of [...this.waiters]) {
      waiter.resolve();
    }
  }

  async acquireKey(waitTimeoutMs = 120000) {
    if (this.size === 0) {
      const error = new Error('No 9Router API keys configured');
      error.code = 'NO_KEY_CONFIGURED';
      error.retryable = false;
      throw error;
    }

    const timeout = Number.isFinite(waitTimeoutMs) && waitTimeoutMs > 0 ? waitTimeoutMs : 120000;
    const deadline = Date.now() + timeout;

    while (true) {
      const key = this.pick();
      if (key?.acquire()) return key;
      await this.waitForAvailability(deadline);
    }
  }

  async withKey(fn, { waitTimeoutMs } = {}) {
    const key = await this.acquireKey(waitTimeoutMs);

    try {
      const result = await fn(key);
      key.release({ success: true });
      this.notifyWaiters();
      return result;
    } catch (error) {
      key.release({ success: false });
      this.notifyWaiters();
      throw error;
    }
  }

  getStats() {
    return this.keys.map((key) => ({
      name: key.name,
      active: key.activeCount,
      limit: key.concurrencyLimit,
      total: key.totalRequests,
      errors: key.errorCount,
      inCooldown: Date.now() < key.cooldownUntil,
      waiting: this.waiters.size
    }));
  }
}

function resolveConcurrency() {
  const parsed = Number.parseInt(process.env.NINEROUTER_KEY_CONCURRENCY || '3', 10);
  if (!Number.isFinite(parsed)) return 3;
  return Math.min(3, Math.max(2, parsed));
}

function resolveCooldownMs() {
  const parsed = Number.parseInt(process.env.NINEROUTER_COOLDOWN_MS || '60000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60000;
}

function resolveWaitTimeoutMs(timeoutMs) {
  const parsed = Number.parseInt(
    timeoutMs || process.env.NINEROUTER_KEY_WAIT_TIMEOUT_MS || process.env.NINEROUTER_TIMEOUT_MS || '120000',
    10
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120000;
}

const pool = MultiKeyPool.fromEnv(
  'NINEROUTER_API_KEY',
  resolveConcurrency(),
  resolveCooldownMs()
);

/**
 * Call 9Router with automatic key selection and rotation.
 * Saturated keys wait for capacity, then retry a different key after retryable failures.
 */
async function callNineRouterMultiKey(options = {}, maxRetries = null) {
  const retries = maxRetries ?? Math.max(pool.size, 1);
  let lastError;

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await pool.withKey(async (key) => {
        return callNineRouter({
          ...options,
          apiKey: key.apiKey
        });
      }, { waitTimeoutMs: resolveWaitTimeoutMs(options.timeoutMs) });
    } catch (error) {
      lastError = error;
      if (error.code === 'NO_KEY_CONFIGURED' || error.code === 'KEY_WAIT_TIMEOUT' || !error.retryable) {
        throw error;
      }
      console.warn(`[NineRouterMultiKey] Attempt ${attempt + 1} failed: ${error.message}`);
    }
  }

  throw lastError || new Error('NineRouter multi-key: all attempts failed');
}

function getPoolStats() {
  return pool.getStats();
}

module.exports = {
  MultiKeyPool,
  KeyEntry,
  callNineRouterMultiKey,
  getPoolStats,
  pool
};
