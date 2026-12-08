import http from "http";
import net, { type AddressInfo } from "net";
import { spawn, spawnSync } from "child_process";
import Redis from "ioredis";
import WebSocket from "ws";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type TUser = { id: number; name: string; email: string };

/**
 * Stands in for Laravel's /broadcasting/* routes.
 * - connect: the user of the bearer token; an unknown token is redirected to the login page, as a web guard does;
 * - auth: private channels are allowed unless their name contains "forbidden" or the access was revoked
 *   (`revoked` holds "userId:access:name"), presence channels answer channel_data;
 * - trigger: recorded in `triggers`.
 * `down` makes every route answer 500.
 */
export class FakeLaravel {
	public users = new Map<string, TUser>([
		['token-ann', { id: 1, name: 'Ann', email: 'ann@example.com' }],
		['token-bob', { id: 2, name: 'Bob', email: 'bob@example.com' }],
		['token-cid', { id: 3, name: 'Cid', email: 'cid@example.com' }],
	]);
	public revoked = new Set<string>();
	public triggers: Record<string, unknown>[] = [];
	public requests: { path: string; key?: string }[] = [];
	public down = false;
	private server = http.createServer((req, res) => this.handle(req, res));

	public async start() {
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	public async stop() {
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private handle(req: http.IncomingMessage, res: http.ServerResponse) {
		let body = '';
		req.on('data', (chunk) => body += chunk);
		req.on('end', () => {
			const json = (status: number, data: unknown) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(data));
			};
			const path = req.url ?? '';
			this.requests.push({ path, key: req.headers['controll-key'] as string | undefined });
			if (this.down) return json(500, { message: 'Server Error' });

			const token = (req.headers.authorization ?? '').replace('Bearer ', '');
			const user = this.users.get(token);
			if (!user) {
				res.writeHead(302, { Location: '/login' });
				return res.end('<html>login</html>');
			}
			const data = body ? JSON.parse(body) : {};

			if (path === '/broadcasting/connect') return json(200, user);
			if (path === '/broadcasting/trigger') {
				this.triggers.push({ user: user.id, ...data });
				return json(200, {});
			}
			if (path === '/broadcasting/auth') {
				const { channel, access } = data as { channel: string; access: string };
				if (channel.includes('forbidden') || this.revoked.has(`${user.id}:${access}:${channel}`)) return json(403, { message: 'Forbidden' });
				if (access === 'presence') {
					return json(200, { success: true, channel_data: { user_id: user.id, user_info: { id: user.id, name: user.name } } });
				}
				if (access === 'private') return json(200, { success: true });
				return json(403, {});
			}
			json(404, {});
		});
	}
}

type TMessage = Record<string, any>;

/** A raw socket speaking the protocol, recording what it receives. */
export class TestSocket {
	public readonly messages: TMessage[] = [];
	public socketId?: string;
	public closed: Promise<{ code: number; reason: string }>;
	private ws: WebSocket;

	constructor(url: string, headers?: Record<string, string>) {
		this.ws = new WebSocket(url, { headers });
		this.ws.on('message', (data) => this.messages.push(JSON.parse(data.toString())));
		this.ws.on('error', () => {});
		this.closed = new Promise((resolve) => this.ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
	}

	/** Connects and identifies with the token, resolving once the server answered socket_id. */
	public static async connect(port: number, token: string) {
		const socket = new TestSocket(`ws://127.0.0.1:${port}`);
		await socket.opened();
		socket.send({ token });
		const ready = await socket.waitFor((m) => 'socket_id' in m);
		socket.socketId = ready.socket_id;
		return socket;
	}

	public opened() {
		return new Promise<void>((resolve, reject) => {
			if (this.ws.readyState === WebSocket.OPEN) return resolve();
			this.ws.once('open', () => resolve());
			this.ws.once('close', () => reject(new Error('closed before opening')));
		});
	}

	public send(message: TMessage) {
		this.ws.send(JSON.stringify(message));
	}

	public async subscribe(channel: string, access?: string) {
		this.send({ subscribe: channel, ...(access ? { access } : {}) });
		await sleep(60);
	}

	public async waitFor(match: (message: TMessage) => boolean, timeout = 1500): Promise<TMessage> {
		const start = Date.now();
		while (Date.now() - start < timeout) {
			const found = this.messages.find(match);
			if (found) return found;
			await sleep(10);
		}
		throw new Error(`no matching message, got: ${JSON.stringify(this.messages)}`);
	}

	/** Events of a channel; of its public one unless access is given. */
	public events(channel: string, event?: string, access = 'public') {
		return this.messages.filter((m) => m.type !== 'error' && m.channel === channel && m.access === access && (!event || m.event === event));
	}

	public errors(channel?: string) {
		return this.messages.filter((m) => m.type === 'error' && (channel === undefined || m.channel === channel));
	}

	public close() {
		this.ws.close();
	}
}

/** Laravel's control connection: the key in a header, one message, closed. */
export async function broadcast(port: number, message: TMessage, key = 'test-key') {
	const control = new TestSocket(`ws://127.0.0.1:${port}`, { 'X-Larasopp-Key': key });
	try {
		await control.opened();
	}catch(e){
		return control.closed;
	}
	control.send(message);
	await sleep(60);
	control.close();
	return control.closed;
}

export const hasRedisServer = spawnSync('redis-server', ['--version']).status === 0;

/** A throwaway redis-server on a free port, without persistence. */
export async function startRedisServer() {
	const probe = net.createServer();
	await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const port = (probe.address() as AddressInfo).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));

	const process = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
	const client = new Redis({ port, lazyConnect: true, retryStrategy: () => 50 });
	for (let i = 0; i < 50; i++) {
		try { await client.connect(); break; } catch { await sleep(50); }
	}
	return {
		port,
		client,
		stop: async () => {
			client.disconnect();
			process.kill();
			await new Promise((resolve) => process.once('exit', resolve));
		},
	};
}
