import Channel from "./Channel";
import type Client from "./Client";

class Channels {
	private channels = new Map<string, Channel>();

	public getChannels() {
		return this.channels;
	}

	public findChannel(name: string) {
		return this.channels.get(name);
	}

	public getChannel(name: string) {
		let channel = this.channels.get(name);

		if (!channel) {
			channel = new Channel(name);
			this.channels.set(name, channel);
		}

		return channel;
	}

	/** Drops the channel once nobody listens to it, or the map would grow with every channel ever used. */
	public release(channel: Channel) {
		if (channel.isEmpty && this.channels.get(channel.name) === channel) {
			this.channels.delete(channel.name);
		}
	}

	public async subscribe(name: string, client: Client) {
		const channel = this.getChannel(name);
		await channel.subscribe(client);
		this.release(channel);
	}

	public unsubscribe(name: string, client: Client) {
		const channel = this.channels.get(name);
		if (!channel) return;
		channel.unsubscribe(client);
		this.release(channel);
	}

	public unsubscribeAll(client: Client) {
		[...client.channels].forEach((name) => this.unsubscribe(name, client));
	}

	/** Checks again the private and presence channels of the socket. */
	public async revalidate(client: Client) {
		for (const name of [...client.channels]) {
			const channel = this.channels.get(name);
			if (!channel) continue;
			await channel.revalidate(client);
			this.release(channel);
		}
	}
}

const channels = new Channels;

export default channels;
