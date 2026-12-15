/**
 * Unit tests for Rust N-API v3 proxy-fast parity (native vs pure-JS fallback)
 * and bounded signature cache eviction.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    JsSseTranslator,
    countTokens,
    countTokensBatch,
    countTokensJs,
    createSseTranslator,
    extractSseDataFrames,
    extractSseDataFramesJs,
    isNativeActive
} from '../../src/utils/proxy-fast.js';
import { redactString, redactStringJs, redactUrlCredentials, redactUrlCredentialsJs } from '../../src/utils/redact.js';
import {
    MAX_SIGNATURE_CACHE_ENTRIES,
    cacheSignature,
    getCacheSize,
    getCachedSignature
} from '../../src/format/signature-cache.js';

// Assemble synthetic token shapes dynamically so secret scanners never flag fixtures.
const SYNTH_GOOGLE_KEY = 'AIza' + 'Sy' + 'z'.repeat(33);
const SYNTH_ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'synthetic0000001'].join('-');
const SYNTH_PPLX_KEY = ['pplx', 'synthetic0000000001'].join('-');
const SYNTH_CLIENT_SECRET = ['GOCSPX', 'synthetic0secret0000001'].join('-');
const SYNTH_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'signatureValue123'].join('.');

describe('proxy-fast native/JS parity', () => {
    it('honors PROXY_FORCE_JS=1 toggle', () => {
        if (process.env.PROXY_FORCE_JS === '1') {
            assert.equal(isNativeActive(), false);
        } else {
            assert.equal(typeof isNativeActive(), 'boolean');
        }
    });

    it('extractSseDataFrames matches JS reference across split lines and flush', () => {
        const c1 = 'event: message\ndata: {"a":1}\n\ndata: {"b":';
        const c2 = '2}\ndata: {"c":3}';
        const r1 = extractSseDataFrames(c1, '', false);
        const j1 = extractSseDataFramesJs(c1, '', false);
        assert.deepEqual(r1, j1);
        const r2 = extractSseDataFrames(c2, r1.remainder, true);
        const j2 = extractSseDataFramesJs(c2, j1.remainder, true);
        assert.deepEqual(r2, j2);
    });

    it('createSseTranslator matches JsSseTranslator across thinking, text, tool_use and empty streams', () => {
        const longSig = 'sig_' + 'a'.repeat(60);
        const chunks = [
            `data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"Plan...","thoughtSignature":"${longSig}"}]}}],"usageMetadata":{"promptTokenCount":50,"cachedContentTokenCount":10,"candidatesTokenCount":5}}}\n`,
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"   "},{"text":"Answer: "}]}}]}}\n',
            `data: {"response":{"candidates":[{"content":{"parts":[{"text":"42"},{"functionCall":{"id":"toolu_fixed_1","name":"calc","args":{"x":42}},"thoughtSignature":"${longSig}"}]},"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":25}}}`
        ];

        const parseWire = s =>
            s
                .trim()
                .split('\n\n')
                .filter(Boolean)
                .map(frame => {
                    const [evLine, dataLine] = frame.split('\n');
                    return [evLine, JSON.parse(dataLine.slice(6))];
                });
        const fast = createSseTranslator('msg_parity_1', 'gemini-3-flash', 50);
        const js = new JsSseTranslator('msg_parity_1', 'gemini-3-flash', 50);

        for (let i = 0; i < chunks.length; i++) {
            const flush = i === chunks.length - 1;
            const rf = fast.pushChunk(chunks[i], flush, true);
            const rj = js.pushChunk(chunks[i], flush, true);
            assert.deepEqual(rf.events, rj.events);
            assert.deepEqual(parseWire(rf.wireSse), parseWire(rj.wireSse));
            assert.deepEqual(rf.signatures, rj.signatures);
        }
        const ff = fast.finish(true);
        const fj = js.finish(true);
        assert.deepEqual(ff.events, fj.events);
        assert.deepEqual(parseWire(ff.wireSse), parseWire(fj.wireSse));

        // Empty stream fallback
        const fastEmpty = createSseTranslator('msg_empty_1', 'gemini-3-flash', 50);
        const jsEmpty = new JsSseTranslator('msg_empty_1', 'gemini-3-flash', 50);
        assert.deepEqual(fastEmpty.finish(false), jsEmpty.finish(false));
    });

    it('countTokens and countTokensBatch match JS reference on ASCII, numbers, punctuation and UTF-8', () => {
        const samples = [
            '',
            'Hello world!',
            'function add(a, b) {\n  return a + b + 123456;\n}',
            'Multi-lingual: café 日本語 🚀 tokens',
            'max_tokens=200000'
        ];
        for (const s of samples) {
            assert.equal(countTokens(s), countTokensJs(s));
        }
        const batch = countTokensBatch(samples);
        assert.deepEqual(
            Array.from(batch),
            samples.map(s => countTokensJs(s))
        );
    });

    it('redactString and redactUrlCredentials match JS reference on all secret classes', () => {
        const samples = [
            'plain log line with no secrets and max_tokens=200000',
            'http://alice:pass@word"tail@host:8000/v1?a=b@c',
            'Authorization: Bearer secret-token-value Basic dXNlcjpwYXNz',
            `keys: ya29.abc_123 1//0gRefreshToken99 ${SYNTH_GOOGLE_KEY} ${SYNTH_ANTHROPIC_KEY} ${SYNTH_PPLX_KEY} ${SYNTH_CLIENT_SECRET}`,
            `jwt: ${SYNTH_JWT}`,
            'Cookie: __Secure-next-auth.session-token=tokval123; theme=dark',
            '{"access_token":"a1","refreshToken":"r2","api_key":"k3","ok":"keep"}',
            'https://api.test/v1?foo=1&key=secretkey&code=oauthcode'
        ];
        for (const s of samples) {
            assert.equal(redactUrlCredentials(s), redactUrlCredentialsJs(s), `url: ${s}`);
            assert.equal(redactString(s), redactStringJs(s), `str: ${s}`);
        }
    });
});

describe('signature-cache bounds', () => {
    it('caps total cached signatures at MAX_SIGNATURE_CACHE_ENTRIES', () => {
        const total = MAX_SIGNATURE_CACHE_ENTRIES + 50;
        for (let i = 0; i < total; i++) {
            cacheSignature(`toolu_cap_${i}`, `sig_${i}`);
        }
        assert.ok(getCacheSize() <= MAX_SIGNATURE_CACHE_ENTRIES);
        assert.equal(getCachedSignature(`toolu_cap_${total - 1}`), `sig_${total - 1}`);
    });
});
