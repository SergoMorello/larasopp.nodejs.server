import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Config from "../src/Config";
import Server from "../src/Server";
import { FakeLaravel, TestSocket, hasRedisServer, sleep, startRedisServer } from "./helpers";

describe.skipIf(!hasRedisServer)('events from Laravel over Redis pub/sub', () => {
	const laravel = new FakeLaravel();
	let redis: Awaited<ReturnType<typeof startRedisServer>>;
	let server: Server;
	let port: number;
	const sockets: TestSocket[] = [];

	const publish = async (message: unknown) => {
		await redis.client.publish('app_database_larasopp', JSON.stringify(message));
		await sleep(60);
	};

	const connect = async (token = 'token-ann') => {
		const socket = await TestSocket.connect(port, token);
		sockets.push(socket);
		return socket;
	};

	beforeAll(async () => {
		redis = await startRedisServer();
		const appHost = await laravel.start();
		Config.configure({
			appHost, key: 'test-key', host: '127.0.0.1', port: 0, heartbeat: 0, reauth: 0,
			redis: { port: redis.port, channel: 'app_database_larasopp' },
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

	it('delivers an event to the subscribers of a public channel', async () => {
		const socket = await connect();
		await socket.subscribe('news');

		await publish({ access: 'public', channel: 'news', event: 'Posted', message: { id: 1 } });

		expect(socket.events('news', 'Posted')).toEqual([{ channel: 'news', access: 'public', event: 'Posted', message: { id: 1 } }]);
	});

	it('delivers to private channels and leaves out the socket of toOthers()', async () => {
		const ann = await connect('token-ann');
		const bob = await connect('token-bob');
		await ann.subscribe('orders.5', 'private');
		await bob.subscribe('orders.5', 'private');

		await publish({ access: 'private', channel: 'orders.5', event: 'Shipped', message: {}, socket: ann.socketId });

		expect(ann.events('orders.5', 'Shipped', 'private')).toHaveLength(0);
		expect(bob.events('orders.5', 'Shipped', 'private')).toHaveLength(1);
	});

	it('delivers every event of a batch', async () => {
		const socket = await connect();
		await socket.subscribe('batch-a');
		await socket.subscribe('batch-b');

		await publish({ events: [
			{ channel: 'batch-a', event: 'E', message: 1 },
			{ channel: 'batch-b', event: 'E', message: 2 },
		] });

		expect(socket.events('batch-a', 'E')).toHaveLength(1);
		expect(socket.events('batch-b', 'E')).toHaveLength(1);
	});

	it('ignores messages published to other channels and malformed ones', async () => {
		const socket = await connect();
		await socket.subscribe('alerts');

		await redis.client.publish('larasopp', JSON.stringify({ channel: 'alerts', event: 'Wrong', message: {} }));
		await publish({ channel: 'alerts', event: 'NoMessage' });
		await redis.client.publish('app_database_larasopp', 'not json');
		await publish({ channel: 'alerts', event: 'Right', message: 1 });

		expect(socket.events('alerts').map((m) => m.event)).toEqual(['Right']);
	});
});
