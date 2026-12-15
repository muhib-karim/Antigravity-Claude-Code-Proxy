// @ts-check
/**
 * Native Rust N-API v3 acceleration bridge (`rust/proxy-fast`) with 100% parity
 * pure-JS fallback (`PROXY_FORCE_JS=1`).
 *
 * Accelerates:
 *  - Single-pass SSE frame extraction and Google->Anthropic streaming translation
 *  - Fast linear-time token estimation
 *  - Linear-time URL credential and secret redaction for logs and error bodies
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** @type {any} */
let nativeAddon = null;
let loadAttempted = false;

/**
 * Load the optional Rust N-API addon if present and not disabled via PROXY_FORCE_JS=1.
 * @returns {any}
 */
export function loadNative() {
    if (process.env.PROXY_FORCE_JS === '1') return null;
    if (loadAttempted) return nativeAddon;
    loadAttempted = true;
    const candidates = [
        join(__dirname, '..', '..', '..', 'rust', 'proxy-fast', 'proxy_fast.node'),
        join(__dirname, '..', '..', 'rust', 'proxy-fast', 'proxy_fast.node')
    ];
    for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        try {
            nativeAddon = require(candidate);
            return nativeAddon;
        } catch {
            // ABI mismatch or unsupported architecture -> fall back to pure JS cleanly
        }
    }
    return null;
}

/**
 * True when the compiled Rust N-API v3 addon is active.
 * @returns {boolean}
 */
export function isNativeActive() {
    return loadNative() !== null;
}

// ---------------------------------------------------------------------------
// Pure-JS reference implementations (100% parity fallback)
// ---------------------------------------------------------------------------

/**
 * Extract complete `data:` SSE payloads from an incoming chunk + remainder.
 * @param {string} chunk
 * @param {string} [remainder='']
 * @param {boolean} [flush=false]
 * @returns {{frames: string[], remainder: string}}
 */
export function extractSseDataFramesJs(chunk, remainder = '', flush = false) {
    const buf = remainder ? remainder + chunk : chunk;
    /** @type {string[]} */
    const frames = [];
    let start = 0;
    let nl;
    while ((nl = buf.indexOf('\n', start)) !== -1) {
        const line = buf.slice(start, nl);
        if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload) frames.push(payload);
        }
        start = nl + 1;
    }
    if (flush) {
        if (start < buf.length) {
            const line = buf.slice(start);
            if (line.startsWith('data:')) {
                const payload = line.slice(5).trim();
                if (payload) frames.push(payload);
            }
        }
        return { frames, remainder: '' };
    }
    return { frames, remainder: buf.slice(start) };
}

/**
 * Pure-JS stateful Google SSE -> Anthropic SSE translator (exact parity with Rust `GoogleSseTranslator`).
 */
export class JsSseTranslator {
    /**
     * @param {string} messageId
     * @param {string} model
     * @param {number} [minSigLen=50]
     */
    constructor(messageId, model, minSigLen = 50) {
        this.messageId = messageId;
        this.model = model;
        this.minSigLen = minSigLen;
        this.hasEmittedStart = false;
        this.blockIndex = 0;
        /** @type {null | 'thinking' | 'text' | 'tool_use'} */
        this.currentBlockType = null;
        this.currentThinkingSignature = '';
        this.inputTokens = 0;
        this.outputTokens = 0;
        this.cacheReadTokens = 0;
        this.stopReason = 'end_turn';
        this.remainder = '';
        this.toolCounter = 0;
    }

    /** @returns {string} */
    #nextToolId() {
        this.toolCounter += 1;
        return `toolu_${this.messageId.slice(0, 12)}_${this.toolCounter.toString(16).padStart(8, '0')}`;
    }

    /**
     * @param {string} chunk
     * @param {boolean} [flush=false]
     * @param {boolean} [emitWire=false]
     * @returns {{events: Array<Record<string, any>>, wireSse: string, signatures: Array<{toolId: string, signature: string}>}}
     */
    pushChunk(chunk, flush = false, emitWire = false) {
        const { frames, remainder } = extractSseDataFramesJs(chunk, this.remainder, flush);
        this.remainder = remainder;
        /** @type {Array<Record<string, any>>} */
        const events = [];
        /** @type {string[]} */
        const wireParts = [];
        /** @type {Array<{toolId: string, signature: string}>} */
        const signatures = [];

        /** @param {Record<string, any>} ev */
        const pushEvent = ev => {
            events.push(ev);
            if (emitWire) wireParts.push(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        };

        for (const jsonText of frames) {
            let data;
            try {
                data = JSON.parse(jsonText);
            } catch {
                continue;
            }
            const innerResponse = data.response || data;
            const usage = innerResponse.usageMetadata;
            if (usage) {
                this.inputTokens = usage.promptTokenCount || this.inputTokens;
                this.outputTokens = usage.candidatesTokenCount || this.outputTokens;
                this.cacheReadTokens = usage.cachedContentTokenCount || this.cacheReadTokens;
            }

            const candidates = innerResponse.candidates || [];
            const firstCandidate = candidates[0] || {};
            const parts = firstCandidate.content?.parts || [];

            if (!this.hasEmittedStart && parts.length > 0) {
                this.hasEmittedStart = true;
                pushEvent({
                    type: 'message_start',
                    message: {
                        id: this.messageId,
                        type: 'message',
                        role: 'assistant',
                        content: [],
                        model: this.model,
                        stop_reason: null,
                        stop_sequence: null,
                        usage: {
                            input_tokens: this.inputTokens - this.cacheReadTokens,
                            output_tokens: 0,
                            cache_read_input_tokens: this.cacheReadTokens,
                            cache_creation_input_tokens: 0
                        }
                    }
                });
            }

            for (const part of parts) {
                if (part.thought === true) {
                    const text = part.text || '';
                    const signature = part.thoughtSignature || '';
                    if (this.currentBlockType !== 'thinking') {
                        if (this.currentBlockType !== null) {
                            pushEvent({ type: 'content_block_stop', index: this.blockIndex });
                            this.blockIndex++;
                        }
                        this.currentBlockType = 'thinking';
                        this.currentThinkingSignature = '';
                        pushEvent({
                            type: 'content_block_start',
                            index: this.blockIndex,
                            content_block: { type: 'thinking', thinking: '' }
                        });
                    }
                    if (signature && signature.length >= this.minSigLen) {
                        this.currentThinkingSignature = signature;
                    }
                    pushEvent({
                        type: 'content_block_delta',
                        index: this.blockIndex,
                        delta: { type: 'thinking_delta', thinking: text }
                    });
                } else if (part.text !== undefined) {
                    if (!part.text || (this.currentBlockType !== 'text' && part.text.trim().length === 0)) {
                        continue;
                    }
                    if (this.currentBlockType !== 'text') {
                        if (this.currentBlockType === 'thinking' && this.currentThinkingSignature) {
                            pushEvent({
                                type: 'content_block_delta',
                                index: this.blockIndex,
                                delta: { type: 'signature_delta', signature: this.currentThinkingSignature }
                            });
                            this.currentThinkingSignature = '';
                        }
                        if (this.currentBlockType !== null) {
                            pushEvent({ type: 'content_block_stop', index: this.blockIndex });
                            this.blockIndex++;
                        }
                        this.currentBlockType = 'text';
                        pushEvent({
                            type: 'content_block_start',
                            index: this.blockIndex,
                            content_block: { type: 'text', text: '' }
                        });
                    }
                    pushEvent({
                        type: 'content_block_delta',
                        index: this.blockIndex,
                        delta: { type: 'text_delta', text: part.text }
                    });
                } else if (part.functionCall) {
                    const fcSig = part.thoughtSignature || '';
                    if (this.currentBlockType === 'thinking' && this.currentThinkingSignature) {
                        pushEvent({
                            type: 'content_block_delta',
                            index: this.blockIndex,
                            delta: { type: 'signature_delta', signature: this.currentThinkingSignature }
                        });
                        this.currentThinkingSignature = '';
                    }
                    if (this.currentBlockType !== null) {
                        pushEvent({ type: 'content_block_stop', index: this.blockIndex });
                        this.blockIndex++;
                    }
                    this.currentBlockType = 'tool_use';
                    this.stopReason = 'tool_use';
                    const toolId = part.functionCall.id || this.#nextToolId();
                    /** @type {Record<string, any>} */
                    const toolUseBlock = {
                        type: 'tool_use',
                        id: toolId,
                        name: part.functionCall.name,
                        input: {}
                    };
                    if (fcSig && fcSig.length >= this.minSigLen) {
                        toolUseBlock.thoughtSignature = fcSig;
                        signatures.push({ toolId, signature: fcSig });
                    }
                    pushEvent({
                        type: 'content_block_start',
                        index: this.blockIndex,
                        content_block: toolUseBlock
                    });
                    pushEvent({
                        type: 'content_block_delta',
                        index: this.blockIndex,
                        delta: {
                            type: 'input_json_delta',
                            partial_json: JSON.stringify(part.functionCall.args || {})
                        }
                    });
                }
            }

            if (firstCandidate.finishReason) {
                if (firstCandidate.finishReason === 'MAX_TOKENS') {
                    this.stopReason = 'max_tokens';
                } else if (firstCandidate.finishReason === 'STOP' && this.stopReason !== 'tool_use') {
                    this.stopReason = 'end_turn';
                }
            }
        }

        return { events, wireSse: wireParts.join(''), signatures };
    }

    /**
     * @param {string} chunk
     * @param {boolean} [flush=false]
     */
    pushChunkWire(chunk, flush = false) {
        const res = this.pushChunk(chunk, flush, true);
        return { wireSse: res.wireSse, signatures: res.signatures };
    }

    finishWire() {
        const res = this.finish(true);
        return { wireSse: res.wireSse, signatures: res.signatures };
    }

    /**
     * @param {boolean} [emitWire=false]
     * @returns {{events: Array<Record<string, any>>, wireSse: string, signatures: Array<{toolId: string, signature: string}>}}
     */
    finish(emitWire = false) {
        /** @type {Array<Record<string, any>>} */
        const events = [];
        /** @type {string[]} */
        const wireParts = [];

        /** @param {Record<string, any>} ev */
        const pushEvent = ev => {
            events.push(ev);
            if (emitWire) wireParts.push(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        };

        if (!this.hasEmittedStart) {
            this.hasEmittedStart = true;
            pushEvent({
                type: 'message_start',
                message: {
                    id: this.messageId,
                    type: 'message',
                    role: 'assistant',
                    content: [],
                    model: this.model,
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                        input_tokens: this.inputTokens - this.cacheReadTokens,
                        output_tokens: 0,
                        cache_read_input_tokens: this.cacheReadTokens,
                        cache_creation_input_tokens: 0
                    }
                }
            });
            pushEvent({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' }
            });
            pushEvent({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '' }
            });
            this.currentBlockType = 'text';
        }

        if (this.currentBlockType !== null) {
            if (this.currentBlockType === 'thinking' && this.currentThinkingSignature) {
                pushEvent({
                    type: 'content_block_delta',
                    index: this.blockIndex,
                    delta: { type: 'signature_delta', signature: this.currentThinkingSignature }
                });
                this.currentThinkingSignature = '';
            }
            pushEvent({ type: 'content_block_stop', index: this.blockIndex });
            this.currentBlockType = null;
        }

        pushEvent({
            type: 'message_delta',
            delta: { stop_reason: this.stopReason, stop_sequence: null },
            usage: {
                output_tokens: this.outputTokens,
                cache_read_input_tokens: this.cacheReadTokens,
                cache_creation_input_tokens: 0
            }
        });
        pushEvent({ type: 'message_stop' });

        return { events, wireSse: wireParts.join(''), signatures: [] };
    }
}

/**
 * Pure-JS BPE-style token counter (100% parity with Rust `count_tokens`).
 * @param {string} text
 * @returns {number}
 */
export function countTokensJs(text) {
    if (!text) return 0;
    const buf = Buffer.from(text, 'utf8');
    const n = buf.length;
    let tokens = 0;
    let i = 0;
    while (i < n) {
        const b = buf[i];
        if (b < 0x80) {
            if ((b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95) {
                const start = i;
                i++;
                while (
                    i < n &&
                    ((buf[i] >= 65 && buf[i] <= 90) ||
                        (buf[i] >= 97 && buf[i] <= 122) ||
                        (buf[i] >= 48 && buf[i] <= 57) ||
                        buf[i] === 95)
                ) {
                    i++;
                }
                tokens += Math.ceil((i - start) / 4);
            } else if (b >= 48 && b <= 57) {
                const start = i;
                i++;
                while (i < n && buf[i] >= 48 && buf[i] <= 57) i++;
                tokens += Math.ceil((i - start) / 3);
            } else if (b === 10) {
                tokens += 1;
                i++;
            } else if (b === 32 || b === 9 || b === 13 || b === 11 || b === 12) {
                while (i < n && (buf[i] === 32 || buf[i] === 9 || buf[i] === 13 || buf[i] === 11 || buf[i] === 12)) {
                    i++;
                }
            } else {
                tokens += 1;
                i++;
            }
        } else {
            const chLen = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
            tokens += chLen >= 3 ? 2 : 1;
            i = Math.min(i + chLen, n);
        }
    }
    return tokens;
}

// ---------------------------------------------------------------------------
// Accelerated public API (Rust N-API v3 when available, pure-JS fallback)
// ---------------------------------------------------------------------------

/**
 * Create a streaming Google->Anthropic SSE translator backed by Rust N-API v3
 * (or pure-JS fallback when `PROXY_FORCE_JS=1`).
 * @param {string} messageId
 * @param {string} model
 * @param {number} [minSigLen=50]
 */
export function createSseTranslator(messageId, model, minSigLen = 50) {
    const addon = loadNative();
    if (addon) {
        const inner = new addon.NativeSseTranslator(messageId, model, minSigLen);
        return {
            /**
             * @param {string} chunk
             * @param {boolean} [flush=false]
             * @param {boolean} [emitWire=false]
             */
            pushChunk(chunk, flush = false, emitWire = false) {
                const res = inner.pushChunk(chunk, Boolean(flush), Boolean(emitWire));
                return {
                    events: res.eventsJson === '[]' ? [] : JSON.parse(res.eventsJson),
                    wireSse: res.wireSse,
                    signatures: res.signatures
                };
            },
            /**
             * Fast wire-only path: skips JS event array allocation/parsing.
             * @param {string} chunk
             * @param {boolean} [flush=false]
             */
            pushChunkWire(chunk, flush = false) {
                const res = inner.pushChunkWire(chunk, Boolean(flush));
                return { wireSse: res.wireSse, signatures: res.signatures };
            },
            finishWire() {
                const res = inner.finishWire();
                return { wireSse: res.wireSse, signatures: res.signatures };
            },
            /** @param {boolean} [emitWire=false] */
            finish(emitWire = false) {
                const res = inner.finish(Boolean(emitWire));
                return {
                    events: res.eventsJson === '[]' ? [] : JSON.parse(res.eventsJson),
                    wireSse: res.wireSse,
                    signatures: res.signatures
                };
            }
        };
    }
    return new JsSseTranslator(messageId, model, minSigLen);
}

/**
 * Extract `data:` SSE payloads using Rust N-API v3 or pure-JS fallback.
 * @param {string} chunk
 * @param {string} [remainder='']
 * @param {boolean} [flush=false]
 * @returns {{frames: string[], remainder: string}}
 */
export function extractSseDataFrames(chunk, remainder = '', flush = false) {
    const addon = loadNative();
    if (addon) return addon.extractSseDataFrames(chunk, remainder, Boolean(flush));
    return extractSseDataFramesJs(chunk, remainder, flush);
}

/**
 * Estimate token count for a string (Rust N-API v3 or pure-JS fallback).
 * @param {string} text
 * @returns {number}
 */
export function countTokens(text) {
    if (!text) return 0;
    const addon = loadNative();
    if (addon) return addon.countTokens(text);
    return countTokensJs(text);
}

/**
 * Estimate token counts for a batch of strings.
 * @param {string[]} texts
 * @returns {Uint32Array}
 */
export function countTokensBatch(texts) {
    const addon = loadNative();
    if (addon) return addon.countTokensBatch(texts);
    const out = new Uint32Array(texts.length);
    for (let i = 0; i < texts.length; i++) out[i] = countTokensJs(texts[i]);
    return out;
}
