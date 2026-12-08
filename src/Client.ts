import WebSocket from "ws";
import Http from "./Http";
import { randomUUID } from "crypto";
import type { TChannelAccess, TMember, TUser } from "./types";
import Core from "./Core";

export type TChannelRef = { name: string; access: TChannelAccess };

export type TChannelAuth =
	| { status: 'ok'; member?: TMember }
	| { status: 'denied' }
	| { status: 'error' };

class Client extends Core {
	private readonly ws: WebSocket;
	public readonly socketId: string;
	private http: Http;
	private user?: TUser;
	/** Keys (access and name, Channel.key) of the channels the socket is in. */
	public readonly channels = new Set<string>();

	constructor(ws: WebSocket) {
		super();
		this.ws = ws;
		this.socketId = randomUUID();
		this.http = new Http(this.socketId);
	}

	public get isOpen() {
		return this.ws.readyState === WebSocket.OPEN;
	}

	public get isAuthenticated() {
		return this.user !== undefined;
	}

	public getUser() {
		return this.user;
	}

	public setToken(token: string) {
		this.http.setToken(token);
	}

	/**
	 * Asks Laravel who owns the token. On "error" (Laravel unreachable) the user known before is kept,
	 * so an outage of the app does not drop every socket.
	 */
	public async authenticate(): Promise<'ok' | 'denied' | 'error'> {
		const result = await this.http.userAuth();
		if (result.status === 'ok') this.user = result.data as TUser;
		return result.status;
	}

	/** Asks Laravel whether the user may listen to a private or presence channel. */
	public async authChannel(channel: string, access: TChannelAccess): Promise<TChannelAuth> {
		const result = await this.http.auth(channel, access);
		if (result.status !== 'ok') return result;
		if (result.data.success === false) return { status: 'denied' };

		const channelData = result.data.channel_data as { user_id?: string | number; user_info?: Record<string, unknown> } | undefined;
		if (access !== 'presence') return { status: 'ok' };

		const id = channelData?.user_info?.id ?? channelData?.user_id;
		if (id === undefined || id === null) return { status: 'denied' };
		return { status: 'ok', member: { ...(channelData?.user_info ?? {}), id } as TMember };
	}

	/** Tells the socket it is identified: the client library then (re)subscribes to its channels. */
	public sendReady() {
		this.send({
			socket_id: this.socketId
		});
	}

	public disconnect(code?: number, reason?: string) {
		this.ws.close(code, reason);
	}

	public send(message: string | object) {
		if (!this.isOpen) return;
		try {
			const sendMessage = typeof message === 'string' ? message : JSON.stringify(message);
			this.log.debug('WS message: ' + sendMessage);
			this.ws.send(sendMessage);
		}catch(e){
			this.log.error(`WS send error: ${String(e)}`);
		}
	}

	/** An error of the socket, or of a channel when given. */
	public error(message: string, channel?: TChannelRef) {
		this.send({
			type: 'error',
			...(channel ? { channel: channel.name, access: channel.access } : {}),
			message
		});
	}

	public event(channel: TChannelRef, event: string, message: unknown) {
		this.send({
			channel: channel.name,
			access: channel.access,
			event,
			message
		});
	}

	/** A message of the server itself (the user), on no channel. */
	public system(event: string, message: unknown) {
		this.send({
			channel: '__SYSTEM',
			event,
			message
		});
	}

	/** Hands a client event to Laravel: LarasoppEvent::listen() receives it. */
	public notifyServer(channel: TChannelRef, event: string, message: unknown) {
		this.http.trigger(channel.name, channel.access, event, message);
	}
}

export default Client;
