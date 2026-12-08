# Laravel WebSocket Server

WebSocket server for Laravel applications, providing real-time communication between clients and server.

## Description

`larasopp-server` is a Node.js WebSocket server designed specifically for Laravel applications. It provides bidirectional communication between clients and server, supports channels, user authentication, and connection management.

## Features

- ✅ WebSocket connections with SSL/TLS support
- ✅ User authentication via Laravel API
- ✅ Support for public, private, and protected channels
- ✅ Channel subscription management
- ✅ Logging and debugging system
- ✅ Server management via commands (control channel)
- ✅ Events from Laravel over HTTP, a Unix/TCP socket or Redis (pub/sub or streams) instead of a WebSocket per event
- ✅ Presence channels with user data
- ✅ Automatic connection and disconnection management

## Requirements

- Node.js 14.x or higher
- Laravel application with installed `larasopp/larasopp` package
- npm or yarn

## Installation

### Global Installation

```bash
npm i larasopp-server -g
```

### Local Installation

```bash
npm i larasopp-server
```

### Usage Without Installation

```bash
npx larasopp-server start
```

## Running

After installation, start the server with:

```bash
larasopp-server start
```

or with npx:

```bash
npx larasopp-server start
```

## Configuration

Create a `larasopp-server.json` file in the project root or in the directory from which the server is started.

### Configuration Example

```json
{
	"appHost": "http://127.0.0.1:8000",
	"key": "your-secret-key-here",
	"host": "0.0.0.0",
	"port": 3001,
	"debug": true,
	"log": true,
	"logPath": "./",
	"ssl": {
		"cert": "/path/to/certificate.crt",
		"key": "/path/to/private.key",
		"ca": "/path/to/ca.crt"
	}
}
```

### Configuration Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `appHost` | string | Yes | URL of your Laravel application (e.g., `http://127.0.0.1:8000`) |
| `key` | string | Yes | Secret key for server management via control channel |
| `host` | string | No | Host to listen on (default: `0.0.0.0`) |
| `port` | number | Yes | Port for WebSocket connections (default: `3001`) |
| `debug` | boolean | No | Enable debug mode (default: `false`) |
| `log` | boolean | No | Enable file logging (default: `false`) |
| `logPath` | string | No | Path to log directory (default: `./`) |
| `heartbeat` | number | No | Interval in ms to ping clients and drop dead connections, `0` disables it (default: `30000`) |
| `authTimeout` | number | No | Time in ms a new socket has to send its token before it is closed (default: `10000`) |
| `reauth` | number | No | Interval in ms to check again every user and its private and presence channels, `0` disables it (default: `300000`) |
| `ssl` | object | No | SSL/TLS configuration for secure connections |
| `socket` | object | No | Receive Laravel's events on a Unix socket or TCP port, see below |
| `redis` | object | No | Receive Laravel's events from Redis, see below |

### SSL/TLS Configuration

To enable SSL/TLS connections, add the `ssl` section to the configuration:

```json
{
	"ssl": {
		"cert": "/path/to/certificate.crt",
		"key": "/path/to/private.key",
		"ca": "/path/to/ca.crt"
	}
}
```

### Events from Laravel

Laravel chooses how it hands its events over with `transport` in `config/broadcasting.php` (see the Laravel
package). The server accepts all of them at once; `socket` and `redis` only when configured.

| Laravel `transport` | Server side |
|---|---|
| `ws` | a WebSocket with the key in `X-Larasopp-Key`, one message per event. Always on |
| `http` | `POST /events` on the same port, key in `X-Larasopp-Key`, body `{"events":[...]}`; answers `{"ok":true}`, `401` for a wrong key. Always on |
| `socket` | `"socket"` below |
| `redis` | `"redis"` below |

An event is `{ "channel", "event", "message", "type"?, "socket"? }` (`socket`: the socket id to leave out, for
`toOthers()`); `http`, `socket` and `redis` carry several at once as `{ "events": [...] }`.

#### Unix socket or TCP port

```json
{
	"socket": {
		"path": "/run/larasopp/larasopp.sock",
		"mode": "0660"
	}
}
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `path` | string | Unix socket. A socket file left by a server that did not stop cleanly is removed on start |
| `mode` | string | Permissions of the socket file, octal: PHP-FPM's user must be able to write to it |
| `host`, `port` | string, number | TCP instead of a Unix socket (default `127.0.0.1:3002`) |

One JSON object per line, `{"key":"...","events":[...]}`, each answered with `{"ok":true}` or
`{"ok":false,"error":"..."}`. Connections are kept open: PHP reuses them between requests.

#### Redis

```json
{
	"redis": {
		"url": "redis://127.0.0.1:6379/0",
		"channel": "laravel_database_larasopp",
		"mode": "pubsub"
	}
}
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `url` | string | `redis://[user:password@]host:port/db`; or give `host`, `port`, `username`, `password`, `db` |
| `channel` | string | The channel (or stream key), **with the prefix Laravel adds**: phpredis and predis put `database.redis.options.prefix` (by default `<app name>_database_`) before it. Default `larasopp` |
| `mode` | string | `pubsub` (default) or `stream`, as on the Laravel side |

- `pubsub`: events published while the server is disconnected from Redis are lost.
- `stream`: the server reads the stream from the last entry it saw, so after losing its connection to Redis it
  delivers what was added meanwhile. It starts at the end of the stream: after a restart there is no socket to
  deliver older events to. Laravel trims the stream.

Messages on Redis carry no key: whoever can write to this Redis can broadcast, so keep it on a private network.
Several servers can read the same channel or stream: each one gets every event.

## Related Packages

### JavaScript/TypeScript Client

```bash
npm install larasopp
```

Documentation: [https://www.npmjs.com/package/larasopp](https://www.npmjs.com/package/larasopp)

### Laravel Package

```bash
composer require larasopp/larasopp
```

## Development

### Cloning the Repository

```bash
git clone <repository-url>
cd larasopp-nodejs
```

### Installing Dependencies

```bash
npm install
```

### Building the Project

```bash
npm run build
```

### Running in Development Mode

```bash
npm start
```

## Protocol

### Connecting

The client opens `ws(s)://host:port` and sends its token in the **first message**: `{"token": "..."}`.
The token is never put in the URL, which ends up in proxy and access logs; a URL with `token=` is refused.
The server asks Laravel who the user is (`POST /broadcasting/connect` with `Authorization: Bearer <token>`) and
answers `{"socket_id": "..."}`. A socket that sends no token within `authTimeout` is closed (code 1008).
A later `{"token": "..."}` identifies the socket again: if the user changed, it leaves its channels and gets a new
`socket_id`.

Laravel connects with its key in the `X-Larasopp-Key` header, not in the URL.

### Channels and their access modifier

A channel is a name and, apart, an access modifier, `access`:

| `access` | Subscribing | Members |
|----------|-------------|---------|
| `public` (default when absent) | any identified socket | — |
| `private` | allowed by Laravel (`POST /broadcasting/auth` with `{"channel", "access"}`) when subscribing | — |
| `presence` | allowed by Laravel when subscribing | `__HERE`, `__JOIN`, `__LEAVE` |

The same name with two access modifiers is two channels. A prefix in the name means nothing: `private-chat` is a
public channel of that name. An unknown `access` is refused with an error.

| Message | Direction |
|---------|-----------|
| `{"subscribe": "chat", "access": "private"}` | client → server |
| `{"unsubscribe": "chat", "access": "private"}` | client → server |
| `{"channel": "chat", "access": "private", "event": "client-typing", "message": {...}, "permission": "protected"}` | client → server |
| `{"channel": "chat", "access": "private", "event": "...", "message": {...}}` | server → client |
| `{"channel": "chat", "access": "private", "event": "...", "message": {...}, "socket": "..."}` | Laravel → server |

The access modifier does not depend on what Laravel broadcast before: a private channel is private from the first
subscriber, and stays so after a restart. Presence members carry what the channel callback returned (`channel_data.user_info`),
never the user model from `/broadcasting/connect`. A user is one member however many sockets it has.

### Events from clients

A client can send events to the channels it is subscribed to; `permission` says who gets them: `public` (everyone
and Laravel, the default), `protected` (the other subscribers) or `private` (Laravel only, `POST /broadcasting/trigger`
with `{"channel", "access", "event", "message"}`). Events delivered to other clients (`public`,
`protected`) must start with `client-`; any other name belongs to Laravel and is dropped with an error, so a
client cannot fake an event of the backend. Events for Laravel only (`private`) may have any name except the
reserved `__…`.

### Access checks

Access is not granted forever. Every `reauth` ms, and when a socket sends a new token, the server asks Laravel
again about the user and each of its private and presence channels:

- the token is refused (401/403) → the socket is closed;
- a channel is refused → the socket leaves it and gets `{"type": "error", "channel": "...", "access": "...", "message": "access revoked"}`;
- Laravel does not answer or fails (5xx) → nothing changes, so an outage of the app does not drop everybody.

### Errors

Errors are sent as `{"type": "error", "message": "..."}`, with `channel` and `access` when they concern one:
`subscription denied`, `subscription failed, try again`, `access revoked`, `not subscribed`, a dropped event.

### Migrating from 2.x

The access modifier comes apart from the name (`access`) and the permission of a client event is `permission`
instead of `type`. Names with a `private-`/`presence-` prefix are not read as such any more: update the three
packages together.

### Migrating from 0.x

All three packages share the version: larasopp-server 2.x works with the client `larasopp` 2.x and `larasopp/larasopp` 2.x. Older clients send the token in the URL and are refused.
See the client's README for the changes in the application.

## Testing

```bash
npm test
```

The tests start a real server on a free port with a fake Laravel (`tests/helpers.ts`) and speak the protocol over
raw sockets: connecting, channel authorization, presence, client events, Laravel's events and the access checks.

## Architecture

The server is built on the following components:

- **Server** - main server class, manages WebSocket connections
- **Client** - client class, handles authentication and messages
- **Channel** - channel and subscription management
- **Core** - base class with common functionality
- **Http** - HTTP client for interacting with Laravel API
- **Config** - configuration management

## Security

- Use a strong secret key (`key`) to protect the control channel: with an empty key Laravel cannot connect at all
- Enable SSL/TLS for production environments
- Configure proper CORS policies in your Laravel application
- Regularly update dependencies

## License

MIT

## Author

Sergey Serov

## Support

If you encounter any issues or have questions, please create an issue in the project repository.
