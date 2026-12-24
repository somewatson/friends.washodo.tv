import { DatabaseSync } from 'node:sqlite';
import { Logger } from './services/logger.service';

export class StreamerStateRepository {
    private db: DatabaseSync | null = null;
    private dbPath = process.env.DATABASE_PATH || './data/streamers.db';

    async init() {
        this.db = new DatabaseSync(this.dbPath);
        // Resilience against transient host I/O errors and two-process access:
        // WAL reduces per-transaction journal churn and busy_timeout avoids
        // "database is locked" under concurrent writes. WAL is best-effort -
        // it needs to create -wal/-shm files, which can fail on read-only or
        // restricted mounts; fall back to default journal mode instead of
        // crashing the process.
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
        } catch (err) {
            Logger.warn('StreamerStateRepository', `WAL journal mode unavailable; using default journal mode. | Context: ${(err as Error)?.message}`);
        }
        this.db.exec('PRAGMA busy_timeout = 5000');

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS streamer_status (
                username TEXT PRIMARY KEY,
                is_live INTEGER DEFAULT 0,
                live_since TEXT,
                last_thumbnail_url TEXT,
                profile_image_url TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_log (
                username TEXT,
                platform TEXT,
                target_id TEXT,
                sent_at TEXT,
                PRIMARY KEY (username, platform, target_id)
            )
        `);

        // Per-target recap cadence. The daily "all 24/7 streams" recap owns its
        // schedule here (keyed platform + target + kind) instead of a per-
        // streamer notification_log row, so a batch of always-on streams is sent
        // together once per alwaysOnMinutes window and survives restarts.
        // `last_snapshot` backs the change-driven friends digest: a JSON map
        // (username → {title, game, startedAt}) of what was last sent to the
        // target, so identical repeats are skipped and "still live" news is
        // detected by comparing the current live set against it.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS recap_state (
                platform TEXT NOT NULL,
                target_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                last_sent_at TEXT,
                last_snapshot TEXT,
                PRIMARY KEY (platform, target_id, kind)
            )
        `);
        // Migration guard: existing DBs predate last_snapshot. ALTER before any
        // index/query references the column (follows the repo's established
        // try/catch ADD COLUMN pattern).
        try { this.db.exec('ALTER TABLE recap_state ADD COLUMN last_snapshot TEXT'); } catch { /* column already exists */ }

        // Go-live ping tracking: when each target last announced each streamer's
        // go-live (solo ping or batch roundup). The friends digest uses this to
        // keep a freshly-announced go-live out of its "NOW LIVE" section (the
        // quiet window) — the roundup already told this target, so the digest
        // must not repeat the person as news minutes later.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS go_live_pings (
                platform TEXT NOT NULL,
                target_id TEXT NOT NULL,
                username TEXT NOT NULL,
                sent_at TEXT NOT NULL,
                PRIMARY KEY (platform, target_id, username)
            )
        `);

        // Persisted live-batch window (single row): the collab batch survives a
        // restart. A boot-time restore either resumes the window or flushes it
        // if it already closed — roundups are never lost to a reboot, and the
        // state is cleared before dispatch so a crash never double-flushes.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS live_batch_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                state TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS discord_integrations (
                guild_id TEXT PRIMARY KEY,
                channel_id TEXT,
                owner_id TEXT,
                bot_token TEXT,
                permissions TEXT,
                is_active INTEGER DEFAULT 1,
                notify_twitch INTEGER DEFAULT 1,
                notify_youtube INTEGER DEFAULT 0,
                notify_broadcasts INTEGER DEFAULT 1,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS mattermost_configs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                server_url TEXT,
                webhook_token TEXT,
                bot_token TEXT,
                channel_id TEXT,
                label TEXT,
                is_active INTEGER DEFAULT 1,
                notify_twitch INTEGER DEFAULT 1,
                notify_youtube INTEGER DEFAULT 0,
                notify_broadcasts INTEGER DEFAULT 1
            )
        `);

        // Action-centric Mattermost targeting ("which channel gets which message"):
        // the new source of truth. Each row assigns one channel on one server
        // (config identity) to one action — 'crew' (batch collab check),
        // 'signup' (join CTA), 'live' (go-live alerts), 'youtube' (digest), or
        // 'announcement:<id>' (a specific scheduled broadcast).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS action_channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action TEXT NOT NULL,
                server_url TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(action, server_url, channel_id)
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS webhooks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                url TEXT,
                label TEXT,
                is_active INTEGER DEFAULT 1,
                notify_twitch INTEGER DEFAULT 1,
                notify_broadcasts INTEGER DEFAULT 1,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS broadcast_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                cron_schedule TEXT DEFAULT '0 12 * * *',
                is_enabled INTEGER DEFAULT 0
            )
        `);
        
        // Initialize default settings if not present
        this.db.prepare('INSERT OR IGNORE INTO broadcast_settings (id, cron_schedule, is_enabled) VALUES (1, \'0 12 * * *\', 0)').run();

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS tracked_entities (
                username TEXT PRIMARY KEY,
                platform TEXT DEFAULT 'twitch',
                category TEXT,
                is_active INTEGER DEFAULT 1,
                notify_enabled INTEGER DEFAULT 1,
                show_on_page INTEGER DEFAULT 1,
                order_index INTEGER DEFAULT 0,
                chat_bot INTEGER DEFAULT 1,
                mod_status INTEGER DEFAULT 0,
                mod_checked_at TEXT,
                mod_override INTEGER DEFAULT 0
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS announcements (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                text TEXT,
                order_index INTEGER DEFAULT 0,
                is_active INTEGER DEFAULT 1,
                discord_enabled INTEGER DEFAULT 1,
                mattermost_enabled INTEGER DEFAULT 1,
                twitch_enabled INTEGER DEFAULT 0,
                start_date TEXT,
                end_date TEXT,
                cron_schedule TEXT,
                is_schedule INTEGER DEFAULT 0
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS youtube_channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                streamer_id TEXT,
                channel_id TEXT,
                channel_name TEXT,
                url TEXT,
                order_index INTEGER DEFAULT 0,
                is_visible INTEGER DEFAULT 1,
                notifications_enabled INTEGER DEFAULT 1,
                notification_type TEXT DEFAULT 'live',
                last_notified_video_id TEXT,
                last_digest_video_id TEXT,
                FOREIGN KEY (streamer_id) REFERENCES tracked_entities(username) ON DELETE CASCADE
            )
        `);

        // Captured Twitch chat messages (IRC capture service). msg_id is the
        // Twitch message UUID, unique across shared-chat mirrors — a message
        // sent on one channel and duplicated into others (same source-id) is
        // stored once, attributed to its true source room.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_messages (
                msg_id TEXT PRIMARY KEY,
                room_id TEXT,
                channel TEXT NOT NULL,
                user_id TEXT,
                username TEXT,
                display_name TEXT,
                message TEXT,
                emotes TEXT,
                source_room_id TEXT,
                source_id TEXT,
                tmi_sent_ts INTEGER,
                bot_reply TEXT,
                badges TEXT,
                badge_info TEXT,
                moderator INTEGER DEFAULT 0,
                deleted_at TEXT,
                created_at TEXT
            )
        `);
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_channel ON chat_messages (channel, rowid)'); } catch { /* index best-effort */ }

        // 24/7 first-timer welcomes — permanent record so a viewer is welcomed
        // ONCE per channel (survives the 30-day chat_messages prune). Rows are
        // tiny (one per welcomed viewer per 24/7 channel); no prune needed.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS twitch_welcomed_users (
                channel TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT,
                welcomed_at TEXT,
                PRIMARY KEY (channel, user_id)
            )
        `);

        // Bot-directed Twitch chat interactions (commands, mentions, chat-back,
        // cooldown skips) — who talked TO the bot and what it replied. Much
        // rarer than raw chat, so this is kept longer (180-day prune in the
        // runner) than the 30-day chat capture.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS twitch_bot_interactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                user_id TEXT,
                username TEXT,
                display_name TEXT,
                kind TEXT NOT NULL,
                message TEXT,
                bot_reply TEXT,
                command TEXT,
                tmi_sent_ts INTEGER,
                created_at TEXT
            )
        `);
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_twitch_bot_interactions_created ON twitch_bot_interactions (created_at)'); } catch { /* index best-effort */ }

        // Twitch raid notices (tmi 'raided' = USERNOTICE msg-id=raid) — the
        // runner records each one so the moderation analysis can tell "raid
        // hype" (a raider POG-flurry just after the notice) apart from real
        // spam. Kept short (48h prune in the runner); the analysis only needs
        // the last few hours.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_raid_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                user_id TEXT,
                username TEXT,
                display_name TEXT,
                viewer_count INTEGER,
                tmi_sent_ts INTEGER,
                occurred_at TEXT
            )
        `);
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_raid_events_channel_ts ON chat_raid_events (channel, occurred_at)'); } catch { /* index best-effort */ }

        // Echo-confirmed bot messages — Twitch echoes the bot's OWN accepted
        // messages back over IRC, and the chat-runner stores ONLY those echoes
        // (never "we called client.say" assumptions). This table is the ground
        // truth for the broadcast dedup ("did washodobot already show this exact
        // text in this chat?"). Feed-neutral: not part of the public /chat feed
        // or the moderation/recap analysis windows.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_bot_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                message TEXT NOT NULL,
                kind TEXT NOT NULL,
                sent_at TEXT NOT NULL
            )
        `);
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_bot_messages_channel ON chat_bot_messages (channel, id)'); } catch { /* index best-effort */ }

        // Reply dedup claims — cross-process guard against a single PRIVMSG
        // being answered twice (tmi re-emit after reconnect, or two runners
        // sharing ./data). The runner INSERT OR IGNOREs one row per
        // (channel, msg_id) BEFORE client.say; only the writer that got the
        // row replies, every other writer skips. Rows are tiny and pruned by
        // the runner's daily retention so the table never grows unbounded.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_reply_claims (
                channel TEXT NOT NULL,
                msg_id TEXT NOT NULL,
                kind TEXT,
                claimed_at TEXT,
                PRIMARY KEY (channel, msg_id)
            )
        `);

        // Chat viewer enrichment caches — fed by the chat-runner's batched
        // lookups, read by getChatMessages so the feed can render chatter
        // avatars, canonical display names, and emote images.
        //
        // Per-viewer profile (avatar + display name). Twitch IRC never carries
        // avatars, so the runner resolves each unseen user ONCE via Helix
        // (batched, app token) and stores the result here forever. Keyed by
        // user_id; username indexed for lookups when only the login is known.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_users_cache (
                user_id TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                display_name TEXT,
                avatar_url TEXT,
                resolved_at TEXT
            )
        `);
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_users_cache_username ON chat_users_cache (lower(username))'); } catch { /* index best-effort */ }

        // Per-emote image URL (id → resolved CDN URL). The IRC emotes tag only
        // carries emote IDs; the CDN URL needs the emote's set, so the runner
        // refreshes the global + per-channel emote lists (bounded, ~daily) and
        // the feed resolves only the ids on the current page against this.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS chat_emote_cache (
                emote_id TEXT PRIMARY KEY,
                name TEXT,
                set_id TEXT,
                image_url TEXT,
                refreshed_at TEXT
            )
        `);

        // Connected Twitch chatbot account (OAuth user token with chat:read/edit).
        // Single row; secrets live only here, never rendered to the UI or logged.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS twitch_chatbot (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                user_id TEXT,
                login TEXT,
                display_name TEXT,
                profile_image_url TEXT,
                access_token TEXT,
                refresh_token TEXT,
                scopes TEXT,
                expires_at INTEGER,
                updated_at TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS streamer_links (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                streamer_id TEXT,
                label TEXT,
                url TEXT,
                order_index INTEGER DEFAULT 0,
                title TEXT,
                description TEXT,
                icon_url TEXT,
                image_url TEXT,
                fetched_at TEXT,
                FOREIGN KEY (streamer_id) REFERENCES tracked_entities(username) ON DELETE CASCADE
            )
        `);

        // Migration for databases created before the metadata columns existed.
        for (const [col, decl] of [['title', 'TEXT'], ['description', 'TEXT'], ['icon_url', 'TEXT'], ['image_url', 'TEXT'], ['fetched_at', 'TEXT']]) {
            try { this.db.exec(`ALTER TABLE streamer_links ADD COLUMN ${col} ${decl}`); } catch { /* column already exists */ }
        }

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS discord_sessions (
                token_hash TEXT PRIMARY KEY,
                sessionId TEXT,
                userSequence INTEGER,
                shardId INTEGER,
                shardCount INTEGER,
                resumeURL TEXT,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS discord_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
                username TEXT,
                guild_name TEXT,
                channel_name TEXT,
                content TEXT,
                command TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS mattermost_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
                username TEXT,
                server_url TEXT,
                channel_id TEXT,
                content TEXT,
                command TEXT
            )
        `);




        this.db.exec(`
            CREATE TABLE IF NOT EXISTS discord_global_state (
                key TEXT PRIMARY KEY,
                value TEXT
            )
        `);

        // Two-channel split: the live (alerts) channel is `channel_id`; the
        // announcements/digest channel is optional — NULL = fall back to live.
        try { this.db.exec('ALTER TABLE discord_integrations ADD COLUMN announcements_channel_id TEXT'); } catch { /* column already exists */ }

        // Audit trail for !setup / Warden channel-setup runs (idempotent by
        // design; each run records one row with its outcome + how it passed).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS discord_setup_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT,
                channel_id TEXT,
                action TEXT NOT NULL,
                passed_via TEXT,
                created_at TEXT NOT NULL
            )
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_discord_setup_log_guild ON discord_setup_log (guild_id, id)');

        // Per-day per-platform notification volume counters (Warden analytics).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS notification_volume (
                day TEXT NOT NULL,
                platform TEXT NOT NULL,
                kind TEXT NOT NULL,
                count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, platform, kind)
            )
        `);

        // Small key/value store for bot behaviour settings (chat rules etc.).
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS bot_settings (
                key TEXT PRIMARY KEY,
                value TEXT
            )
        `);

        // Homepage "build your own network" email submissions.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS join_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'network',
                ip_hash TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
        `);
        // Migration: when the lead was offered an account invite (admin tool).
        try { this.db.exec('ALTER TABLE join_requests ADD COLUMN invited_at TEXT'); } catch { /* column already exists */ }

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS reach_metrics (
                source TEXT PRIMARY KEY,
                source_type TEXT NOT NULL,
                metric_type TEXT NOT NULL,
                value INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS reach_snapshots (
                date TEXT PRIMARY KEY,
                twitch_followers INTEGER NOT NULL DEFAULT 0,
                discord_members INTEGER NOT NULL DEFAULT 0,
                youtube_subscribers INTEGER NOT NULL DEFAULT 0,
                youtube_views INTEGER NOT NULL DEFAULT 0,
                youtube_videos INTEGER NOT NULL DEFAULT 0,
                streamers INTEGER NOT NULL DEFAULT 0,
                servers INTEGER NOT NULL DEFAULT 0,
                youtube_channels INTEGER NOT NULL DEFAULT 0
            )
        `);


        // Migration: Ensure necessary columns exist for existing databases

        const columns = this.db.prepare('PRAGMA table_info(streamer_status)').all() as any[];
        const columnNames = columns.map(col => col.name);

        if (!columnNames.includes('last_thumbnail_url')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding last_thumbnail_url column...');
            this.db.exec('ALTER TABLE streamer_status ADD COLUMN last_thumbnail_url TEXT');
        }
        if (!columnNames.includes('profile_image_url')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding profile_image_url column...');
            this.db.exec('ALTER TABLE streamer_status ADD COLUMN profile_image_url TEXT');
        }

        const discordColumns = this.db.prepare('PRAGMA table_info(discord_integrations)').all() as any[];
        const discordColumnNames = discordColumns.map(col => col.name);

        if (!discordColumnNames.includes('bot_token')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding bot_token column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN bot_token TEXT');
        }
        if (!discordColumnNames.includes('is_active')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding is_active column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN is_active INTEGER DEFAULT 1');
        }
        if (!discordColumnNames.includes('notify_twitch')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_twitch column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN notify_twitch INTEGER DEFAULT 1');
        }
        if (!discordColumnNames.includes('notify_youtube')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_youtube column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN notify_youtube INTEGER DEFAULT 0');
        }
        if (!discordColumnNames.includes('notify_broadcasts')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_broadcasts column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN notify_broadcasts INTEGER DEFAULT 1');
        }
        if (!discordColumnNames.includes('lock_channels')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding lock_channels column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN lock_channels INTEGER DEFAULT 0');
        }
        if (!discordColumnNames.includes('mod_role_ids')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding mod_role_ids column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN mod_role_ids TEXT');
        }
        // Per-guild Chat-back overrides (NULL = inherit the global default in
        // bot_settings — see loadChatConfig in src/utils/smalltalk.ts).
        if (!discordColumnNames.includes('chat_enabled')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_enabled column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN chat_enabled INTEGER');
        }
        if (!discordColumnNames.includes('chat_channels')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_channels column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN chat_channels TEXT');
        }
        if (!discordColumnNames.includes('chat_mentioned')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_mentioned column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN chat_mentioned INTEGER');
        }
        if (!discordColumnNames.includes('chat_pleasantries')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_pleasantries column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN chat_pleasantries INTEGER');
        }
        if (!discordColumnNames.includes('chat_cooldown')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_cooldown column to discord_integrations...');
            this.db.exec('ALTER TABLE discord_integrations ADD COLUMN chat_cooldown INTEGER');
        }

        const trackedColumns = this.db.prepare('PRAGMA table_info(tracked_entities)').all() as any[];
        const trackedColumnNames = trackedColumns.map(col => col.name);

        if (!trackedColumnNames.includes('order_index')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding order_index column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN order_index INTEGER DEFAULT 0');
        }
        if (!trackedColumnNames.includes('notify_enabled')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_enabled column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN notify_enabled INTEGER DEFAULT 1');
        }
        if (!trackedColumnNames.includes('show_on_page')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding show_on_page column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN show_on_page INTEGER DEFAULT 1');
        }
        if (!trackedColumnNames.includes('chat_bot')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding chat_bot column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN chat_bot INTEGER DEFAULT 1');
        }
        if (!trackedColumnNames.includes('mod_status')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding mod_status column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN mod_status INTEGER DEFAULT 0');
        }
        if (!trackedColumnNames.includes('mod_checked_at')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding mod_checked_at column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN mod_checked_at TEXT');
        }
        if (!trackedColumnNames.includes('mod_override')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding mod_override column to tracked_entities...');
            this.db.exec('ALTER TABLE tracked_entities ADD COLUMN mod_override INTEGER DEFAULT 0');
        }

        const mattermostColumns = this.db.prepare('PRAGMA table_info(mattermost_configs)').all() as any[];
        const mattermostColumnNames = mattermostColumns.map(col => col.name);

        if (!mattermostColumnNames.includes('is_active')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding is_active column to mattermost_configs...');
            this.db.exec('ALTER TABLE mattermost_configs ADD COLUMN is_active INTEGER DEFAULT 1');
        }
        if (!mattermostColumnNames.includes('notify_twitch')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_twitch column to mattermost_configs...');
            this.db.exec('ALTER TABLE mattermost_configs ADD COLUMN notify_twitch INTEGER DEFAULT 1');
        }
        if (!mattermostColumnNames.includes('notify_youtube')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_youtube column to mattermost_configs...');
            this.db.exec('ALTER TABLE mattermost_configs ADD COLUMN notify_youtube INTEGER DEFAULT 0');
        }
        if (!mattermostColumnNames.includes('notify_broadcasts')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notify_broadcasts column to mattermost_configs...');
            this.db.exec('ALTER TABLE mattermost_configs ADD COLUMN notify_broadcasts INTEGER DEFAULT 1');
        }

        const youtubeColumns = this.db.prepare('PRAGMA table_info(youtube_channels)').all() as any[];
        const youtubeColumnNames = youtubeColumns.map(col => col.name);

        if (!youtubeColumnNames.includes('notification_type')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding notification_type column to youtube_channels...');
            this.db.exec('ALTER TABLE youtube_channels ADD COLUMN notification_type TEXT DEFAULT \'live\'');
        }
        if (!youtubeColumnNames.includes('last_digest_video_id')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding last_digest_video_id column to youtube_channels...');
            this.db.exec('ALTER TABLE youtube_channels ADD COLUMN last_digest_video_id TEXT');
        }

        // Migration for databases created before the YouTube views/videos snapshot columns existed.
        try { this.db.exec('ALTER TABLE reach_snapshots ADD COLUMN youtube_views INTEGER NOT NULL DEFAULT 0'); } catch { /* column already exists */ }
        try { this.db.exec('ALTER TABLE reach_snapshots ADD COLUMN youtube_videos INTEGER NOT NULL DEFAULT 0'); } catch { /* column already exists */ }

        const annColumns = this.db.prepare('PRAGMA table_info(announcements)').all() as any[];
        const annColumnNames = annColumns.map(col => col.name);
        if (!annColumnNames.includes('last_sent_at')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding last_sent_at column to announcements...');
            this.db.exec('ALTER TABLE announcements ADD COLUMN last_sent_at TEXT');
        }
        if (!annColumnNames.includes('last_sent_summary')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding last_sent_summary column to announcements...');
            this.db.exec('ALTER TABLE announcements ADD COLUMN last_sent_summary TEXT');
        }
        if (!annColumnNames.includes('is_schedule')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding is_schedule column to announcements...');
            this.db.exec('ALTER TABLE announcements ADD COLUMN is_schedule INTEGER DEFAULT 0');
        }
        if (!annColumnNames.includes('mm_targets')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding mm_targets column to announcements...');
            this.db.exec('ALTER TABLE announcements ADD COLUMN mm_targets TEXT');
        }

        // Action-centric Mattermost targeting migration (one-time backfill).
        // The first boot with action_channels empty adopts the legacy target
        // layout: every active config that opted into a message type becomes an
        // explicit action row, and every announcement that used Mattermost keeps
        // its current recipients as JSON on mm_targets — so nothing silently
        // stops (or starts) receiving messages. Idempotent: only runs when the
        // table is empty.
        const acCount = this.db.prepare('SELECT COUNT(*) AS c FROM action_channels').get() as { c: number } | undefined;
        if (!acCount || Number(acCount.c) === 0) {
            const legacyConfigs = this.db.prepare('SELECT * FROM mattermost_configs').all() as any[];
            if (legacyConfigs && legacyConfigs.length) {
                Logger.info('StreamerStateRepository', `Migrating: seeding action_channels + announcement targets (${legacyConfigs.length} config(s))...`);
                const ins = this.db.prepare('INSERT OR IGNORE INTO action_channels (action, server_url, channel_id) VALUES (?, ?, ?)');
                const getSetting = (key: string): string => {
                    try {
                        const row = this.db!.prepare('SELECT value FROM bot_settings WHERE key = ?').get(key) as { value: string } | undefined;
                        return row ? String(row.value || '') : '';
                    } catch { return ''; }
                };
                const activeConfigs = legacyConfigs.filter((c: any) => c && String(c.server_url || '').trim() && String(c.channel_id || '').trim() && Number(c.is_active) !== 0);

                // Go-live + YouTube digest: one row per opted-in config.
                for (const c of activeConfigs) {
                    if (Number(c.notify_twitch) === 1) ins.run('live', String(c.server_url).trim(), String(c.channel_id).trim());
                    if (Number(c.notify_youtube) === 1) ins.run('youtube', String(c.server_url).trim(), String(c.channel_id).trim());
                }

                // Crew check + signup: carried a channel id in bot_settings.
                const crewCh = getSetting('live_batch_crew_channel');
                if (crewCh) {
                    const owned = legacyConfigs.find((c: any) => String(c.channel_id || '') === crewCh) || activeConfigs[0];
                    if (owned && String(owned.server_url || '').trim()) ins.run('crew', String(owned.server_url).trim(), crewCh);
                }
                const signupMode = getSetting('join_network_mode');
                if (signupMode === 'bot') {
                    const signupCh = getSetting('join_network_mm_channel');
                    if (signupCh) {
                        const wanted = getSetting('join_network_mm_server');
                        const owned = legacyConfigs.find((c: any) => String(c.channel_id || '') === signupCh)
                            || (wanted ? legacyConfigs.find((c: any) => String(c.server_url || '').trim() === wanted) : null)
                            || activeConfigs[0];
                        if (owned && String(owned.server_url || '').trim()) ins.run('signup', String(owned.server_url).trim(), signupCh);
                    }
                }

                // Announcements: pre-select today's Mattermost recipients so a
                // re-deploy never silently stops (or fan-outs) an announcement.
                const anns = this.db.prepare('SELECT * FROM announcements').all() as any[];
                for (const a of anns || []) {
                    if (Number((a as any).mattermost_enabled) !== 1) continue;
                    const recipients = activeConfigs
                        .filter((c: any) => Number(c.notify_broadcasts) !== 0)
                        .map((c: any) => ({ server_url: String(c.server_url).trim(), channel_id: String(c.channel_id).trim() }));
                    if (!recipients.length) continue;
                    this.db.prepare('UPDATE announcements SET mm_targets = ? WHERE id = ?')
                        .run(JSON.stringify(recipients), Number((a as any).id));
                }
            }
        }

        // Chat capture: bot's reply text, tagged when the runner answers a message.
        const chatColumns = this.db.prepare('PRAGMA table_info(chat_messages)').all() as any[];
        const haveCol = (name: string) => chatColumns.map((c: any) => c.name).includes(name);
        if (!haveCol('bot_reply')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding bot_reply column to chat_messages...');
            try { this.db.exec('ALTER TABLE chat_messages ADD COLUMN bot_reply TEXT'); } catch { /* concurrent migration */ }
        }
        // Chat moderation: raw badges JSON + a computed "is a channel moderator/crew"
        // flag (from tmi message tags) so the analysis window can exclude mods and
        // moderator bots, and a deleted_at stamp so already-removed messages are
        // never flagged. Additive ALTERs — older DBs created the table pre-column.
        if (!haveCol('badges')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding badges column to chat_messages...');
            try { this.db.exec('ALTER TABLE chat_messages ADD COLUMN badges TEXT'); } catch { /* concurrent migration */ }
        }
        // Sub tier + months (the badge-info tag) so the feed can show a "SUB2 · 12mo"
        // pill, not just "has any badge".
        if (!haveCol('badge_info')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding badge_info column to chat_messages...');
            try { this.db.exec('ALTER TABLE chat_messages ADD COLUMN badge_info TEXT'); } catch { /* concurrent migration */ }
        }
        if (!haveCol('moderator')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding moderator column to chat_messages...');
            try { this.db.exec('ALTER TABLE chat_messages ADD COLUMN moderator INTEGER DEFAULT 0'); } catch { /* concurrent migration */ }
        }
        if (!haveCol('deleted_at')) {
            Logger.info('StreamerStateRepository', 'Migrating: Adding deleted_at column to chat_messages...');
            try { this.db.exec('ALTER TABLE chat_messages ADD COLUMN deleted_at TEXT'); } catch { /* concurrent migration */ }
        }
        try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_clean ON chat_messages (channel, moderator, deleted_at)'); } catch { /* index best-effort */ }

        // Normalize tracked_entities.order_index so the admin drag-reorder is reliable.
        // Legacy rows can all share order_index 0 (added before the column existed or via
        // import), which makes ORDER BY order_index meaningless and MAX()+1 insertion collide.
        // Assign every row a distinct 0..n-1 index in its current sort order (order_index,
        // then rowid as the stable tiebreak). Idempotent: re-running preserves the sort order.
        this.db.exec(`
            WITH ranked AS (
                SELECT username, ROW_NUMBER() OVER (ORDER BY order_index, rowid) - 1 AS new_index
                FROM tracked_entities
            )
            UPDATE tracked_entities
            SET order_index = (SELECT new_index FROM ranked WHERE ranked.username = tracked_entities.username)
        `);

        // Seed a default Twitch-only community broadcast the first time the
        // announcements table is empty (fresh installs or after a reset).
        // Non-destructive: once the crew edits/deletes it, it never re-appears.
        const annCount = this.db.prepare('SELECT COUNT(*) AS c FROM announcements').get() as { c: number };
        if (!annCount || Number(annCount.c) === 0) {
            Logger.info('StreamerStateRepository', 'Seeding default Twitch community broadcast (hourly).');
            this.db.prepare(`
                INSERT INTO announcements (text, order_index, is_active, discord_enabled, mattermost_enabled, twitch_enabled, start_date, end_date, cron_schedule)
                VALUES (?, 0, 1, 0, 0, 1, NULL, NULL, '0 * * * *')
            `).run("See who's live across the Washodo crew — one hub, all the chats ➜ friends.washodo.tv 👀");
        }

    }

    async isKnownLive(username: string): Promise<boolean> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT is_live FROM streamer_status WHERE username = ?').get(username.toLowerCase());
        return row ? Boolean(row.is_live) : false;
    }

    /** All cached live/offline states (for at-a-glance lists and dashboards). */
    async getLiveStatuses(): Promise<{ username: string, is_live: number }[]> {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT username, is_live FROM streamer_status').all() as unknown as { username: string, is_live: number }[];
    }

    async getLiveSince(username: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT live_since FROM streamer_status WHERE username = ?').get(username.toLowerCase());
        return row ? (row.live_since as string) : null;
    }

    async getLastThumbnailUrl(username: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT last_thumbnail_url FROM streamer_status WHERE username = ?').get(username.toLowerCase());
        return row ? (row.last_thumbnail_url as string) : null;
    }

    async getProfileImageUrl(username: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT profile_image_url FROM streamer_status WHERE username = ?').get(username.toLowerCase());
        return row ? (row.profile_image_url as string) : null;
    }

    async setLive(username: string, startTime: string, thumbnailUrl: string | null = null, profileImageUrl: string | null = null) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO streamer_status (username, is_live, live_since, last_thumbnail_url, profile_image_url) VALUES (?, 1, ?, ?, ?) ON CONFLICT(username) DO UPDATE SET is_live = 1, live_since = ?, last_thumbnail_url = ?, profile_image_url = ?'
        ).run(username.toLowerCase(), startTime, thumbnailUrl, profileImageUrl, startTime, thumbnailUrl, profileImageUrl);
    }

    async setOffline(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO streamer_status (username, is_live, live_since) VALUES (?, 0, NULL) ON CONFLICT(username) DO UPDATE SET is_live = 0, live_since = NULL'
        ).run(username.toLowerCase());
    }

    async getStreamers() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM tracked_entities ORDER BY order_index ASC').all() as any[];
    }

    async getEntitiesByCategory(category: string): Promise<any[]> {
        if (!this.db) throw new Error('Database not initialized');
        const rows = this.db.prepare('SELECT * FROM tracked_entities WHERE category = ? AND is_active = 1 ORDER BY order_index ASC').all(category) as any[];
        return rows;
    }

    async getStreamerUsernamesByCategory(category: string): Promise<string[]> {
        const entities = await this.getEntitiesByCategory(category);
        return entities
            .filter(Boolean)
            .map((s: any) => (typeof s === 'object' && s !== null && s.username) ? String(s.username) : String(s));
    }

    async addTrackedEntity(username: string, category: string) {
        if (!this.db) throw new Error('Database not initialized');
        
        // Set order_index to the current max + 1 for new entries
        const maxOrderRow = this.db.prepare('SELECT MAX(order_index) as maxOrder FROM tracked_entities').get() as { maxOrder: number } | null;
        const nextOrder = (maxOrderRow?.maxOrder || 0) + 1;

        this.db.prepare(
            'INSERT INTO tracked_entities (username, category, order_index) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET category = excluded.category'
        ).run(username.toLowerCase(), category, nextOrder);
    }


    /**
     * Permanently remove a tracked entity and everything owned by it.
     *
     * The children MUST be deleted before the parent: `youtube_channels` and
     * `streamer_links` carry FOREIGN KEYs to `tracked_entities(username)` (SQLite
     * enforces these by default), so deleting only the roster entry fails with
     * `FOREIGN KEY constraint failed` whenever a streamer has a channel or link
     * configured. The entity's other owned rows (pending digest candidates,
     * cached live-status) are cleared at the same time so nothing orphaned
     * lingers. All deletes run inside a transaction. Returns row counts.
     */
    async removeTrackedEntity(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        const key = username.toLowerCase();
        this.db.exec('BEGIN');
        try {
            const youtubeChannels = Number(this.db.prepare('DELETE FROM youtube_channels WHERE streamer_id = ?').run(key).changes) || 0;
            const links = Number(this.db.prepare('DELETE FROM streamer_links WHERE streamer_id = ?').run(key).changes) || 0;
            const pending = this.tableExists('youtube_pending')
                ? Number(this.db.prepare('DELETE FROM youtube_pending WHERE streamer_id = ?').run(key).changes) || 0
                : 0;
            const statusRow = Number(this.db.prepare('DELETE FROM streamer_status WHERE username = ?').run(key).changes) || 0;
            const entity = Number(this.db.prepare('DELETE FROM tracked_entities WHERE username = ?').run(key).changes) || 0;
            this.db.exec('COMMIT');
            return { entity, youtubeChannels, links, pending, statusRow };
        } catch (err) {
            try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
            throw err;
        }
    }

    /**
     * Everything that removing this entity would cascade-delete: the roster
     * entry itself, its YouTube channels, profile links, pending digest
     * candidates, and its cached live-status row (if any). Backs the
     * remove-confirmation page so it always reflects exactly what the deletion
     * will remove.
     */
    async getCascadeSummary(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        const key = username.toLowerCase();
        const entity = (this.db.prepare('SELECT * FROM tracked_entities WHERE username = ?').get(key) as any) || null;
        const channels = this.db.prepare('SELECT id, channel_id, channel_name, url FROM youtube_channels WHERE streamer_id = ? ORDER BY order_index ASC').all(key) as any[];
        const links = this.db.prepare('SELECT id, label, url FROM streamer_links WHERE streamer_id = ? ORDER BY order_index ASC').all(key) as any[];
        const pending = this.tableExists('youtube_pending')
            ? this.db.prepare('SELECT channel_id, channel_name, video_id, title, url FROM youtube_pending WHERE streamer_id = ? ORDER BY detected_at ASC').all(key) as any[]
            : [];
        const hasStatusRow = (this.db.prepare('SELECT 1 AS x FROM streamer_status WHERE username = ?').get(key) as any) != null;
        return {
            entity,
            channels,
            links,
            pending,
            hasStatusRow,
            total: (channels?.length || 0) + (links?.length || 0) + (pending?.length || 0) + (hasStatusRow ? 1 : 0),
        };
    }

    /** Whether a table exists in this database (`youtube_pending` is optional — the YouTube repo creates it). */
    private tableExists(name: string): boolean {
        if (!this.db) return false;
        const row = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
        return Boolean(row);
    }

    async toggleStreamerNotification(username: string, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE tracked_entities SET notify_enabled = ? WHERE username = ?')
            .run(enabled ? 1 : 0, username.toLowerCase());
    }

    async toggleStreamerVisibility(username: string, visible: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE tracked_entities SET show_on_page = ? WHERE username = ?')
            .run(visible ? 1 : 0, username.toLowerCase());
    }

    /** Whether the chat bot participates (chat-back/broadcasts) in this streamer's chat. */
    async setStreamerChatBot(username: string, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE tracked_entities SET chat_bot = ? WHERE username = ?')
            .run(enabled ? 1 : 0, username.toLowerCase());
    }

    /** Persist the chat bot's detected mod status for one channel (from tmi USERSTATE). */
    async updateChatModStatus(username: string, mod: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        // Never clobber a manual override row (mod_override 1/2): the operator's
        // word wins until they set it back to Auto (0).
        this.db.prepare(`
            UPDATE tracked_entities SET mod_status = ?, mod_checked_at = ?
            WHERE username = ? AND IFNULL(mod_override, 0) = 0
        `).run(mod ? 1 : 0, new Date().toISOString(), username.toLowerCase());
    }

    /** Manually force a channel's mod state (0 = auto, 1 = modded, 2 = not modded). */
    async setStreamerModOverride(username: string, mode: number) {
        if (!this.db) throw new Error('Database not initialized');
        const clamped = mode === 1 ? 1 : mode === 2 ? 2 : 0;
        this.db.prepare('UPDATE tracked_entities SET mod_override = ?, mod_checked_at = ? WHERE username = ?')
            .run(clamped, new Date().toISOString(), username.toLowerCase());
    }

    /** Chat-bot channels with a manual mod override (username → 1 modded / 2 not-modded). */
    async getChatModOverrides(): Promise<Array<{ username: string, mod_override: number }>> {
        if (!this.db) return [];
        const rows = this.db.prepare(`
            SELECT username, mod_override FROM tracked_entities
            WHERE chat_bot = 1 AND IFNULL(mod_override, 0) != 0
        `).all() as any[];
        return (rows || []).map((r: any) => ({ username: String(r.username || '').toLowerCase(), mod_override: Number(r.mod_override) || 0 }));
    }

    /** Tracked, active Twitch channels where the bot is allowed to chat (chat_bot=1). */
    async getTwitchChatChannels(): Promise<string[]> {
        if (!this.db) return [];
        const rows = this.db.prepare(`
            SELECT username FROM tracked_entities
            WHERE is_active = 1 AND platform != 'youtube' AND chat_bot = 1
        `).all() as any[];
        return (rows || [])
            .map((r: any) => String(r.username || '').toLowerCase().replace(/^#/, '').trim())
            .filter(Boolean);
    }

    async updateStreamerOrder(updates: {username: string, orderIndex: number}[]) {
        if (!this.db) throw new Error('Database not initialized');

        // Re-index from the array position (0..n-1). This is robust even if a
        // client sends duplicate/absent orderIndex values, and keeps indexes
        // gapless so the next MAX()+1 insert lands at the end.
        const entries = (updates || []).filter(u => u && typeof u.username === 'string');
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry) continue;
            this.db.prepare('UPDATE tracked_entities SET order_index = ? WHERE username = ?')
                .run(i, entry.username.toLowerCase());
        }
    }

    async searchTrackedStreamers(query: string): Promise<any[]> {
        if (!this.db) throw new Error('Database not initialized');
        const rows = this.db.prepare('SELECT username FROM tracked_entities WHERE username LIKE ? AND is_active = 1').all(`%${query.toLowerCase()}%`) as { username: string }[];
        return rows.map(row => ({
            broadcaster_login: row.username,
            display_name: row.username, // we don't have display name in tracked_entities
            id: '', // we don't have ID in tracked_entities
            is_live: false // we don't know without calling Twitch
        }));
    }


    async getMattermostConfigs() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM mattermost_configs').all() as any[];
    }

    async addMattermostConfig(config: { server_url: string, webhook_token: string, bot_token: string, channel_id: string, label: string }) {
        if (!this.db) throw new Error('Database not initialized');
        // channel_id is a server-identity leftover; the action-centric model
        // attaches channels to actions instead. Always coerce to a string so an
        // empty/missing channel never breaks the insert.
        this.db.prepare(
            'INSERT INTO mattermost_configs (server_url, webhook_token, bot_token, channel_id, label) VALUES (?, ?, ?, ?, ?)'
        ).run(String(config.server_url || ''), String(config.webhook_token || ''), String(config.bot_token || ''), String(config.channel_id || ''), String(config.label || ''));
    }

    async getDiscordIntegrations() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM discord_integrations').all() as any[];
    }

    async removeDiscordIntegration(guildId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM discord_integrations WHERE guild_id = ?').run(guildId);
    }

    async toggleDiscordIntegration(guildId: string, active: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET is_active = ? WHERE guild_id = ?')
            .run(active ? 1 : 0, guildId);
    }

    async markDiscordIntegrationInactive(guildId: string) {
        if (!this.db) throw new Error('Database not initialized');
        // Room to store and surface BOTH the guild id and the channel id: the
        // notifier passes whatever it has, so update whichever column matches.
        const result = this.db.prepare('UPDATE discord_integrations SET is_active = 0 WHERE guild_id = ? OR channel_id = ?')
            .run(guildId, guildId);
        if (result.changes === 0) {
            Logger.warn('StreamerStateRepository', `markDiscordIntegrationInactive: no integration matched (${guildId})`);
        } else {
            Logger.info('StreamerStateRepository', `Marked Discord integration inactive (${guildId}).`);
        }
    }

    async toggleDiscordYouTubeNotifications(guildId: string, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET notify_youtube = ? WHERE guild_id = ?')
            .run(enabled ? 1 : 0, guildId);
    }

    async toggleDiscordTwitchNotifications(guildId: string, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET notify_twitch = ? WHERE guild_id = ?')
            .run(enabled ? 1 : 0, guildId);
    }

    async toggleDiscordBroadcastNotifications(guildId: string, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET notify_broadcasts = ? WHERE guild_id = ?')
            .run(enabled ? 1 : 0, guildId);
    }

    /** Save a guild's Chat-back overrides. Explicit write: a computed `null`
     *  CLEARS that field back to "inherit the global default"; any provided
     *  value is stored as-is. `channels` is 'none' (no unprompted chat-back in
     *  this server), a JSON array of allowed channel ids, or null to inherit. */
    async setDiscordChatSettings(guildId: string, patch: {
        enabled?: boolean | null,
        channels?: 'none' | string[] | null,
        mentioned?: boolean | null,
        pleasantries?: boolean | null,
        cooldownSeconds?: number | null,
    }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(`
            UPDATE discord_integrations SET
                chat_enabled = ?,
                chat_channels = ?,
                chat_mentioned = ?,
                chat_pleasantries = ?,
                chat_cooldown = ?
            WHERE guild_id = ?
        `).run(
            patch.enabled == null ? null : (patch.enabled ? 1 : 0),
            patch.channels === 'none' ? 'none' : (Array.isArray(patch.channels) ? JSON.stringify(patch.channels.filter((c: string) => typeof c === 'string' && c)) : null),
            patch.mentioned == null ? null : (patch.mentioned ? 1 : 0),
            patch.pleasantries == null ? null : (patch.pleasantries ? 1 : 0),
            patch.cooldownSeconds == null ? null : Math.max(1, Math.floor(Number(patch.cooldownSeconds))),
            guildId,
        );
    }

    /** Clear every Chat-back override for a guild (back to "uses defaults"). */
    async clearDiscordChatSettings(guildId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET chat_enabled = NULL, chat_channels = NULL, chat_mentioned = NULL, chat_pleasantries = NULL, chat_cooldown = NULL WHERE guild_id = ?')
            .run(guildId);
    }

    async toggleMattermostConfig(id: number, active: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        // We need to add is_active to mattermost_configs table if it doesn't exist.
        // But for now, let's assume it exists or we'll add it in init().
        this.db.prepare('UPDATE mattermost_configs SET is_active = ? WHERE id = ?')
            .run(active ? 1 : 0, id);
    }

    async toggleMattermostYouTubeNotifications(id: number, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE mattermost_configs SET notify_youtube = ? WHERE id = ?')
            .run(enabled ? 1 : 0, id);
    }

    async toggleMattermostTwitchNotifications(id: number, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE mattermost_configs SET notify_twitch = ? WHERE id = ?')
            .run(enabled ? 1 : 0, id);
    }

    async toggleMattermostBroadcastNotifications(id: number, enabled: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE mattermost_configs SET notify_broadcasts = ? WHERE id = ?')
            .run(enabled ? 1 : 0, id);
    }

    async removeMattermostConfig(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM mattermost_configs WHERE id = ?').run(id);
    }

    async updateMattermostLabel(id: number, label: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE mattermost_configs SET label = ? WHERE id = ?')
            .run(label, id);
    }

    // ----- Action-centric Mattermost channels --------------------------------

    async getActionChannels(action?: string | null): Promise<any[]> {
        if (!this.db) return [];
        if (action) return this.db.prepare('SELECT * FROM action_channels WHERE action = ? ORDER BY id').all(action) as any[];
        return this.db.prepare('SELECT * FROM action_channels ORDER BY action, id').all() as any[];
    }

    /**
     * Replace every channel pick for one action (single or multi). Atomic: a
     * failed write rolls back, so an action can never be left half-assigned.
     */
    async setActionChannels(action: string, picks: Array<{ server_url: string, channel_id: string }>): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const actionKey = String(action || '').trim();
        if (!actionKey) return;
        this.db.exec('BEGIN');
        try {
            this.db.prepare('DELETE FROM action_channels WHERE action = ?').run(actionKey);
            const ins = this.db.prepare('INSERT OR IGNORE INTO action_channels (action, server_url, channel_id) VALUES (?, ?, ?)');
            for (const p of picks || []) {
                const srv = String(p?.server_url || '').trim();
                const ch = String(p?.channel_id || '').trim();
                if (srv && ch) ins.run(actionKey, srv, ch);
            }
            this.db.exec('COMMIT');
        } catch (err) {
            try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
            throw err;
        }
    }

    async removeActionChannel(id: number): Promise<void> {
        if (!this.db) return;
        this.db.prepare('DELETE FROM action_channels WHERE id = ?').run(id);
    }

    /** Parse the JSON mm_targets column into [{ server_url, channel_id }]. */
    announcementMattermostTargets(ann: any): Array<{ server_url: string, channel_id: string }> {
        try {
            const raw = ann?.mm_targets;
            if (!raw) return [];
            const arr = JSON.parse(String(raw));
            return Array.isArray(arr)
                ? arr.filter((t: any) => t && String(t.server_url || '').trim() && String(t.channel_id || '').trim())
                : [];
        } catch { return []; }
    }

    async getWebhooks() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM webhooks').all() as any[];
    }

    async addWebhook(webhook: { url: string, label: string }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('INSERT INTO webhooks (url, label) VALUES (?, ?)')
            .run(webhook.url, webhook.label);
    }

    async removeWebhook(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
    }

    async toggleWebhook(id: number, active: boolean) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE webhooks SET is_active = ? WHERE id = ?')
            .run(active ? 1 : 0, id);
    }

    async getBroadcastSettings() {
        throw new Error('Deprecated: Use individual announcement settings instead.');
    }

    async saveBroadcastSettings(settings: { cron_schedule: string, is_enabled: boolean }) {
        throw new Error('Deprecated: Use individual announcement settings instead.');
    }

    async getAnnouncements() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM announcements ORDER BY order_index ASC').all() as any[];
    }

    async saveAnnouncement(announcement: { id?: number, text: string, order_index: number, is_active: boolean, discord_enabled: boolean, mattermost_enabled: boolean, twitch_enabled: boolean, start_date: string | null, end_date: string | null, cron_schedule?: string | null, is_schedule?: number | boolean, mm_targets?: string | null }) {
        if (!this.db) throw new Error('Database not initialized');
        const isSchedule = announcement.is_schedule ? 1 : 0;
        // undefined keeps the stored value; null explicitly clears the channels.
        const mmTargets = announcement.mm_targets === undefined ? undefined : String(announcement.mm_targets || '');
        // Designating a schedule message is exclusive: only ONE announcement
        // may be the !schedule message, so claiming it clears any other.
        const clearOtherSchedules = (exceptId: number) => {
            this.db!.prepare('UPDATE announcements SET is_schedule = 0 WHERE is_schedule = 1 AND id != ?').run(exceptId);
        };
        if (announcement.id) {
            if (mmTargets === undefined) {
                this.db.prepare(`
                    UPDATE announcements 
                    SET text = ?, order_index = ?, is_active = ?, discord_enabled = ?, mattermost_enabled = ?, twitch_enabled = ?, start_date = ?, end_date = ?, cron_schedule = ?, is_schedule = ?
                    WHERE id = ?
                `).run(announcement.text, announcement.order_index, announcement.is_active ? 1 : 0, announcement.discord_enabled ? 1 : 0, announcement.mattermost_enabled ? 1 : 0, announcement.twitch_enabled ? 1 : 0, announcement.start_date ?? null, announcement.end_date ?? null, announcement.cron_schedule ?? null, isSchedule, announcement.id);
            } else {
                this.db.prepare(`
                    UPDATE announcements 
                    SET text = ?, order_index = ?, is_active = ?, discord_enabled = ?, mattermost_enabled = ?, twitch_enabled = ?, start_date = ?, end_date = ?, cron_schedule = ?, is_schedule = ?, mm_targets = ?
                    WHERE id = ?
                `).run(announcement.text, announcement.order_index, announcement.is_active ? 1 : 0, announcement.discord_enabled ? 1 : 0, announcement.mattermost_enabled ? 1 : 0, announcement.twitch_enabled ? 1 : 0, announcement.start_date ?? null, announcement.end_date ?? null, announcement.cron_schedule ?? null, isSchedule, mmTargets || null, announcement.id);
            }
            if (isSchedule) clearOtherSchedules(announcement.id);
        } else {
            const cols = 'text, order_index, is_active, discord_enabled, mattermost_enabled, twitch_enabled, start_date, end_date, cron_schedule, is_schedule, mm_targets';
            const q = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?';
            const res = this.db.prepare(`INSERT INTO announcements (${cols}) VALUES (${q})`).run(announcement.text, announcement.order_index, announcement.is_active ? 1 : 0, announcement.discord_enabled ? 1 : 0, announcement.mattermost_enabled ? 1 : 0, announcement.twitch_enabled ? 1 : 0, announcement.start_date ?? null, announcement.end_date ?? null, announcement.cron_schedule ?? null, isSchedule, mmTargets || null);
            if (isSchedule) clearOtherSchedules(Number(res.lastInsertRowid));
        }
    }

    /**
     * Designate ONE announcement as the single !schedule message: every other
     * announcement's flag is cleared (a broadcast list toggle / the form both
     * keep the invariant that at most one schedule message exists).
     */
    async setScheduleAnnouncement(id: number): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        this.db.exec('BEGIN');
        try {
            this.db.prepare('UPDATE announcements SET is_schedule = 0 WHERE is_schedule = 1').run();
            this.db.prepare('UPDATE announcements SET is_schedule = 1 WHERE id = ?').run(id);
            this.db.exec('COMMIT');
        } catch (err) {
            try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
            throw err;
        }
    }

    /** Remove the !schedule designation from one announcement (no one is left as schedule). */
    async clearScheduleAnnouncement(id: number): Promise<void> {
        if (!this.db) return;
        this.db.prepare('UPDATE announcements SET is_schedule = 0 WHERE id = ?').run(id);
    }

    async deleteAnnouncement(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM announcements WHERE id = ?').run(id);
    }

    async updateAnnouncementOrder(updates: {id: number, orderIndex: number}[]) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.exec('BEGIN');
        try {
            for (const update of updates) {
                this.db.prepare('UPDATE announcements SET order_index = ? WHERE id = ?').run(update.orderIndex, update.id);
            }
            this.db.exec('COMMIT');
        } catch (err) {
            try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
            throw err;
        }
    }

    /** Record when an announcement last fired + a short human summary of the result. */
    async recordBroadcastSent(announcementId: number, summary: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE announcements SET last_sent_at = ?, last_sent_summary = ? WHERE id = ?')
            .run(new Date().toISOString(), String(summary || ''), announcementId);
    }

    /**
     * Store one captured Twitch chat message. INSERT OR IGNORE on msg_id keeps
     * shared-chat mirrors (same message duplicated into N rooms) stored once.
     */
    async insertChatMessage(msg: {
        msg_id: string,
        room_id?: string | null,
        channel: string,
        user_id?: string | null,
        username?: string | null,
        display_name?: string | null,
        message: string,
        emotes?: string | null,
        source_room_id?: string | null,
        source_id?: string | null,
        tmi_sent_ts?: number | null,
        badges?: string | null,
        badge_info?: string | null,
        moderator?: boolean | number | null,
    }) {
        if (!this.db) throw new Error('Database not initialized');
        const m = msg || {} as any;
        this.db.prepare(`
            INSERT OR IGNORE INTO chat_messages
                (msg_id, room_id, channel, user_id, username, display_name, message, emotes, source_room_id, source_id, tmi_sent_ts, badges, badge_info, moderator, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            String(m.msg_id || ''),
            m.room_id ?? null,
            String(m.channel || '').toLowerCase().replace(/^#/, ''),
            m.user_id ?? null,
            m.username ?? null,
            m.display_name ?? null,
            String(m.message || ''),
            m.emotes ?? null,
            m.source_room_id ?? null,
            m.source_id ?? null,
            m.tmi_sent_ts ?? null,
            m.badges ?? null,
            m.badge_info ?? null,
            m.moderator ? 1 : 0,
            new Date().toISOString(),
        );
    }

    /**
     * Captured messages for one OR more channels, newest first (rowid desc),
     * cursor-paginated. `beforeRowId` pages back into old history; `afterRowId`
     * fetches only messages newer than a cursor (live polling). Optional
     * plain-text search on the message body. Rows carry rowid AS id.
     */
    async getChatMessages(opts: { channel?: string | null, channels?: string[] | null, limit?: number, beforeRowId?: number | null, afterRowId?: number | null, q?: string | null }): Promise<Array<Record<string, any>>> {
        if (!this.db) return [];
        const channels = (opts.channels && opts.channels.length)
            ? opts.channels.map((c) => String(c).toLowerCase().replace(/^#/, '')).filter(Boolean)
            : (opts.channel ? [String(opts.channel).toLowerCase().replace(/^#/, '')] : []);
        if (channels.length === 0) return [];
        const limit = Math.min(Math.max(1, Number(opts.limit) || 50), 200);
        // Shared-chat messages are captured once PER ROOM (each mirror carries its
        // own msg_id but the same source_id), so a multi-channel query needs slack
        // to still yield `limit` UNIQUE messages after the dedupe below — a busy
        // 6-way shared session could otherwise return far too few rows.
        const rawCap = channels.length > 1 ? Math.min(400, Math.max(limit, limit * 6)) : limit;

        const placeholders = channels.map(() => '?').join(',');
        let sql = `SELECT rowid AS id, msg_id, channel, user_id, username, display_name, message, emotes, source_room_id, source_id, tmi_sent_ts, bot_reply, badges, badge_info, moderator, deleted_at, created_at FROM chat_messages WHERE channel IN (${placeholders})`;
        const params: any[] = [...channels];
        if (opts.beforeRowId) { sql += ' AND rowid < ?'; params.push(Number(opts.beforeRowId)); }
        if (opts.afterRowId) { sql += ' AND rowid > ?'; params.push(Number(opts.afterRowId)); }
        const q = String(opts.q || '').trim();
        if (q) {
            sql += " AND message LIKE ? ESCAPE '\\'";
            params.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
        }
        sql += ' ORDER BY rowid DESC LIMIT ?';
        params.push(rawCap);
        const stmt = this.db.prepare(sql);
        const rows = stmt.all(...params) as unknown as Array<Record<string, any>>;

        // Shared-chat dedupe: the same message was delivered (and captured) once
        // in EVERY room of the session — N rows, distinct msg_ids, one shared
        // source_id (the origin message's id). Present each message ONCE in the
        // combined feed, preferring the true-source row (msg_id === source_id —
        // the delivery captured in the chat it was actually sent in), so a
        // message is attributed to the chat it came from. Plain messages have no
        // source_id → keyed by their own msg_id → untouched. Single-channel
        // queries can't contain two rows of one message, so this is a no-op there.
        const out: Array<Record<string, any>> = [];
        const seenIdx = new Map<string, number>();
        for (const r of rows) {
            const key = String(r.source_id || r.msg_id || '');
            if (!key) { out.push(r); continue; }
            const existing = seenIdx.get(key);
            if (existing === undefined) {
                seenIdx.set(key, out.length);
                out.push(r);
            } else {
                const cur = out[existing]!;
                if ((!cur.source_id || cur.msg_id !== cur.source_id) && r.source_id && r.msg_id === r.source_id) {
                    out[existing] = r; // swap in the true-source row for attribution
                }
            }
        }

        // Attach viewer enrichment from chat_users_cache (avatar + canonical
        // display name) so the feed can render a real chatter avatar with an
        // initial-letter fallback. No-op when the cache is empty; keyed on
        // user_id (present on tmi messages).
        const results = out.slice(0, limit);
        const seenUids = new Set<string>();
        for (const r of results) if (r.user_id && !seenUids.has(String(r.user_id))) seenUids.add(String(r.user_id));
        if (seenUids.size) {
            const ids = [...seenUids].map((u) => String(u));
            const marks = ids.map(() => '?').join(',');
            const profs = this.db.prepare(`SELECT user_id, display_name, avatar_url FROM chat_users_cache WHERE user_id IN (${marks})`).all(...ids) as any[];
            const profByUid = new Map<string, any>();
            for (const p of profs || []) profByUid.set(String(p.user_id), p);
            for (const r of results) {
                const p = r.user_id ? profByUid.get(String(r.user_id)) : null;
                if (p?.avatar_url) r.avatar = String(p.avatar_url);
                if (p?.display_name) r.chatter_display = String(p.display_name);
            }
        }
        return results;
    }

    /** Delete chat messages older than `days` days; returns the row count removed. */
    async pruneChatMessages(days: number): Promise<number> {
        if (!this.db) return 0;
        const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString();
        const res = this.db.prepare('DELETE FROM chat_messages WHERE created_at < ?').run(cutoff);
        return Number(res.changes || 0);
    }

    /**
     * Record one ECHO-CONFIRMED bot message — a message Twitch actually
     * displayed in a chat, which the chat-runner received back over IRC (never
     * a send-time assumption). This is the ground truth for the broadcast
     * dedup: a message Twitch dropped has no row, so a repeat is never blocked
     * by a send that never appeared.
     */
    async recordBotChatMessage(channel: string, message: string, kind: string): Promise<void> {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO chat_bot_messages (channel, message, kind, sent_at)
            VALUES (?, ?, ?, ?)
        `).run(
            String(channel || '').toLowerCase().replace(/^#/, ''),
            String(message || ''),
            String(kind || 'bot'),
            new Date().toISOString(),
        );
    }

    /**
     * Recent echo-confirmed bot messages for a channel, newest first (id desc).
     * `sinceIso` narrows to the dedup window; `limit` bounds the scan (a
     * channel carries only a handful of window rows, so the (channel, id)
     * index keeps this cheap). Powers both dedup checks: the "most recent bot
     * message is this text" and the "same text within the window" rules.
     */
    async getRecentBotChatMessages(channel: string, opts: { sinceIso?: string | null, limit?: number } = {}): Promise<Array<Record<string, any>>> {
        if (!this.db) return [];
        const ch = String(channel || '').toLowerCase().replace(/^#/, '');
        if (!ch) return [];
        const limit = Math.min(Math.max(1, Number(opts.limit) || 50), 200);
        let sql = 'SELECT id, channel, message, kind, sent_at FROM chat_bot_messages WHERE channel = ?';
        const params: any[] = [ch];
        if (opts.sinceIso) { sql += ' AND sent_at >= ?'; params.push(String(opts.sinceIso)); }
        sql += ' ORDER BY id DESC LIMIT ?';
        params.push(limit);
        return (this.db.prepare(sql).all(...params) as any[]) || [];
    }

    /** Delete echo-confirmed bot messages older than `days` days; returns the row count removed. */
    async pruneChatBotMessages(days: number): Promise<number> {
        if (!this.db) return 0;
        const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString();
        const res = this.db.prepare('DELETE FROM chat_bot_messages WHERE sent_at < ?').run(cutoff);
        return Number(res.changes || 0);
    }

    /** Upsert resolved viewer profiles (the chat-runner's batched Helix lookups).
     * Rows are permanent: a user's avatar/login don't change often, and
     * re-resolving only happens when the runner re-sees profiles on refresh.
     */
    async upsertChatUsers(entries: Array<{ user_id: string, username: string, display_name?: string | null, avatar_url?: string | null }>): Promise<void> {
        if (!this.db || !entries?.length) return;
        const stmt = this.db.prepare(`
            INSERT INTO chat_users_cache (user_id, username, display_name, avatar_url, resolved_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                display_name = COALESCE(excluded.display_name, chat_users_cache.display_name),
                avatar_url = COALESCE(excluded.avatar_url, chat_users_cache.avatar_url),
                resolved_at = excluded.resolved_at
        `);
        const now = new Date().toISOString();
        for (const e of entries) {
            if (!e || !e.user_id) continue;
            stmt.run(String(e.user_id), String(e.username || ''), e.display_name ?? null, e.avatar_url ?? null, now);
        }
    }

    /** Upsert resolved emote image URLs (global + per-channel refetches). */
    async upsertChatEmotes(entries: Array<{ emote_id: string, name?: string | null, set_id?: string | null, image_url?: string | null }>): Promise<void> {
        if (!this.db || !entries?.length) return;
        const stmt = this.db.prepare(`
            INSERT INTO chat_emote_cache (emote_id, name, set_id, image_url, refreshed_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(emote_id) DO UPDATE SET
                name = COALESCE(excluded.name, chat_emote_cache.name),
                set_id = COALESCE(excluded.set_id, chat_emote_cache.set_id),
                image_url = COALESCE(excluded.image_url, chat_emote_cache.image_url),
                refreshed_at = excluded.refreshed_at
        `);
        const now = new Date().toISOString();
        for (const e of entries) {
            if (!e || !e.emote_id) continue;
            stmt.run(String(e.emote_id), e.name ?? null, e.set_id ?? null, e.image_url ?? null, now);
        }
    }

    /** Emote image URLs for the given ids (id → image_url; only found rows). */
    async getChatEmotesByIds(ids: string[]): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        if (!this.db || !ids?.length) return out;
        const uniq = [...new Set(ids.map((i) => String(i || '').trim()).filter(Boolean))];
        if (!uniq.length) return out;
        const marks = uniq.map(() => '?').join(',');
        const rows = this.db.prepare(`SELECT emote_id, image_url FROM chat_emote_cache WHERE emote_id IN (${marks})`).all(...uniq) as any[];
        for (const r of rows || []) if (r?.image_url) out.set(String(r.emote_id), String(r.image_url));
        return out;
    }

    /** All user_ids already in the profile cache (for the runner's in-process guard). */
    async getAllChatUserIds(): Promise<Array<{ user_id: string }>> {
        if (!this.db) return [];
        return this.db.prepare('SELECT user_id FROM chat_users_cache').all() as Array<{ user_id: string }>;
    }

    /** Attach the bot's reply to the captured row under that chatter's message. */
    async tagChatMessageReply(msgId: string, reply: string | null): Promise<void> {
        if (!this.db) return;
        this.db.prepare('UPDATE chat_messages SET bot_reply = ? WHERE msg_id = ?').run(reply || null, msgId);
    }

    /**
     * Cross-process reply guard: try to claim the right to answer a message.
     * INSERT OR IGNORE on (channel, msg_id) — returns true ONLY for the first
     * writer. A second runner (or a re-emitted duplicate delivery) sharing this
     * DB sees the row already exists and gets false, so the same PRIVMSG is
     * never answered twice even across processes. Rows are pruned via
     * pruneChatReplyClaims, so the claim is a short-lived dedup, not history.
     */
    async claimChatReply(channel: string, msgId: string, kind?: string | null): Promise<boolean> {
        if (!this.db) return true; // no DB → claim freely (never block chat)
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        const id = String(msgId || '').trim();
        if (!ch || !id) return true; // no key → allow (can't dedup without one)
        try {
            const res = this.db.prepare(
                'INSERT OR IGNORE INTO chat_reply_claims (channel, msg_id, kind, claimed_at) VALUES (?, ?, ?, ?)'
            ).run(ch, id, kind ? String(kind).slice(0, 20) : null, new Date().toISOString());
            return Number(res.changes || 0) > 0;
        } catch {
            return true; // DB hiccup → claim freely (never block chat)
        }
    }

    /** Prune reply-dedup claims older than `days` (the runner's daily retention). */
    async pruneChatReplyClaims(days = 7): Promise<number> {
        if (!this.db) return 0;
        try {
            const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString();
            const res = this.db.prepare('DELETE FROM chat_reply_claims WHERE claimed_at < ?').run(cutoff);
            return Number(res.changes || 0);
        } catch {
            return 0;
        }
    }

    /**
     * Stamp a captured chat row as deleted (a channel mod — or the streamer's
     * own mod bot — removed it). Twitch broadcasts "messagedeleted" with the
     * target-msg-id to every viewer in the room, so an anonymous reader sees
     * deletions too. Keyed on msg_id alone (a Twitch message UUID — globally
     * unique, and shared-chat mirrors store once under the SOURCE room, which
     * may differ from the room the deletion arrived on). Idempotent: the first
     * stamp wins; the analysis window drops deleted rows so an already-handled
     * message is never flagged. Returns how many rows were stamped.
     */
    async markChatMessageDeleted(msgId: string, _channel?: string | null): Promise<number> {
        if (!this.db || !msgId) return 0;
        const res = this.db.prepare('UPDATE chat_messages SET deleted_at = ? WHERE msg_id = ? AND deleted_at IS NULL')
            .run(new Date().toISOString(), String(msgId));
        return Number(res.changes || 0);
    }

    /**
     * Mark every non-deleted message from a user in a channel as deleted —
     * used when a mod bans/timeouts a user WITHOUT a target-msg-id (a purge:
     * CLEARCHAT carries the username + reason but no per-message ids). This is
     * how a spam raid's whole history gets retired in one shot.
     */
    async markUserMessagesDeleted(channel: string, userId: string | null, username?: string | null): Promise<number> {
        if (!this.db) return 0;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return 0;
        const stamp = new Date().toISOString();
        let res;
        if (userId) {
            res = this.db.prepare('UPDATE chat_messages SET deleted_at = ? WHERE channel = ? AND user_id = ? AND deleted_at IS NULL')
                .run(stamp, ch, String(userId));
        } else if (username) {
            res = this.db.prepare('UPDATE chat_messages SET deleted_at = ? WHERE channel = ? AND LOWER(username) = LOWER(?) AND deleted_at IS NULL')
                .run(stamp, ch, String(username));
        } else {
            return 0;
        }
        return Number(res.changes || 0);
    }

    /** Has this captured message been removed? (flag-time re-check.) */
    isMessageDeleted(msgId: string): boolean {
        if (!this.db || !msgId) return false;
        const row = this.db.prepare('SELECT deleted_at FROM chat_messages WHERE msg_id = ?').get(String(msgId)) as { deleted_at?: string | null } | undefined;
        return Boolean(row && row.deleted_at);
    }

    /**
     * How many times this user has previously spoken in this channel (excluding
     * the just-captured message, via `excludeMsgId`). 0 → first-time chatter.
     * Compare BEFORE inserting a row you don't want to count.
     */
    async countUserChatMessages(channel: string, userId: string, excludeMsgId?: string | null): Promise<number> {
        if (!this.db) return 0;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch || !userId) return 999; // no channel/user → treat as "not first time"
        let sql = 'SELECT COUNT(*) AS c FROM chat_messages WHERE channel = ? AND user_id = ?';
        const params: string[] = [ch, String(userId)];
        if (excludeMsgId) { sql += ' AND msg_id != ?'; params.push(String(excludeMsgId)); }
        const row = this.db.prepare(sql).get(...params) as { c: number } | undefined;
        return Number(row?.c || 0);
    }

    /** Has this viewer already been welcomed in this channel (24/7 welcome)? */
    async isTwitchUserWelcomed(channel: string, userId: string): Promise<boolean> {
        if (!this.db) return false;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch || !userId) return false;
        const row = this.db.prepare('SELECT 1 FROM twitch_welcomed_users WHERE channel = ? AND user_id = ?')
            .get(ch, String(userId)) as { 1: number } | undefined;
        return Boolean(row);
    }

    /** Record that a viewer was welcomed in this channel (idempotent). */
    async markTwitchUserWelcomed(channel: string, userId: string, username?: string | null): Promise<void> {
        if (!this.db) return;
        const ch = String(channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch || !userId) return;
        this.db.prepare(`
            INSERT OR IGNORE INTO twitch_welcomed_users (channel, user_id, username, welcomed_at)
            VALUES (?, ?, ?, ?)
        `).run(ch, String(userId), username ?? null, new Date().toISOString());
    }

    /** Record a Twitch raid notice (tmi 'raided' USERNOTICE msg-id=raid). The
     *  moderation analysis uses these to skip SPAM flags inside the raid-hype
     *  window — a raider flurry right after the notice is hype, not spam. */
    async recordChatRaid(ev: {
        channel: string;
        user_id?: string | null;
        username?: string | null;
        display_name?: string | null;
        viewer_count?: number | null;
        tmi_sent_ts?: number | null;
        occurred_at?: string | null;
    }): Promise<void> {
        if (!this.db) return;
        const ch = String(ev.channel || '').toLowerCase().replace(/^#/, '').trim();
        if (!ch) return;
        this.db.prepare(`
            INSERT INTO chat_raid_events (channel, user_id, username, display_name, viewer_count, tmi_sent_ts, occurred_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            ch,
            ev.user_id || null,
            ev.username || null,
            ev.display_name || null,
            ev.viewer_count != null ? Number(ev.viewer_count) : null,
            ev.tmi_sent_ts != null ? Number(ev.tmi_sent_ts) : null,
            ev.occurred_at || new Date().toISOString(),
        );
    }

    /** Raid events since a timestamp (newest-first). Pass a null channel to
     *  see ALL channels (the /warden/llm readout). */
    async getRecentRaidEvents(channel: string | null, sinceIso: string, limit = 50): Promise<Array<Record<string, any>>> {
        if (!this.db) return [];
        const lim = Math.min(200, Math.max(1, Number(limit) || 50));
        const where: string[] = ['occurred_at >= ?'];
        const params: Array<string | number> = [String(sinceIso || '2000-01-01T00:00:00Z')];
        if (channel) { where.push('LOWER(channel) = ?'); params.push(String(channel).toLowerCase().replace(/^#/, '').trim()); }
        const sql = `SELECT id, channel, user_id, username, display_name, viewer_count, tmi_sent_ts, occurred_at
                     FROM chat_raid_events WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC, id DESC LIMIT ?`;
        params.push(lim);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    /** Keep the raid log small (the analysis only needs the last few hours). */
    async pruneChatRaidEvents(hours: number): Promise<number> {
        if (!this.db) return 0;
        const cutoff = new Date(Date.now() - Number(hours) * 3600000).toISOString();
        const res = this.db.prepare('DELETE FROM chat_raid_events WHERE occurred_at < ?').run(cutoff);
        return Number(res.changes || 0);
    }

    /** Record a bot-directed Twitch interaction (command / mention / chat-back / 24/7 welcome). */
    async logTwitchBotInteraction(e: {
        channel: string;
        user_id?: string | null;
        username?: string | null;
        display_name?: string | null;
        kind: 'command' | 'mention' | 'chatback' | 'cooldown_skipped' | 'welcome';
        message?: string | null;
        bot_reply?: string | null;
        command?: string | null;
        tmi_sent_ts?: number | null;
    }): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            `INSERT INTO twitch_bot_interactions (channel, user_id, username, display_name, kind, message, bot_reply, command, tmi_sent_ts, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            String(e.channel).toLowerCase().replace(/^#/, ''),
            e.user_id || null,
            e.username || null,
            e.display_name || null,
            e.kind,
            e.message ?? null,
            e.bot_reply ?? null,
            e.command || null,
            e.tmi_sent_ts != null ? Number(e.tmi_sent_ts) : null,
            new Date().toISOString(),
        );
    }

    /** Newest-first bot interaction log (optional channel / kind filters). */
    async getTwitchBotInteractions(opts: { limit?: number, channel?: string | null, kind?: string | null } = {}): Promise<Array<Record<string, any>>> {
        if (!this.db) return [];
        const limit = Math.min(500, Math.max(1, Number(opts.limit) || 200));
        const where: string[] = [];
        const params: any[] = [];
        if (opts.channel) { where.push('LOWER(channel) = ?'); params.push(String(opts.channel).toLowerCase().replace(/^#/, '')); }
        if (opts.kind) { where.push('kind = ?'); params.push(String(opts.kind)); }
        const sql = `SELECT * FROM twitch_bot_interactions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
        params.push(limit);
        return this.db.prepare(sql).all(...params) as unknown as Array<Record<string, any>>;
    }

    /** Delete bot-interaction log rows older than `days` days; returns rows removed. */
    async pruneTwitchBotInteractions(days: number): Promise<number> {
        if (!this.db) return 0;
        const cutoff = new Date(Date.now() - Number(days) * 86400000).toISOString();
        const res = this.db.prepare('DELETE FROM twitch_bot_interactions WHERE created_at < ?').run(cutoff);
        return Number(res.changes || 0);
    }

    /** Count captured messages (optionally for one channel). */
    async countChatMessages(channel?: string | null): Promise<number> {
        if (!this.db) return 0;
        if (channel) {
            const row = this.db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE channel = ?').get(String(channel).toLowerCase().replace(/^#/, '')) as { c: number };
            return Number(row?.c || 0);
        }
        const row = this.db.prepare('SELECT COUNT(*) AS c FROM chat_messages').get() as { c: number };
        return Number(row?.c || 0);
    }

    /** The connected Twitch chatbot account row (if any). Tokens never leave the server. */
    async getChatbot(): Promise<any | null> {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT * FROM twitch_chatbot WHERE id = 1').get() as any;
        return row || null;
    }

    /** Upsert the Twitch chatbot row (single row, id = 1). */
    async saveChatbot(chatbot: {
        user_id: string,
        login: string,
        display_name: string,
        profile_image_url?: string | null,
        access_token: string,
        refresh_token: string,
        scopes: string,
        expires_at: number,
    }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(`
            INSERT INTO twitch_chatbot (id, user_id, login, display_name, profile_image_url, access_token, refresh_token, scopes, expires_at, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                user_id = excluded.user_id,
                login = excluded.login,
                display_name = excluded.display_name,
                profile_image_url = excluded.profile_image_url,
                access_token = excluded.access_token,
                refresh_token = excluded.refresh_token,
                scopes = excluded.scopes,
                expires_at = excluded.expires_at,
                updated_at = excluded.updated_at
        `).run(
            chatbot.user_id,
            chatbot.login.toLowerCase(),
            chatbot.display_name,
            chatbot.profile_image_url ?? null,
            chatbot.access_token,
            chatbot.refresh_token,
            chatbot.scopes,
            chatbot.expires_at,
            new Date().toISOString(),
        );
    }

    /** Forget the connected Twitch chatbot (disconnect). */
    async clearChatbot() {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM twitch_chatbot WHERE id = 1').run();
    }

    async getGlobalState(key: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT value FROM discord_global_state WHERE key = ?').get(key) as { value: string } | undefined;
        return row ? row.value : null;
    }

    async setGlobalState(key: string, value: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('INSERT INTO discord_global_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    }

    async setGlobalStateWithTimestamp(key: string, value: string) {
        if (!this.db) throw new Error('Database not initialized');
        const timestamp = new Date().toISOString();
        this.db.prepare('INSERT INTO discord_global_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
        this.db.prepare('INSERT INTO discord_global_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`${key}_timestamp`, timestamp);
    }

    /** Read a bot behaviour setting (e.g. chat rules). Returns { value } | null. */
    async getBotSetting(key: string): Promise<{ value: string } | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT value FROM bot_settings WHERE key = ?').get(key) as { value: string } | undefined;
        return row ? { value: row.value } : null;
    }

    /** Write a bot behaviour setting (upsert). */
    async setBotSetting(key: string, value: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('INSERT INTO bot_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    }

    /** Record a homepage "build your own network" email submission. */
    async addJoinRequest(email: string, source = 'network', ipHash = '') {
        if (!this.db) throw new Error('Database not initialized');
        const clean = String(email || '').trim().toLowerCase();
        this.db.prepare('INSERT INTO join_requests (email, source, ip_hash) VALUES (?, ?, ?)').run(clean, source, ipHash);
    }

    /** Most recent join-request emails (for the Warden "Join CTA" page). */
    async getJoinRequests(limit = 50): Promise<Array<{ id: number, email: string, source: string, created_at: string }>> {
        if (!this.db) return [];
        const rows = this.db.prepare('SELECT id, email, source, created_at FROM join_requests ORDER BY id DESC LIMIT ?').all(limit);
        return rows as unknown as Array<{ id: number, email: string, source: string, created_at: string }>;
    }

    /** Leads that haven't been offered an account invite yet (oldest first). */
    async getUninvitedJoinRequests(limit = 50): Promise<Array<{ id: number, email: string, source: string, created_at: string }>> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            `SELECT id, email, source, created_at FROM join_requests
             WHERE invited_at IS NULL ORDER BY id ASC LIMIT ?`
        ).all(Math.min(200, Math.max(1, limit)));
        return rows as unknown as Array<{ id: number, email: string, source: string, created_at: string }>;
    }

    async markJoinRequestInvited(id: number) {
        if (!this.db) return;
        this.db.prepare('UPDATE join_requests SET invited_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    }
    
    async clearNotificationsForStreamer(username: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM notification_log WHERE username = ?').run(username.toLowerCase());
    }

    async saveDiscordSession(token: string, session: { sessionId: string, userSequence: number, shardId: number, shardCount: number, resumeURL: string }) {
        if (!this.db) throw new Error('Database not initialized');
        const tokenHash = this.hashToken(token);
        this.db.prepare(`
            INSERT INTO discord_sessions (token_hash, sessionId, userSequence, shardId, shardCount, resumeURL, updated_at) 
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) 
            ON CONFLICT(token_hash) DO UPDATE SET 
                sessionId = excluded.sessionId, 
                userSequence = excluded.userSequence, 
                shardId = excluded.shardId, 
                shardCount = excluded.shardCount, 
                resumeURL = excluded.resumeURL, 
                updated_at = CURRENT_TIMESTAMP
        `).run(tokenHash, session.sessionId, session.userSequence, session.shardId, session.shardCount, session.resumeURL);
    }

    async getDiscordSession(token: string) {
        if (!this.db) throw new Error('Database not initialized');
        const tokenHash = this.hashToken(token);
        return this.db.prepare('SELECT * FROM discord_sessions WHERE token_hash = ?').get(tokenHash) as any;
    }

    async clearDiscordRateLimit() {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('DELETE FROM discord_global_state WHERE key = ?').run('discord_rate_limit_until');
        this.db.prepare('DELETE FROM discord_global_state WHERE key = ?').run('discord_rate_limit_last_ping');
        this.db.prepare('DELETE FROM discord_global_state WHERE key = ?').run('discord_rate_limit_retry_after');
    }

    async deleteDiscordSession(token: string) {
        if (!this.db) throw new Error('Database not initialized');
        const tokenHash = this.hashToken(token);
        this.db.prepare('DELETE FROM discord_sessions WHERE token_hash = ?').run(tokenHash);
    }

    private hashToken(token: string): string {
        // Simple deterministic hash to avoid storing raw tokens in the session table if desired, 
        // but for simplicity in this internal DB we can just use a basic string transform or the token itself.
        // Let's use a simple slice/hash to keep it unique but not plain-text.
        return Buffer.from(token).toString('base64').substring(0, 32);
    }


    async saveDiscordLog(log: { username: string, guild_name: string, channel_name: string, content: string, command?: string }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO discord_logs (username, guild_name, channel_name, content, command) VALUES (?, ?, ?, ?, ?)'
        ).run(log.username, log.guild_name, log.channel_name, log.content, log.command || null);

        // Retention: Keep only last 1000 logs
        this.db.prepare(`
            DELETE FROM discord_logs 
            WHERE id NOT IN (SELECT id FROM discord_logs ORDER BY timestamp DESC LIMIT 1000)
        `).run();
    }

    async getNotificationStats() {
        if (!this.db) throw new Error('Database not initialized');
        
        // Total notifications by streamer
        const byStreamer = this.db.prepare(`
            SELECT username, COUNT(*) as count 
            FROM notification_log 
            GROUP BY username 
            ORDER BY count DESC 
            LIMIT 20
        `).all() as any[];

        // Notifications by platform
        const byPlatform = this.db.prepare(`
            SELECT platform, COUNT(*) as count 
            FROM notification_log 
            GROUP BY platform
        `).all() as any[];

        // Notifications over the last 7 days
        const last7Days = this.db.prepare(`
            SELECT COUNT(*) as count 
            FROM notification_log 
            WHERE sent_at >= datetime('now', '-7 days')
        `).get() as { count: number } | undefined;

        return {
            byStreamer,
            byPlatform,
            totalLast7Days: last7Days?.count || 0
        };
    }

    async saveReachMetric(source: string, sourceType: string, metricType: string, value: number) {
        if (!this.db) throw new Error('Database not initialized');
        const now = new Date().toISOString();
        this.db.prepare(`
            INSERT INTO reach_metrics (source, source_type, metric_type, value, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source) DO UPDATE SET source_type = excluded.source_type, metric_type = excluded.metric_type, value = excluded.value, updated_at = excluded.updated_at
        `).run(source, sourceType, metricType, value, now);
    }

    async getReachMetrics() {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM reach_metrics').all() as any[];
    }

    async getReachMetric(source: string) {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM reach_metrics WHERE source = ?').get(source) as any;
    }

    async getReachSummary() {
        if (!this.db) throw new Error('Database not initialized');
        const rows = this.db.prepare('SELECT * FROM reach_metrics').all() as any[];

        // Only count streamers that are shown on the public page. A tracked
        // streamer with show_on_page = 0 (hidden in the Warden) must not inflate
        // the "impact" totals. We still collect metrics for them, just exclude
        // them from displayed aggregates.
        const shownStreamers = this.db.prepare(
            "SELECT username FROM tracked_entities WHERE is_active = 1 AND show_on_page = 1 AND category IN ('member', 'friend', '247')"
        ).all() as any[];
        const shownUsernames = new Set(shownStreamers.map((r: any) => String(r.username).toLowerCase()));

        let twitchFollowers = 0;
        let discordMembers = 0;
        let youtubeSubscribers = 0;
        let youtubeViews = 0;
        let youtubeVideos = 0;
        let latestUpdated: string | null = null;

        for (const row of rows) {
            const value = Number(row.value) || 0;
            if (row.source_type === 'twitch') {
                const username = String(row.source || '').replace(/^twitch:/, '').toLowerCase();
                if (!shownUsernames.has(username)) continue;
                twitchFollowers += value;
            }
            else if (row.source_type === 'discord') discordMembers += value;
            else if (row.source_type === 'youtube') {
                // Each channel has one row per metric kind (subscribers, views,
                // videos); sum per kind so views/videos never leak into subs.
                const metricType = String(row.metric_type || 'subscribers');
                if (metricType === 'views') youtubeViews += value;
                else if (metricType === 'videos') youtubeVideos += value;
                else youtubeSubscribers += value;
            }
            if (row.updated_at && (!latestUpdated || row.updated_at > latestUpdated)) {
                latestUpdated = row.updated_at as string;
            }
        }

        const streamersRow = this.db.prepare(
            "SELECT COUNT(*) as count FROM tracked_entities WHERE is_active = 1 AND show_on_page = 1 AND category IN ('member', 'friend', '247')"
        ).get() as { count: number } | undefined;
        const serversRow = this.db.prepare(
            'SELECT COUNT(*) as count FROM discord_integrations WHERE is_active = 1'
        ).get() as { count: number } | undefined;
        const channelsRow = this.db.prepare(
            'SELECT COUNT(*) as count FROM youtube_channels WHERE is_visible = 1'
        ).get() as { count: number } | undefined;

        return {
            twitchFollowers,
            discordMembers,
            youtubeSubscribers,
            youtubeViews,
            youtubeVideos,
            streamers: streamersRow?.count || 0,
            servers: serversRow?.count || 0,
            youtubeChannels: channelsRow?.count || 0,
            lastUpdated: latestUpdated
        };
    }

    async saveReachSnapshot(snapshot: { twitchFollowers: number, discordMembers: number, youtubeSubscribers: number, youtubeViews?: number, youtubeVideos?: number, streamers: number, servers: number, youtubeChannels: number }) {
        if (!this.db) throw new Error('Database not initialized');
        const today = new Date().toISOString().slice(0, 10);
        this.db.prepare(`
            INSERT INTO reach_snapshots (date, twitch_followers, discord_members, youtube_subscribers, youtube_views, youtube_videos, streamers, servers, youtube_channels)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(date) DO UPDATE SET
                twitch_followers = excluded.twitch_followers,
                discord_members = excluded.discord_members,
                youtube_subscribers = excluded.youtube_subscribers,
                youtube_views = excluded.youtube_views,
                youtube_videos = excluded.youtube_videos,
                streamers = excluded.streamers,
                servers = excluded.servers,
                youtube_channels = excluded.youtube_channels
        `).run(today, snapshot.twitchFollowers, snapshot.discordMembers, snapshot.youtubeSubscribers, snapshot.youtubeViews || 0, snapshot.youtubeVideos || 0, snapshot.streamers, snapshot.servers, snapshot.youtubeChannels);
    }

    async getReachSnapshots(limit = 90) {
        if (!this.db) throw new Error('Database not initialized');
        return this.db.prepare('SELECT * FROM reach_snapshots ORDER BY date DESC LIMIT ?').all(limit) as any[];
    }



    async getDiscordIntegration(guildId: string) {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT * FROM discord_integrations WHERE guild_id = ?').get(guildId);
        return row as any;
    }

    async getMattermostConfig(id: number) {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT * FROM mattermost_configs WHERE id = ?').get(id);
        return row as any;
    }

    async saveDiscordIntegration(guild_id: string, channel_id: string, owner_id?: string, bot_token?: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO discord_integrations (guild_id, channel_id, owner_id, bot_token, is_active) VALUES (?, ?, ?, ?, 1) ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id, bot_token = excluded.bot_token, is_active = 1'
        ).run(guild_id, channel_id, owner_id || null, bot_token || null);
    }

    /** Point a guild's announcements/digest at a channel (NULL clears it → live fallback). */
    async saveDiscordAnnouncementsChannel(guildId: string, channelId: string | null) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET announcements_channel_id = ? WHERE guild_id = ?')
            .run(channelId || null, guildId);
    }

    /**
     * Lock/unlock a guild's announce channels — only staff roles + the bot may
     * post (permission overrides are applied by the bot-runner; this row is the
     * source of truth). `modRoleIds` are explicit extra role IDs (comma- or
     * space-separated); blank = auto-detect staff by moderation permissions.
     */
    async setDiscordLock(guildId: string, lock: boolean, modRoleIds?: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare('UPDATE discord_integrations SET lock_channels = ?, mod_role_ids = ? WHERE guild_id = ?')
            .run(lock ? 1 : 0, String(modRoleIds || '').trim() || null, guildId);
    }

    /** Record a !setup / Warden channel-setup run (audit + "add last user" button). */
    async logDiscordSetup(entry: { guildId: string; userId: string; username?: string; channelId?: string; action: string; passedVia?: string }) {
        if (!this.db) return;
        this.db.prepare(`
            INSERT INTO discord_setup_log (guild_id, user_id, username, channel_id, action, passed_via, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            entry.guildId,
            entry.userId,
            entry.username || null,
            entry.channelId || null,
            entry.action,
            entry.passedVia || null,
            new Date().toISOString(),
        );
    }

    async getLastDiscordSetup(): Promise<{ user_id: string; username: string; guild_id: string; action: string; created_at: string } | null> {
        if (!this.db) return null;
        const row = this.db.prepare('SELECT user_id, username, guild_id, action, created_at FROM discord_setup_log ORDER BY id DESC LIMIT 1').get() as any | undefined;
        return row ? { user_id: String(row.user_id), username: String(row.username || ''), guild_id: String(row.guild_id), action: String(row.action), created_at: String(row.created_at) } : null;
    }

    /** Bump today's message counter for (platform, kind) — measurement, never blocking. */
    async bumpNotificationVolume(platform: string, kind: string) {
        try {
            if (!this.db) return;
            const day = new Date().toISOString().slice(0, 10);
            this.db.prepare(`
                INSERT INTO notification_volume (day, platform, kind, count) VALUES (?, ?, ?, 1)
                ON CONFLICT(day, platform, kind) DO UPDATE SET count = count + 1
            `).run(day, platform, kind);
        } catch { /* non-critical */ }
    }

    /** Volume rows for the last N days, newest first (for the Warden dashboard). */
    async getNotificationVolume(days = 14): Promise<Array<{ day: string; platform: string; kind: string; count: number }>> {
        if (!this.db) return [];
        const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
        const rows = this.db.prepare(`
            SELECT day, platform, kind, count FROM notification_volume
            WHERE day >= ? ORDER BY day DESC, platform, kind
        `).all(since) as any[];
        return (rows || []).map((r) => ({
            day: String(r.day),
            platform: String(r.platform),
            kind: String(r.kind),
            count: Number(r.count) || 0,
        }));
    }


    /**
     * Every streamer that has at least one notification record on a platform
     * (`notification_log`). Backs runCheck's first-ping detection: a live
     * streamer with no record has never been pinged on that platform, so it
     * deserves a proper "now LIVE!" ping rather than a "still live" recap.
     * Two cheap DISTINCT queries per check cycle (discord + mattermost) —
     * no per-streamer lookups. Usernames are returned lowercased.
     */
    async getNotifiedUsernames(platform: string): Promise<string[]> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            'SELECT DISTINCT username FROM notification_log WHERE platform = ?'
        ).all(String(platform || '')) as Array<{ username: string }>;
        return (rows || []).map((r: any) => String(r?.username || '').toLowerCase());
    }

    /**
     * Last time a target sent the given recap kind (e.g. the '247' daily recap
     * for a Discord channel or Mattermost channel). Null when never sent — the
     * caller treats that as "due now" (first dispatch on fresh deploy).
     */
    async getRecapLastSent(platform: string, targetId: string, kind: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare(
            'SELECT last_sent_at FROM recap_state WHERE platform = ? AND target_id = ? AND kind = ?'
        ).get(String(platform || ''), String(targetId || ''), String(kind || '')) as { last_sent_at?: string } | undefined;
        return row?.last_sent_at || null;
    }

    /** Record that a target sent the recap kind (upsert — last send wins). */
    async setRecapLastSent(platform: string, targetId: string, kind: string, when?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const sentAt = when || new Date().toISOString();
        this.db.prepare(
            'INSERT INTO recap_state (platform, target_id, kind, last_sent_at) VALUES (?, ?, ?, ?) ' +
            'ON CONFLICT(platform, target_id, kind) DO UPDATE SET last_sent_at = excluded.last_sent_at'
        ).run(String(platform || ''), String(targetId || ''), String(kind || ''), sentAt);
    }

    /**
     * The full recap state for one target + kind: last send time AND the JSON
     * snapshot of what was listed then (the change-driven friends digest).
     * `lastSnapshot` is null when never sent or when written by the legacy
     * timer path — the caller treats that as "no memory → everything is news".
     */
    async getRecapState(platform: string, targetId: string, kind: string): Promise<{ lastSentAt: string | null, lastSnapshot: string | null }> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare(
            'SELECT last_sent_at, last_snapshot FROM recap_state WHERE platform = ? AND target_id = ? AND kind = ?'
        ).get(String(platform || ''), String(targetId || ''), String(kind || '')) as { last_sent_at?: string; last_snapshot?: string | null } | undefined;
        return {
            lastSentAt: row?.last_sent_at || null,
            lastSnapshot: row?.last_snapshot || null,
        };
    }

    /** Persist a recap send with its content snapshot (upsert — last send wins). */
    async saveRecap(platform: string, targetId: string, kind: string, snapshot: string | null, when?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const sentAt = when || new Date().toISOString();
        this.db.prepare(
            'INSERT INTO recap_state (platform, target_id, kind, last_sent_at, last_snapshot) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(platform, target_id, kind) DO UPDATE SET last_sent_at = excluded.last_sent_at, last_snapshot = excluded.last_snapshot'
        ).run(String(platform || ''), String(targetId || ''), String(kind || ''), sentAt, snapshot || null);
    }

    /** Record that this target announced this streamer's go-live (upsert — newest wins). */
    async recordGoLivePing(platform: string, targetId: string, username: string, when?: string): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        const pingedAt = when || new Date().toISOString();
        this.db.prepare(
            'INSERT INTO go_live_pings (platform, target_id, username, sent_at) VALUES (?, ?, ?, ?) ' +
            'ON CONFLICT(platform, target_id, username) DO UPDATE SET sent_at = excluded.sent_at'
        ).run(String(platform || ''), String(targetId || ''), String(username || '').toLowerCase(), pingedAt);
    }

    /** When this target last announced this streamer's go-live; null when never. */
    async getGoLivePing(platform: string, targetId: string, username: string): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare(
            'SELECT sent_at FROM go_live_pings WHERE platform = ? AND target_id = ? AND username = ?'
        ).get(String(platform || ''), String(targetId || ''), String(username || '').toLowerCase()) as { sent_at?: string } | undefined;
        return row?.sent_at || null;
    }

    /**
     * Every target that has EVER announced this streamer (notification_log),
     * lowercased-keyed per (platform, streamer). Backs runCheck's per-target
     * first-ping detection: a streamer within the first-ping grace is owed its
     * "now LIVE!" on every active target with no record yet — so a server
     * added MID-STREAM still gets the ping, instead of being starved by a
     * platform-global "already notified somewhere" check.
     */
    async getAnnouncedTargets(platform: string, username: string): Promise<string[]> {
        if (!this.db) return [];
        const rows = this.db.prepare(
            'SELECT DISTINCT target_id FROM notification_log WHERE platform = ? AND username = ?'
        ).all(String(platform || ''), String(username || '').toLowerCase()) as Array<{ target_id?: string }>;
        return (rows || []).map((r: any) => String(r?.target_id || '')).filter(Boolean);
    }

    /** Persist the open live-batch window; null clears it (restart safety). */
    async saveLiveBatchState(state: string | null): Promise<void> {
        if (!this.db) throw new Error('Database not initialized');
        if (state === null) {
            this.db.prepare('DELETE FROM live_batch_state WHERE id = 1').run();
            return;
        }
        this.db.prepare(
            'INSERT INTO live_batch_state (id, state) VALUES (1, ?) ' +
            'ON CONFLICT(id) DO UPDATE SET state = excluded.state'
        ).run(String(state));
    }

    /** The batch persisted by an earlier process, if any. */
    async getLiveBatchState(): Promise<string | null> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('SELECT state FROM live_batch_state WHERE id = 1').get() as { state?: string | null } | undefined;
        return row?.state || null;
    }

    /**
     * Every recap_state row (platform, target, kind, when + what it listed) —
     * the Warden "Recap status" card's source of truth. One query for the whole
     * panel, no N+1 per target.
     */
    async getRecapOverview(): Promise<Array<{ platform: string; target_id: string; kind: string; last_sent_at: string | null; last_snapshot: string | null }>> {
        if (!this.db) throw new Error('Database not initialized');
        const rows = this.db.prepare(
            'SELECT platform, target_id, kind, last_sent_at, last_snapshot FROM recap_state ORDER BY kind, platform, target_id'
        ).all() as Array<{ platform: string; target_id: string; kind: string; last_sent_at: string | null; last_snapshot: string | null }>;
        return rows || [];
    }

    async shouldNotify(username: string, platform: string, targetId: string, intervalMinutes: number): Promise<boolean> {
        if (!this.db) throw new Error('Database not initialized');
        
        const lowerUser = username.toLowerCase();
        const row = this.db.prepare(
            'SELECT sent_at FROM notification_log WHERE username = ? AND platform = ? AND target_id = ?'
        ).get(lowerUser, platform, targetId) as { sent_at: string } | undefined;

        if (!row) {
            Logger.info('NotificationCheck', `No previous notification found for ${lowerUser} on ${platform} (${targetId}). Allowing notification.`);
            return true;
        }

        const sentAt = new Date(row.sent_at).getTime();
        const now = Date.now();
        const diffMinutes = (now - sentAt) / (1000 * 60);

        const result = diffMinutes >= intervalMinutes;
        
        Logger.info('NotificationCheck', `${platform} cooldown for ${lowerUser} (${targetId}): ${diffMinutes.toFixed(2)}m elapsed, required: ${intervalMinutes}m. Result: ${result ? 'ALLOW' : 'SKIP'}`);
        
        return result;
    }

    async recordNotification(username: string, platform: string, targetId: string) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO notification_log (username, platform, target_id, sent_at) VALUES (?, ?, ?, ?) ON CONFLICT(username, platform, target_id) DO UPDATE SET sent_at = ?'
        ).run(username.toLowerCase(), platform, targetId, new Date().toISOString(), new Date().toISOString());
    }


    async getDiscordLogs() {
        if (!this.db) throw new Error('Database not initialized');
        // Read from discord_logs (written by saveDiscordLog from the bot command
        // handler). It used to query notification_log, which lacks the
        // content/guild/channel/timestamp fields this page displays - every row
        // rendered username » Unknown.
        return this.db.prepare('SELECT * FROM discord_logs ORDER BY timestamp DESC LIMIT 100').all() as any;
    }

    async saveMattermostLog(log: { username: string, server_url: string, channel_id: string, content: string, command?: string | null }) {
        if (!this.db) throw new Error('Database not initialized');
        this.db.prepare(
            'INSERT INTO mattermost_logs (username, server_url, channel_id, content, command) VALUES (?, ?, ?, ?, ?)'
        ).run(log.username, log.server_url, log.channel_id, log.content, log.command || null);

        // Retention: Keep only last 1000 logs
        this.db.prepare(`
            DELETE FROM mattermost_logs 
            WHERE id NOT IN (SELECT id FROM mattermost_logs ORDER BY timestamp DESC LIMIT 1000)
        `).run();
    }

    async getMattermostLogs() {
        if (!this.db) throw new Error('Database not initialized');
        // Read from mattermost_logs (written by saveMattermostLog from the
        // Mattermost outgoing-webhook handler in the interactive receiver).
        return this.db.prepare('SELECT * FROM mattermost_logs ORDER BY timestamp DESC LIMIT 100').all() as any;
    }

    async getJournalMode(): Promise<string> {
        if (!this.db) throw new Error('Database not initialized');
        const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
        return row?.journal_mode || 'unknown';
    }

    async importData(data: any) {
        if (!this.db) throw new Error("Database not initialized");

        if (data.tracked_entities && Array.isArray(data.tracked_entities)) {
            for (const entity of data.tracked_entities) {
                this.db.prepare(
                    "INSERT INTO tracked_entities (username, platform, category, is_active) VALUES (?, ?, ?, ?) ON CONFLICT(username) DO UPDATE SET platform = excluded.platform, category = excluded.category, is_active = excluded.is_active"
                ).run(entity.username.toLowerCase(), entity.platform || "twitch", entity.category, entity.is_active || 1);
            }
        }

        if (data.mattermost_configs && Array.isArray(data.mattermost_configs)) {
            for (const config of data.mattermost_configs) {
                this.db.prepare(
                    "INSERT INTO mattermost_configs (id, server_url, webhook_token, bot_token, channel_id, label) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET server_url = excluded.server_url, webhook_token = excluded.webhook_token, bot_token = excluded.bot_token, channel_id = excluded.channel_id, label = excluded.label"
                ).run(config.id, config.server_url, config.webhook_token, config.bot_token, config.channel_id, config.label);
            }
        }

        if (data.discord_integrations && Array.isArray(data.discord_integrations)) {
            for (const integration of data.discord_integrations) {
                this.db.prepare(
                    "INSERT INTO discord_integrations (guild_id, channel_id, owner_id, bot_token) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET channel_id = excluded.channel_id, bot_token = excluded.bot_token"
                ).run(integration.guild_id, integration.channel_id, integration.owner_id || null, integration.bot_token || null);
            }
        }

        if (data.webhooks && Array.isArray(data.webhooks)) {
            for (const webhook of data.webhooks) {
                this.db.prepare(
                    "INSERT INTO webhooks (id, url, label, is_active) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET url = excluded.url, label = excluded.label, is_active = excluded.is_active"
                ).run(webhook.id, webhook.url, webhook.label, webhook.is_active !== undefined ? webhook.is_active : 1);
            }
        }

        // Streamer Tools ownership (claims + verifications) — imported so a
        // moved database keeps the confirmed owners' /tools access.
        if (data.streamer_claims && Array.isArray(data.streamer_claims)) {
            for (const c of data.streamer_claims) {
                this.db.prepare(
                    "INSERT OR REPLACE INTO streamer_claims (id, username, user_id, status, created_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
                ).run(
                    c.id,
                    String(c.username || '').toLowerCase().replace(/^#/, ''),
                    c.user_id,
                    ['pending', 'approved', 'denied'].includes(String(c.status)) ? String(c.status) : 'pending',
                    c.created_at || null,
                    c.resolved_at || null,
                    c.resolved_by || null
                );
            }
        }
        if (data.streamer_verifications && Array.isArray(data.streamer_verifications)) {
            for (const v of data.streamer_verifications) {
                this.db.prepare(
                    "INSERT OR REPLACE INTO streamer_verifications (username, user_id, verified_by, verified_at) VALUES (?, ?, ?, ?)"
                ).run(
                    String(v.username || '').toLowerCase().replace(/^#/, ''),
                    v.user_id,
                    v.verified_by || '',
                    v.verified_at || null
                );
            }
        }

        if (data.streamer_status && Array.isArray(data.streamer_status)) {
            for (const status of data.streamer_status) {
                this.db.prepare(
                    "INSERT INTO streamer_status (username, is_live, live_since, last_thumbnail_url, profile_image_url) VALUES (?, ?, ?, ?, ?) ON CONFLICT(username) DO UPDATE SET is_live = excluded.is_live, live_since = excluded.live_since, last_thumbnail_url = excluded.last_thumbnail_url, profile_image_url = excluded.profile_image_url"
                ).run(status.username.toLowerCase(), status.is_live || 0, status.live_since, status.last_thumbnail_url, status.profile_image_url);
            }
        }

        if (data.notification_log && Array.isArray(data.notification_log)) {
            for (const log of data.notification_log) {
                this.db.prepare(
                    "INSERT INTO notification_log (username, platform, target_id, sent_at) VALUES (?, ?, ?, ?) ON CONFLICT(username, platform, target_id) DO UPDATE SET sent_at = excluded.sent_at"
                ).run(log.username.toLowerCase(), log.platform, log.target_id, log.sent_at);
            }
        }
    }
}
