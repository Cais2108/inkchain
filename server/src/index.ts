import cors from "cors";
import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import { z } from "zod";
import {
  advanceReview,
  allTurnSubmissionsComplete,
  beginGame,
  createRoom,
  customPromptsComplete,
  disconnectPlayer,
  finishTurn,
  getRoom,
  joinRoom,
  listRooms,
  nudgeTurnTimer,
  onRoomExpired,
  reorderPlayers,
  resetToLobby,
  restoreRoom,
  saveTurnDraft,
  selectReviewBooklet,
  startCountdown,
  startTurn,
  submitCustomPrompt,
  submitDraftOrBlank,
  submitTurn,
  submitWordReveal,
  toPublicRoom,
  updateSettings,
  wordRevealComplete
} from "./rooms.js";
import { deletePersistedRoom, initPersistence, persistRoom } from "./persistence.js";
import type { Room, Stroke } from "./types.js";

const PORT = Number(process.env.PORT ?? 3001);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDist = path.resolve(__dirname, "../../client/dist");
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean);
const corsOrigin = allowedOrigins?.length ? allowedOrigins : true;

const app = express();
app.use(cors({ origin: corsOrigin }));
app.use(express.json({ limit: "2mb" }));
app.get("/health", (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin },
  maxHttpBufferSize: 2e6,
  pingInterval: 20_000,
  pingTimeout: 25_000
});

const identityBySocket = new Map<string, { roomCode: string; playerName: string }>();
const replacedSockets = new Set<string>();

const nameSchema = z.string().trim().min(1).max(24);
const codeSchema = z.string().trim().length(5);
const tokenSchema = z.string().min(8).max(128).optional();

const pointSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1)
});

const strokeSchema = z.object({
  color: z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
  width: z.number().finite().min(0.1).max(50),
  points: z.array(pointSchema).min(1).max(2000)
});

const strokesSchema = z.array(strokeSchema).max(500);

const settingsPatchSchema = z
  .object({
    timerEnabled: z.boolean(),
    timerSeconds: z.number().finite().min(30).max(180),
    drawTimerSeconds: z.number().finite().min(30).max(180),
    guessTimerSeconds: z.number().finite().min(30).max(180),
    multicolor: z.boolean(),
    promptMode: z.enum(["random", "custom"]),
    promptPack: z.enum(["classic", "animals", "objects", "hard", "silly"]),
    hostPlaying: z.boolean(),
    randomPassing: z.boolean()
  })
  .partial();

const turnPayloadSchema = z.object({
  text: z.string().max(200).optional(),
  strokes: strokesSchema.optional()
});

function broadcastRoom(room: Room): void {
  persistRoom(room);
  for (const player of room.players) {
    if (!player.connected) continue;
    io.to(player.id).emit("room:updated", toPublicRoom(room, player.name));
  }
}

function scheduleCountdown(room: Room): void {
  if (room.timerHandle) clearTimeout(room.timerHandle);
  room.timerHandle = setTimeout(() => {
    if (room.phase !== "countdown") return;
    startTurn(room);
    scheduleTurnTimer(room);
    broadcastRoom(room);
  }, Math.max(0, (room.countdownEndsAt ?? Date.now()) - Date.now()));
}

function scheduleTurnTimer(room: Room): void {
  if (room.timerHandle) clearTimeout(room.timerHandle);
  if (!room.settings.timerEnabled || !room.round?.turnEndsAt) return;
  room.timerHandle = setTimeout(() => {
    if (room.phase !== "playing" || !room.round) return;
    for (const name of room.round.participantNames) {
      submitDraftOrBlank(room, name);
    }
    finishTurn(room);
    if (room.phase === "playing") scheduleTurnTimer(room);
    broadcastRoom(room);
  }, Math.max(0, room.round.turnEndsAt - Date.now()));
}

function advanceIfReady(room: Room): void {
  if (!allTurnSubmissionsComplete(room)) return;
  finishTurn(room);
  if (room.phase === "playing") scheduleTurnTimer(room);
}

function effectiveController(room: Room, socketId: string): boolean {
  const actor = room.players.find((p) => p.id === socketId);
  if (!actor) return false;
  const hostConnected = room.players.some((p) => p.isHost && p.connected);
  return actor.isHost || (!hostConnected && actor.isCoHost);
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof z.ZodError) return error.issues[0]?.message ?? fallback;
  return error instanceof Error ? error.message : fallback;
}

onRoomExpired((code) => {
  deletePersistedRoom(code);
});

io.on("connection", (socket) => {
  socket.on("room:create", (payload, ack) => {
    try {
      const name = nameSchema.parse(payload?.name);
      const room = createRoom(socket.id, name);
      const creator = room.players[0];
      socket.join(room.code);
      identityBySocket.set(socket.id, { roomCode: room.code, playerName: creator.name });
      persistRoom(room);
      ack({
        ok: true,
        room: toPublicRoom(room, creator.name),
        playerName: creator.name,
        reconnectToken: creator.reconnectToken
      });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to create room.") });
    }
  });

  socket.on("room:join", (payload, ack) => {
    try {
      const code = codeSchema.parse(payload?.code).toUpperCase();
      const name = nameSchema.parse(payload?.name);
      const reconnectToken = tokenSchema.parse(payload?.reconnectToken);
      const result = joinRoom(code, socket.id, name, reconnectToken);
      if (result.replacedSocketId) {
        replacedSockets.add(result.replacedSocketId);
        io.sockets.sockets.get(result.replacedSocketId)?.disconnect(true);
      }
      socket.join(code);
      identityBySocket.set(socket.id, { roomCode: code, playerName: result.player.name });
      ack({
        ok: true,
        room: toPublicRoom(result.room, result.player.name),
        playerName: result.player.name,
        reconnectToken: result.player.reconnectToken
      });
      broadcastRoom(result.room);
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to join room.") });
    }
  });

  socket.on("room:sync", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room session not found.");
      ack({ ok: true, room: toPublicRoom(room, identity.playerName), playerName: identity.playerName });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to sync room.") });
    }
  });

  socket.on("room:heartbeat", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room session not found.");
      ack({ ok: true, phase: room.phase, playerName: identity.playerName });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Heartbeat failed.") });
    }
  });

  socket.on("room:reorder", (payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host can reorder players.");
      const orderedNames = z.array(nameSchema).max(16).parse(payload?.orderedNames);
      reorderPlayers(room, orderedNames);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to reorder players.") });
    }
  });

  socket.on("room:update-settings", (payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host can change settings.");
      const patch = settingsPatchSchema.parse(payload?.settings ?? {});
      updateSettings(room.code, patch);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to update settings.") });
    }
  });

  socket.on("game:start", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host can start the game.");
      beginGame(room.code);
      if (room.phase === "countdown") scheduleCountdown(room);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to start game.") });
    }
  });

  socket.on("prompt:submit", (payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room not found.");
      const text = z.string().max(100).parse(payload?.text ?? "");
      submitCustomPrompt(room, identity.playerName, text);
      if (customPromptsComplete(room)) {
        startCountdown(room);
        scheduleCountdown(room);
      }
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to submit prompt.") });
    }
  });

  socket.on("word:revealed", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room not found.");
      submitWordReveal(room, identity.playerName);
      if (wordRevealComplete(room)) {
        startCountdown(room);
        scheduleCountdown(room);
      }
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to continue.") });
    }
  });

  socket.on("turn:submit", (payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room not found.");
      const parsed = turnPayloadSchema.parse(payload ?? {});
      submitTurn(room, identity.playerName, {
        text: parsed.text,
        strokes: parsed.strokes as Stroke[] | undefined
      });
      advanceIfReady(room);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to submit turn.") });
    }
  });

  socket.on("turn:draft", (payload) => {
    const identity = identityBySocket.get(socket.id);
    const room = identity ? getRoom(identity.roomCode) : undefined;
    if (!room || !identity) return;
    const parsed = turnPayloadSchema.safeParse(payload ?? {});
    if (!parsed.success) return;
    saveTurnDraft(room, identity.playerName, {
      text: parsed.data.text,
      strokes: parsed.data.strokes as Stroke[] | undefined
    });
    persistRoom(room);
  });

  socket.on("turn:force-advance", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id) || !room.round) throw new Error("Only the host can advance the turn.");
      for (const name of room.round.participantNames) {
        submitDraftOrBlank(room, name);
      }
      finishTurn(room);
      if (room.phase === "playing") scheduleTurnTimer(room);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to advance turn.") });
    }
  });

  socket.on("timer:nudge", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !identity) throw new Error("Room not found.");
      const result = nudgeTurnTimer(room, identity.playerName);
      scheduleTurnTimer(room);
      for (const name of result.remainingNames) {
        const player = room.players.find((p) => p.name === name && p.connected);
        if (player) io.to(player.id).emit("timer:nudged", { amount: 1, from: identity.playerName, turnIndex: room.round?.turnIndex });
      }
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to nudge timer.") });
    }
  });

  socket.on("review:select", (payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host controls review.");
      const bookletId = z.string().min(1).max(64).parse(payload?.bookletId);
      selectReviewBooklet(room, bookletId);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to select booklet.") });
    }
  });

  socket.on("review:next", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host controls review.");
      advanceReview(room);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to advance review.") });
    }
  });

  socket.on("round:new", (_payload, ack) => {
    try {
      const identity = identityBySocket.get(socket.id);
      const room = identity ? getRoom(identity.roomCode) : undefined;
      if (!room || !effectiveController(room, socket.id)) throw new Error("Only the host can start a new round.");
      resetToLobby(room);
      broadcastRoom(room);
      ack({ ok: true });
    } catch (error) {
      ack({ ok: false, error: errorMessage(error, "Unable to create new round.") });
    }
  });

  socket.on("disconnect", () => {
    if (replacedSockets.delete(socket.id)) {
      identityBySocket.delete(socket.id);
      return;
    }
    const identity = identityBySocket.get(socket.id);
    identityBySocket.delete(socket.id);
    const room = disconnectPlayer(socket.id);
    if (!room || !identity) return;
    broadcastRoom(room);
  });
});

if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(clientDist, "index.html")));
}

await initPersistence(restoreRoom);

for (const room of listRooms()) {
  if (room.phase === "countdown") scheduleCountdown(room);
  if (room.phase === "playing") scheduleTurnTimer(room);
}

server.listen(PORT, () => console.log(`InkChain server running on http://localhost:${PORT}`));