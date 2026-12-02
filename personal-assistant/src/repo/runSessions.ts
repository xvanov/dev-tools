'use strict';

// Aggregate: runSessions. Table: run_session_match (sql/052, sql-sqlite/024): agent sessions opened in
// termhub by hand, as Build observes them, and which open Plan card each works on (src/build/runSessions.ts).
// Also the two reads that matching needs from elsewhere: the open Plan cards with their repo, and the
// folders of Build's own worktrees with their card. Times are ISO text the app writes and every statement
// is portable, so src/repo/sqlite/runSessions.ts re-exports this file.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Db = import('./types.ts').Db;
type Row = import('./types.ts').Row;

const iso = (): string => new Date().toISOString();
const ph = (xs: unknown[], from = 1): string => xs.map((_, i) => `$${i + from}`).join(',');

function create(db: Db) {
  const one = (machine: string, sessionId: string): Promise<Row | null> =>
    db.one('select * from run_session_match where machine = $1 and session_id = $2', [machine, sessionId]);

  return {
    one,

    /** Rows of these sessions ({machine, id} pairs), in no particular order. */
    async forSessions(keys: Array<{ machine: string; id: string }>): Promise<Row[]> {
      if (!keys.length) return [];
      const where = keys.map((_, i) => `(machine = $${2 * i + 1} and session_id = $${2 * i + 2})`).join(' or ');
      return db.rows(`select * from run_session_match where ${where}`, keys.flatMap((k) => [k.machine, k.id]));
    },

    /** Records a sighting: what the session looks like now (creates the row on the first one). */
    async seen(machine: string, sessionId: string, v: { harness?: string | null; title?: string | null; cwd?: string | null; agentSession?: string | null; lastAt?: string | null }): Promise<void> {
      const now = iso();
      await db.query(
        `insert into run_session_match (machine, session_id, harness, title, cwd, agent_session, last_at, first_seen_at, last_seen_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         on conflict (machine, session_id) do update set harness = excluded.harness, title = excluded.title, cwd = excluded.cwd,
           agent_session = coalesce(excluded.agent_session, run_session_match.agent_session),
           last_at = coalesce(excluded.last_at, run_session_match.last_at), last_seen_at = excluded.last_seen_at`,
        [machine, sessionId, v.harness ?? null, v.title ?? null, v.cwd ?? null, v.agentSession ?? null, v.lastAt ?? null, now]
      );
    },

    /** Stores the automatic verdict (the row must exist: `seen` first). */
    async setAuto(machine: string, sessionId: string, v: { cardId: number | null; verdict: string; source: string; confidence: number | null; reason: string | null; model: string | null; hash: string | null }): Promise<void> {
      await db.query(
        `update run_session_match set auto_card_id = $3, auto_verdict = $4, auto_source = $5, auto_confidence = $6, auto_reason = $7,
           auto_model = $8, auto_hash = $9, auto_at = $10 where machine = $1 and session_id = $2`,
        [machine, sessionId, v.cardId, v.verdict, v.source, v.confidence, v.reason, v.model, v.hash, iso()]
      );
    },

    /**
     * The owner's correction: `manual` card (with cardId) | unplanned, or null to clear it. Creates the row
     * when the worker has not seen the session yet. Returns the row.
     */
    async setManual(machine: string, sessionId: string, manual: 'card' | 'unplanned' | null, cardId: number | null): Promise<Row> {
      const now = iso();
      await db.query(
        `insert into run_session_match (machine, session_id, manual, manual_card_id, manual_at, first_seen_at, last_seen_at)
         values ($1,$2,$3,$4,$5,$6,$6)
         on conflict (machine, session_id) do update set manual = excluded.manual, manual_card_id = excluded.manual_card_id, manual_at = excluded.manual_at`,
        [machine, sessionId, manual, manual === 'card' ? cardId : null, manual ? now : null, now]
      );
      return (await one(machine, sessionId)) as Row;
    },

    /** Rows seen since an ISO time (live sessions are seen every pass). */
    async seenSince(since: string): Promise<Row[]> {
      return db.rows('select * from run_session_match where last_seen_at >= $1', [since]);
    },

    /** Forgets sessions not seen since an ISO time: the number removed. */
    async prune(before: string): Promise<number> {
      const r = await db.query('delete from run_session_match where last_seen_at < $1', [before]);
      return r.rowCount || 0;
    },

    /**
     * The open Plan cards matching chooses from: mine (owed_by_me), open or dispatched, not folded into
     * another; with their repo (the card's own, else its project's). Newest first.
     */
    async openCards(limit = 200): Promise<Row[]> {
      return db.rows(
        `select c.id, c.summary, c.detail, coalesce(c.repo_path, p.repo_path) as repo_path, p.name as project
           from commitment c left join project p on p.id = c.project_id
          where c.direction = 'owed_by_me' and c.status in ('open','dispatched') and c.superseded_by is null
          order by c.id desc limit $1`,
        [limit]
      );
    },

    /** Cards by id with their title and status, for verdicts on cards that have since closed. */
    async cards(ids: number[]): Promise<Row[]> {
      if (!ids.length) return [];
      return db.rows(`select id, summary, status from commitment where id in (${ph(ids)})`, ids);
    },

    /** Build's worktrees that belong to a card (build_run.cwd → commitment_id), newest first. */
    async buildWorktrees(limit = 300): Promise<Row[]> {
      return db.rows(
        'select cwd, commitment_id from build_run where cwd is not null and commitment_id is not null order by id desc limit $1',
        [limit]
      );
    },
  };
}

module.exports = { create };
