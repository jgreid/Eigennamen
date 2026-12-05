/**
 * Tests for Application Metrics Collection
 */

const {
    incrementCounter,
    setGauge,
    incrementGauge,
    recordHistogram,
    getHistogramStats,
    getAllMetrics,
    resetMetrics,
    METRIC_NAMES,
    escapePrometheusLabelValue,
} = require('../../utils/metrics');

describe('escapePrometheusLabelValue', () => {
    it('escapes double-quote, newline, and backslash (backslash first)', () => {
        expect(escapePrometheusLabelValue('a"b')).toBe('a\\"b');
        expect(escapePrometheusLabelValue('a\nb')).toBe('a\\nb');
        expect(escapePrometheusLabelValue('a\\b')).toBe('a\\\\b');
        // A trailing backslash must be escaped so it can't escape the closing quote.
        expect(escapePrometheusLabelValue('x\\')).toBe('x\\\\');
        // Backslash escaped before quote: '\"' -> '\\\"', never '\\"'.
        expect(escapePrometheusLabelValue('\\"')).toBe('\\\\\\"');
    });
});

// Mock correlationId
jest.mock('../../utils/correlationId', () => ({
    getCorrelationId: jest.fn().mockReturnValue('test-correlation-id'),
}));

describe('Metrics Collection', () => {
    beforeEach(() => {
        resetMetrics();
    });

    describe('Counters', () => {
        describe('incrementCounter', () => {
            it('should create and increment counter', () => {
                incrementCounter('test_counter');

                const metrics = getAllMetrics();
                expect(metrics.counters['test_counter'].value).toBe(1);
            });

            it('should increment existing counter', () => {
                incrementCounter('test_counter');
                incrementCounter('test_counter');
                incrementCounter('test_counter');

                const metrics = getAllMetrics();
                expect(metrics.counters['test_counter'].value).toBe(3);
            });

            it('should increment by custom value', () => {
                incrementCounter('test_counter', 10);

                const metrics = getAllMetrics();
                expect(metrics.counters['test_counter'].value).toBe(10);
            });

            it('should support labels', () => {
                incrementCounter('test_counter', 1, { env: 'test' });

                const metrics = getAllMetrics();
                const key = 'test_counter:env=test';
                expect(metrics.counters[key].value).toBe(1);
                expect(metrics.counters[key].labels).toEqual({ env: 'test' });
            });

            it('should handle multiple labels', () => {
                incrementCounter('test_counter', 1, { env: 'test', region: 'us-east' });

                const metrics = getAllMetrics();
                // Labels should be sorted alphabetically
                const key = 'test_counter:env=test,region=us-east';
                expect(metrics.counters[key].value).toBe(1);
            });
        });
    });

    describe('Gauges', () => {
        describe('setGauge', () => {
            it('should set gauge value', () => {
                setGauge('test_gauge', 42);

                const metrics = getAllMetrics();
                expect(metrics.gauges['test_gauge'].value).toBe(42);
            });

            it('should overwrite gauge value', () => {
                setGauge('test_gauge', 10);
                setGauge('test_gauge', 20);

                const metrics = getAllMetrics();
                expect(metrics.gauges['test_gauge'].value).toBe(20);
            });

            it('should support labels', () => {
                setGauge('test_gauge', 42, { type: 'memory' });

                const metrics = getAllMetrics();
                const key = 'test_gauge:type=memory';
                expect(metrics.gauges[key].value).toBe(42);
            });
        });

        describe('incrementGauge', () => {
            it('should increment gauge', () => {
                incrementGauge('test_gauge');

                const metrics = getAllMetrics();
                expect(metrics.gauges['test_gauge'].value).toBe(1);
            });

            it('should increment existing gauge', () => {
                setGauge('test_gauge', 10);
                incrementGauge('test_gauge', 5);

                const metrics = getAllMetrics();
                expect(metrics.gauges['test_gauge'].value).toBe(15);
            });
        });
    });

    describe('Histograms', () => {
        describe('recordHistogram', () => {
            it('should record histogram value', () => {
                recordHistogram('test_histogram', 100);

                const stats = getHistogramStats('test_histogram');
                expect(stats.count).toBe(1);
                expect(stats.sum).toBe(100);
                expect(stats.min).toBe(100);
                expect(stats.max).toBe(100);
            });

            it('should accumulate histogram values', () => {
                recordHistogram('test_histogram', 10);
                recordHistogram('test_histogram', 20);
                recordHistogram('test_histogram', 30);

                const stats = getHistogramStats('test_histogram');
                expect(stats.count).toBe(3);
                expect(stats.sum).toBe(60);
                expect(stats.avg).toBe(20);
                expect(stats.min).toBe(10);
                expect(stats.max).toBe(30);
            });

            it('should calculate percentiles', () => {
                for (let i = 1; i <= 100; i++) {
                    recordHistogram('test_histogram', i);
                }

                const stats = getHistogramStats('test_histogram');
                expect(stats.p50).toBe(50);
                expect(stats.p90).toBe(90);
                expect(stats.p95).toBe(95);
                expect(stats.p99).toBe(99);
            });

            it('should support labels', () => {
                recordHistogram('test_histogram', 100, { operation: 'read' });

                const stats = getHistogramStats('test_histogram', { operation: 'read' });
                expect(stats).not.toBeNull();
                expect(stats.count).toBe(1);
            });

            it('should return null for non-existent histogram', () => {
                const stats = getHistogramStats('nonexistent');
                expect(stats).toBeNull();
            });
        });
    });

    describe('getAllMetrics', () => {
        it('should return all metric types', () => {
            incrementCounter('counter');
            setGauge('gauge', 10);
            recordHistogram('histogram', 100);

            const metrics = getAllMetrics();

            expect(metrics).toHaveProperty('timestamp');
            expect(metrics).toHaveProperty('instanceId');
            expect(metrics).toHaveProperty('counters');
            expect(metrics).toHaveProperty('gauges');
            expect(metrics).toHaveProperty('histograms');
        });

        it('should include counter data', () => {
            incrementCounter('test_counter', 5);

            const metrics = getAllMetrics();
            expect(metrics.counters['test_counter']).toMatchObject({
                value: 5,
                labels: {},
            });
        });

        it('should include gauge data', () => {
            setGauge('test_gauge', 42);

            const metrics = getAllMetrics();
            expect(metrics.gauges['test_gauge']).toMatchObject({
                value: 42,
                labels: {},
            });
        });

        it('should include histogram stats', () => {
            recordHistogram('test_histogram', 100);

            const metrics = getAllMetrics();
            expect(metrics.histograms).toHaveProperty('test_histogram');
        });
    });

    describe('resetMetrics', () => {
        it('should clear all metrics', () => {
            incrementCounter('counter');
            setGauge('gauge', 10);
            recordHistogram('histogram', 100);

            resetMetrics();

            const metrics = getAllMetrics();
            expect(Object.keys(metrics.counters)).toHaveLength(0);
            expect(Object.keys(metrics.gauges)).toHaveLength(0);
            expect(Object.keys(metrics.histograms)).toHaveLength(0);
        });
    });

    // METRIC_NAMES constant value assertions are in metricsExtended.test.ts

    describe('Convenience Functions', () => {
        describe('Game tracking', () => {
            it('incrementCounter should increment games_started counter', () => {
                incrementCounter(METRIC_NAMES.GAMES_STARTED, 1, { roomCode: 'ROOM1' });

                const metrics = getAllMetrics();
                const key = 'games_started:roomCode=ROOM1';
                expect(metrics.counters[key].value).toBe(1);
            });

            it('incrementCounter should increment games_completed counter', () => {
                incrementCounter(METRIC_NAMES.GAMES_COMPLETED, 1, { roomCode: 'ROOM1', winner: 'red' });

                const metrics = getAllMetrics();
                const key = 'games_completed:roomCode=ROOM1,winner=red';
                expect(metrics.counters[key].value).toBe(1);
            });

            it('incrementCounter should increment cards_revealed counter', () => {
                incrementCounter(METRIC_NAMES.CARDS_REVEALED, 1, { roomCode: 'ROOM1', team: 'red', cardType: 'blue' });

                const metrics = getAllMetrics();
                const key = 'cards_revealed:cardType=blue,roomCode=ROOM1,team=red';
                expect(metrics.counters[key].value).toBe(1);
            });

            it('incrementCounter should increment clues_given counter', () => {
                incrementCounter(METRIC_NAMES.CLUES_GIVEN, 1, { roomCode: 'ROOM1', team: 'blue' });

                const metrics = getAllMetrics();
                const key = 'clues_given:roomCode=ROOM1,team=blue';
                expect(metrics.counters[key].value).toBe(1);
            });
        });

        describe('Room tracking', () => {
            it('incrementCounter should increment rooms_created counter', () => {
                incrementCounter(METRIC_NAMES.ROOMS_CREATED);

                const metrics = getAllMetrics();
                expect(metrics.counters['rooms_created'].value).toBe(1);
            });

            it('incrementCounter should increment rooms_joined counter', () => {
                incrementCounter(METRIC_NAMES.ROOMS_JOINED, 1, { roomCode: 'ROOM1' });

                const metrics = getAllMetrics();
                const key = 'rooms_joined:roomCode=ROOM1';
                expect(metrics.counters[key].value).toBe(1);
            });
        });

        describe('Error tracking', () => {
            it('incrementCounter should increment errors counter', () => {
                incrementCounter(METRIC_NAMES.ERRORS, 1, { errorCode: 'VALIDATION_ERROR', operation: 'createRoom' });

                const metrics = getAllMetrics();
                const key = 'errors:errorCode=VALIDATION_ERROR,operation=createRoom';
                expect(metrics.counters[key].value).toBe(1);
            });

            it('incrementCounter should increment rate_limit_hits counter', () => {
                incrementCounter(METRIC_NAMES.RATE_LIMIT_HITS, 1, { event: 'game:reveal' });

                const metrics = getAllMetrics();
                const key = 'rate_limit_hits:event=game:reveal';
                expect(metrics.counters[key].value).toBe(1);
            });
        });

        describe('Gauge updates', () => {
            it('setGauge should set active_rooms gauge', () => {
                setGauge(METRIC_NAMES.ACTIVE_ROOMS, 10);

                const metrics = getAllMetrics();
                expect(metrics.gauges['active_rooms'].value).toBe(10);
            });

            it('setGauge should set active_players gauge', () => {
                setGauge(METRIC_NAMES.ACTIVE_PLAYERS, 50);

                const metrics = getAllMetrics();
                expect(metrics.gauges['active_players'].value).toBe(50);
            });

            it('setGauge should set active_games gauge', () => {
                setGauge(METRIC_NAMES.ACTIVE_GAMES, 5);

                const metrics = getAllMetrics();
                expect(metrics.gauges['active_games'].value).toBe(5);
            });

            it('setGauge should set socket_connections gauge', () => {
                setGauge(METRIC_NAMES.SOCKET_CONNECTIONS, 100);

                const metrics = getAllMetrics();
                expect(metrics.gauges['socket_connections'].value).toBe(100);
            });
        });

        describe('Latency tracking', () => {
            it('recordHistogram should record operation latency', () => {
                recordHistogram(METRIC_NAMES.OPERATION_LATENCY, 50, { operation: 'createRoom' });

                const stats = getHistogramStats('operation_latency_ms', { operation: 'createRoom' });
                expect(stats).not.toBeNull();
                expect(stats.sum).toBe(50);
            });

            it('recordHistogram should record redis latency', () => {
                recordHistogram(METRIC_NAMES.REDIS_LATENCY, 5, { command: 'GET' });

                const stats = getHistogramStats('redis_latency_ms', { command: 'GET' });
                expect(stats).not.toBeNull();
                expect(stats.sum).toBe(5);
            });

            it('recordHistogram should record socket event latency', () => {
                recordHistogram(METRIC_NAMES.SOCKET_EVENT_LATENCY, 10, { event: 'game:reveal' });

                const stats = getHistogramStats('socket_event_latency_ms', { event: 'game:reveal' });
                expect(stats).not.toBeNull();
                expect(stats.sum).toBe(10);
            });
        });
    });
});

// Module scope (not a global script) so tsconfig.test.json type-checks each file in isolation.
export {};
