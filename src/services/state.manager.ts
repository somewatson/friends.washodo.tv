import sqlite3 from 'sqlite3';
import path from 'path';
import { promisify } from 'util';
import { Logger } from './logger.service';

const DB_PATH = path.join(process.cwd(), 'data', 'streamers.db');

export class StateManager {
  private db: sqlite3.Database;
  private run: any;
  private get: any;
  private all: any;

  constructor() {
    this.db = new sqlite3.Database(DB_PATH);
    
    // Promisify database methods for async/await usage
    this.run = promisify(this.db.run).bind(this.db);
    this.get = promisify(this.db.get).bind(this.db);
    this.all = promisify(this.db.all).bind(this.db);
  }

  async load(): Promise<void> {
    // Ensure the state table exists
    await this.run(`
      CREATE TABLE IF NOT EXISTS streamer_state (
        username TEXT PRIMARY KEY,
        is_live INTEGER DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_notification_at DATETIME
      )
    `);

    // Migration: Ensure last_notification_at column exists for existing databases
    try {
      const columns = await this.all('PRAGMA table_info(streamer_state)');
      const hasNotificationColumn = columns.some((col: any) => col.name === 'last_notification_at');
      
      if (!hasNotificationColumn) {
        Logger.info('StateManager', 'Migrating database: Adding last_notification_at column...');
        await this.run('ALTER TABLE streamer_state ADD COLUMN last_notification_at DATETIME');
        Logger.info('StateManager', 'Migration successful.');
      }
    } catch (error) {
      Logger.error('StateManager', 'Migration failed:', error);
    }
  }

  async save(): Promise<void> {
    // No longer needs a bulk save since we write to DB in real-time
  }

  async isLive(username: string): Promise<boolean> {
    const row = await this.get('SELECT is_live FROM streamer_state WHERE username = ?', [username]);
    return row ? !!row.is_live : false;
  }

  async setLive(username: string, status: boolean): Promise<void> {
    await this.run(
      'INSERT INTO streamer_state (username, is_live, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(username) DO UPDATE SET is_live = excluded.is_live, updated_at = excluded.updated_at',
      [username, status ? 1 : 0]
    );
  }

  // Offline-blip debounce (in-memory; a reboot starts a fresh observation).
  // A crash/network blip makes Twitch report a stream offline for a cycle or
  // two before it resumes. Instead of treating the first offline observation
  // as a real ending (which fires a false "went offline" + a duplicate
  // "now LIVE!" when the same stream returns), runCheck only honours the
  // offline transition once the streamer has been continuously observed
  // offline for the confirmation window.
  private offlineSince = new Map<string, number>();

  /** Remember when we first observed the streamer offline (idempotent). */
  markOfflineObserved(username: string): void {
    const key = String(username || '').toLowerCase();
    if (!this.offlineSince.has(key)) this.offlineSince.set(key, Date.now());
  }

  /** The streamer is back before the confirmation window — drop the observation. */
  clearOfflineObserved(username: string): void {
    this.offlineSince.delete(String(username || '').toLowerCase());
  }

  /**
   * True when the streamer has been continuously observed offline for at
   * least `minMs`, consuming the observation so the offline transition
   * happens exactly once. False while still within the window (or when no
   * observation is pending).
   */
  confirmOffline(username: string, minMs: number): boolean {
    const key = String(username || '').toLowerCase();
    const since = this.offlineSince.get(key);
    if (since === undefined) return false;
    if (Date.now() - since < minMs) return false;
    this.offlineSince.delete(key);
    return true;
  }
}
