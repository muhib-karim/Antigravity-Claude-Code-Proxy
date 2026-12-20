/**
 * Unit tests for per-account cooldown and rotation in AccountManager:
 * sticky selection (prompt-cache continuity), short waits vs. switching,
 * skipping rate-limited/invalid accounts, cooldown expiry and minimum wait.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../../src/account-manager.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const LONG = 10 * 60 * 1000; // longer than MAX_WAIT_BEFORE_ERROR (2 min): forces a switch
const SHORT = 30 * 1000; // within MAX_WAIT_BEFORE_ERROR: wait for the sticky account

let dir;

/**
 * @param {object} [settings]
 * @returns {Promise<AccountManager>}
 */
async function managerWith(settings = {}) {
    const path = join(dir, 'accounts.json');
    const accounts = ['a', 'b', 'c'].map(n => ({
        email: `${n}@example.test`,
        source: 'manual',
        apiKey: `k-${n}`,
        projectId: 'p'
    }));
    writeFileSync(path, JSON.stringify({ accounts, settings, activeIndex: 0 }));
    const manager = new AccountManager(path);
    await manager.initialize();
    return manager;
}

const email = account => account?.email ?? null;

describe('AccountManager cooldown and rotation', () => {
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'acm-rotation-'));
    });
    afterEach(async () => {
        await sleep(20); // let background saveToDisk() calls settle
        rmSync(dir, { recursive: true, force: true });
    });

    it('sticks to the current account across requests', async () => {
        const m = await managerWith();
        assert.equal(email(m.pickStickyAccount().account), 'a@example.test');
        assert.equal(email(m.pickStickyAccount().account), 'a@example.test');
    });

    it('waits for the sticky account when its cooldown is short', async () => {
        const m = await managerWith();
        m.markRateLimited('a@example.test', SHORT);
        const { account, waitMs } = m.pickStickyAccount();
        assert.equal(account, null);
        assert.ok(waitMs > SHORT - 1000 && waitMs <= SHORT, `waitMs ${waitMs}`);
    });

    it('switches to the next account when the cooldown is long, then sticks to it', async () => {
        const m = await managerWith();
        m.markRateLimited('a@example.test', LONG);
        assert.equal(email(m.pickStickyAccount().account), 'b@example.test');
        assert.equal(email(m.pickStickyAccount().account), 'b@example.test');
    });

    it('rotation skips rate-limited and invalid accounts and wraps around', async () => {
        const m = await managerWith();
        m.markRateLimited('b@example.test', LONG);
        m.markInvalid('c@example.test', 'revoked');
        assert.equal(email(m.pickNext()), 'a@example.test', 'from a, b and c are skipped and it wraps to a');
        m.markRateLimited('a@example.test', LONG);
        assert.equal(m.pickNext(), null);
    });

    it('reports all-rate-limited with the shortest remaining wait', async () => {
        const m = await managerWith();
        assert.equal(m.getMinWaitTimeMs(), 0, 'no wait while an account is available');
        m.markRateLimited('a@example.test', LONG);
        m.markRateLimited('b@example.test', 5 * 60 * 1000);
        m.markRateLimited('c@example.test', LONG);
        assert.equal(m.isAllRateLimited(), true);
        const wait = m.getMinWaitTimeMs();
        assert.ok(wait > 4 * 60 * 1000 && wait <= 5 * 60 * 1000, `wait ${wait}`);
    });

    it('counts a pool of invalid and rate-limited accounts as all rate-limited', async () => {
        const m = await managerWith();
        m.markInvalid('a@example.test', 'revoked');
        m.markRateLimited('b@example.test', LONG);
        m.markRateLimited('c@example.test', 5 * 60 * 1000);
        assert.equal(m.getAvailableAccounts().length, 0);
        assert.equal(
            m.isAllRateLimited(),
            true,
            'an invalid account must not hide that every usable one is cooling down'
        );
        const wait = m.getMinWaitTimeMs();
        assert.ok(wait > 4 * 60 * 1000 && wait <= 5 * 60 * 1000, `wait ${wait}`);
    });

    it('ignores the cooldown of an invalid account when computing the wait', async () => {
        const m = await managerWith();
        m.markRateLimited('a@example.test', SHORT); // the shortest cooldown, on an account that then turns invalid
        m.markInvalid('a@example.test', 'revoked');
        m.markRateLimited('b@example.test', LONG);
        m.markRateLimited('c@example.test', 5 * 60 * 1000);
        const wait = m.getMinWaitTimeMs();
        assert.ok(wait > 4 * 60 * 1000 && wait <= 5 * 60 * 1000, `wait ${wait}`);
    });

    it('a pool with only invalid accounts is not rate-limited: there is nothing to wait for', async () => {
        const m = await managerWith();
        for (const n of ['a', 'b', 'c']) m.markInvalid(`${n}@example.test`, 'revoked');
        assert.equal(m.isAllRateLimited(), false);
        assert.equal(m.getMinWaitTimeMs(), 0);
    });

    it('cooldowns expire and the account becomes available again', async () => {
        const m = await managerWith();
        m.markRateLimited('a@example.test', 30);
        assert.equal(m.getAvailableAccounts().length, 2);
        await sleep(60);
        assert.equal(m.clearExpiredLimits(), 1);
        assert.equal(m.getAvailableAccounts().length, 3);
        assert.equal(email(m.pickStickyAccount().account), 'a@example.test');
    });

    it('uses the configured cooldown when the upstream gives no reset time', async () => {
        const m = await managerWith({ cooldownDurationMs: 5000 });
        const before = Date.now();
        m.markRateLimited('a@example.test');
        const reset = m.getStatus().accounts.find(a => a.email === 'a@example.test').rateLimitResetTime;
        assert.ok(reset >= before + 5000 && reset <= Date.now() + 5000, `reset ${reset - before}ms`);
    });

    it('resetAllRateLimits clears every cooldown (optimistic retry)', async () => {
        const m = await managerWith();
        for (const n of ['a', 'b', 'c']) m.markRateLimited(`${n}@example.test`, LONG);
        m.resetAllRateLimits();
        assert.equal(m.isAllRateLimited(), false);
        assert.equal(m.getStatus().rateLimited, 0);
    });

    it('resetAllRateLimits keeps a token-refresh cooldown until it runs out', async () => {
        const m = await managerWith();
        m.markRateLimited('a@example.test', LONG, { tokenRefresh: true });
        m.markRateLimited('b@example.test', 30, { tokenRefresh: true });
        m.markRateLimited('c@example.test', LONG);
        m.resetAllRateLimits();
        assert.deepEqual(m.getAvailableAccounts().map(email), ['c@example.test'], 'only the quota cooldown is reset');

        await sleep(60); // b's short cooldown has run out; a's has not
        m.markRateLimited('c@example.test', LONG);
        m.resetAllRateLimits();
        assert.deepEqual(m.getAvailableAccounts().map(email), ['b@example.test', 'c@example.test']);

        // A later quota cooldown on the same account is an ordinary one again
        m.markRateLimited('b@example.test', LONG);
        m.resetAllRateLimits();
        assert.equal(
            m.getAvailableAccounts().some(a => a.email === 'b@example.test'),
            true
        );
    });

    it('ignores unknown accounts', async () => {
        const m = await managerWith();
        m.markRateLimited('nobody@example.test', LONG);
        m.markInvalid('nobody@example.test');
        assert.equal(m.getStatus().available, 3);
    });

    it('caches quotas per account and exposes them for the metrics gauge', async () => {
        const m = await managerWith();
        const before = m.getQuotaSamples();
        assert.equal(before.length, 3, 'one sample per account before any quota is known');
        assert.ok(before.every(s => s.value === 1 && s.labels.model === '*'));
        assert.ok(
            before.every(s => !s.labels.account.includes('@')),
            'labels are sanitized'
        );

        m.setQuotas('a@example.test', { 'gemini-3-flash': { remainingFraction: 0.25, resetTime: null } });
        assert.deepEqual(m.getQuotas('a@example.test'), {
            'gemini-3-flash': { remainingFraction: 0.25, resetTime: null }
        });
        const samples = m.getQuotaSamples();
        assert.ok(
            samples.some(
                s => /^[0-9a-f]{8}$/.test(s.labels.account) && s.labels.model === 'gemini-3-flash' && s.value === 0.25
            )
        );
        assert.ok(!samples.some(s => s.labels.account.includes('a@example.test')));
    });

    it('summarises each account for /health without credentials', async () => {
        const m = await managerWith();
        m.markInvalid('c@example.test', 'revoked');
        const details = m.getAccountDetails();
        assert.equal(details.length, 3);
        assert.deepEqual(
            details.map(d => [d.email, d.state]),
            [
                ['a@example.test', 'available'],
                ['b@example.test', 'available'],
                ['c@example.test', 'invalid']
            ]
        );
        assert.ok(details.every(d => 'rateLimitResetTime' in d && 'quota' in d));
        assert.ok(!JSON.stringify(details).includes('k-a'), 'no API keys in /health details');
    });
});

describe('AccountManager rotation strategies', () => {
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'acm-strategy-'));
    });
    afterEach(async () => {
        await sleep(20);
        rmSync(dir, { recursive: true, force: true });
    });

    const withStrategy = async strategy => {
        process.env.ROTATION_STRATEGY = strategy;
        try {
            return await managerWith();
        } finally {
            delete process.env.ROTATION_STRATEGY;
        }
    };

    it('defaults to sticky and rejects an unknown strategy', async () => {
        const m = await managerWith();
        assert.equal(m.rotationStrategy, 'sticky');
        process.env.ROTATION_STRATEGY = 'random-ish';
        try {
            assert.throws(() => new AccountManager(join(dir, 'accounts.json')), /ROTATION_STRATEGY.*random-ish/);
            assert.throws(() => new AccountManager(join(dir, 'accounts.json')), /round-robin.*least-used.*quota-aware/);
        } finally {
            delete process.env.ROTATION_STRATEGY;
        }
    });

    it('round-robin spreads consecutive requests and skips unavailable accounts', async () => {
        const m = await withStrategy('round-robin');
        const picked = [1, 2, 3, 4].map(() => email(m.pickStickyAccount().account));
        assert.deepEqual(picked, ['a@example.test', 'b@example.test', 'c@example.test', 'a@example.test']);
        m.markRateLimited('b@example.test', LONG);
        assert.deepEqual(
            [1, 2, 3].map(() => email(m.pickStickyAccount().account)),
            ['c@example.test', 'a@example.test', 'c@example.test']
        );
    });

    it('least-used balances requests across the pool', async () => {
        const m = await withStrategy('least-used');
        const picked = [1, 2, 3, 4, 5, 6].map(() => email(m.pickStickyAccount().account));
        assert.equal(picked.filter(e => e === 'a@example.test').length, 2);
        assert.equal(picked.filter(e => e === 'b@example.test').length, 2);
        assert.equal(picked.filter(e => e === 'c@example.test').length, 2);
        m.markRateLimited('a@example.test', LONG);
        const after = [1, 2, 3, 4].map(() => email(m.pickStickyAccount().account));
        assert.ok(!after.includes('a@example.test'));
        assert.equal(after.filter(e => e === 'b@example.test').length, 2);
    });

    it('quota-aware picks the account with the most remaining quota for the model', async () => {
        const m = await withStrategy('quota-aware');
        m.setQuotas('a@example.test', { 'gemini-3-flash': { remainingFraction: 0.1, resetTime: null } });
        m.setQuotas('b@example.test', { 'gemini-3-flash': { remainingFraction: 0.9, resetTime: null } });
        m.setQuotas('c@example.test', { 'gemini-3-flash': { remainingFraction: 0.4, resetTime: null } });
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('offline');
        };
        try {
            // Quota refresh fails offline; the cached quotas still decide the selection
            assert.equal(email((await m.pickAccount('gemini-3-flash')).account), 'b@example.test');
            assert.equal(email((await m.pickAccount('gemini-3-flash')).account), 'b@example.test');
            // An unknown model counts as full quota for every account (ties go to fewer uses)
            assert.ok(email((await m.pickAccount('unknown-model')).account));
            m.markRateLimited('b@example.test', LONG);
            assert.equal(email((await m.pickAccount('gemini-3-flash')).account), 'c@example.test');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
