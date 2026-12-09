import { DatabaseSync } from 'node:sqlite';
import { Logger } from '../services/logger.service';

export interface CommentRow {
    id: number;
    post_id: number;
    user_id: number;
    body: string;
    hidden: number;
    created_at: string;
}

export interface CommentWithAuthor extends CommentRow {
    authorName: string;
    authorEmail: string;
}

export interface PostInteractionSummary {
    /** emoji → count (all reactions incl. the ❤️ "like"). */
    reactions: Record<string, number>;
    commentCount: number;
}

/**
 * Free-tier reactions around paywalled root posts: emoji reactions (one per
 * emoji per user; the ❤️ 'like' is just a reaction) and flat comment threads.
 * Everything gates on the post being visible (posts.hidden = 0); hiding a post
 * hides its reactions + comments for free.
 */
export class InteractionsRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init(): Promise<void> {
        this.db = new DatabaseSync(this.dbPath);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('InteractionsRepository', `WAL journal mode unavailable; using default. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS post_reactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                post_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                emoji TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE (post_id, user_id, emoji)
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_reactions_post ON post_reactions (post_id)');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS post_comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                post_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                hidden INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_comments_post ON post_comments (post_id, created_at)');
    }

    private requireDb(): DatabaseSync {
        if (!this.db) throw new Error('InteractionsRepository not initialized');
        return this.db;
    }

    // ----- reactions ----------------------------------------------------------

    /** Toggle one emoji reaction for a user on a post (returns the new state + counts). */
    async toggleReaction(postId: number, userId: number, emoji: string): Promise<{ added: boolean; counts: Record<string, number> }> {
        const db = this.requireDb();
        const clean = String(emoji || '').trim().slice(0, 16);
        const existing = db.prepare('SELECT id FROM post_reactions WHERE post_id = ? AND user_id = ? AND emoji = ?')
            .get(postId, userId, clean) as { id: number } | undefined;
        let added: boolean;
        if (existing) {
            db.prepare('DELETE FROM post_reactions WHERE id = ?').run(existing.id);
            added = false;
        } else {
            db.prepare('INSERT OR IGNORE INTO post_reactions (post_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)')
                .run(postId, userId, clean, new Date().toISOString());
            added = true;
        }
        return { added, counts: await this.reactionCounts(postId) };
    }

    private async reactionCounts(postId: number): Promise<Record<string, number>> {
        const rows = this.requireDb().prepare(
            'SELECT emoji, COUNT(*) AS c FROM post_reactions WHERE post_id = ? GROUP BY emoji'
        ).all(postId) as any[];
        const counts: Record<string, number> = {};
        for (const r of rows || []) counts[String(r.emoji)] = Number(r.c);
        return counts;
    }

    async getUserReactions(postId: number, userId: number): Promise<string[]> {
        const rows = this.requireDb().prepare(
            'SELECT emoji FROM post_reactions WHERE post_id = ? AND user_id = ?'
        ).all(postId, userId) as any[];
        return (rows || []).map((r) => String(r.emoji));
    }

    /** Feed-card summaries for many posts at once (reactions + comment counts). */
    async getInteractionSummaries(postIds: number[]): Promise<Map<number, PostInteractionSummary>> {
        const ids = [...new Set((postIds || []).map(Number).filter(Boolean))];
        const result = new Map<number, PostInteractionSummary>();
        if (!ids.length) return result;
        const placeholders = ids.map(() => '?').join(',');

        const reactions = this.requireDb().prepare(
            `SELECT post_id, emoji, COUNT(*) AS c FROM post_reactions WHERE post_id IN (${placeholders}) GROUP BY post_id, emoji`
        ).all(...ids) as any[];
        for (const r of reactions || []) {
            const pid = Number(r.post_id);
            const summary = result.get(pid) || { reactions: {}, commentCount: 0 };
            summary.reactions[String(r.emoji)] = Number(r.c);
            result.set(pid, summary);
        }

        const comments = this.requireDb().prepare(
            `SELECT post_id, COUNT(*) AS c FROM post_comments WHERE post_id IN (${placeholders}) AND hidden = 0 GROUP BY post_id`
        ).all(...ids) as any[];
        for (const c of comments || []) {
            const pid = Number(c.post_id);
            const summary = result.get(pid) || { reactions: {}, commentCount: 0 };
            summary.commentCount = Number(c.c);
            result.set(pid, summary);
        }
        return result;
    }

    // ----- comments -----------------------------------------------------------

    async addComment(postId: number, userId: number, body: string): Promise<CommentWithAuthor> {
        const db = this.requireDb();
        const now = new Date().toISOString();
        const res = db.prepare('INSERT INTO post_comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?)')
            .run(postId, userId, String(body).slice(0, 500), now);
        const row = await this.getCommentById(Number(res.lastInsertRowid));
        if (!row) throw new Error('Failed to load created comment');
        return row;
    }

    async getCommentById(commentId: number): Promise<CommentWithAuthor | undefined> {
        const row = this.requireDb().prepare(`
            SELECT c.*, COALESCE(u.display_name, '') AS authorName, COALESCE(u.email, '') AS authorEmail
            FROM post_comments c LEFT JOIN users u ON u.id = c.user_id
            WHERE c.id = ?
        `).get(commentId) as any | undefined;
        return row ? this.commentWithAuthor(row) : undefined;
    }

    /** Public comment list for a visible post (hidden comments filtered). */
    async getComments(postId: number, opts: { beforeId?: number; limit?: number }): Promise<{ items: CommentWithAuthor[]; nextBefore: number | null }> {
        const limit = Math.min(50, Math.max(1, opts.limit || 20));
        const before = opts.beforeId ? Number(opts.beforeId) : null;
        const sql = `
            SELECT c.*, COALESCE(u.display_name, '') AS authorName, COALESCE(u.email, '') AS authorEmail
            FROM post_comments c LEFT JOIN users u ON u.id = c.user_id
            WHERE c.post_id = ? AND c.hidden = 0
            ${before ? 'AND c.id < ?' : ''}
            ORDER BY c.id DESC LIMIT ?
        `;
        const rows = before
            ? this.requireDb().prepare(sql).all(postId, before, limit)
            : this.requireDb().prepare(sql).all(postId, limit);
        const items = (rows as any[]).map((r) => this.commentWithAuthor(r)).sort((a, b) => a.id - b.id);
        const first = items[0];
        const nextBefore = first && items.length >= limit ? first.id - 1 : null;
        return { items, nextBefore };
    }

    /** Author or moderator: soft-hide a comment (keeps the audit trail; hides it publicly). */
    async hideComment(commentId: number): Promise<boolean> {
        const res = this.requireDb().prepare('UPDATE post_comments SET hidden = 1 WHERE id = ?').run(commentId);
        return Number(res.changes) > 0;
    }

    /** Warden moderation: recent comments (any status) with author + post snippet. */
    async listRecentComments(limit = 100): Promise<Array<CommentWithAuthor & { postBody: string; postStatus: string }>> {
        const rows = this.requireDb().prepare(`
            SELECT c.*, COALESCE(u.display_name, '') AS authorName, COALESCE(u.email, '') AS authorEmail,
                   COALESCE(p.body, '') AS postBody, COALESCE(p.status, '') AS postStatus
            FROM post_comments c
            LEFT JOIN users u ON u.id = c.user_id
            LEFT JOIN posts p ON p.id = c.post_id
            ORDER BY c.id DESC LIMIT ?
        `).all(Math.min(500, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({ ...this.commentWithAuthor(r), postBody: String(r.postBody || ''), postStatus: String(r.postStatus || '') }));
    }

    /** Warden moderation: every reaction with counts, newest posts first. */
    async listReactionSummary(limit = 100): Promise<Array<{ post_id: number; emoji: string; count: number }>> {
        const rows = this.requireDb().prepare(`
            SELECT post_id, emoji, COUNT(*) AS count FROM post_reactions
            GROUP BY post_id, emoji ORDER BY MAX(id) DESC LIMIT ?
        `).all(Math.min(500, Math.max(1, limit))) as any[];
        return (rows || []).map((r) => ({ post_id: Number(r.post_id), emoji: String(r.emoji), count: Number(r.count) }));
    }

    private commentWithAuthor(row: any): CommentWithAuthor {
        return {
            id: Number(row.id),
            post_id: Number(row.post_id),
            user_id: Number(row.user_id),
            body: String(row.body || ''),
            hidden: Number(row.hidden) || 0,
            created_at: String(row.created_at),
            authorName: String(row.authorName || ''),
            authorEmail: String(row.authorEmail || ''),
        };
    }
}
