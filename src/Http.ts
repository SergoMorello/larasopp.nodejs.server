import axios from "axios";
import Core from "./Core";
import type { TChannelAccess, THttpResult } from "./types";

type THttpRequestData = {
	socket_id?: string;
	[index: string]: unknown;
};

class Http extends Core {
	private token?: string;
	private readonly socketId: string;

	constructor(socketId: string) {
		super();
		this.socketId = socketId;
	}

	/**
	 * Redirects are not followed and only a JSON object counts as an answer: a guest redirected to the login page
	 * would otherwise come back as HTML and pass for an authenticated user.
	 */
	public async request(path: string, data: THttpRequestData): Promise<THttpResult> {
		data['socket_id'] = this.socketId;
		this.log.debug(`HTTP request: ${path} ${JSON.stringify(data)}`);
		try {
			const result = await axios.post(`${this.config.appHost}/broadcasting/${path}`, data, {
				maxRedirects: 0,
				timeout: 10000,
				validateStatus: () => true,
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/json',
					'X-Socket-ID': this.socketId,
					'Controll-Key': this.config.key,
					...(this.token ? { 'Authorization': `Bearer ${this.token}` } : {})
				}
			});

			this.log.debug(`HTTP response: ${path} ${result.status} ${JSON.stringify(result.data)}`);
			if (result.status === 401 || result.status === 403) return { status: 'denied' };
			if (result.status >= 300 && result.status < 400) return { status: 'denied' };
			if (result.status < 200 || result.status >= 300) return { status: 'error' };
			if (typeof result.data !== 'object' || result.data === null) return { status: 'denied' };
			return { status: 'ok', data: result.data };
		}catch(e) {
			this.log.debug(`HTTP error: ${path} ${e instanceof Error ? e.message : String(e)}`);
			return { status: 'error' };
		}
	}

	public async trigger(channel: string, access: TChannelAccess, event: string, message: unknown) {
		return await this.request('trigger', {
			channel,
			access,
			event,
			message
		});
	}

	public async userAuth() {
		return await this.request('connect', {});
	}

	public async auth(channel: string, access: TChannelAccess) {
		return await this.request('auth', {
			channel,
			access
		});
	}

	public setToken(token: string) {
		this.token = token;
	}

}

export default Http;
