import { invalidate } from '$app/navigation';

export const CHAT_LIVE = 'chat:live';

export function liveChat(slug: string, wanted: (channel: string) => boolean) {
	const source = new EventSource(`/t/${slug}/chat/stream`);
	let pending: ReturnType<typeof setTimeout> | undefined;
	source.onmessage = (e: MessageEvent<string>) => {
		const { channel } = JSON.parse(e.data) as { channel: string };
		if (pending || !wanted(channel)) return;
		pending = setTimeout(() => {
			pending = undefined;
			void invalidate(CHAT_LIVE);
		}, 400);
	};
	return () => {
		clearTimeout(pending);
		source.close();
	};
}
