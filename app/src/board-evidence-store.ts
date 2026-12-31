// src/board-evidence-store.ts — Taiga SCOPE Task #838 (Story #836, migration v67): the single owner of BOARD-scoped onboarding
// evidence (board_evidence). A board is subordinate evidence: it never routes and never decides a lane lifecycle (Lane Strategy
// Catalog, Story #780). It records what a board sample / reevaluation showed and feeds the entry-gate hold of that board's postings.
// Lane-level trust is NOT stored here: it is derived from the Catalog (lane-strategy-catalog.ts laneStateOf).
//
// WRITERS: setBoardEvidence, deleteBoardEvidence.   READERS: getBoardEvidence, listBoardEvidence.
import type { DbDriver } from "./db/driver.ts";
import { atomic, recordBoardEvent } from "./lane-strategy-catalog.ts";

export const BOARD_STATES = ["pending", "canary", "onboarded", "in_review", "blocked"] as const;
export type BoardState = (typeof BOARD_STATES)[number];

export interface BoardEvidence {
  provider: string;
  board: string;
  state: BoardState;
  previousState: BoardState | null;
  reason: string | null;
  evidence: string | null;
  stateChangedAt: string;
}

interface Row {
  provider: string; board: string; state: BoardState; previous_state: BoardState | null;
  reason: string | null; evidence: string | null; state_changed_at: string;
}

const COLS = "provider, board, state, previous_state, reason, evidence, state_changed_at";
const toRecord = (r: Row): BoardEvidence => ({
  provider: r.provider, board: r.board, state: r.state, previousState: r.previous_state,
  reason: r.reason, evidence: r.evidence, stateChangedAt: r.state_changed_at,
});

/** The evidence of exactly this board, or null (no inheritance from the lane). */
export async function getBoardEvidence(db: DbDriver, provider: string, board: string): Promise<BoardEvidence | null> {
  const rows = await db.query<Row>(`SELECT ${COLS} FROM board_evidence WHERE provider = ? AND board = ?`, [provider, board]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Every board record, provider first then board; optionally one state. */
export async function listBoardEvidence(db: DbDriver, state?: BoardState): Promise<BoardEvidence[]> {
  const order = "ORDER BY provider, board";
  const rows = state
    ? await db.query<Row>(`SELECT ${COLS} FROM board_evidence WHERE state = ? ${order}`, [state])
    : await db.query<Row>(`SELECT ${COLS} FROM board_evidence ${order}`);
  return rows.map(toRecord);
}

/** Lane Delete (Task #783/#838): the lane's board evidence goes with it (zero-state). Runs inside the caller's transaction. */
export async function deleteBoardEvidence(db: DbDriver, provider: string): Promise<void> {
  await db.query("DELETE FROM board_evidence WHERE provider = ?", [provider]);
}

/** Creates or moves one board to `state`; the previous state is kept and a no-op move changes nothing. The lane history notes the event (Catalog-owned). */
export async function setBoardEvidence(
  db: DbDriver, scope: { provider: string; board: string }, state: BoardState, detail: { reason?: string | null; evidence?: string | null } = {},
): Promise<BoardEvidence> {
  if (!(BOARD_STATES as readonly string[]).includes(state)) throw new Error(`unknown board state "${state}"`);
  const ts = new Date().toISOString();
  await atomic(db, async () => {
    const current = await getBoardEvidence(db, scope.provider, scope.board);
    if (!current) {
      await db.query(
        `INSERT INTO board_evidence (provider, board, state, reason, evidence, state_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [scope.provider, scope.board, state, detail.reason ?? null, detail.evidence ?? null, ts, ts, ts]);
    } else if (current.state !== state) {
      await db.query(
        `UPDATE board_evidence SET previous_state = state, state = ?, reason = ?, evidence = ?, state_changed_at = ?, updated_at = ? WHERE provider = ? AND board = ?`,
        [state, detail.reason ?? null, detail.evidence ?? null, ts, ts, scope.provider, scope.board]);
    }
    await recordBoardEvent(db, scope.provider, scope.board, state, { reason: detail.reason ?? null, evidence: detail.evidence ?? null, now: ts });
  });
  return (await getBoardEvidence(db, scope.provider, scope.board))!;
}
