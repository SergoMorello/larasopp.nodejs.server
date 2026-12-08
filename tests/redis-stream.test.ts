import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Config from "../src/Config";
import Server from "../src/Server";
import { FakeLaravel, TestSocket, hasRedisServer, sleep, startRedisServer } from "./helpers";

const STREAM = 'app_database_larasopp';

describe.skipIf(!hasRedisServer)('events from Laravel over a Redis stream', () => {
	const laravel = new FakeLaravel();
	let redis: Awaited<ReturnType<typeof startRedisServer>>;
	let server: Server;
	let port: number;
	const sockets: TestSocket[] = [];

	const add = (message: unknown) => redis.client.xadd(STREAM, '*', 'data', JSON.stringify(message));

	const connect = async () => {
		const socket = await TestSocket.connect(port, 'token-ann');
		sockets.push(socket);
		return socket;
	};

	beforeAll(async () => {
		redis = await startRedisServer();
		// Entries from before the server started: there is no socket to deliver them to.
		await add({ channel: 'news', event: 'Old', message: 0 });

		const appHost = await laravel.start();
		Config.configure({
			appHost, key: 'test-key', host: '127.0.0.1', port: 0, heartbeat: 0, reauth: 0,
			redis: { port: redis.port, channel: STREAM, mode: 'stream' },
		});
		server = new Server();
		await server.listening;
		port = server.port;
	});

	afterAll(async () => {
		sockets.forEach((socket) => socket.close());
		await server?.close();
		await redis?.stop();
		await laravel.stop();
	});

	it('delivers new entries, not the ones from before the start', async () => {
		const socket = await connect();
		await socket.subscribe('news');

		await add({ events: [{ channel: 'news', event: 'Posted', message: { id: 1 } }] });
		await socket.waitFor((m) => m.event === 'Posted');

		expect(socket.events('news').map((m) => m.event)).toEqual(['Posted']);
	});

	it('catches up on the entries added while its connection to Redis was down', async () => {
		const socket = await connect();
		await socket.subscribe('missed');

		await redis.client.client('KILL', 'TYPE', 'normal', 'SKIPME', 'yes');
		await add({ channel: 'missed', event: 'During', message: 1 });
		await add({ channel: 'missed', event: 'During', message: 2 });

		await socket.waitFor((m) => m.channel === 'missed' && m.message === 2, 5000);
		expect(socket.events('missed', 'During').map((m) => m.message)).toEqual([1, 2]);
	});
});
