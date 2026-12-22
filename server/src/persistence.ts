import { createClient, type RedisClientType } from "redis";
import type { Room } from "./types.js";

const ROOM_KEY_PREFIX = "inkchain:room:";
const ROOM_TTL_SECONDS = 24 * 60 * 60;

let client: RedisClientType | undefined;
let enabled = false;

function roomKey(code: string): string {
  return `${ROOM_KEY_PREFIX}${code}`;
}

function serializeRoom(room: Room): string {
  return JSON.stringify(room, (key, value) => (key === "timerHandle" ? undefined : value));
}

export async function initPersistence(onRoom: (room: Room) => void): Promise<void> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return;

  try {
    client = createClient({
      url: redisUrl,
      socket: {
        reconnectStrategy: (retries) => Math.min(retries * 200, 3000)
      }
    });

    client.on("error", (error) => {
      console.warn(`Redis error: ${error instanceof Error ? error.message : String(error)}`);
    });

    await client.connect();
    enabled = true;

    let restored = 0;
    for await (const entry of client.scanIterator({ MATCH: `${ROOM_KEY_PREFIX}*`, COUNT: 100 })) {
      const keys = Array.isArray(entry) ? entry : [entry];
      for (const key of keys) {
        const keyStr = String(key);
        const raw = await client.get(keyStr);
        if (typeof raw !== "string") continue;
        try {
          onRoom(JSON.parse(raw) as Room);
          restored += 1;
        } catch (error) {
          console.warn(`Skipped corrupt room snapshot ${keyStr}: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
    }

    console.log(`Redis persistence enabled. Restored ${restored} room snapshot(s).`);
  } catch (error) {
    enabled = false;
    client = undefined;
    console.warn(`Redis persistence disabled: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

export function persistRoom(room: Room): void {
  if (!enabled || !client || !client.isOpen) return;
  client
    .set(roomKey(room.code), serializeRoom(room), { EX: ROOM_TTL_SECONDS })
    .catch((error) => {
      console.warn(`Unable to persist room ${room.code}: ${error instanceof Error ? error.message : "unknown error"}`);
    });
}

export function deletePersistedRoom(code: string): void {
  if (!enabled || !client || !client.isOpen) return;
  client.del(roomKey(code)).catch((error) => {
    console.warn(`Unable to delete room snapshot ${code}: ${error instanceof Error ? error.message : "unknown error"}`);
  });
}