'use strict';

// Aggregate: cardLanes. Table: card_lane (sql/054, sql-sqlite/026): the Plan kanban column the owner put a
// card in by hand (src/commitments/lanes.ts). Times are ISO text the app writes and every statement is
// portable, so src/repo/sqlite/cardLanes.ts re-exports this file.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Db = import('./types.ts').Db;
type Row = import('./types.ts').Row;

const ph = (xs: unknown[], from = 1): string => xs.map((_, i) => `$${i + from}`).join(',');

function create(db: Db) {
  return {
    /** The placement of one card, or null (the system places it). */
    async get(id: number | string): Promise<Row | null> {
      return db.one('select * from card_lane where commitment_id = $1', [Number(id)]);
    },

    /** The placements of these cards, in no particular order. */
    async forCards(ids: Array<number | string>): Promise<Row[]> {
      const want = [...new Set(ids.map(Number).filter(Number.isFinite))];
      if (!want.length) return [];
      return db.rows(`select * from card_lane where commitment_id in (${ph(want)})`, want);
    },

    /** Places a card (replaces its placement). Returns the row. */
    async set(id: number | string, v: { lane: string; waitingOn?: string | null; followUpAt?: string | null; need?: string | null; setBy: string; at?: string }): Promise<Row | null> {
      await db.query(
        `insert into card_lane (commitment_id, lane, waiting_on, follow_up_at, need, set_by, set_at) values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (commitment_id) do update set lane = excluded.lane, waiting_on = excluded.waiting_on, follow_up_at = excluded.follow_up_at,
           need = excluded.need, set_by = excluded.set_by, set_at = excluded.set_at`,
        [Number(id), v.lane, v.waitingOn ?? null, v.followUpAt ?? null, v.need ?? null, v.setBy, v.at || new Date().toISOString()]
      );
      return db.one('select * from card_lane where commitment_id = $1', [Number(id)]);
    },

    /** Forgets a card's placement (the system places it again). Returns how many rows went (0 or 1). */
    async clear(id: number | string): Promise<number> {
      const r = await db.query('delete from card_lane where commitment_id = $1', [Number(id)]);
      return r.rowCount || 0;
    },
  };
}

module.exports = { create };
