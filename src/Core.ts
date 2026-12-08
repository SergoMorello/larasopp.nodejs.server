import Config from "./Config";
import Log from "./Log";

abstract class Core {
	protected config = Config.get();
	protected log = Log.get(this.config);
}

export default Core;
