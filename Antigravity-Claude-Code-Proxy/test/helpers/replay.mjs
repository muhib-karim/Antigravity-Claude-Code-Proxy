/**
 * Replay helpers for recorded conformance fixtures.
 *
 * Fixtures are written by `node src/index.js --record <dir>`: each file holds the Anthropic
 * request body and the upstream Cloud Code exchange (status, headers, request body, response
 * body with secrets redacted). Replaying feeds the recorded upstream exchange to the scripted
 * mock upstream, starts the real proxy against it, and posts the recorded request to
 * POST /v1/messages, so the whole Anthropic Messages path is exercised end to end.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProxy, FAKE_ACCESS_TOKEN, FAKE_PROJECT_ID } from '../../tests/smoke/helpers.mjs';
import { startScriptedUpstream } from './scripted-upstream.mjs';
import { parseSse } from './match.mjs';

const RECORDED_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'recorded');

const account = {
    email: 'mock-account',
    source: 'manual',
    apiKey: FAKE_ACCESS_TOKEN,
    projectId: FAKE_PROJECT_ID
};

const REPLAY_ENV = {
    UPSTREAM_RETRIES: '0',
    REQUEST_TIMEOUT: '3000',
    AUTO_WAIT_FOR_RATE_LIMIT: 'false',
    MAX_WAIT_BEFORE_ERROR: '1000'
};

/**
 * Load every recorded fixture from a directory (sorted by file name).
 * @param {string} [dir] - Directory holding recorded JSON fixtures
 * @returns {Array<object>}
 */
export function loadRecordedFixtures(dir = RECORDED_DIR) {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .sort()
        .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

/**
 * Replay one recorded fixture through the real proxy and the Anthropic Messages endpoint.
 * The caller must call `stop()` when finished.
 * @param {object} fixture - Recorded fixture ({ request, upstream })
 * @returns {Promise<{status: number, headers: Headers, text: string, events: Array<{event: string, data: any}>, upstreamRequests: object[], logs: () => string, stop: () => Promise<void>}>}
 */
export async function replayFixture(fixture) {
    const upstream = await startScriptedUpstream();
    for (const step of fixture.upstream ?? []) {
        const contentType = step.headers?.['content-type'] ?? '';
        // Only the content type matters for replay; transport headers (date, transfer-encoding)
        // from the original response are not reproduced.
        const headers = { 'content-type': contentType || 'application/json' };
        const body = step.body ?? '';
        if (contentType.includes('text/event-stream') || body.startsWith('data:')) {
            upstream.enqueue({ status: step.status ?? 200, headers, raw: body });
        } else {
            let json = {};
            try {
                json = JSON.parse(body);
            } catch {
                /* not JSON: the mock returns an empty object */
            }
            upstream.enqueue({ status: step.status ?? 200, headers, json });
        }
    }
    const proxy = await startProxy({ upstreamUrl: upstream.url, accounts: [account], env: REPLAY_ENV });
    const stop = async () => {
        await proxy.stop();
        await upstream.close();
    };
    try {
        const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(fixture.request?.headers ?? {}) },
            body: JSON.stringify(fixture.request?.body ?? {}),
            signal: AbortSignal.timeout(15000)
        });
        const text = await res.text();
        return {
            status: res.status,
            headers: res.headers,
            text,
            events: parseSse(text),
            upstreamRequests: upstream.requests,
            logs: () => proxy.logs(),
            stop
        };
    } catch (error) {
        await stop();
        throw error;
    }
}
