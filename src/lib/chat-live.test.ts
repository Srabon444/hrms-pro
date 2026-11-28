import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invalidate = vi.fn(async () => undefined);
vi.mock('$app/navigation', () => ({ invalidate }));

class FakeSource {
	static last: FakeSource;
	onmessage: ((e: { data: string }) => void) | null = null;
	closed = false;
	constructor(public url: string) {
		FakeSource.last = this;
	}
	close() {
		this.closed = true;
	}
	emit(channel: string) {
		this.onmessage?.({ data: JSON.stringify({ channel }) });
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('EventSource', FakeSource);
	invalidate.mockClear();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('liveChat', () => {
	it('opens the tenant stream and reloads once for a burst of wanted events', async () => {
		const { liveChat, CHAT_LIVE } = await import('./chat-live');
		const stop = liveChat('acme', (c) => c === 'a');
		expect(FakeSource.last.url).toBe('/t/acme/chat/stream');
		FakeSource.last.emit('b');
		vi.advanceTimersByTime(1000);
		expect(invalidate).not.toHaveBeenCalled();
		FakeSource.last.emit('a');
		FakeSource.last.emit('a');
		FakeSource.last.emit('a');
		vi.advanceTimersByTime(1000);
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith(CHAT_LIVE);
		FakeSource.last.emit('a');
		stop();
		vi.advanceTimersByTime(1000);
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(FakeSource.last.closed).toBe(true);
	});
});
