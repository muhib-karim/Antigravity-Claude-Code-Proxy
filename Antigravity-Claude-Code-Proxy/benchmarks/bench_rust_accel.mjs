#!/usr/bin/env node
/**
 * Reproducible benchmark: Rust N-API v3 (`rust/proxy-fast`) vs Pure-JS fallback.
 *
 * Usage:
 *   npm run build:rust
 *   node benchmarks/bench_rust_accel.mjs
 */

import { performance } from 'node:perf_hooks';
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
} from '../src/utils/proxy-fast.js';
import { redactString, redactStringJs } from '../src/utils/redact.js';

if (!isNativeActive()) {
    console.error('Native Rust addon not loaded. Build with `npm run build:rust` and unset PROXY_FORCE_JS.');
    process.exit(1);
}

function bench(fn, iters = 30, warmup = 5) {
    for (let i = 0; i < warmup; i++) fn();
    const times = [];
    for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        fn();
        times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)];
}

// 1. Realistic 1,000-frame Google SSE stream (thinking + text + tool_use chunks)
const longSig = 'sig_' + 's'.repeat(64);
const sseFrames = [];
for (let i = 0; i < 1000; i++) {
    if (i < 150) {
        sseFrames.push(
            `data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"Reasoning step ${i} across AST nodes and call graph...","thoughtSignature":"${longSig}"}]}}],"usageMetadata":{"promptTokenCount":4200,"cachedContentTokenCount":1200,"candidatesTokenCount":${i + 1}}}}\n\n`
        );
    } else if (i === 999) {
        sseFrames.push(
            `data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"id":"toolu_bench_1","name":"edit_file","args":{"path":"src/server.js","line":${i}}},"thoughtSignature":"${longSig}"}]},"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":1000}}}\n\n`
        );
    } else {
        sseFrames.push(
            `data: {"response":{"candidates":[{"content":{"parts":[{"text":"Token chunk ${i}: fast streaming output with backpressure safety. "}]}}],"usageMetadata":{"candidatesTokenCount":${i + 1}}}}\n\n`
        );
    }
}
const ssePayload = sseFrames.join('');

// 2. Large prompt text (~256 KB) for token counting
const promptDoc = Array.from(
    { length: 2500 },
    (_, i) => `export function computeMetric_${i}(input, scale = 1.5) { return Math.round((input + ${i}) * scale); } // line ${i}\n`
).join('');

// 3. Log / header redaction corpus (2,000 log lines with URLs, Bearer tokens, cookies, JSON secrets)
const synthKey = 'AIza' + 'Sy' + 'b'.repeat(33);
const synthSk = ['sk', 'ant', 'api03', 'bench00000000001'].join('-');
const logLines = Array.from(
    { length: 2000 },
    (_, i) =>
        `[2026-12-15T12:00:${String(i % 60).padStart(2, '0')}Z] POST http://user:pass${i}@proxy.local:8080/v1/messages?key=k${i} ` +
        `Authorization: Bearer tok_${i}_abcdef123456 Cookie: session_id=s${i}; theme=dark ` +
        `{"access_token":"at_${i}","api_key":"${synthKey}","client":"${synthSk}","max_tokens":200000}`
);
const bigLog = logLines.join('\n');

// Verify 100% parity before measuring
{
    const fTr = createSseTranslator('msg_b', 'gemini-3-flash', 50);
    const jTr = new JsSseTranslator('msg_b', 'gemini-3-flash', 50);
    const pf = fTr.pushChunk(ssePayload, true, true);
    const pj = jTr.pushChunk(ssePayload, true, true);
    assert.deepEqual(pf.events, pj.events);
    assert.deepEqual(pf.signatures, pj.signatures);
    const ff = fTr.finish(true);
    const fj = jTr.finish(true);
    assert.deepEqual(ff.events, fj.events);
    assert.equal(pf.wireSse, pj.wireSse);
    assert.equal(ff.wireSse, fj.wireSse);
    assert.deepEqual(extractSseDataFrames(ssePayload, '', true), extractSseDataFramesJs(ssePayload, '', true));
    assert.equal(countTokens(promptDoc), countTokensJs(promptDoc));
    assert.equal(redactString(bigLog), redactStringJs(bigLog));
}

const rows = [];
function compare(label, jsFn, rustFn, iters = 25, warmup = 5) {
    const jsMs = bench(jsFn, iters, warmup);
    const rustMs = bench(rustFn, iters, warmup);
    rows.push({ label, jsMs, rustMs, speedup: jsMs / rustMs });
}

compare(
    'SSE parse + Google->Anthropic wire translation (1,000 frames, zero-copy wire)',
    () => {
        const t = new JsSseTranslator('msg_b', 'gemini-3-flash', 50);
        t.pushChunkWire(ssePayload, true);
        t.finishWire();
    },
    () => {
        const t = createSseTranslator('msg_b', 'gemini-3-flash', 50);
        t.pushChunkWire(ssePayload, true);
        t.finishWire();
    }
);
compare(
    `Token counting (${Math.round(promptDoc.length / 1024)} KB prompt)`,
    () => countTokensJs(promptDoc),
    () => countTokens(promptDoc)
);
compare(
    'Token counting batch (2,000 log lines)',
    () => logLines.map(countTokensJs),
    () => countTokensBatch(logLines)
);
compare(
    `Secret & header redaction (${Math.round(bigLog.length / 1024)} KB / 2,000 lines)`,
    () => redactStringJs(bigLog),
    () => redactString(bigLog)
);

console.log(`Antigravity-Claude-Code-Proxy Rust N-API v3 Benchmark (Node ${process.version}, native=${isNativeActive()})\n`);
console.log('| Workload | JS (median ms) | Rust N-API (median ms) | Speedup |');
console.log('| --- | ---: | ---: | ---: |');
for (const r of rows) {
    console.log(`| ${r.label} | ${r.jsMs.toFixed(2)} | ${r.rustMs.toFixed(2)} | **${r.speedup.toFixed(2)}x** |`);
}
