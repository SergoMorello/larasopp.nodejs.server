import Redis from "ioredis";
import Core from "./Core";
import type { TRedisConfig } from "./types";

export const DEFAULT_REDIS_CHANNEL = 'larasopp';
/** How long one XREAD waits for new entries before it is sent again. */
const STREAM_BLOCK_MS = 5000;
const STREAM_BATCH = 100;
const RETRY_MS = 1000;

/**
 * Receives Laravel's events from Redis. Redis is reached on a private network, so the messages carry no key:
 * whoever can write to this Redis can broadcast.
 *
 * - pubsub: ioredis reconnects and subscribes again by itself; what is published meanwhile is lost.
 * - stream: the server reads the stream from the last entry it saw, so after a lost connection to Redis it delivers
 *   what was added meanwhile. It starts at the end of the stream: after a restart of the server there is no socket
 *   to deliver older events to. Laravel trims the stream (MAXLEN).
 */
class RedisSubscriber extends Core {
	private readonly redis: Redis;
	public readonly channel: string;
	public readonly mode: 'pubsub' | 'stream';
	/** Resolves once the server listens: subscribed, or the end of the stream is known. */
	public readonly subscribed: Promise<void>;
	private down = false;
	private closed = false;

	constructor(options: TRedisConfig, private readonly onMessage: (message: string) => void) {
		super();
		this.channel = options.channel || DEFAULT_REDIS_CHANNEL;
		this.mode = options.mode === 'stream' ? 'stream' : 'pubsub';

		const { url, channel, mode, ...connection } = options;
		this.redis = url ? new Redis(url) : new Redis(connection);

		// Without a listener ioredis prints every failed reconnection: one line per outage is enough.
		this.redis.on('error', (e) => this.reportDown(e));
		this.redis.on('ready', () => {
			if (this.down) this.log.info('Redis connected again');
			this.down = false;
		});

		this.subscribed = this.mode === 'stream' ? this.startStream() : this.startPubSub();
		// The server keeps working over its other transports meanwhile: the failure is logged, not thrown.
		this.subscribed.catch((e) => this.log.error(`Redis subscribe error: ${String(e)}`));
	}

	private reportDown(e: unknown) {
		if (this.down || this.closed) return;
		this.down = true;
		this.log.error(`Redis error: ${e instanceof Error ? e.message : String(e)}`);
	}

	private async startPubSub() {
		this.redis.on('message', (_channel: string, message: string) => this.onMessage(message));
		await this.redis.subscribe(this.channel);
		this.log.info(`Redis: listening to "${this.channel}"`);
	}

	private async startStream() {
		const last = await this.redis.xrevrange(this.channel, '+', '-', 'COUNT', 1);
		const lastId = last.length ? last[0][0] : '0-0';
		this.log.info(`Redis: reading stream "${this.channel}" after ${lastId}`);
		void this.readStream(lastId);
	}

	/** XREAD blocks the connection: this one does nothing else. */
	private async readStream(lastId: string) {
		while (!this.closed) {
			try {
				const result = await this.redis.xread('COUNT', STREAM_BATCH, 'BLOCK', STREAM_BLOCK_MS, 'STREAMS', this.channel, lastId);
				for (const [, entries] of result ?? []) {
					for (const [id, fields] of entries) {
						lastId = id;
						const index = fields.indexOf('data');
						if (index !== -1 && fields[index + 1]) this.onMessage(fields[index + 1]);
					}
				}
			}catch(e){
				if (this.closed) return;
				this.reportDown(e);
				await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
			}
		}
	}

	public async close() {
		this.closed = true;
		// QUIT would wait for a blocked XREAD to return.
		this.redis.disconnect();
	}
}

export default RedisSubscriber;
