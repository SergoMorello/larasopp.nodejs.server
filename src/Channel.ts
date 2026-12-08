import Client from "./Client";
import Core from "./Core";
import type { TChannelAccess, TMember, TPermission } from "./types";

type TPresenceMember = {
	info: TMember;
	sockets: Set<Client>;
};

/** Events clients may send to each other, as Laravel Echo's whisper. Anything else comes from Laravel only. */
export const CLIENT_EVENT_PREFIX = 'client-';

class Channel extends Core {
	public readonly name: string;
	public readonly access: TChannelAccess;
	/** Identifies the channel: the same name with another access modifier is another channel. */
	public readonly key: string;
	private clients: Set<Client>;
	private members = new Map<string, TPresenceMember>();
	private memberOf = new Map<Client, string>();
	/** Subscriptions waiting for Laravel to authorize them: the channel must not be dropped meanwhile. */
	private pending = 0;

	public static key(name: string, access: TChannelAccess) {
		return `${access}:${name}`;
	}

	constructor(name: string, access: TChannelAccess) {
		super();
		this.name = name;
		this.access = access;
		this.key = Channel.key(name, access);
		this.clients = new Set();
	}

	public get isGuarded() {
		return this.access !== 'public';
	}

	public get isEmpty() {
		return this.clients.size === 0 && this.pending === 0;
	}

	public getClients() {
		return this.clients;
	}

	public hasClient(client: Client) {
		return this.clients.has(client);
	}

	public async subscribe(client: Client) {
		if (this.hasClient(client)) return;

		let member: TMember | undefined;
		if (this.isGuarded) {
			++this.pending;
			let result;
			try {
				result = await client.authChannel(this.name, this.access);
			}finally{
				--this.pending;
			}
			if (result.status !== 'ok') {
				client.error(result.status === 'denied' ? 'subscription denied' : 'subscription failed, try again', this);
				return;
			}
			if (this.hasClient(client) || !client.isOpen) return;
			member = result.member;
		}

		this.clients.add(client);
		client.channels.add(this.key);
		if (this.access === 'presence' && member) this.join(client, member);
		this.log.debug(`client subscribe: ${client.socketId} ${this.key}`);
	}

	public unsubscribe(client: Client) {
		if (!this.clients.delete(client)) return;
		client.channels.delete(this.key);
		if (this.access === 'presence') this.leave(client);
		this.log.debug(`client unsubscribe: ${client.socketId} ${this.key}`);
	}

	/** Checks the access again: a socket whose access was revoked leaves the channel. Laravel unreachable changes nothing. */
	public async revalidate(client: Client) {
		if (!this.isGuarded || !this.hasClient(client)) return;
		const result = await client.authChannel(this.name, this.access);
		if (result.status === 'denied' && this.hasClient(client)) {
			this.unsubscribe(client);
			client.error('access revoked', this);
		}
	}

	/**
	 * Presence: one member per user, however many sockets it has. The others hear of a user joining with its first
	 * socket and leaving with its last; the newcomer gets the list of the others.
	 */
	private join(client: Client, member: TMember) {
		const id = String(member.id);
		this.memberOf.set(client, id);

		const here = [...this.members.entries()].filter(([memberId]) => memberId !== id).map(([, item]) => item.info);
		client.event(this, '__HERE', here);

		const existing = this.members.get(id);
		if (existing) {
			existing.sockets.add(client);
			existing.info = member;
			return;
		}
		this.members.set(id, { info: member, sockets: new Set([client]) });
		this.clients.forEach((other) => {
			if (this.memberOf.get(other) !== id) other.event(this, '__JOIN', member);
		});
	}

	private leave(client: Client) {
		const id = this.memberOf.get(client);
		this.memberOf.delete(client);
		if (id === undefined) return;
		const member = this.members.get(id);
		if (!member) return;
		member.sockets.delete(client);
		if (member.sockets.size) return;
		this.members.delete(id);
		this.clients.forEach((other) => other.event(this, '__LEAVE', member.info));
	}

	/** An event from Laravel. */
	public broadcast(event: string, message: unknown, exceptSocketId?: string) {
		const payload = JSON.stringify({ channel: this.name, access: this.access, event, message });
		this.clients.forEach((client) => {
			if (exceptSocketId && client.socketId === exceptSocketId) return;
			client.send(payload);
		});
	}

	/** An event from a client. */
	public message(event: string, message: unknown, permission: TPermission, client: Client) {
		if (!this.hasClient(client)) {
			client.error('not subscribed', this);
			return;
		}
		if (typeof event !== 'string' || event.startsWith('__')) {
			client.error(`event "${event}" is reserved`, this);
			return;
		}

		if (permission === 'private') {
			client.notifyServer(this, event, message);
			return;
		}

		if (!event.startsWith(CLIENT_EVENT_PREFIX)) {
			client.error(`events sent to other clients must start with "${CLIENT_EVENT_PREFIX}": "${event}"`, this);
			return;
		}

		this.clients.forEach((other) => {
			if (other !== client) other.event(this, event, message);
		});
		if (permission === 'public') {
			client.event(this, event, message);
			client.notifyServer(this, event, message);
		}
	}
};

export default Channel;
