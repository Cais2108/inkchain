import { describe, expect, it } from "vitest";
import {
  beginGame,
  createRoom,
  disconnectPlayer,
  finishTurn,
  joinRoom,
  nudgeTurnTimer,
  resetToLobby,
  saveTurnDraft,
  startTurn,
  submitDraftOrBlank,
  submitTurn,
  submitWordReveal,
  toPublicRoom,
  updateSettings
} from "./rooms.js";

let socketSeq = 0;
const nextSocketId = () => `sock-${++socketSeq}`;

function makeRoomWithPlayers(count: number, hostPlaying = true) {
  const socketIds = [nextSocketId()];
  const room = createRoom(socketIds[0], "Host");
  updateSettings(room.code, { hostPlaying });
  for (let i = 1; i < count; i += 1) {
    const id = nextSocketId();
    socketIds.push(id);
    joinRoom(room.code, id, `Player${i}`);
  }
  return { room, socketIds };
}

describe("rooms core logic", () => {
  it("numbers duplicate names cleanly in the lobby", () => {
    const room = createRoom(nextSocketId(), "Alex");
    const second = joinRoom(room.code, nextSocketId(), "Alex");
    const third = joinRoom(room.code, nextSocketId(), "alex");
    expect(second.player.name).toBe("Alex 2");
    expect(third.player.name).toBe("alex 3");
  });

  it("never exposes reconnectToken in public room payloads", () => {
    const room = createRoom(nextSocketId(), "Host");
    const joined = joinRoom(room.code, nextSocketId(), "Sam");
    expect(joined.player.reconnectToken).toBeTruthy();

    const pub = toPublicRoom(room, "Host");
    for (const p of pub.players) {
      expect("reconnectToken" in p).toBe(false);
    }
  });

  it("prevents hijacking a connected player during an active round", () => {
    const { room, socketIds } = makeRoomWithPlayers(4);
    const p1 = room.players[1];
    beginGame(room.code);
    for (const name of room.round!.participantNames) submitWordReveal(room, name);
    startTurn(room);

    expect(() => joinRoom(room.code, nextSocketId(), p1.name)).toThrow(/already connected/i);
    expect(() => joinRoom(room.code, nextSocketId(), p1.name, "wrong-token-123")).toThrow(/already connected/i);

    const newSocket = nextSocketId();
    const rejoined = joinRoom(room.code, newSocket, p1.name, p1.reconnectToken);
    expect(rejoined.replacedSocketId).toBe(socketIds[1]);
    expect(rejoined.player.id).toBe(newSocket);
  });

  it("allows a disconnected player to rejoin with their token, and rejects wrong token", () => {
    const { room, socketIds } = makeRoomWithPlayers(4);
    const p1 = room.players[1];
    disconnectPlayer(socketIds[1]);

    expect(() => joinRoom(room.code, nextSocketId(), p1.name, "wrong-token-123")).toThrow(/another player/i);
    const backSocket = nextSocketId();
    const ok = joinRoom(room.code, backSocket, p1.name, p1.reconnectToken);
    expect(ok.player.connected).toBe(true);
    expect(ok.player.id).toBe(backSocket);
  });

  it("promotes the next oldest connected non-host as co-host when the current co-host disconnects", () => {
    const room = createRoom(nextSocketId(), "Host");
    const s1 = nextSocketId();
    const p1 = joinRoom(room.code, s1, "One").player;
    const p2 = joinRoom(room.code, nextSocketId(), "Two").player;
    const p3 = joinRoom(room.code, nextSocketId(), "Three").player;

    expect(p1.isCoHost).toBe(true);
    expect(p2.isCoHost).toBe(false);

    disconnectPlayer(s1);
    expect(p1.isCoHost).toBe(false);
    expect(p2.isCoHost).toBe(true);
    expect(p3.isCoHost).toBe(false);

    resetToLobby(room);
    expect(room.players.find((p) => p.name === "Two")?.isCoHost).toBe(true);
  });

  it("routes booklets so every player sees each assigned booklet once (4 even & 5 odd)", () => {
    for (const count of [4, 5]) {
      const { room } = makeRoomWithPlayers(count);
      beginGame(room.code);
      for (const name of room.round!.participantNames) submitWordReveal(room, name);
      startTurn(room);

      const seenByPlayer = new Map<string, Set<string>>();
      for (const name of room.round!.participantNames) seenByPlayer.set(name, new Set());

      const totalTurns = room.round!.routeOffsets.length;
      for (let t = 0; t < totalTurns; t += 1) {
        for (const name of room.round!.participantNames) {
          const task = toPublicRoom(room, name).task;
          expect(task.bookletId).toBeTruthy();
          seenByPlayer.get(name)!.add(task.bookletId!);
          submitTurn(room, name, task.kind === "guess" ? { text: "guess" } : { strokes: [] });
        }
        const status = finishTurn(room);
        if (t < totalTurns - 1) expect(status).toBe("next");
        else expect(status).toBe("review");
      }

      for (const [name, seen] of seenByPlayer) {
        expect(seen.size).toBe(totalTurns);
        if (count === 5) {
          const ownBooklet = room.round!.booklets.find((b) => b.ownerName === name)!;
          expect(seen.has(ownBooklet.id)).toBe(false);
        }
      }
    }
  });

  it("submits saved drafts when time expires and enforces the 50% timer nudge threshold", () => {
    const { room } = makeRoomWithPlayers(4);
    beginGame(room.code);
    for (const name of room.round!.participantNames) submitWordReveal(room, name);
    startTurn(room);

    const [a, b, c, d] = room.round!.participantNames;
    submitTurn(room, a, { strokes: [] });
    expect(() => nudgeTurnTimer(room, a)).toThrow(/half/i);

    submitTurn(room, b, { strokes: [] });
    const before = room.round!.turnEndsAt!;
    const result = nudgeTurnTimer(room, a);
    expect(room.round!.turnEndsAt!).toBeLessThan(before);
    expect(result.remainingNames).toEqual([c, d]);
    expect(() => nudgeTurnTimer(room, a)).toThrow(/cooling down/i);

    saveTurnDraft(room, c, { strokes: [{ color: "#111111", width: 5, points: [{ x: 0.1, y: 0.1 }] }] });
    submitDraftOrBlank(room, c);
    submitDraftOrBlank(room, d);

    expect(room.round!.submissions[c].page.blank).toBe(false);
    expect(room.round!.submissions[c].page.strokes?.length).toBe(1);
    expect(room.round!.submissions[d].page.blank).toBe(true);
  });
});