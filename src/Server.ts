import WebSocket, { WebSocketServer } from "ws";
import Http, { type IncomingMessage, type ServerResponse } from "http";
import Https from "https";
import FS from "fs";
import Core from "./Core";
import Client from "./Client";
import channels from "./Channels";
import RedisSubscriber from "./RedisSubscriber";
import SocketListener from "./SocketListener";
import { KEY_HEADER, dispatchCommand, keyMatches } from "./Commands";
import { parseAccess } from "./types";

export { KEY_HEADER };

/** Path Laravel POSTs its events to with the "http" transport. */
export const EVENTS_PATH = '/events';
/** Largest body accepted on EVENTS_PATH. */
const MAX_BODY = 10 * 1024 * 1024;

class Server extends Core {
	private wss: WebSocketServer;
	private httpServer: Http.Server | Https.Server;
	private alive = new WeakSet<WebSocket>();
	private clients = new Set<Client>();
	private redis?: RedisSubscriber;
	private socket?: SocketListener;
	/** Resolves once the server accepts connections and, with "redis" or "socket" set, listens to them too. */
	public readonly listening: Promise<void>;
	private resolveListening!: () => void;

	constructor() {
		super();
		const wsListening = new Promise<void>((resolve) => this.resolveListening = resolve);

		if (this.config.redis) {
			this.redis = new RedisSubscriber(this.config.redis, (message) => this.handleCommand(message));
		}
		if (this.config.socket) {
			this.socket = new SocketListener(this.config.socket);
		}
		this.listening = Promise.all([wsListening, this.redis?.subscribed, this.socket?.listening]).then(() => undefined);

		// One HTTP(S) server for the sockets (upgrade) and for Laravel's POST /events.
		this.httpServer = this.config.ssl
			? Https.createServer({
				cert: this.config.ssl.cert ? FS.readFileSync(this.config.ssl.cert) : undefined,
				key: this.config.ssl.key ? FS.readFileSync(this.config.ssl.key) : undefined,
				ca: this.config.ssl.ca ? FS.readFileSync(this.config.ssl.ca) : undefined
			})
			: Http.createServer();
		this.httpServer.on('request', (req, res) => this.handleHttpRequest(req, res));
		this.httpServer.on('error', (e) => this.fatal(e));
		this.wss = new WebSocketServer({ server: this.httpServer });
		this.httpServer.listen(this.config.port, this.config.host, () => {
			this.log.info('listening...');
			this.resolveListening();
		});

		this.run();
	}

	/** The port actually listened on: the configured one, or the one the system chose for port 0. */
	public get port(): number {
		const address = this.httpServer.address();
		return typeof address === 'object' && address ? address.port : this.config.port;
	}

	/** Closes every socket and stops listening. */
	public async close(): Promise<void> {
		this.wss.clients.forEach((ws) => ws.terminate());
		await new Promise<void>((resolve) => this.wss.close(() => resolve()));
		this.httpServer.closeAllConnections?.();
		await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
		await this.redis?.close();
		await this.socket?.close();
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
		this.log.info(`Redis: ${this.redis ? `${this.redis.mode} "${this.redis.channel}"` : false}`);
		this.log.info(`Socket: ${this.socket ? this.socket.address : false}`);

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

	/**
	 * Laravel's "http" transport: POST /events with the key in X-Larasopp-Key and the events as JSON.
	 * Anything else that is not a WebSocket upgrade gets 426, as the ws library answers on its own.
	 */
	private handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
		const reply = (status: number, data: object) => {
			res.writeHead(status, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify(data));
		};

		const path = (req.url ?? '').split('?')[0];
		if (path !== EVENTS_PATH) {
			res.writeHead(426, { 'Content-Type': 'text/plain' });
			res.end('Upgrade Required');
			return;
		}
		if (req.method !== 'POST') return reply(405, { ok: false, error: 'POST only' });
		if (!keyMatches(this.config.key, req.headers[KEY_HEADER])) {
			this.log.warn('events request with a wrong key');
			return reply(401, { ok: false, error: 'wrong key' });
		}

		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reply(413, { ok: false, error: 'too large' });
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (res.headersSent) return;
			const body = Buffer.concat(chunks).toString();
			this.log.debug(`command message: ${body}`);
			let data: unknown;
			try {
				data = JSON.parse(body);
			}catch(e){
				return reply(400, { ok: false, error: 'invalid JSON' });
			}
			dispatchCommand(data);
			reply(200, { ok: true });
		});
	}

	private connectControll(ws: WebSocket, key: string) {
		if (!keyMatches(this.config.key, key)) {
			this.log.warn('control connection with a wrong key');
			ws.close(1008, 'wrong key');
			return;
		}
		this.log.debug('control connection');

		ws.on('message', (val) => this.handleCommand(val.toString()));
	}

	/** Events from Laravel over a control connection or Redis. */
	private handleCommand(message: string) {
		try {
			this.log.debug(`command message: ${message}`);
			dispatchCommand(JSON.parse(message));
		}catch(e){
			this.log.error(String(e));
		}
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

			if (data.me === true) client.system('user', client.getUser());

			if (data.me === 'refresh') {
				await client.authenticate();
				client.system('user-refresh', client.getUser());
			}

			// The access modifier comes apart from the name, "public" when absent.
			const access = parseAccess(data.access);
			const name = data.subscribe ?? data.unsubscribe ?? data.channel;
			if (!access) {
				if (typeof name === 'string') client.error(`unknown access "${data.access}", use public, private or presence`, { name, access: data.access });
				return;
			}

			if (typeof data.subscribe === 'string' && data.subscribe) {
				await channels.subscribe(data.subscribe, access, client);
			}

			if (typeof data.unsubscribe === 'string' && data.unsubscribe) {
				channels.unsubscribe(data.unsubscribe, access, client);
			}

			if (typeof data.channel === 'string' && data.event && 'message' in data) {
				const permission = data.permission ?? 'public';
				if (!['public', 'protected', 'private'].includes(permission)) {
					client.error(`unknown permission "${permission}", use public, protected or private`, { name: data.channel, access });
					return;
				}
				const channel = channels.findChannel(data.channel, access);
				if (channel) {
					channel.message(data.event, data.message, permission, client);
				}else{
					client.error('not subscribed', { name: data.channel, access });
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
