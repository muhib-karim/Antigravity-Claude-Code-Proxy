/**
 * Unit tests for the --record fixture writer: redaction of credentials, headers and token
 * patterns, and the fixture shape consumed by the replay helper.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureRecorder, isRecording, redactFixtureValue, writeRecordedFixture } from '../../src/http/recorder.js';

let dir;

describe('recorder', () => {
    afterEach(() => {
        configureRecorder(null);
        if (dir) rmSync(dir, { recursive: true, force: true });
        dir = null;
    });

    it('is disabled until a directory is configured', async () => {
        assert.equal(isRecording(), false);
        assert.equal(
            await writeRecordedFixture({
                request: { model: 'gemini-3-flash' },
                exchanges: [{ status: 200, body: 'ok' }]
            }),
            null
        );
    });

    it('redacts known secrets, sensitive headers and token patterns', () => {
        const out = redactFixtureValue(
            {
                headers: { Authorization: 'Bearer abc', 'content-type': 'application/json' },
                text: 'key token-a and sk-ant-abcdef1234567890 and Bearer xyz123',
                nested: [{ apiKey: 'token-b' }]
            },
            ['token-a', 'token-b']
        );
        assert.equal(out.headers.Authorization, '[REDACTED]');
        assert.equal(out.headers['content-type'], 'application/json');
        assert.ok(!out.text.includes('token-a'));
        assert.ok(!out.text.includes('sk-ant-abcdef1234567890'));
        assert.ok(out.text.includes('[REDACTED]'));
        assert.equal(out.nested[0].apiKey, '[REDACTED]');
    });

    it('writes a fixture with the request and exchanges, stripping the abort signal', async () => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-test-'));
        configureRecorder(dir);
        assert.equal(isRecording(), true);
        const request = {
            model: 'gemini-3-flash',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
            signal: new AbortController().signal
        };
        const accountManager = {
            getAllAccounts: () => [{ apiKey: 'token-a', refreshToken: 'refresh-a' }]
        };
        const path = await writeRecordedFixture({
            request,
            accountManager,
            exchanges: [
                {
                    url: '/v1internal:streamGenerateContent?alt=sse',
                    method: 'POST',
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                    requestHeaders: { Authorization: 'Bearer token-a' },
                    requestBody: { model: 'gemini-3-flash' },
                    body: 'data: {"response":{"candidates":[]}}\n\n'
                }
            ]
        });
        assert.equal(readdirSync(dir).length, 1);
        const raw = readFileSync(path, 'utf8');
        assert.ok(!raw.includes('token-a') && !raw.includes('refresh-a'));
        assert.match(raw, /\[REDACTED\]/);
        const fixture = JSON.parse(raw);
        assert.equal(fixture.request.body.model, 'gemini-3-flash');
        assert.equal('signal' in fixture.request.body, false);
        assert.equal(fixture.upstream[0].requestHeaders.Authorization, '[REDACTED]');
        assert.equal(fixture.upstream[0].body, 'data: {"response":{"candidates":[]}}\n\n');
    });
});
