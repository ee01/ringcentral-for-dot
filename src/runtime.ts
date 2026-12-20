import { loadConfig } from "./config.js";
import { Database } from "./db/database.js";
import { Vault } from "./crypto.js";
import { Bridge } from "./bridge.js";
import { Callbacks } from "./mcp/callback.js";
import { RingCentral } from "./ringcentral/client.js";
import { Worker } from "./workers/worker.js";
export function runtime() {
  const config = loadConfig();
  const db = Database.connect(config.DATABASE_URL);
  const vault = new Vault(
    config.DATA_ENCRYPTION_KEY_ID,
    config.DATA_ENCRYPTION_KEY,
    JSON.parse(config.DATA_DECRYPTION_KEYS),
  );
  const bridge = new Bridge(config, db, vault, new Callbacks());
  const rc = new RingCentral(config);
  const worker = new Worker(bridge, rc);
  return { config, db, vault, bridge, rc, worker };
}
