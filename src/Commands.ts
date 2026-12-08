import { timingSafeEqual } from "crypto";
import channels from "./Channels";
import { parseAccess } from "./types";

/** Header Laravel sends its key in: it is not put in the URL, which ends up in proxy logs. */
export const KEY_HEADER = 'x-larasopp-key';

export function keyMatches(expectedKey: string, key: unknown) {
	if (!expectedKey || typeof key !== 'string') return false;
	const expected = Buffer.from(expectedKey);
	const given = Buffer.from(key);
	return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Hands events from Laravel to the subscribers. Every transport carries the same JSON: one event
 * `{ channel, access?, event, message, socket? }` (access: "public" when absent), or several at once as `{ events: [...] }`
 * (one per channel of a broadcast). Malformed events are skipped.
 */
export function dispatchCommand(data: unknown) {
	if (!data || typeof data !== 'object') return;
	const events = Array.isArray((data as { events?: unknown }).events) ? (data as { events: unknown[] }).events : [data];
	events.forEach(dispatchEvent);
}

function dispatchEvent(data: any) {
	if (!data || typeof data !== 'object') return;
	if (typeof data.channel !== 'string' || !data.channel || !data.event || !('message' in data)) return;
	const access = parseAccess(data.access);
	if (!access) return;

	channels.findChannel(data.channel, access)?.broadcast(
		data.event,
		data.message,
		typeof data.socket === 'string' ? data.socket : undefined
	);
}
