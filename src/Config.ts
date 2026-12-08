import FS from "fs";
import type { TConfig } from "./types";

const DEFAULTS: TConfig = {
	appHost: 'http://127.0.0.1:8000',
	key: '',
	port: 3001,
	debug: false,
	log: false,
	logPath: './'
};

class Config {
	private static instance?: Config;
	private readonly configFile = 'larasopp-server.json';
	private config: TConfig;

	/** The file is read once: Channel, Client and Http instances all share this object. */
	public static get(): Config {
		if (!Config.instance) Config.instance = new Config();
		return Config.instance;
	}

	/** Sets the configuration without reading the file. Call it before creating the Server (used by the tests). */
	public static configure(config: Partial<TConfig>): Config {
		Config.instance = new Config(config);
		return Config.instance;
	}

	private constructor(config?: Partial<TConfig>) {
		this.config = { ...DEFAULTS, ...(config ?? this.readConfig()) };
		if (!this.config.key) {
			console.warn('Larasopp: "key" is empty, Laravel will not be able to broadcast events');
		}
	}

	private readConfig(): Partial<TConfig> {
		if (!FS.existsSync(this.configFile)) {
			console.warn(`Larasopp: ${this.configFile} not found, using defaults`);
			return {};
		}
		try {
			return JSON.parse(FS.readFileSync(this.configFile, 'utf-8'));
		}catch(e){
			console.error(`Larasopp: cannot read ${this.configFile}: ${String(e)}`);
			return {};
		}
	}

	public get appHost() {
		return this.config.appHost.replace(/\/+$/, '');
	}

	public get host() {
		return this.config.host;
	}

	public get port() {
		return this.config.port;
	}

	public get key() {
		return this.config.key;
	}

	public get debug() {
		return this.config.debug;
	}

	public get log() {
		return this.config.log;
	}

	public get logPath() {
		return this.config.logPath ?? './';
	}

	public get ssl() {
		return this.config.ssl;
	}

	public get heartbeat() {
		return this.config.heartbeat ?? 30000;
	}

	public get authTimeout() {
		return this.config.authTimeout ?? 10000;
	}

	public get reauth() {
		return this.config.reauth ?? 300000;
	}

	public get redis() {
		return this.config.redis;
	}

	public get socket() {
		return this.config.socket;
	}

	public getConfig(): TConfig {
		return this.config;
	}
}

export default Config;
