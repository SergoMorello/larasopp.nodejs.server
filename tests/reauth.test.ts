import { afterAll, beforeAll, expect, it } from "vitest";
import Config from "../src/Config";
import Server from "../src/Server";
import { FakeLaravel, TestSocket, broadcast, sleep } from "./helpers";

// Its own file: vitest runs each file in its own worker, with its own Config and server.
const laravel = new FakeLaravel();
let server: Server;
let port: number;

beforeAll(async () => {
	const appHost = await laravel.start();
	Config.configure({ appHost, key: 'test-key', host: '127.0.0.1', port: 0, heartbeat: 0, authTimeout: 300, reauth: 150 });
	server = new Server();
	await server.listening;
	port = server.port;
});

afterAll(async () => {
	await server.close();
	await laravel.stop();
});

it('takes a revoked channel away, but keeps everyone while Laravel is down', async () => {
	const ann = await TestSocket.connect(port, 'token-ann');
	await ann.subscribe('orders.1', 'private');

	laravel.down = true;
	await sleep(400);
	expect(ann.errors()).toHaveLength(0);

	laravel.down = false;
	laravel.revoked.add('1:private:orders.1');
	expect(await ann.waitFor((m) => m.type === 'error')).toEqual({ type: 'error', channel: 'orders.1', access: 'private', message: 'access revoked' });

	await broadcast(port, { channel: 'orders.1', access: 'private', event: 'E', message: {} });
	expect(ann.events('orders.1', 'E', 'private')).toHaveLength(0);
	ann.close();
});

it('closes the socket once its token is refused', async () => {
	const bob = await TestSocket.connect(port, 'token-bob');
	laravel.users.delete('token-bob');
	expect((await bob.closed).code).toBe(1008);
});

it('leaves alone a socket still waiting for its token', async () => {
	const socket = new TestSocket(`ws://127.0.0.1:${port}`);
	expect((await socket.closed).reason).toBe('auth timeout');
});
