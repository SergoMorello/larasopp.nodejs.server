import WebSocket, { WebSocketServer } from "ws";
import Https from "https";
import FS from "fs";
import { timingSafeEqual } from "crypto";
import type { IncomingMessage } from "http";
import Core from "./Core";
import Client from "./Client";
import channels from "./Channels";

/** Header Laravel sends its key in: it is not put in the URL, which ends up in proxy logs. */
export const KEY_HEADER = 'x-larasopp-key';

class Server extends Core {
	private wss: WebSocketServer;
	private httpsServer?: Https.Server;
	private alive = new WeakSet<WebSocket>();
	private clients = new Set<Client>();
	/** Resolves once the server accepts connections. */
	public readonly listening: Promise<void>;
	private resolveListening!: () => void;

	constructor() {
		super();
		this.listening = new Promise((resolve) => this.resolveListening = resolve);

		if (this.config.ssl) {
			const server = Https.createServer({
				cert: this.config.ssl.cert ? FS.readFileSync(this.config.ssl.cert) : undefined,
				key: this.config.ssl.key ? FS.readFileSync(this.config.ssl.key) : undefined,
				ca: this.config.ssl.ca ? FS.readFileSync(this.config.ssl.ca) : undefined
			});

			this.wss = new WebSocketServer({
				server
			});

			this.httpsServer = server;
			server.on('error', (e) => this.fatal(e));
			server.listen(this.config.port, this.config.host, () => {
				this.log.info('listening...');
				this.resolveListening();
			});
		}else{
			this.wss = new WebSocketServer({
				port: this.config.port,
				host: this.config.host
			});
			this.wss.on('listening', () => {
				this.log.info('listening...');
				this.resolveListening();
			});
		}

		this.run();
	}

	/** The port actually listened on: the configured one, or the one the system chose for port 0. */
	public get port(): number {
		const address = (this.httpsServer ?? this.wss).address();
		return typeof address === 'object' && address ? address.port : this.config.port;
	}

	/** Closes every socket and stops listening. */
	public async close(): Promise<void> {
		this.wss.clients.forEach((ws) => ws.terminate());
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
		if (this.httpsServer) await new Promise<void>((resolve) => this.httpsServer!.close(() => resolve()));
	}

	private fatal(e: Error) {
		this.log.error(`Server error: ${e.message}`);
		process.exit(1);
	}

	private run() {
		this.log.info('Larasopp Server');
		this.log.info(`SSL: ${(this.config.ssl ? true : false)}`);
		this.log.info(`Host: ${(this.config.host ?? '0.0.0.0')}`);
		this.log.info(`Port: ${this.config.port}`);
		this.log.info(`Api Host: ${this.config.appHost}`);

		this.wss.on('error', (e) => this.fatal(e));

		this.wss.on('connection', (ws, request) => {
			this.log.debug(`New connect, ip: ${request.socket.remoteAddress}`);

			// Without a listener an "error" event (a malformed frame, a reset connection) would crash the process.
			ws.on('error', (e) => this.log.debug(`WS error: ${e.message}`));
			this.alive.add(ws);
			ws.on('pong', () => this.alive.add(ws));

			const key = request.headers[KEY_HEADER];
			if (key !== undefined) {
				this.connectControll(ws, Array.isArray(key) ? key[0] : key);
			}else{
				this.connectClient(ws, request);
			}
		});

		this.startHeartbeat();
		this.startReauth();
	}

	/** Pings every socket and drops those that did not answer the previous ping: a phone that lost its network never sends a close frame. */
	private startHeartbeat() {
		if (!this.config.heartbeat) return;
		const timer = setInterval(() => {
			this.wss.clients.forEach((ws) => {
				if (!this.alive.has(ws)) {
					ws.terminate();
					return;
				}
				this.alive.delete(ws);
				ws.ping();
			});
		}, this.config.heartbeat);
		this.wss.on('close', () => clearInterval(timer));
	}

	/**
	 * Access is not granted forever: the token can expire and the user can lose a channel.
	 * Every "reauth" ms the users and their private and presence channels are checked again, a few sockets at a time.
	 */
	private startReauth() {
		if (!this.config.reauth) return;
		let running = false;
		const timer = setInterval(async () => {
			if (running) return;
			running = true;
			try {
				const clients = [...this.clients];
				const concurrency = 10;
				for (let i = 0; i < clients.length; i += concurrency) {
					await Promise.all(clients.slice(i, i + concurrency).map((client) => this.reauthClient(client)));
				}
			}finally{
				running = false;
			}
		}, this.config.reauth);
		this.wss.on('close', () => clearInterval(timer));
	}

	private async reauthClient(client: Client) {
		// A socket still waiting for its token is handled by authTimeout.
		if (!client.isOpen || !client.isAuthenticated) return;
		const result = await client.authenticate();
		if (result === 'denied') {
			client.error('auth fail');
			client.disconnect(1008, 'auth fail');
			return;
		}
		await channels.revalidate(client);
	}

	private keyMatches(key: string) {
		if (!this.config.key) return false;
		const expected = Buffer.from(this.config.key);
		const given = Buffer.from(key);
		return expected.length === given.length && timingSafeEqual(expected, given);
	}

	private connectControll(ws: WebSocket, key: string) {
		if (!this.keyMatches(key)) {
			this.log.warn('control connection with a wrong key');
			ws.close(1008, 'wrong key');
			return;
		}
		this.log.debug('control connection');

		ws.on('message', (val) => {
			try {
				const message = val.toString();
				this.log.debug(`command message: ${message}`);
				const data = JSON.parse(message);
				if (typeof data.channel !== 'string' || !data.channel || !data.event || !('message' in data)) return;

				// larasopp/larasopp 1.x sent the name without its prefix and the type apart.
				let name: string = data.channel;
				if ((data.type === 'private' || data.type === 'presence') && !name.startsWith(`${data.type}-`)) {
					name = `${data.type}-${name}`;
				}

				const channel = channels.findChannel(name);
				if (!channel) return;
				channel.broadcast(JSON.stringify({
					channel: name,
					event: data.event,
					message: data.message
				}), data.socket);
			}catch(e){
				this.log.error(String(e));
			}
		});
	}

	/**
	 * The token comes in the first message, not in the URL: URLs end up in proxy logs.
	 * A socket that does not send it in time is closed.
	 */
	private connectClient(ws: WebSocket, request: IncomingMessage) {
		if (/[?&/]token=/.test(request.url ?? '')) {
			ws.close(1008, 'send the token in the first message, not in the URL');
			return;
		}

		const client = new Client(ws);
		const timer = setTimeout(() => {
			if (!client.isAuthenticated) client.disconnect(1008, 'auth timeout');
		}, this.config.authTimeout);

		ws.on('close', () => {
			clearTimeout(timer);
			this.clients.delete(client);
			channels.unsubscribeAll(client);
			this.log.debug(`Disconnected: ${client.socketId}`);
		});

		// Messages are handled one after another: a trigger sent right after a subscribe
		// must find the client in the channel, though authorizing it takes an HTTP request.
		let queue = Promise.resolve();
		ws.on('message', (val) => {
			queue = queue.then(() => this.handleClientMessage(client, val.toString()));
		});

		this.clients.add(client);
	}

	private async handleClientMessage(client: Client, message: string) {
		try {
			const data = JSON.parse(message);
			this.log.debug(`client message: ${client.socketId}`);

			if (typeof data.token === 'string' && data.token) {
				if (!await this.setToken(client, data.token)) return;
			}

			if (!client.isAuthenticated) {
				client.error('send the token first');
				return;
			}

			if (data.me === true) client.event('__SYSTEM', 'user', client.getUser());

			if (data.me === 'refresh') {
				await client.authenticate();
				client.event('__SYSTEM', 'user-refresh', client.getUser());
			}

			if (typeof data.subscribe === 'string' && data.subscribe) {
				await channels.subscribe(data.subscribe, client);
			}

			if (typeof data.unsubscribe === 'string' && data.unsubscribe) {
				channels.unsubscribe(data.unsubscribe, client);
			}

			if (typeof data.channel === 'string' && data.event && 'message' in data && data.type) {
				const channel = channels.findChannel(data.channel);
				if (channel) {
					channel.message(data.event, data.message, data.type, client);
				}else{
					client.error('not subscribed', data.channel);
				}
			}
		}catch(e){
			this.log.error(String(e));
		}
	}

	/**
	 * The first token identifies the socket. A later one may belong to another user: then the socket leaves its
	 * channels and gets a new "ready", on which the client library subscribes again under the new user;
	 * for the same user its private and presence channels are checked again.
	 */
	private async setToken(client: Client, token: string) {
		const first = !client.isAuthenticated;
		const previous = client.getUser();
		client.setToken(token);
		const result = await client.authenticate();

		if (result !== 'ok') {
			client.error(result === 'denied' ? 'auth fail' : 'auth unavailable, try again');
			client.disconnect(result === 'denied' ? 1008 : 1013, 'auth fail');
			this.log.debug(`client auth fail: ${client.socketId}`);
			return false;
		}

		if (first) {
			this.log.debug(`client id: ${client.socketId}`);
			client.sendReady();
		}else if (previous?.id !== client.getUser()?.id) {
			channels.unsubscribeAll(client);
			client.sendReady();
		}else{
			await channels.revalidate(client);
		}
		return true;
	}

};

export default Server;
