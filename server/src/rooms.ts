import crypto from "node:crypto";
import { PROMPT_PACKS } from "./prompts.js";
import type { Booklet, BookletPage, GameSettings, Player, PublicPlayer, PublicRoom, Room, Stroke } from "./types.js";

const rooms = new Map<string, Room>();
const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const EMPTY_ROOM_TTL_MS = 15 * 60 * 1000;

const defaultSettings: GameSettings = {
  timerEnabled: true,
  timerSeconds: 90,
  drawTimerSeconds: 90,
  guessTimerSeconds: 60,
  multicolor: true,
  promptMode: "random",
  promptPack: "classic",
  hostPlaying: false,
  randomPassing: false
};

function createCode(): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = "";
    for (let i = 0; i < 5; i += 1) code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error("Could not generate a unique room code.");
}

function createReconnectToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

function createPlayer(socketId: string, name: string, isHost: boolean): Player {
  return {
    id: socketId,
    name,
    connected: true,
    isHost,
    isCoHost: false,
    joinedAt: Date.now(),
    reconnectToken: createReconnectToken()
  };
}

function refreshCoHost(room: Room): void {
  const existingActive = room.players.find((p) => !p.isHost && p.isCoHost && p.connected);
  if (existingActive) return;

  for (const p of room.players) p.isCoHost = false;

  const candidate = room.players
    .filter((p) => !p.isHost && p.connected)
    .sort((a, b) => a.joinedAt - b.joinedAt)[0];

  if (candidate) candidate.isCoHost = true;
}

function cleanName(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, 24) || "Player";
}

function makeUniqueName(room: Room, requested: string): string {
  const clean = cleanName(requested);
  const names = new Set(room.players.map((p) => p.name.toLowerCase()));
  if (!names.has(clean.toLowerCase())) return clean;
  let suffix = 2;
  while (names.has(`${clean} ${suffix}`.toLowerCase())) suffix += 1;
  return `${clean} ${suffix}`;
}

function shuffled<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function participants(room: Room): Player[] {
  return room.players.filter((p) => p.connected && (room.settings.hostPlaying || !p.isHost));
}

function randomPrompt(room: Room): string {
  const prompts = PROMPT_PACKS[room.settings.promptPack] ?? PROMPT_PACKS.classic;
  let available = prompts.filter((prompt) => !room.usedPrompts.includes(prompt));
  if (available.length === 0) {
    room.usedPrompts = [];
    available = [...prompts];
  }
  const prompt = available[crypto.randomInt(available.length)];
  room.usedPrompts.push(prompt);
  return prompt;
}

function initializeRound(room: Room): void {
  const active = participants(room);
  if (active.length < 4) throw new Error("At least four participating players are required.");
  const names = active.map((p) => p.name);
  const oddPlayerCount = names.length % 2 === 1;
  const passOffsets = Array.from({ length: names.length - 1 }, (_, i) => i + 1);
  const routeOffsets = oddPlayerCount
    ? (room.settings.randomPassing ? shuffled(passOffsets) : passOffsets)
    : [0, ...(room.settings.randomPassing ? shuffled(passOffsets) : passOffsets)];
  const booklets: Booklet[] = names.map((ownerName) => ({ id: crypto.randomUUID(), ownerName, pages: [] }));

  room.roundNumber += 1;
  room.round = {
    number: room.roundNumber,
    participantNames: names,
    booklets,
    routeOffsets,
    turnIndex: 0,
    turnType: "drawing",
    submissions: {},
    drafts: {},
    timerNudgeCooldowns: {},
    wordRevealAcks: {},
    reviewedBookletIds: [],
    reviewPageIndex: 0
  };

  if (room.settings.promptMode === "random") {
    for (const booklet of booklets) {
      booklet.pages.push({ index: 0, type: "prompt", authorName: booklet.ownerName, text: randomPrompt(room) });
    }
  }
}

export function createRoom(socketId: string, requestedName: string): Room {
  const code = createCode();
  const room: Room = {
    code,
    players: [createPlayer(socketId, cleanName(requestedName), true)],
    settings: { ...defaultSettings },
    phase: "lobby",
    roundNumber: 0,
    usedPrompts: []
  };
  rooms.set(code, room);
  return room;
}

export function getRoom(code: string): Room | undefined {
  return rooms.get(code.toUpperCase());
}

export function listRooms(): Room[] {
  return [...rooms.values()];
}

export function restoreRoom(room: Room): void {
  room.timerHandle = undefined;
  room.emptySince = undefined;
  for (const player of room.players) {
    player.connected = false;
    player.disconnectedAt = Date.now();
    if (!player.reconnectToken) player.reconnectToken = createReconnectToken();
  }
  rooms.set(room.code, room);
}

export function joinRoom(
  code: string,
  socketId: string,
  requestedName: string,
  reconnectToken?: string
): { room: Room; player: Player; replacedSocketId?: string } {
  const room = getRoom(code);
  if (!room) throw new Error("Room not found.");
  const normalized = cleanName(requestedName);
  const matchingToken = (player: Player) =>
    Boolean(reconnectToken && player.reconnectToken && reconnectToken === player.reconnectToken);

  const reconnecting = room.players.find(
    (p) => p.name.toLowerCase() === normalized.toLowerCase() && !p.connected
  );
  if (reconnecting) {
    if (reconnectToken && reconnecting.reconnectToken && !matchingToken(reconnecting)) {
      throw new Error("That name belongs to another player session.");
    }
    const replacedSocketId = reconnecting.id;
    reconnecting.id = socketId;
    reconnecting.connected = true;
    reconnecting.disconnectedAt = undefined;
    if (!reconnecting.reconnectToken) reconnecting.reconnectToken = createReconnectToken();
    room.emptySince = undefined;
    refreshCoHost(room);
    return { room, player: reconnecting, replacedSocketId };
  }

  if (room.phase !== "lobby") {
    const activeSeat = room.round?.participantNames.find(
      (name) => name.toLowerCase() === normalized.toLowerCase()
    );
    if (!activeSeat) throw new Error("A round is active. Only disconnected players may rejoin.");
    const player = room.players.find((p) => p.name === activeSeat);
    if (!player) throw new Error("Your seat was not found.");
    if (player.connected && !matchingToken(player)) {
      throw new Error("That player is already connected in this round.");
    }
    const replacedSocketId = player.connected ? player.id : undefined;
    player.id = socketId;
    player.connected = true;
    player.disconnectedAt = undefined;
    if (!player.reconnectToken) player.reconnectToken = createReconnectToken();
    room.emptySince = undefined;
    refreshCoHost(room);
    return { room, player, replacedSocketId };
  }

  if (room.players.filter((p) => p.connected).length >= 16) throw new Error("This room is full.");

  const player = createPlayer(socketId, makeUniqueName(room, normalized), false);
  room.players.push(player);
  room.emptySince = undefined;
  refreshCoHost(room);
  return { room, player };
}

export function disconnectPlayer(socketId: string): Room | undefined {
  for (const room of rooms.values()) {
    const player = room.players.find((p) => p.id === socketId);
    if (!player) continue;
    player.connected = false;
    player.disconnectedAt = Date.now();
    refreshCoHost(room);
    if (room.players.every((p) => !p.connected)) room.emptySince = Date.now();
    return room;
  }
}

export function reorderPlayers(room: Room, orderedNames: string[]): void {
  if (room.phase !== "lobby") throw new Error("Players can only be reordered in the lobby.");
  const currentNames = room.players.map((p) => p.name);
  if (
    orderedNames.length !== currentNames.length ||
    new Set(orderedNames).size !== currentNames.length ||
    orderedNames.some((name) => !currentNames.includes(name))
  ) {
    throw new Error("Invalid player order.");
  }
  room.players = orderedNames.map((name) => room.players.find((p) => p.name === name)!);
}

export function updateSettings(code: string, settings: Partial<GameSettings>): Room {
  const room = getRoom(code);
  if (!room) throw new Error("Room not found.");
  if (room.phase !== "lobby") throw new Error("Settings cannot change during a round.");
  if (settings.promptPack && settings.promptPack !== room.settings.promptPack) room.usedPrompts = [];
  const nextTimerSeconds = Math.min(180, Math.max(30, settings.timerSeconds ?? room.settings.timerSeconds));
  room.settings = {
    ...room.settings,
    ...settings,
    timerSeconds: nextTimerSeconds,
    drawTimerSeconds: Math.min(180, Math.max(30, settings.drawTimerSeconds ?? settings.timerSeconds ?? room.settings.drawTimerSeconds ?? nextTimerSeconds)),
    guessTimerSeconds: Math.min(180, Math.max(30, settings.guessTimerSeconds ?? room.settings.guessTimerSeconds ?? nextTimerSeconds))
  };
  return room;
}

export function beginGame(code: string): Room {
  const room = getRoom(code);
  if (!room) throw new Error("Room not found.");
  if (room.phase !== "lobby") throw new Error("The game has already started.");
  initializeRound(room);
  const needsWordReveal = room.settings.promptMode === "random";
  room.phase = room.settings.promptMode === "custom" ? "prompt-entry" : needsWordReveal ? "word-reveal" : "countdown";
  if (room.phase === "countdown") room.countdownEndsAt = Date.now() + 4000;
  return room;
}

export function submitCustomPrompt(room: Room, playerName: string, text: string): void {
  if (room.phase !== "prompt-entry" || !room.round) throw new Error("Prompt entry is not active.");
  const booklet = room.round.booklets.find((b) => b.ownerName === playerName);
  if (!booklet) throw new Error("You are not participating in this round.");
  if (booklet.pages.length) throw new Error("Prompt already submitted.");
  booklet.pages.push({ index: 0, type: "prompt", authorName: playerName, text: text.trim().slice(0, 100), blank: !text.trim() });
}

export function customPromptsComplete(room: Room): boolean {
  return Boolean(room.round && room.round.booklets.every((b) => b.pages.length === 1));
}

export function submitWordReveal(room: Room, playerName: string): void {
  if (room.phase !== "word-reveal" || !room.round) throw new Error("Word reveal is not active.");
  if (!room.round.participantNames.includes(playerName)) throw new Error("You are not participating in this round.");
  room.round.wordRevealAcks[playerName] = true;
}

export function wordRevealComplete(room: Room): boolean {
  return Boolean(room.round && room.round.participantNames.every((name) => room.round!.wordRevealAcks[name]));
}

export function startCountdown(room: Room): void {
  room.phase = "countdown";
  room.countdownEndsAt = Date.now() + 4000;
}

export function startTurn(room: Room): void {
  if (!room.round) throw new Error("Round missing.");
  room.phase = "playing";
  room.round.submissions = {};
  room.round.drafts = {};
  room.round.timerNudgeCooldowns = {};
  room.round.turnType = room.round.turnIndex % 2 === 0 ? "drawing" : "guess";
  const limit = room.round.turnType === "drawing"
    ? (room.settings.drawTimerSeconds ?? room.settings.timerSeconds)
    : (room.settings.guessTimerSeconds ?? room.settings.timerSeconds);
  room.round.turnEndsAt = room.settings.timerEnabled ? Date.now() + limit * 1000 : undefined;
}

function assignedBooklet(room: Room, playerName: string): Booklet | undefined {
  const round = room.round;
  if (!round) return undefined;
  const playerIndex = round.participantNames.indexOf(playerName);
  if (playerIndex < 0) return undefined;
  const offset = round.routeOffsets[round.turnIndex];
  const ownerIndex = (playerIndex - offset + round.participantNames.length) % round.participantNames.length;
  return round.booklets.find((b) => b.ownerName === round.participantNames[ownerIndex]);
}

export function submitTurn(room: Room, playerName: string, payload: { text?: string; strokes?: Stroke[]; blank?: boolean }): void {
  if (room.phase !== "playing" || !room.round) throw new Error("No active turn.");
  if (room.round.submissions[playerName]) throw new Error("Already submitted.");
  const booklet = assignedBooklet(room, playerName);
  if (!booklet) throw new Error("No card assigned.");
  const type = room.round.turnType;
  const page: BookletPage = {
    index: booklet.pages.length,
    type,
    authorName: playerName,
    blank: Boolean(payload.blank)
  };
  if (type === "guess") page.text = (payload.text ?? "").slice(0, 200);
  else page.strokes = payload.strokes ?? [];
  room.round.submissions[playerName] = { playerName, bookletId: booklet.id, page };
}

export function saveTurnDraft(room: Room, playerName: string, payload: { text?: string; strokes?: Stroke[] }): void {
  if (room.phase !== "playing" || !room.round) return;
  if (room.round.submissions[playerName]) return;
  if (!room.round.participantNames.includes(playerName)) return;
  room.round.drafts[playerName] = {
    text: typeof payload.text === "string" ? payload.text.slice(0, 200) : undefined,
    strokes: Array.isArray(payload.strokes) ? payload.strokes : undefined
  };
}

export function submitDraftOrBlank(room: Room, playerName: string): void {
  if (!room.round || room.round.submissions[playerName]) return;
  const draft = room.round.drafts[playerName];
  if (draft) {
    submitTurn(room, playerName, room.round.turnType === "guess" ? { text: draft.text ?? "" } : { strokes: draft.strokes ?? [] });
  } else {
    submitTurn(room, playerName, { blank: true });
  }
}

export function nudgeTurnTimer(room: Room, playerName: string): { remainingNames: string[] } {
  const round = room.round;
  if (room.phase !== "playing" || !round || !room.settings.timerEnabled || !round.turnEndsAt) throw new Error("Timer is not active.");
  if (round.turnType !== "drawing") throw new Error("Timer nudges are only available while players are drawing.");
  if (!round.participantNames.includes(playerName)) throw new Error("You are not participating in this turn.");
  if (!round.submissions[playerName]) throw new Error("Submit your drawing before nudging the timer.");
  const submittedCount = Object.keys(round.submissions).length;
  if (submittedCount < Math.ceil(round.participantNames.length / 2)) throw new Error("At least half of players must be waiting first.");
  const now = Date.now();
  const lastNudge = round.timerNudgeCooldowns[playerName] ?? 0;
  if (now - lastNudge < 2000) throw new Error("Nudge is cooling down.");
  round.timerNudgeCooldowns[playerName] = now;
  round.turnEndsAt = Math.max(now, round.turnEndsAt - 1000);
  return { remainingNames: round.participantNames.filter((name) => !round.submissions[name]) };
}

export function fillDisconnectedSubmissions(room: Room): void {
  if (room.phase !== "playing" || !room.round) return;
  for (const name of room.round.participantNames) {
    if (room.round.submissions[name]) continue;
    const player = room.players.find((p) => p.name === name);
    if (player?.connected) continue;
    submitDraftOrBlank(room, name);
  }
}

export function allTurnSubmissionsComplete(room: Room): boolean {
  return Boolean(room.round && room.round.participantNames.every((name) => room.round!.submissions[name]));
}

export function finishTurn(room: Room): "next" | "review" {
  const round = room.round;
  if (!round) throw new Error("Round missing.");
  for (const submission of Object.values(round.submissions)) {
    const booklet = round.booklets.find((b) => b.id === submission.bookletId);
    if (booklet) booklet.pages.push(submission.page);
  }
  if (round.turnIndex >= round.routeOffsets.length - 1) {
    room.phase = "review";
    round.reviewBookletId = undefined;
    round.reviewPageIndex = 0;
    return "review";
  }
  round.turnIndex += 1;
  startTurn(room);
  return "next";
}

export function selectReviewBooklet(room: Room, bookletId: string): void {
  if (room.phase !== "review" || !room.round) throw new Error("Review is not active.");
  if (!room.round.booklets.some((b) => b.id === bookletId)) throw new Error("Booklet not found.");
  room.round.reviewBookletId = bookletId;
  room.round.reviewPageIndex = 0;
}

export function advanceReview(room: Room): void {
  if (room.phase !== "review" || !room.round?.reviewBookletId) throw new Error("Select a booklet first.");
  const booklet = room.round.booklets.find((b) => b.id === room.round!.reviewBookletId)!;
  if (room.round.reviewPageIndex < booklet.pages.length - 1) {
    room.round.reviewPageIndex += 1;
  } else {
    if (!room.round.reviewedBookletIds.includes(booklet.id)) room.round.reviewedBookletIds.push(booklet.id);
    room.round.reviewBookletId = undefined;
    room.round.reviewPageIndex = 0;
  }
}

export function resetToLobby(room: Room): void {
  room.phase = "lobby";
  room.round = undefined;
  room.countdownEndsAt = undefined;
  room.players = room.players.filter((p) => p.connected || p.isHost);
  refreshCoHost(room);
}

function toPublicPlayer(player: Player): PublicPlayer {
  const { reconnectToken: _token, ...publicPlayer } = player;
  return publicPlayer;
}

export function toPublicRoom(room: Room, playerName: string): PublicRoom {
  const round = room.round;
  let task: PublicRoom["task"] = { kind: "spectating" };
  if (room.phase === "prompt-entry") {
    const booklet = round?.booklets.find((b) => b.ownerName === playerName);
    task = booklet ? { kind: booklet.pages.length ? "waiting" : "prompt-entry", submitted: booklet.pages.length > 0 } : { kind: "spectating" };
  } else if (room.phase === "word-reveal") {
    const booklet = round?.booklets.find((b) => b.ownerName === playerName);
    task = booklet
      ? { kind: round?.wordRevealAcks[playerName] ? "waiting" : "word-reveal", hiddenWord: booklet.pages[0]?.text ?? "", submitted: Boolean(round?.wordRevealAcks[playerName]) }
      : { kind: "spectating" };
  } else if (room.phase === "playing" && round) {
    const booklet = assignedBooklet(room, playerName);
    const submitted = Boolean(round.submissions[playerName]);
    if (!booklet) task = { kind: "spectating" };
    else if (submitted) task = { kind: "waiting", submitted: true };
    else {
      const previous = booklet.pages.at(-1);
      const draft = round.drafts[playerName];
      task = round.turnType === "drawing"
        ? { kind: "drawing", bookletId: booklet.id, instructionText: previous?.text ?? "", instructionAuthorName: previous?.authorName, draftStrokes: draft?.strokes, submitted: false }
        : { kind: "guess", bookletId: booklet.id, previousDrawing: previous?.strokes ?? [], previousAuthorName: previous?.authorName, draftText: draft?.text, submitted: false };
    }
  }

  return {
    code: room.code,
    players: room.players.map(toPublicPlayer),
    settings: room.settings,
    phase: room.phase,
    countdownEndsAt: room.countdownEndsAt,
    roundNumber: room.roundNumber,
    round: round ? {
      participantNames: round.participantNames,
      turnIndex: round.turnIndex,
      totalTurns: round.routeOffsets.length,
      turnType: round.turnType,
      turnEndsAt: round.turnEndsAt,
      submittedNames: Object.keys(round.submissions),
      reviewedBookletIds: round.reviewedBookletIds,
      reviewBookletId: round.reviewBookletId,
      reviewPageIndex: round.reviewPageIndex,
      booklets: room.phase === "review" ? round.booklets : undefined
    } : undefined,
    task
  };
}

let expireCallback: ((code: string) => void) | undefined;
export function onRoomExpired(cb: (code: string) => void): void {
  expireCallback = cb;
}

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (room.emptySince && now - room.emptySince >= EMPTY_ROOM_TTL_MS) {
      if (room.timerHandle) clearTimeout(room.timerHandle);
      rooms.delete(code);
      expireCallback?.(code);
    }
  }
}, 60_000).unref();