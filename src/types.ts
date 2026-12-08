export type TConfig = {
	key: string;
	host?: string;
	port: number;
	appHost: string;
	debug?: boolean;
	log?: boolean;
	logPath?: string;
	/** Interval in ms to ping clients and drop dead connections, 0 disables it. Default 30000. */
	heartbeat?: number;
	/** Time in ms a new socket has to send its token. Default 10000. */
	authTimeout?: number;
	/** Interval in ms to check again the users and their private and presence channels, 0 disables it. Default 300000. */
	reauth?: number;
	ssl?: {
		cert?: string;
		key?: string;
		ca?: string;
	};
	/** Laravel publishes its events to Redis instead of opening a WebSocket for each one. Absent: WebSocket only. */
	redis?: TRedisConfig;
	/** Laravel writes its events to a Unix socket or a TCP port kept open between requests. Absent: not listened to. */
	socket?: TSocketConfig;
};

export type TSocketConfig = {
	/** Path of a Unix socket, e.g. "/run/larasopp/larasopp.sock". Takes precedence over host and port. */
	path?: string;
	/** Permissions of the Unix socket file as an octal string, e.g. "0660", so that PHP-FPM's user can write to it. */
	mode?: string;
	/** TCP address, default 127.0.0.1. */
	host?: string;
	/** TCP port, default 3002. */
	port?: number;
};

export type TRedisConfig = {
	/** "redis://user:password@host:6379/0"; takes precedence over host, port, password and db. */
	url?: string;
	host?: string;
	port?: number;
	username?: string;
	password?: string;
	db?: number;
	/**
	 * The Redis channel Laravel publishes to (or the stream key in "stream" mode), prefix included: phpredis and
	 * predis put the connection's "options.prefix" (config/database.php) before it. Default "larasopp".
	 */
	channel?: string;
	/**
	 * "pubsub" (default): PUBLISH/SUBSCRIBE, events published while the server is disconnected from Redis are lost.
	 * "stream": XADD/XREAD, the server catches up on what it missed while it was disconnected from Redis.
	 */
	mode?: 'pubsub' | 'stream';
};

/** Who receives a message a client sends: everyone and Laravel ("public"), the other subscribers only ("protected"), or Laravel only ("private"). */
export type TPermission = 'private' | 'public' | 'protected';

/**
 * Who may subscribe, given apart from the channel name: anyone ("public"), users Laravel allows ("private"),
 * the same with a members list ("presence"). The same name with two access modifiers is two channels.
 */
export type TChannelAccess = 'public' | 'private' | 'presence';

export const CHANNEL_ACCESS: readonly TChannelAccess[] = ['public', 'private', 'presence'];

/** The access modifier of a message: absent is "public", anything unknown is undefined. */
export function parseAccess(value: unknown): TChannelAccess | undefined {
	if (value === undefined || value === null) return 'public';
	return CHANNEL_ACCESS.includes(value as TChannelAccess) ? value as TChannelAccess : undefined;
}

export type TUser = {
	id?: string | number;
	[key: string]: unknown;
};

export type TMember = {
	id: string | number;
	[key: string]: unknown;
};

/**
 * Laravel's answer: "ok" with data, "denied" (401/403: the token or the access is refused)
 * or "error" (Laravel is down or answered something else: nothing is known).
 */
export type THttpResult =
	| { status: 'ok'; data: Record<string, unknown> }
	| { status: 'denied' }
	| { status: 'error' };
