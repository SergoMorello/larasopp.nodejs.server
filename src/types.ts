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
};

/** Who receives a message a client sends: everyone and Laravel, the other subscribers only, or Laravel only. */
export type TChannelAccess = 'private' | 'public' | 'protected';

/** Set by the channel name prefix, as in Laravel Echo: "private-…", "presence-…", anything else is public. */
export type TChannelKind = 'public' | 'private' | 'presence';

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
