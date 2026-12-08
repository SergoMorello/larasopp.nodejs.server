import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import Config from "../src/Config";
import Server from "../src/Server";
import channels from "../src/Channels";
import { FakeLaravel, TestSocket, broadcast, sleep } from "./helpers";

const laravel = new FakeLaravel();
let server: Server;
let port: number;
const sockets: TestSocket[] = [];
let counter = 0;
/** Channels are shared by the whole file: each test uses its own names. */
const unique = (name: string) => `${name}${++counter}`;

async function connect(token = 'token-ann') {
	const socket = await TestSocket.connect(port, token);
	sockets.push(socket);
	return socket;
}

beforeAll(async () => {
	const appHost = await laravel.start();
	Config.configure({ appHost, key: 'test-key', host: '127.0.0.1', port: 0, heartbeat: 0, authTimeout: 300, reauth: 0 });
	server = new Server();
	await server.listening;
	port = server.port;
});

afterEach(() => {
	sockets.splice(0).forEach((socket) => socket.close());
	laravel.down = false;
	laravel.revoked.clear();
	laravel.triggers.length = 0;
});

afterAll(async () => {
	await server.close();
	await laravel.stop();
});

describe('connecting', () => {
	it('identifies the socket with the token of the first message', async () => {
		const socket = await connect();
		expect(socket.socketId).toMatch(/^[0-9a-f-]{36}$/);

		socket.send({ me: true });
		const user = await socket.waitFor((m) => m.channel === '__SYSTEM' && m.event === 'user');
		expect(user.message).toMatchObject({ id: 1, name: 'Ann' });
	});

	it('refuses a token in the URL', async () => {
		const socket = new TestSocket(`ws://127.0.0.1:${port}/token=token-ann`);
		expect((await socket.closed).code).toBe(1008);
	});

	it('closes a socket that sends no token in time', async () => {
		const socket = new TestSocket(`ws://127.0.0.1:${port}`);
		expect(await socket.closed).toEqual({ code: 1008, reason: 'auth timeout' });
	});

	it('refuses a guest redirected to the login page', async () => {
		const socket = new TestSocket(`ws://127.0.0.1:${port}`);
		await socket.opened();
		socket.send({ token: 'unknown' });
		expect((await socket.closed).code).toBe(1008);
		expect(socket.messages).toContainEqual({ type: 'error', message: 'auth fail' });
	});

	it('asks to retry when Laravel is down', async () => {
		laravel.down = true;
		const socket = new TestSocket(`ws://127.0.0.1:${port}`);
		await socket.opened();
		socket.send({ token: 'token-ann' });
		expect((await socket.closed).code).toBe(1013);
	});

	it('ignores everything before the token', async () => {
		const socket = new TestSocket(`ws://127.0.0.1:${port}`);
		sockets.push(socket);
		await socket.opened();
		socket.send({ subscribe: 'news' });
		await socket.waitFor((m) => m.type === 'error' && m.message === 'send the token first');
	});

	it('sends the key to Laravel with every request', async () => {
		await connect();
		expect(laravel.requests.at(-1)).toEqual({ path: '/broadcasting/connect', key: 'test-key' });
	});
});

describe('events from Laravel', () => {
	it('refuses a wrong key', async () => {
		expect(await broadcast(port, { channel: 'news', event: 'E', message: {} }, 'wrong')).toEqual({ code: 1008, reason: 'wrong key' });
	});

	it('delivers to the subscribers of that exact channel: same name, same access', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name, 'private');
		await ann.subscribe(name);

		await broadcast(port, { access: 'private', channel: name, event: 'OrderShipped', message: { id: 5 } });

		const event = await ann.waitFor((m) => m.event === 'OrderShipped');
		expect(event).toEqual({ channel: name, access: 'private', event: 'OrderShipped', message: { id: 5 } });
		expect(ann.events(name)).toHaveLength(0);
	});

	it('takes a channel without access for a public one', async () => {
		const name = unique('news');
		const ann = await connect();
		await ann.subscribe(name);
		await ann.subscribe(name, 'private');

		await broadcast(port, { channel: name, event: 'Posted', message: 1 });

		await ann.waitFor((m) => m.event === 'Posted');
		expect(ann.events(name, 'Posted', 'private')).toHaveLength(0);
	});

	it('does not read the access from a name prefix', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name, 'private');

		await broadcast(port, { channel: `private-${name}`, event: 'Prefixed', message: 1 });
		await broadcast(port, { access: 'secret', channel: name, event: 'Unknown', message: 1 });

		expect(ann.messages.filter((m) => m.event === 'Prefixed' || m.event === 'Unknown')).toEqual([]);
	});

	it('skips the socket of toOthers()', async () => {
		const name = unique('news');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name);
		await bob.subscribe(name);

		await broadcast(port, { channel: name, event: 'Posted', message: {}, socket: ann.socketId });

		await bob.waitFor((m) => m.event === 'Posted');
		expect(ann.events(name, 'Posted')).toHaveLength(0);
	});
});

describe('channels', () => {
	it('lets anyone identified into a public channel', async () => {
		const name = unique('news');
		const ann = await connect();
		const before = laravel.requests.length;
		await ann.subscribe(name);
		expect(channels.findChannel(name, 'public')?.getClients().size).toBe(1);
		expect(laravel.requests.slice(before).some((r) => r.path === '/broadcasting/auth')).toBe(false);
	});

	it('asks Laravel when subscribing to a private channel', async () => {
		const denied = unique('forbidden.');
		const allowed = unique('orders.');
		const ann = await connect();
		await ann.subscribe(denied, 'private');
		await ann.subscribe(allowed, 'private');

		expect(ann.errors(denied)).toEqual([{ type: 'error', channel: denied, access: 'private', message: 'subscription denied' }]);
		expect(channels.findChannel(denied, 'private')).toBeUndefined();
		expect(channels.findChannel(allowed, 'private')?.getClients().size).toBe(1);
	});

	it('keeps channels of the same name and another access apart', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name);
		await ann.subscribe(name, 'private');

		ann.send({ unsubscribe: name, access: 'private' });
		await sleep(50);

		expect(channels.findChannel(name, 'private')).toBeUndefined();
		expect(channels.findChannel(name, 'public')?.getClients().size).toBe(1);
	});

	it('refuses an unknown access', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name, 'secret');

		expect(ann.errors(name)[0].message).toContain('unknown access');
		expect(channels.findChannel(name, 'public')).toBeUndefined();
	});

	it('reports a failed authorization when Laravel is down', async () => {
		const name = unique('orders.');
		const ann = await connect();
		laravel.down = true;
		await ann.subscribe(name, 'private');
		expect(ann.errors(name)[0].message).toBe('subscription failed, try again');
	});

	it('drops a channel once its last socket leaves', async () => {
		const name = unique('news');
		const ann = await connect();
		await ann.subscribe(name);
		ann.send({ unsubscribe: name });
		await sleep(50);
		expect(channels.findChannel(name, 'public')).toBeUndefined();
	});

	it('sends no member events outside presence channels', async () => {
		const name = unique('orders.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name, 'private');
		await bob.subscribe(name, 'private');
		expect(ann.messages.filter((m) => String(m.event).startsWith('__'))).toEqual([]);
	});
});

describe('presence channels', () => {
	it('lists the members with the data of the channel authorization', async () => {
		const name = unique('room.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name, 'presence');
		await bob.subscribe(name, 'presence');

		expect(ann.events(name, '__HERE', 'presence')[0].message).toEqual([]);
		expect(bob.events(name, '__HERE', 'presence')[0].message).toEqual([{ id: 1, name: 'Ann' }]);
		expect(ann.events(name, '__JOIN', 'presence').map((m) => m.message)).toEqual([{ id: 2, name: 'Bob' }]);
	});

	it('counts a user once, however many sockets it has', async () => {
		const name = unique('room.');
		const ann = await connect();
		const bob = await connect('token-bob');
		const bobPhone = await connect('token-bob');
		await ann.subscribe(name, 'presence');
		await bob.subscribe(name, 'presence');
		await bobPhone.subscribe(name, 'presence');

		expect(ann.events(name, '__JOIN', 'presence')).toHaveLength(1);
		expect(bobPhone.events(name, '__HERE', 'presence')[0].message).toEqual([{ id: 1, name: 'Ann' }]);

		bob.close();
		await sleep(60);
		expect(ann.events(name, '__LEAVE', 'presence')).toHaveLength(0);

		bobPhone.send({ unsubscribe: name, access: 'presence' });
		await ann.waitFor((m) => m.channel === name && m.event === '__LEAVE');
		expect(ann.events(name, '__LEAVE', 'presence')[0].message).toEqual({ id: 2, name: 'Bob' });
	});
});

describe('events from clients', () => {
	it('relays client- events to the other subscribers only with "protected"', async () => {
		const name = unique('chat.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name);
		await bob.subscribe(name);

		ann.send({ channel: name, event: 'client-typing', message: { n: 1 }, permission: 'protected' });

		await bob.waitFor((m) => m.event === 'client-typing');
		await sleep(50);
		expect(ann.events(name, 'client-typing')).toHaveLength(0);
		expect(laravel.triggers).toHaveLength(0);
	});

	it('sends "public" client- events to everyone and to Laravel, with the access of the channel', async () => {
		const name = unique('chat.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name, 'private');
		await bob.subscribe(name, 'private');

		ann.send({ channel: name, access: 'private', event: 'client-message', message: { text: 'hi' }, permission: 'public' });

		expect(await bob.waitFor((m) => m.event === 'client-message')).toEqual({ channel: name, access: 'private', event: 'client-message', message: { text: 'hi' } });
		await ann.waitFor((m) => m.event === 'client-message');
		await sleep(50);
		expect(laravel.triggers).toEqual([{ user: 1, channel: name, access: 'private', event: 'client-message', message: { text: 'hi' }, socket_id: ann.socketId }]);
	});

	it('drops other event names sent to clients, so the backend cannot be faked', async () => {
		const name = unique('chat.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name);
		await bob.subscribe(name);

		ann.send({ channel: name, event: 'App\\Events\\MessageSent', message: {}, permission: 'public' });

		const error = await ann.waitFor((m) => m.type === 'error');
		expect(error.channel).toBe(name);
		expect(error.message).toContain('client-');
		expect(bob.events(name, 'App\\Events\\MessageSent')).toHaveLength(0);
		expect(laravel.triggers).toHaveLength(0);
	});

	it('hands "private" events of any name to Laravel only', async () => {
		const name = unique('chat.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await ann.subscribe(name);
		await bob.subscribe(name);

		ann.send({ channel: name, event: 'App\\Events\\MessageRead', message: { id: 3 }, permission: 'private' });
		await sleep(80);

		expect(laravel.triggers).toMatchObject([{ user: 1, channel: name, access: 'public', event: 'App\\Events\\MessageRead', message: { id: 3 } }]);
		expect(bob.events(name)).toHaveLength(0);
	});

	it('refuses an unknown permission', async () => {
		const name = unique('chat.');
		const ann = await connect();
		await ann.subscribe(name);
		ann.send({ channel: name, event: 'client-x', message: {}, permission: 'everyone' });
		expect((await ann.waitFor((m) => m.type === 'error')).message).toContain('unknown permission');
	});

	it('reserves the __ events', async () => {
		const name = unique('room.');
		const ann = await connect();
		await ann.subscribe(name, 'presence');
		ann.send({ channel: name, access: 'presence', event: '__JOIN', message: { id: 99 }, permission: 'private' });
		expect((await ann.waitFor((m) => m.type === 'error')).message).toContain('reserved');
	});

	it('refuses events to a channel the socket is not in', async () => {
		const name = unique('orders.');
		const bob = await connect('token-bob');
		await bob.subscribe(name, 'private');
		const ann = await connect();
		await ann.subscribe(name);

		// Subscribed to the public channel of that name only.
		ann.send({ channel: name, access: 'private', event: 'client-x', message: {}, permission: 'protected' });

		expect(await ann.waitFor((m) => m.type === 'error')).toEqual({ type: 'error', channel: name, access: 'private', message: 'not subscribed' });
		expect(bob.events(name, undefined, 'private')).toHaveLength(0);
	});

	it('handles a socket\'s messages in order, though authorizing takes a request', async () => {
		const name = unique('chat.');
		const ann = await connect();
		const bob = await connect('token-bob');
		await bob.subscribe(name, 'private');

		ann.send({ subscribe: name, access: 'private' });
		ann.send({ channel: name, access: 'private', event: 'client-hello', message: {}, permission: 'protected' });

		await bob.waitFor((m) => m.event === 'client-hello');
	});
});

describe('access checks', () => {
	it('moves the socket to the new user when the token changes', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name, 'private');
		const before = ann.socketId;

		ann.send({ token: 'token-bob' });
		await sleep(80);

		const ready = ann.messages.filter((m) => 'socket_id' in m);
		expect(ready).toHaveLength(2);
		expect(ready[1].socket_id).toBe(before);
		expect(channels.findChannel(name, 'private')).toBeUndefined();
		ann.send({ me: true });
		expect((await ann.waitFor((m) => m.event === 'user')).message.id).toBe(2);
	});

	it('checks the channels again when the same user sends a new token', async () => {
		const name = unique('orders.');
		const ann = await connect();
		await ann.subscribe(name, 'private');
		laravel.revoked.add(`1:private:${name}`);

		ann.send({ token: 'token-ann' });

		expect(await ann.waitFor((m) => m.type === 'error')).toEqual({ type: 'error', channel: name, access: 'private', message: 'access revoked' });
		expect(channels.findChannel(name, 'private')).toBeUndefined();
	});

	it('closes the socket when the new token is refused', async () => {
		const ann = await connect();
		ann.send({ token: 'expired' });
		expect((await ann.closed).code).toBe(1008);
	});
});
