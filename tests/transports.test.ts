import net from "net";
import os from "os";
import Path from "path";
import FS from "fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Config from "../src/Config";
import Server from "../src/Server";
import { FakeLaravel, TestSocket, sleep } from "./helpers";

const socketPath = Path.join(os.tmpdir(), `larasopp-test-${process.pid}.sock`);
const laravel = new FakeLaravel();
let server: Server;
let port: number;
const sockets: TestSocket[] = [];

const connect = async () => {
	const socket = await TestSocket.connect(port, 'token-ann');
	sockets.push(socket);
	return socket;
};

beforeAll(async () => {
	const appHost = await laravel.start();
	Config.configure({
		appHost, key: 'test-key', host: '127.0.0.1', port: 0, heartbeat: 0, reauth: 0,
		socket: { path: socketPath, mode: '0600' },
	});
	server = new Server();
	await server.listening;
	port = server.port;
});

afterAll(async () => {
	sockets.forEach((socket) => socket.close());
	await server.close();
	await laravel.stop();
});

describe('POST /events', () => {
	const post = (body: string, key = 'test-key', path = '/events') => fetch(`http://127.0.0.1:${port}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Larasopp-Key': key },
		body,
	});

	it('delivers every event of the request', async () => {
		const socket = await connect();
		await socket.subscribe('http-a');
		await socket.subscribe('http-b');

		const response = await post(JSON.stringify({ events: [
			{ access: 'public', channel: 'http-a', event: 'E', message: 1 },
			{ access: 'public', channel: 'http-b', event: 'E', message: 2 },
		] }));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		await socket.waitFor((m) => m.channel === 'http-b');
		expect(socket.events('http-a', 'E')).toHaveLength(1);
	});

	it('refuses a wrong key', async () => {
		const socket = await connect();
		await socket.subscribe('http-secret');

		const response = await post(JSON.stringify({ channel: 'http-secret', event: 'E', message: 1 }), 'wrong');

		expect(response.status).toBe(401);
		await sleep(50);
		expect(socket.events('http-secret')).toHaveLength(0);
	});

	it('answers 400 to invalid JSON and 426 elsewhere', async () => {
		expect((await post('{oops')).status).toBe(400);
		expect((await post('{}', 'test-key', '/other')).status).toBe(426);
		expect((await fetch(`http://127.0.0.1:${port}/events`)).status).toBe(405);
	});
});

describe('Unix socket', () => {
	/** A connection kept open, as PHP's persistent stream: one line out, one line back. */
	class Line {
		private socket = net.createConnection(socketPath);
		private buffer = '';
		private waiting: ((line: string) => void)[] = [];

		constructor() {
			this.socket.on('data', (chunk) => {
				this.buffer += chunk.toString();
				let newline: number;
				while ((newline = this.buffer.indexOf('\n')) !== -1) {
					const line = this.buffer.slice(0, newline);
					this.buffer = this.buffer.slice(newline + 1);
					this.waiting.shift()?.(line);
				}
			});
		}

		public send(data: unknown) {
			return new Promise<Record<string, unknown>>((resolve) => {
				this.waiting.push((line) => resolve(JSON.parse(line)));
				this.socket.write((typeof data === 'string' ? data : JSON.stringify(data)) + '\n');
			});
		}

		public close() {
			this.socket.destroy();
		}
	}

	it('is created with the configured permissions', () => {
		expect(FS.statSync(socketPath).mode & 0o777).toBe(0o600);
	});

	it('delivers the events of each line and answers every line', async () => {
		const socket = await connect();
		await socket.subscribe('sock');
		const line = new Line();

		expect(await line.send({ key: 'test-key', events: [{ channel: 'sock', event: 'One', message: 1 }] })).toEqual({ ok: true });
		expect(await line.send({ key: 'test-key', events: [{ channel: 'sock', event: 'Two', message: 2 }] })).toEqual({ ok: true });
		line.close();

		await socket.waitFor((m) => m.event === 'Two');
		expect(socket.events('sock').map((m) => m.event)).toEqual(['One', 'Two']);
	});

	it('refuses a wrong key and invalid JSON, and keeps the connection', async () => {
		const socket = await connect();
		await socket.subscribe('sock-secret');
		const line = new Line();

		expect(await line.send({ key: 'wrong', events: [{ channel: 'sock-secret', event: 'E', message: 1 }] })).toEqual({ ok: false, error: 'wrong key' });
		expect(await line.send('{oops')).toEqual({ ok: false, error: 'invalid JSON' });
		expect(await line.send({ key: 'test-key', channel: 'sock-secret', event: 'Fine', message: 1 })).toEqual({ ok: true });
		line.close();

		await socket.waitFor((m) => m.event === 'Fine');
		expect(socket.events('sock-secret').map((m) => m.event)).toEqual(['Fine']);
	});
});
