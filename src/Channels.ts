import Channel from "./Channel";
import type Client from "./Client";
import type { TChannelAccess } from "./types";

class Channels {
	private channels = new Map<string, Channel>();

	public getChannels() {
		return this.channels;
	}

	public findChannel(name: string, access: TChannelAccess) {
		return this.channels.get(Channel.key(name, access));
	}

	public getChannel(name: string, access: TChannelAccess) {
		const key = Channel.key(name, access);
		let channel = this.channels.get(key);

		if (!channel) {
			channel = new Channel(name, access);
			this.channels.set(key, channel);
		}

		return channel;
	}

	/** Drops the channel once nobody listens to it, or the map would grow with every channel ever used. */
	public release(channel: Channel) {
		if (channel.isEmpty && this.channels.get(channel.key) === channel) {
			this.channels.delete(channel.key);
		}
	}

	public async subscribe(name: string, access: TChannelAccess, client: Client) {
		const channel = this.getChannel(name, access);
		await channel.subscribe(client);
		this.release(channel);
	}

	public unsubscribe(name: string, access: TChannelAccess, client: Client) {
		this.unsubscribeKey(Channel.key(name, access), client);
	}

	private unsubscribeKey(key: string, client: Client) {
		const channel = this.channels.get(key);
		if (!channel) return;
		channel.unsubscribe(client);
		this.release(channel);
	}

	public unsubscribeAll(client: Client) {
		[...client.channels].forEach((key) => this.unsubscribeKey(key, client));
	}

	/** Checks again the private and presence channels of the socket. */
	public async revalidate(client: Client) {
		for (const key of [...client.channels]) {
			const channel = this.channels.get(key);
			if (!channel) continue;
			await channel.revalidate(client);
			this.release(channel);
		}
	}
}

const channels = new Channels;

export default channels;
