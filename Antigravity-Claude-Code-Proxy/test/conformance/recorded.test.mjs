/**
 * Recorded conformance fixtures: JSON files captured by `node src/index.js --record <dir>`
 * (secrets redacted) and replayed through the real proxy and POST /v1/messages.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadRecordedFixtures, replayFixture } from '../helpers/replay.mjs';

const fixtures = loadRecordedFixtures();

describe('conformance (recorded fixtures)', () => {
    it('ships at least one recorded fixture', () => {
        assert.ok(fixtures.length >= 1, 'test/fixtures/recorded has fixtures');
    });

    for (const fx of fixtures) {
        it(`${fx.name}: replays through POST /v1/messages`, async () => {
            const result = await replayFixture(fx);
            try {
                const context = `\n--- response ---\n${result.text}\n--- proxy log tail ---\n${result.logs().slice(-2000)}`;
                assert.equal(result.status, 200, `status${context}`);
                const events = result.events;
                assert.ok(events.length > 0, 'SSE events replayed');
                assert.equal(events[0].event, 'message_start');
                assert.equal(events.at(-1).event, 'message_stop');
                assert.ok(
                    events.some(
                        e =>
                            e.event === 'content_block_delta' &&
                            e.data?.delta?.type === 'text_delta' &&
                            e.data.delta.text.length > 0
                    ),
                    'replayed a non-empty text delta'
                );
                const recordedStep = fx.upstream[0];
                assert.equal(result.upstreamRequests.length, 1, 'one upstream call');
                assert.ok(result.upstreamRequests[0].url.startsWith(recordedStep.url.split('?')[0]));
                assert.equal(result.upstreamRequests[0].body?.model, recordedStep.requestBody?.model);
            } finally {
                await result.stop();
            }
        });
    }
});
