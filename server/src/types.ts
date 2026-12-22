export type PromptMode = "random" | "custom";
export type PromptPack = "classic" | "animals" | "objects" | "hard" | "silly";
export type RoomPhase = "lobby" | "prompt-entry" | "word-reveal" | "countdown" | "playing" | "review";
export type PageType = "prompt" | "drawing" | "guess";

export interface Point {
  x: number;
  y: number;
}

export interface Stroke {
  color: string;
  width: number;
  points: Point[];
}

export interface GameSettings {
  timerEnabled: boolean;
  timerSeconds: number;
  drawTimerSeconds: number;
  guessTimerSeconds: number;
  multicolor: boolean;
  promptMode: PromptMode;
  promptPack: PromptPack;
  hostPlaying: boolean;
  randomPassing: boolean;
}

export interface Player {
  id: string;
  name: string;
  connected: boolean;
  isHost: boolean;
  isCoHost: boolean;
  joinedAt: number;
  disconnectedAt?: number;
  /** Server-side secret used to authorize active-round reconnects. Never broadcast. */
  reconnectToken?: string;
}

export type PublicPlayer = Omit<Player, "reconnectToken">;

export interface BookletPage {
  index: number;
  type: PageType;
  authorName: string;
  text?: string;
  strokes?: Stroke[];
  blank?: boolean;
}

export interface Booklet {
  id: string;
  ownerName: string;
  pages: BookletPage[];
}

export interface Submission {
  playerName: string;
  bookletId: string;
  page: BookletPage;
}

export interface RoundState {
  number: number;
  participantNames: string[];
  booklets: Booklet[];
  routeOffsets: number[];
  turnIndex: number;
  turnType: "drawing" | "guess";
  turnEndsAt?: number;
  submissions: Record<string, Submission>;
  drafts: Record<string, { text?: string; strokes?: Stroke[] }>;
  timerNudgeCooldowns: Record<string, number>;
  wordRevealAcks: Record<string, boolean>;
  reviewedBookletIds: string[];
  reviewBookletId?: string;
  reviewPageIndex: number;
}

export interface Room {
  code: string;
  players: Player[];
  settings: GameSettings;
  phase: RoomPhase;
  countdownEndsAt?: number;
  emptySince?: number;
  roundNumber: number;
  round?: RoundState;
  usedPrompts: string[];
  timerHandle?: NodeJS.Timeout;
}

export interface PlayerTask {
  kind: "prompt-entry" | "word-reveal" | "drawing" | "guess" | "waiting" | "spectating";
  bookletId?: string;
  hiddenWord?: string;
  instructionText?: string;
  instructionAuthorName?: string;
  previousDrawing?: Stroke[];
  previousAuthorName?: string;
  draftText?: string;
  draftStrokes?: Stroke[];
  submitted?: boolean;
}

export interface PublicRoom {
  code: string;
  players: PublicPlayer[];
  settings: GameSettings;
  phase: RoomPhase;
  countdownEndsAt?: number;
  roundNumber: number;
  round?: {
    participantNames: string[];
    turnIndex: number;
    totalTurns: number;
    turnType: "drawing" | "guess";
    turnEndsAt?: number;
    submittedNames: string[];
    reviewedBookletIds: string[];
    reviewBookletId?: string;
    reviewPageIndex: number;
    booklets?: Booklet[];
  };
  task: PlayerTask;
}