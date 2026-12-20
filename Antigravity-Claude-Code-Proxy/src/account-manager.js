/**
 * Account Manager
 * Manages multiple Antigravity accounts with sticky selection,
 * automatic failover, and smart cooldown for rate-limited accounts.
 */

import crypto from 'crypto';
import { readFile, writeFile, mkdir, access } from 'fs/promises';
import { constants as fsConstants } from 'fs';
import { dirname } from 'path';
import {
    ACCOUNT_CONFIG_PATH,
    ANTIGRAVITY_DB_PATH,
    DEFAULT_COOLDOWN_MS,
    TOKEN_REFRESH_INTERVAL_MS,
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    ANTIGRAVITY_HEADERS,
    DEFAULT_PROJECT_ID,
    MAX_WAIT_BEFORE_ERROR_MS,
    ROTATION_STRATEGIES,
    DEFAULT_ROTATION_STRATEGY,
    QUOTA_CACHE_TTL_MS
} from './constants.js';
import { getModelQuotas } from './cloudcode-client.js';
import { refreshAccessToken } from './oauth.js';
import { formatDuration } from './utils/helpers.js';
import { RateLimitError } from './errors.js';
import tokenExtractor from './token-extractor.js';

// How long to skip an OAuth account whose token refresh could not reach Google.
// Longer than the sticky-account wait, so requests move on instead of waiting for it.
const TRANSIENT_REFRESH_COOLDOWN_MS = MAX_WAIT_BEFORE_ERROR_MS + 60 * 1000;

export class AccountManager {
    #accounts = [];
    #currentIndex = 0;
    #configPath;
    #settings = {};
    #initialized = false;
    #configUnreadable = false; // config exists but could not be parsed; never overwrite it
    #strategy = DEFAULT_ROTATION_STRATEGY;

    // Per-account caches
    #tokenCache = new Map(); // email -> { token, extractedAt }
    #projectCache = new Map(); // email -> projectId
    #quotaCache = new Map(); // email -> { modelId -> { remainingFraction, resetTime } }
    #quotaFetchedAt = new Map(); // email -> timestamp of the last quota fetch
    #usageCounts = new Map(); // email -> requests served (least-used strategy)

    /**
     * @param {string} [configPath] - Path to the account store
     * @throws {Error} When ROTATION_STRATEGY names an unknown strategy
     */
    constructor(configPath = ACCOUNT_CONFIG_PATH) {
        this.#configPath = configPath;
        const requested = (process.env.ROTATION_STRATEGY ?? '').trim();
        if (requested !== '' && !ROTATION_STRATEGIES.includes(requested)) {
            throw new Error(
                `Invalid ROTATION_STRATEGY "${requested}": expected one of ${ROTATION_STRATEGIES.join(', ')}`
            );
        }
        this.#strategy = requested || DEFAULT_ROTATION_STRATEGY;
    }

    /** @returns {string} The configured rotation strategy */
    get rotationStrategy() {
        return this.#strategy;
    }

    /**
     * Initialize the account manager by loading config
     */
    async initialize() {
        if (this.#initialized) return;

        try {
            // Check if config file exists using async access
            await access(this.#configPath, fsConstants.F_OK);
            const configData = await readFile(this.#configPath, 'utf-8');
            const config = JSON.parse(configData);

            this.#accounts = (config.accounts || []).map(acc => ({
                ...acc,
                isRateLimited: acc.isRateLimited || false,
                rateLimitResetTime: acc.rateLimitResetTime || null,
                lastUsed: acc.lastUsed || null
            }));

            this.#settings = config.settings || {};
            this.#currentIndex = config.activeIndex || 0;

            // Clamp currentIndex to valid range
            if (this.#currentIndex >= this.#accounts.length) {
                this.#currentIndex = 0;
            }

            console.log(`[AccountManager] Loaded ${this.#accounts.length} account(s) from config`);

            // If config exists but has no accounts, fall back to Antigravity database
            if (this.#accounts.length === 0) {
                console.log('[AccountManager] No accounts in config. Falling back to Antigravity database');
                await this.#loadDefaultAccount();
            }
        } catch (error) {
            if (error.code === 'ENOENT') {
                // No config file - use single account from Antigravity database
                console.log('[AccountManager] No config file found. Using Antigravity database (single account mode)');
            } else {
                this.#configUnreadable = true;
                console.error('[AccountManager] Failed to load config:', error.message);
                console.error(`[AccountManager] Leaving ${this.#configPath} untouched until it is fixed`);
            }
            // Fall back to default account
            await this.#loadDefaultAccount();
        }

        // Clear any expired rate limits
        this.clearExpiredLimits();

        this.#initialized = true;
    }

    /**
     * Load the default account from Antigravity's database
     */
    async #loadDefaultAccount() {
        try {
            const authData = this.#extractTokenFromDB();
            if (authData?.apiKey) {
                this.#accounts = [{
                    email: authData.email || 'default@antigravity',
                    source: 'database',
                    isRateLimited: false,
                    rateLimitResetTime: null,
                    lastUsed: null
                }];
                // Pre-cache the token
                this.#tokenCache.set(this.#accounts[0].email, {
                    token: authData.apiKey,
                    extractedAt: Date.now()
                });
                console.log(`[AccountManager] Loaded default account: ${this.#accounts[0].email}`);
            }
        } catch (error) {
            console.error('[AccountManager] Failed to load default account:', error.message);
            // Create empty account list - will fail on first request
            this.#accounts = [];
        }
    }

    /**
     * Extract token from Antigravity's SQLite database
     * Uses the shared token extractor module for safe database access
     * @param {string} dbPath - Path to the SQLite database
     * @returns {Object} Auth data containing apiKey, name, email, etc.
     */
    #extractTokenFromDB(dbPath = ANTIGRAVITY_DB_PATH) {
        return tokenExtractor.extractTokenFromDB(dbPath);
    }

    /**
     * Get the number of accounts
     * @returns {number} Number of configured accounts
     */
    getAccountCount() {
        return this.#accounts.length;
    }

    /**
     * Check if every usable account is rate-limited. Invalid accounts cannot serve requests
     * either way, so they are left out; a pool with only invalid accounts is not rate-limited
     * (there is no cooldown to wait for).
     * @returns {boolean} True if all usable accounts are rate-limited (or the pool is empty)
     */
    isAllRateLimited() {
        if (this.#accounts.length === 0) return true;
        const usable = this.#accounts.filter(acc => !acc.isInvalid);
        return usable.length > 0 && usable.every(acc => acc.isRateLimited);
    }

    /**
     * Get list of available (non-rate-limited, non-invalid) accounts
     * @returns {Array<Object>} Array of available account objects
     */
    getAvailableAccounts() {
        return this.#accounts.filter(acc => !acc.isRateLimited && !acc.isInvalid);
    }

    /**
     * Get list of invalid accounts
     * @returns {Array<Object>} Array of invalid account objects
     */
    getInvalidAccounts() {
        return this.#accounts.filter(acc => acc.isInvalid);
    }

    /**
     * Clear expired rate limits
     * @returns {number} Number of rate limits cleared
     */
    clearExpiredLimits() {
        const now = Date.now();
        let cleared = 0;

        for (const account of this.#accounts) {
            if (account.isRateLimited && account.rateLimitResetTime && account.rateLimitResetTime <= now) {
                account.isRateLimited = false;
                account.rateLimitResetTime = null;
                cleared++;
                console.log(`[AccountManager] Rate limit expired for: ${account.email}`);
            }
        }

        if (cleared > 0) {
            this.saveToDisk().catch(err =>
                console.error('[AccountManager] Background save failed:', err.message)
            );
        }

        return cleared;
    }

    /**
     * Clear all rate limits to force a fresh check
     * (Optimistic retry strategy)
     * @returns {void}
     */
    resetAllRateLimits() {
        const now = Date.now();
        for (const account of this.#accounts) {
            // A cooldown that follows a failed token refresh is kept until it runs out: an
            // optimistic retry on every request would hammer Google's token endpoint
            if (account.tokenRefreshCooldown && account.rateLimitResetTime > now) continue;
            account.tokenRefreshCooldown = false;
            account.isRateLimited = false;
            // distinct from "clearing" expired limits, we blindly reset here
            // we keep the time? User said "clear isRateLimited value, and rateLimitResetTime"
            // So we clear both.
            account.rateLimitResetTime = null;
        }
        console.log('[AccountManager] Reset all rate limits for optimistic retry');
    }

    /**
     * Pick the next available account (fallback when current is unavailable).
     * Sets activeIndex to the selected account's index.
     * @returns {Object|null} The next available account or null if none available
     */
    pickNext() {
        this.clearExpiredLimits();

        const available = this.getAvailableAccounts();
        if (available.length === 0) {
            return null;
        }

        // Clamp index to valid range
        if (this.#currentIndex >= this.#accounts.length) {
            this.#currentIndex = 0;
        }

        // Find next available account starting from index AFTER current
        for (let i = 1; i <= this.#accounts.length; i++) {
            const idx = (this.#currentIndex + i) % this.#accounts.length;
            const account = this.#accounts[idx];

            if (!account.isRateLimited && !account.isInvalid) {
                // Set activeIndex to this account (not +1)
                this.#currentIndex = idx;
                account.lastUsed = Date.now();

                const position = idx + 1;
                const total = this.#accounts.length;
                console.log(`[AccountManager] Using account: ${account.email} (${position}/${total})`);

                // Persist the change (don't await to avoid blocking)
                this.saveToDisk().catch(err =>
                    console.error('[AccountManager] Background save failed:', err.message)
                );

                return account;
            }
        }

        return null;
    }

    /**
     * Get the current account without advancing the index (sticky selection).
     * Used for cache continuity - sticks to the same account until rate-limited.
     * @returns {Object|null} The current account or null if unavailable/rate-limited
     */
    getCurrentStickyAccount() {
        this.clearExpiredLimits();

        if (this.#accounts.length === 0) {
            return null;
        }

        // Clamp index to valid range
        if (this.#currentIndex >= this.#accounts.length) {
            this.#currentIndex = 0;
        }

        // Get current account directly (activeIndex = current account)
        const account = this.#accounts[this.#currentIndex];

        // Return if available
        if (account && !account.isRateLimited && !account.isInvalid) {
            account.lastUsed = Date.now();
            // Persist the change (don't await to avoid blocking)
            this.saveToDisk().catch(err =>
                console.error('[AccountManager] Background save failed:', err.message)
            );
            return account;
        }

        return null;
    }

    /**
     * Check if we should wait for the current account's rate limit to reset.
     * Used for sticky account selection - wait if rate limit is short (≤ threshold).
     * @returns {{shouldWait: boolean, waitMs: number, account: Object|null}}
     */
    shouldWaitForCurrentAccount() {
        if (this.#accounts.length === 0) {
            return { shouldWait: false, waitMs: 0, account: null };
        }

        // Clamp index to valid range
        if (this.#currentIndex >= this.#accounts.length) {
            this.#currentIndex = 0;
        }

        // Get current account directly (activeIndex = current account)
        const account = this.#accounts[this.#currentIndex];

        if (!account || account.isInvalid) {
            return { shouldWait: false, waitMs: 0, account: null };
        }

        if (account.isRateLimited && account.rateLimitResetTime) {
            const waitMs = account.rateLimitResetTime - Date.now();

            // If wait time is within threshold, recommend waiting
            if (waitMs > 0 && waitMs <= MAX_WAIT_BEFORE_ERROR_MS) {
                return { shouldWait: true, waitMs, account };
            }
        }

        return { shouldWait: false, waitMs: 0, account };
    }

    /**
     * Record that a request is being served by an account.
     * @param {Object} account
     */
    #recordSelection(account) {
        this.#usageCounts.set(account.email, (this.#usageCounts.get(account.email) || 0) + 1);
        account.lastUsed = Date.now();
        this.saveToDisk().catch(err => console.error('[AccountManager] Background save failed:', err.message));
    }

    /**
     * Round-robin: the first available account at or after the current pointer, then advance it.
     * @returns {Object|null}
     */
    #pickRoundRobin() {
        this.clearExpiredLimits();
        const total = this.#accounts.length;
        for (let i = 0; i < total; i++) {
            const idx = (this.#currentIndex + i) % total;
            const account = this.#accounts[idx];
            if (!account.isRateLimited && !account.isInvalid) {
                this.#currentIndex = (idx + 1) % total;
                this.#recordSelection(account);
                console.log(`[AccountManager] Round-robin selected: ${account.email}`);
                return account;
            }
        }
        return null;
    }

    /**
     * Least-used: the available account with the fewest selections so far (ties keep pool order).
     * @returns {Object|null}
     */
    #pickLeastUsed() {
        this.clearExpiredLimits();
        let best = null;
        let bestCount = Infinity;
        for (const account of this.getAvailableAccounts()) {
            const count = this.#usageCounts.get(account.email) || 0;
            if (count < bestCount) {
                best = account;
                bestCount = count;
            }
        }
        if (!best) return null;
        this.#currentIndex = this.#accounts.indexOf(best);
        this.#recordSelection(best);
        console.log(`[AccountManager] Least-used selected: ${best.email} (${bestCount} previous requests)`);
        return best;
    }

    /**
     * Refresh cached quotas for available accounts (at most once per QUOTA_CACHE_TTL_MS).
     * @returns {Promise<void>}
     */
    async #refreshQuotas() {
        const now = Date.now();
        await Promise.all(
            this.getAvailableAccounts().map(async account => {
                if (now - (this.#quotaFetchedAt.get(account.email) || 0) < QUOTA_CACHE_TTL_MS) return;
                try {
                    const token = await this.getTokenForAccount(account);
                    const quotas = await getModelQuotas(token);
                    this.setQuotas(account.email, quotas);
                    this.#quotaFetchedAt.set(account.email, Date.now());
                } catch (error) {
                    console.log(`[AccountManager] Could not refresh quotas for ${account.email}: ${error.message}`);
                }
            })
        );
    }

    /**
     * Quota-aware: the available account with the most remaining quota for the requested model.
     * Unknown quota counts as 1 (full); ties prefer the account used fewer times.
     * @param {string} model - Requested model id
     * @returns {Object|null}
     */
    #pickByQuota(model) {
        this.clearExpiredLimits();
        let best = null;
        let bestScore = -Infinity;
        let bestCount = Infinity;
        for (const account of this.getAvailableAccounts()) {
            const info = this.#quotaCache.get(account.email)?.[model];
            const score = typeof info?.remainingFraction === 'number' ? info.remainingFraction : 1;
            const count = this.#usageCounts.get(account.email) || 0;
            if (score > bestScore || (score === bestScore && count < bestCount)) {
                best = account;
                bestScore = score;
                bestCount = count;
            }
        }
        if (!best) return null;
        this.#currentIndex = this.#accounts.indexOf(best);
        this.#recordSelection(best);
        console.log(`[AccountManager] Quota-aware selected: ${best.email} (remaining ratio ${bestScore})`);
        return best;
    }

    /**
     * Pick an account for a request according to ROTATION_STRATEGY.
     * For quota-aware this refreshes the cached quotas first.
     * @param {string} [model] - Requested model id (used by quota-aware)
     * @returns {Promise<{account: Object|null, waitMs: number}>}
     */
    async pickAccount(model = '') {
        this.clearExpiredLimits();
        if (this.#strategy === 'quota-aware') {
            await this.#refreshQuotas();
            return { account: this.#pickByQuota(model), waitMs: 0 };
        }
        return this.pickStickyAccount();
    }

    /**
     * Pick an account with the configured strategy.
     * With the default `sticky` strategy it prefers the current account for cache continuity,
     * only switching when the current account is rate-limited for longer than the wait threshold
     * or invalid. `round-robin` and `least-used` pick per request without waiting.
     * @returns {{account: Object|null, waitMs: number}} Account to use and optional wait time
     */
    pickStickyAccount() {
        if (this.#strategy === 'round-robin') return { account: this.#pickRoundRobin(), waitMs: 0 };
        if (this.#strategy === 'least-used') return { account: this.#pickLeastUsed(), waitMs: 0 };
        // First try to get the current sticky account
        const stickyAccount = this.getCurrentStickyAccount();
        if (stickyAccount) {
            return { account: stickyAccount, waitMs: 0 };
        }

        // Check if we should wait for current account
        const waitInfo = this.shouldWaitForCurrentAccount();
        if (waitInfo.shouldWait) {
            console.log(`[AccountManager] Waiting ${formatDuration(waitInfo.waitMs)} for sticky account: ${waitInfo.account.email}`);
            return { account: null, waitMs: waitInfo.waitMs };
        }

        // Current account unavailable for too long, switch to next available
        const nextAccount = this.pickNext();
        if (nextAccount) {
            console.log(`[AccountManager] Switched to new account for cache: ${nextAccount.email}`);
        }
        return { account: nextAccount, waitMs: 0 };
    }

    /**
     * Mark an account as rate-limited
     * @param {string} email - Email of the account to mark
     * @param {number|null} resetMs - Time in ms until rate limit resets (optional)
     * @param {{tokenRefresh?: boolean}} [options] - tokenRefresh: the cooldown follows a failed
     *   token refresh, so resetAllRateLimits() leaves it in place until it runs out
     */
    markRateLimited(email, resetMs = null, { tokenRefresh = false } = {}) {
        const account = this.#accounts.find(a => a.email === email);
        if (!account) return;

        account.isRateLimited = true;
        account.tokenRefreshCooldown = tokenRefresh;
        const cooldownMs = resetMs || this.#settings.cooldownDurationMs || DEFAULT_COOLDOWN_MS;
        account.rateLimitResetTime = Date.now() + cooldownMs;

        console.log(
            `[AccountManager] Rate limited: ${email}. Available in ${formatDuration(cooldownMs)}`
        );

        this.saveToDisk().catch(err =>
            console.error('[AccountManager] Background save failed:', err.message)
        );
    }

    /**
     * Mark an account as invalid (credentials need re-authentication)
     * @param {string} email - Email of the account to mark
     * @param {string} reason - Reason for marking as invalid
     */
    markInvalid(email, reason = 'Unknown error') {
        const account = this.#accounts.find(a => a.email === email);
        if (!account) return;

        account.isInvalid = true;
        account.invalidReason = reason;
        account.invalidAt = Date.now();

        console.log(
            `[AccountManager] ⚠ Account INVALID: ${email}`
        );
        console.log(
            `[AccountManager]   Reason: ${reason}`
        );
        console.log(
            `[AccountManager]   Run 'npm run accounts' to re-authenticate this account`
        );

        this.saveToDisk().catch(err =>
            console.error('[AccountManager] Background save failed:', err.message)
        );
    }

    /**
     * Get the minimum wait time until any account becomes available
     * @returns {number} Wait time in milliseconds
     */
    getMinWaitTimeMs() {
        if (!this.isAllRateLimited()) return 0;

        const now = Date.now();
        let minWait = Infinity;
        let soonestAccount = null;

        for (const account of this.#accounts) {
            // An invalid account stays unusable after its cooldown, so it is not worth waiting for
            if (!account.isInvalid && account.rateLimitResetTime) {
                const wait = account.rateLimitResetTime - now;
                if (wait > 0 && wait < minWait) {
                    minWait = wait;
                    soonestAccount = account;
                }
            }
        }

        if (soonestAccount) {
            console.log(`[AccountManager] Shortest wait: ${formatDuration(minWait)} (account: ${soonestAccount.email})`);
        }

        return minWait === Infinity ? DEFAULT_COOLDOWN_MS : minWait;
    }

    /**
     * Get OAuth token for an account
     * @param {Object} account - Account object with email and credentials
     * @returns {Promise<string>} OAuth access token
     * @throws {Error} If token refresh fails
     */
    async getTokenForAccount(account) {
        // Check cache first
        const cached = this.#tokenCache.get(account.email);
        if (cached && (Date.now() - cached.extractedAt) < TOKEN_REFRESH_INTERVAL_MS) {
            return cached.token;
        }

        // Get fresh token based on source
        let token;

        if (account.source === 'oauth' && account.refreshToken) {
            // OAuth account - use refresh token to get new access token
            try {
                const tokens = await refreshAccessToken(account.refreshToken);
                token = tokens.accessToken;
                // Clear invalid flag on success
                if (account.isInvalid) {
                    account.isInvalid = false;
                    account.invalidReason = null;
                    await this.saveToDisk();
                }
                console.log(`[AccountManager] Refreshed OAuth token for: ${account.email}`);
            } catch (error) {
                console.error(`[AccountManager] Failed to refresh token for ${account.email}:`, error.message);
                // Only an invalid_grant answer from Google means the credentials need re-auth.
                // Network failures (fetch throws before any response) and every other failed
                // refresh (5xx, 429, other OAuth errors such as invalid_client: error.transient)
                // are not a verdict on the account, so park it briefly and let the caller try the next one
                const unreachable = !String(error.message).startsWith('Token refresh failed');
                if (unreachable || error.transient === true) {
                    this.markRateLimited(account.email, TRANSIENT_REFRESH_COOLDOWN_MS, { tokenRefresh: true });
                    // Keep "Token refresh failed" out of this message: isAuthError() matches on it
                    const reason = unreachable ? `could not reach Google: ${error.message}` : 'failed without Google rejecting the account';
                    throw new RateLimitError(`Token refresh for ${account.email} ${reason}`, TRANSIENT_REFRESH_COOLDOWN_MS, account.email);
                }
                this.markInvalid(account.email, error.message);
                throw new Error(`AUTH_INVALID: ${account.email}: ${error.message}`, { cause: error });
            }
        } else if (account.source === 'manual' && account.apiKey) {
            token = account.apiKey;
        } else {
            // Extract from database
            const dbPath = account.dbPath || ANTIGRAVITY_DB_PATH;
            const authData = this.#extractTokenFromDB(dbPath);
            token = authData.apiKey;
        }

        // Cache the token
        this.#tokenCache.set(account.email, {
            token,
            extractedAt: Date.now()
        });

        return token;
    }

    /**
     * Get project ID for an account
     * @param {Object} account - Account object
     * @param {string} token - OAuth access token
     * @returns {Promise<string>} Project ID
     */
    async getProjectForAccount(account, token) {
        // Check cache first
        const cached = this.#projectCache.get(account.email);
        if (cached) {
            return cached;
        }

        // OAuth or manual accounts may have projectId specified
        if (account.projectId) {
            this.#projectCache.set(account.email, account.projectId);
            return account.projectId;
        }

        // Discover project via loadCodeAssist API
        const project = await this.#discoverProject(token);
        this.#projectCache.set(account.email, project);
        return project;
    }

    /**
     * Discover project ID via Cloud Code API
     */
    async #discoverProject(token) {
        for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
            try {
                const response = await fetch(`${endpoint}/v1internal:loadCodeAssist`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json',
                        ...ANTIGRAVITY_HEADERS
                    },
                    body: JSON.stringify({
                        metadata: {
                            ideType: 'IDE_UNSPECIFIED',
                            platform: 'PLATFORM_UNSPECIFIED',
                            pluginType: 'GEMINI'
                        }
                    })
                });

                if (!response.ok) continue;

                const data = await response.json();

                if (typeof data.cloudaicompanionProject === 'string') {
                    return data.cloudaicompanionProject;
                }
                if (data.cloudaicompanionProject?.id) {
                    return data.cloudaicompanionProject.id;
                }
            } catch (error) {
                console.log(`[AccountManager] Project discovery failed at ${endpoint}:`, error.message);
            }
        }

        console.log(`[AccountManager] Using default project: ${DEFAULT_PROJECT_ID}`);
        return DEFAULT_PROJECT_ID;
    }

    /**
     * Clear project cache for an account (useful on auth errors)
     * @param {string|null} email - Email to clear cache for, or null to clear all
     */
    clearProjectCache(email = null) {
        if (email) {
            this.#projectCache.delete(email);
        } else {
            this.#projectCache.clear();
        }
    }

    /**
     * Clear token cache for an account (useful on auth errors)
     * @param {string|null} email - Email to clear cache for, or null to clear all
     */
    clearTokenCache(email = null) {
        if (email) {
            this.#tokenCache.delete(email);
        } else {
            this.#tokenCache.clear();
        }
    }

    /**
     * Add a new account or update existing one
     * @param {Object} accountData - Account data with email, refreshToken, etc.
     * @returns {Promise<boolean>} True if added/updated successfully
     */
    async addAccount(accountData) {
        if (!accountData.email) {
            throw new Error('Account email is required');
        }

        // Check if account already exists (update case)
        const existingIndex = this.#accounts.findIndex(a => a.email === accountData.email);

        const account = {
            email: accountData.email,
            source: accountData.source || 'oauth',
            refreshToken: accountData.refreshToken,
            projectId: accountData.projectId || null,
            addedAt: accountData.addedAt || new Date().toISOString(),
            isRateLimited: false,
            rateLimitResetTime: null,
            isInvalid: false,
            invalidReason: null,
            lastUsed: null
        };

        if (existingIndex >= 0) {
            // Update existing account
            this.#accounts[existingIndex] = { ...this.#accounts[existingIndex], ...account };
            console.log(`[AccountManager] Updated account: ${account.email}`);
        } else {
            // Add new account
            this.#accounts.push(account);
            console.log(`[AccountManager] Added account: ${account.email}`);
        }

        // Clear any cached data for this account
        this.#tokenCache.delete(accountData.email);
        this.#projectCache.delete(accountData.email);

        await this.saveToDisk();
        return true;
    }

    /**
     * Remove an account by email
     * @param {string} email - Email of the account to remove
     * @returns {Promise<boolean>} True if removed, false if not found
     */
    async removeAccount(email) {
        const index = this.#accounts.findIndex(a => a.email === email);
        if (index === -1) return false;

        this.#accounts.splice(index, 1);

        // Clear caches
        this.#tokenCache.delete(email);
        this.#projectCache.delete(email);

        // Adjust current index
        if (this.#currentIndex >= this.#accounts.length && this.#accounts.length > 0) {
            this.#currentIndex = this.#accounts.length - 1;
        } else if (this.#accounts.length === 0) {
            this.#currentIndex = 0;
        }

        console.log(`[AccountManager] Removed account: ${email}`);
        await this.saveToDisk();
        return true;
    }

    /**
     * Save current state to disk (async)
     * @returns {Promise<void>}
     */
    async saveToDisk() {
        if (this.#configUnreadable) {
            console.warn('[AccountManager] Not saving: existing account config could not be parsed');
            return;
        }
        try {
            // Ensure directory exists
            const dir = dirname(this.#configPath);
            await mkdir(dir, { recursive: true });

            const config = {
                accounts: this.#accounts.map(acc => ({
                    email: acc.email,
                    source: acc.source,
                    dbPath: acc.dbPath || null,
                    refreshToken: acc.source === 'oauth' ? acc.refreshToken : undefined,
                    apiKey: acc.source === 'manual' ? acc.apiKey : undefined,
                    projectId: acc.projectId || undefined,
                    addedAt: acc.addedAt || undefined,
                    isRateLimited: acc.isRateLimited,
                    rateLimitResetTime: acc.rateLimitResetTime,
                    isInvalid: acc.isInvalid || false,
                    invalidReason: acc.invalidReason || null,
                    lastUsed: acc.lastUsed
                })),
                settings: this.#settings,
                activeIndex: this.#currentIndex
            };

            await writeFile(this.#configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
        } catch (error) {
            console.error('[AccountManager] Failed to save config:', error.message);
        }
    }

    /**
     * Get status object for logging/API
     * @returns {{accounts: Array, settings: Object}} Status object with accounts and settings
     */
    getStatus() {
        // Report cooldowns that have run out as available (they are otherwise cleared only on selection)
        this.clearExpiredLimits();
        const available = this.getAvailableAccounts();
        const rateLimited = this.#accounts.filter(a => a.isRateLimited);
        const invalid = this.getInvalidAccounts();

        return {
            total: this.#accounts.length,
            available: available.length,
            rateLimited: rateLimited.length,
            invalid: invalid.length,
            summary: `${this.#accounts.length} total, ${available.length} available, ${rateLimited.length} rate-limited, ${invalid.length} invalid`,
            accounts: this.#accounts.map(a => ({
                email: a.email,
                source: a.source,
                isRateLimited: a.isRateLimited,
                rateLimitResetTime: a.rateLimitResetTime,
                isInvalid: a.isInvalid || false,
                invalidReason: a.invalidReason || null,
                lastUsed: a.lastUsed
            }))
        };
    }

    /**
     * Store the last known quota table for an account (from /account-limits or rotation).
     * @param {string} email - Account email
     * @param {Object<string, {remainingFraction: number|null, resetTime: string|null}>} quotas - Per-model quotas
     */
    setQuotas(email, quotas) {
        this.#quotaCache.set(email, { ...(quotas || {}) });
    }

    /**
     * Last known quotas for an account.
     * @param {string} email - Account email
     * @returns {Object<string, {remainingFraction: number|null, resetTime: string|null}>|null}
     */
    getQuotas(email) {
        return this.#quotaCache.get(email) ?? null;
    }

    /**
     * Prometheus samples for the per-account quota gauge. Accounts without quota data report
     * model "*" at 1 (unknown is treated as full); the account label is a short hash of the
     * email, so no account identity reaches the metrics output.
     * @returns {Array<{labels: {account: string, model: string}, value: number}>}
     */
    getQuotaSamples() {
        const samples = [];
        for (const account of this.#accounts) {
            const label = crypto.createHash('sha256').update(account.email).digest('hex').slice(0, 8);
            const entries = Object.entries(this.#quotaCache.get(account.email) || {});
            if (entries.length === 0) {
                samples.push({ labels: { account: label, model: '*' }, value: 1 });
                continue;
            }
            for (const [model, info] of entries) {
                const ratio = typeof info?.remainingFraction === 'number' ? info.remainingFraction : 1;
                samples.push({ labels: { account: label, model }, value: ratio });
            }
        }
        return samples;
    }

    /**
     * Operator-facing summary of each configured account (no credentials).
     * @returns {Array<{email: string, state: 'available'|'rate_limited'|'invalid', rateLimitResetTime: number|null, quota: Object|null}>}
     */
    getAccountDetails() {
        return this.#accounts.map(account => ({
            email: account.email,
            state: account.isInvalid ? 'invalid' : account.isRateLimited ? 'rate_limited' : 'available',
            rateLimitResetTime: account.rateLimitResetTime ?? null,
            quota: this.getQuotas(account.email)
        }));
    }

    /**
     * Get settings
     * @returns {Object} Current settings object
     */
    getSettings() {
        return { ...this.#settings };
    }

    /**
     * Get all accounts (internal use for quota fetching)
     * Returns the full account objects including credentials
     * @returns {Array<Object>} Array of account objects
     */
    getAllAccounts() {
        return this.#accounts;
    }
}

export default AccountManager;
