// @ts-check
/**
 * Record mode: capture the Anthropic request and the upstream Cloud Code exchanges as JSON
 * fixtures that the conformance suite can replay. Secrets are redacted before anything is
 * written: known credentials (account API keys, refresh tokens, OAuth secrets) become
 * [REDACTED] wherever they appear, sensitive headers are masked and token patterns in free
 * text are scrubbed by redactString().
 */

import fs from 'node:fs';
import { join } from 'node:path';
import { redactString } from '../utils/redact.js';

/** @type {string|null} */
let recordDir = null;
let sequence = 0;

/**
 * Enable recording into a directory (created when missing). Passing null disables recording.
 * @param {string|null} dir
 */
export function configureRecorder(dir) {
    recordDir = dir || null;
    if (recordDir) fs.mkdirSync(recordDir, { recursive: true });
}

/** @returns {boolean} Whether --record is active */
export function isRecording() {
    return recordDir !== null;
}

/**
 * Values that must never be written to a fixture: configured account credentials and OAuth secrets.
 * @param {{getAllAccounts?: () => Array<{apiKey?: string, refreshToken?: string}>}|null} [accountManager]
 * @returns {string[]}
 */
function collectSecrets(accountManager) {
    /** @type {Set<string>} */
    const secrets = new Set();
    /** @param {unknown} value */
    const add = value => {
        if (typeof value === 'string' && value.length >= 4) secrets.add(value);
    };
    add(process.env.GOOGLE_OAUTH_CLIENT_SECRET);
    add(process.env.GOOGLE_OAUTH_CLIENT_ID);
    for (const account of accountManager?.getAllAccounts?.() ?? []) {
        add(account.apiKey);
        add(account.refreshToken);
    }
    // Longest first so a secret that contains another is replaced whole
    return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Redact a fixture value: known secret strings become [REDACTED] everywhere, sensitive keys
 * (authorization, cookie, ...) are masked, and free-text token patterns are scrubbed.
 * @param {unknown} value
 * @param {string[]} secrets
 * @returns {any}
 */
export function redactFixtureValue(value, secrets) {
    /** @param {unknown} v @returns {any} */
    const walk = v => {
        if (typeof v === 'string') {
            let out = redactString(v);
            for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
            return out;
        }
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') {
            /** @type {Record<string, any>} */
            const out = {};
            for (const [key, item] of Object.entries(v)) {
                out[key] = /^(authorization|x-api-key|proxy-authorization|cookie|set-cookie)$/i.test(key)
                    ? '[REDACTED]'
                    : walk(item);
            }
            return out;
        }
        return v;
    };
    return walk(value);
}

/**
 * Write one recorded fixture. Returns the path, or null when recording is disabled or no
 * upstream exchange was captured.
 * @param {{request: object, exchanges: object[], accountManager?: any}} params
 * @returns {Promise<string|null>}
 */
export async function writeRecordedFixture({ request, exchanges, accountManager }) {
    if (!recordDir || exchanges.length === 0) return null;
    const secrets = collectSecrets(accountManager);
    /** @type {Record<string, any>} */
    const body = { ...(request || {}) };
    delete body.signal;
    const name = `recorded-${Date.now()}-${++sequence}`;
    const fixture = redactFixtureValue(
        {
            name,
            recordedAt: new Date().toISOString(),
            request: { body, headers: { 'content-type': 'application/json' } },
            upstream: exchanges
        },
        secrets
    );
    const path = join(recordDir, `${name}.json`);
    await fs.promises.writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`[Recorder] Wrote ${path}`);
    return path;
}
