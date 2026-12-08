import net from "net";
import FS from "fs";
import Core from "./Core";
import { dispatchCommand, keyMatches } from "./Commands";
import type { TSocketConfig } from "./types";

/** Longest line accepted: past it the connection is dropped rather than buffered forever. */
const MAX_LINE = 10 * 1024 * 1024;

/**
 * Laravel's "socket" transport: a Unix socket or a TCP port, kept open by PHP between requests.
 * One JSON object per line, `{ "key": "...", "events": [...] }`; every line is answered with
 * `{"ok":true}` or `{"ok":false,"error":"..."}`, so Laravel knows its event was taken and notices a dead connection.
 */
class SocketListener extends Core {
	private readonly server: net.Server;
	private readonly connections = new Set<net.Socket>();
	public readonly address: string;
	public readonly listening: Promise<void>;
	private readonly path?: string;

	constructor(options: TSocketConfig) {
		super();
		this.path = options.path;
		this.server = net.createServer((socket) => this.accept(socket));

		if (options.path) {
			this.address = `unix://${options.path}`;
			this.removeStaleSocket(options.path);
		}else{
			this.address = `tcp://${options.host ?? '127.0.0.1'}:${options.port ?? 3002}`;
		}

		this.listening = new Promise((resolve, reject) => {
			this.server.once('error', reject);
			const onListening = () => {
				this.server.off('error', reject);
				this.server.on('error', (e) => this.log.error(`Socket error: ${e.message}`));
				if (options.path && options.mode) FS.chmodSync(options.path, parseInt(options.mode, 8));
				resolve();
			};
			if (options.path) this.server.listen(options.path, onListening);
			else this.server.listen(options.port ?? 3002, options.host ?? '127.0.0.1', onListening);
		});
		this.listening.catch((e) => {
			this.log.error(`Socket listen error: ${String(e)}`);
			process.exit(1);
		});
	}

	/** The port listened on, for a TCP socket. */
	public get port(): number | undefined {
		const address = this.server.address();
		return typeof address === 'object' && address ? address.port : undefined;
	}

	/** A socket file left by a server that did not stop cleanly would make listen() fail. */
	private removeStaleSocket(path: string) {
		try {
			if (FS.statSync(path).isSocket()) FS.unlinkSync(path);
		}catch(e){
			// absent: nothing to remove
		}
	}

	private accept(socket: net.Socket) {
		this.connections.add(socket);
		socket.on('close', () => this.connections.delete(socket));
		socket.on('error', (e) => this.log.debug(`Socket connection error: ${e.message}`));

		let buffer = '';
		socket.on('data', (chunk) => {
			buffer += chunk.toString();
			let newline: number;
			while ((newline = buffer.indexOf('\n')) !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) socket.write(JSON.stringify(this.handleLine(line)) + '\n');
			}
			if (buffer.length > MAX_LINE) {
				socket.end(JSON.stringify({ ok: false, error: 'too large' }) + '\n');
				socket.destroy();
			}
		});
	}

	private handleLine(line: string) {
		let data: any;
		try {
			data = JSON.parse(line);
		}catch(e){
			return { ok: false, error: 'invalid JSON' };
		}
		if (!keyMatches(this.config.key, data?.key)) {
			this.log.warn('socket message with a wrong key');
			return { ok: false, error: 'wrong key' };
		}
		this.log.debug(`command message: ${line}`);
		dispatchCommand(data);
		return { ok: true };
	}

	public async close() {
		this.connections.forEach((socket) => socket.destroy());
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		if (this.path) this.removeStaleSocket(this.path);
	}
}

export default SocketListener;
