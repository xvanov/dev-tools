// Types of termhub's core four (docs/native/CORE-FOUR.md, "One core, two harnesses (D37)"). Types only: no
// module requires this file at run time; each names what it needs with a type query,
// `type Harness = import('./harness/types.ts').Harness;`, which erases to nothing (like lib/types.ts).

/** JSON read or built key by key (lib/types.ts). */
export type Json = import('../../types.ts').Json;

/** One reply's token usage as the Anthropic wire and Claude's transcript report it. */
export interface Usage { in: number; out: number; cr: number; cw5: number; cw1: number }

/** The fields of a Change, plus `compact` (an action beside it): what the panel and the control route offer. */
export type ControlField = 'tier' | 'model' | 'effort' | 'agent' | 'systemPrompt' | 'appendPrompt' | 'maxTokens' | 'tools' | 'permissionMode' | 'compact';
/** How a harness applies a field: at once (`live`), by restarting and resuming (`restart`), or not at all. */
export type Control = 'live' | 'restart' | 'unsupported';

/**
 * The one Change both harnesses take (lib/coreFour/change.ts). As a request: a field left out keeps what the
 * session has, `null` takes it back to the harness's own default, `clear: true` drops every field first. As
 * the state in force (a harness's `current`): the fields set, no nulls.
 */
export interface Change {
  tier?: string | null;
  model?: string | null;
  effort?: string | null;
  agent?: string | null;
  systemPrompt?: string | null;
  appendPrompt?: string | null;
  maxTokens?: number | null;
  tools?: Record<string, boolean> | null;
  permissionMode?: string | null;
  clear?: boolean;
}

/** Actions beside a Change: compact now (claude: `true` or a focus text), restart as is (claude). */
export interface Actions { compact?: boolean | string; restart?: boolean }

/** What a harness did with a Change: live (`done`), or a restart for the facade to perform. */
export interface Applied {
  done: string[];
  error?: string;
  status?: number;
  /** a live change: the state now in force, to persist in the archive */
  state?: Change;
  /** a restart: the new command line and env spec; everything else is carried over from the old session */
  restart?: { command: string; envSpec: Json | null };
}

/** One message of a conversation, normalised for the dumps (render.ts). */
export interface Entry {
  role: 'user' | 'assistant' | 'compaction';
  at: string | number | null;
  text: string;
  thinking: number;
  tools: Array<{ name: string; args: string; ok: boolean | null; size: number }>;
  usage: { in: number; out: number; cr: number; cw: number; reasoning: number } | null;
  cost: number;
  model: string | null;
  tokens?: number;
}

/** Where a session's conversation is: a live termhub session, or a closed one by its agent session id. */
export interface Source { agentSession: string | null; capture: string; cwd: string; session?: Json | null }

/** A conversation as the dumps need it. `port` is a live opencode API whose registry prices the stack. */
export interface Conversation { entries: Entry[]; model: string | null; effort: string | null; window: number | null; prices: Json | null; file: string | null; port: number | null }

/** What a harness adds when a session starts. */
export interface Spawned { env: Json; command: string; capturing: boolean }

/**
 * One harness (Claude Code, opencode): how to read and change the core four. Everything harness-specific in
 * termhub's core-four code is behind this; the rest asks `harnessFor(kind)` (lib/coreFour/index.ts).
 */
export interface Harness {
  kind: 'claude' | 'opencode';
  controls: Record<ControlField, Control>;
  /** env and command additions at start: capture, plugin, keys, the initial Change */
  spawn(session: Json, env: Json, command: string): Spawned;
  /** the transcript half of the view: context, turns, totals, tps */
  view(session: Json): Promise<Json | null>;
  /** the Change in force (from the command line and env, or the held steer) */
  current(session: Json): Change;
  /** the conversation for the dumps, live or closed */
  entries(source: Source): Promise<Conversation>;
  /** apply a parsed Change: live, or return the restart to perform */
  apply(session: Json, change: Change, actions: Actions): Promise<Applied>;
  /** opencode: a plugin's record of one model call, into the capture store */
  record?(session: Json, rec: Json): Promise<void>;
}

/** A model API's wire format, for the capture proxy (proxy.ts): request summary and streamed usage. */
export interface Wire {
  name: string;
  /** is this request a model call worth recording? */
  isCall(method: string, rest: string): boolean;
  /** the core-four facts of a request body */
  summarize(body: Json): Json;
  newStream(): Stream;
  /** feed a chunk of an SSE reply */
  feed(s: Stream, chunk: string, now: number): Stream;
  /** read a whole (non-streamed) JSON reply */
  feedJson(s: Stream, o: Json): Stream;
  /** dollars for a reply: notional list prices, or null when the wire has none (a reported cost wins: Stream.cost) */
  cost(u: Usage, model: string | null): number | null;
  /** the body of the proxy's own error answer (upstream unreachable), in this API's error shape */
  errorBody(message: string): Json;
}
/**
 * A reply being read. `reasoning` counts output tokens spent thinking (already inside usage.out); `cost` is
 * what the provider itself reported for the call (OpenRouter's usage.cost), null when it reports none.
 */
export interface Stream { buf: string; model: string | null; usage: Usage; reasoning: number; cost: number | null; firstAt: number | null; stop: string | null; error: string | null }
