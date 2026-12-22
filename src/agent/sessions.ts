import type { Db } from '../db.js';
import type { ChatMessage } from './llm.js';
import type { SessionConstraints } from './policy.js';

/** A preview the user can answer with "yes". The confirmation itself lives in the confirmations table. */
export interface Pending {
  confirmation_id: string;
  total: number;
  requires_reconfirmation: boolean;
  reasons: string[];
  reconfirmAsked: boolean;
  /** Set when this is a group preview: the yes places the group order. */
  group_id?: string;
}
export interface SessionState {
  messages: ChatMessage[];
  constraints: SessionConstraints;
  pending?: Pending;
  /** The group order this chat is working on, so the group tools stay available on follow-ups. */
  groupId?: string;
  /** A delivery time the user asked for; code-made previews keep it. */
  deliverAt?: string;
}

/** Where Genie keeps conversations between turns. */
export interface SessionStore {
  load(userId: string, conversationId: string): Promise<SessionState | undefined>;
  save(userId: string, conversationId: string, s: SessionState): Promise<void>;
  delete(userId: string, conversationId: string): Promise<void>;
}

/** For tests and for running without a database: lost on restart. */
export class MemorySessionStore implements SessionStore {
  private m = new Map<string, string>();
  async load(u: string, c: string) {
    const v = this.m.get(`${u}:${c}`);
    return v ? (JSON.parse(v) as SessionState) : undefined;
  }
  async save(u: string, c: string, s: SessionState) {
    this.m.set(`${u}:${c}`, JSON.stringify(s));
  }
  async delete(u: string, c: string) {
    this.m.delete(`${u}:${c}`);
  }
}

/** Postgres-backed: a chat (and a preview waiting for "yes") survives restarts and the free host's sleep. */
export class DbSessionStore implements SessionStore {
  constructor(private readonly db: Db) {}
  async load(userId: string, conversationId: string) {
    const r = await this.db.query('SELECT state FROM chat_sessions WHERE user_id = $1 AND conversation_id = $2', [userId, conversationId]);
    return r.rows[0]?.state as SessionState | undefined;
  }
  async save(userId: string, conversationId: string, s: SessionState) {
    const state = JSON.stringify({ messages: s.messages, constraints: s.constraints, pending: s.pending, groupId: s.groupId });
    await this.db.query(
      `INSERT INTO chat_sessions (user_id, conversation_id, state, updated_at) VALUES ($1, $2, $3::jsonb, now())
       ON CONFLICT (user_id, conversation_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [userId, conversationId, state],
    );
  }
  async delete(userId: string, conversationId: string) {
    await this.db.query('DELETE FROM chat_sessions WHERE user_id = $1 AND conversation_id = $2', [userId, conversationId]);
  }
}
