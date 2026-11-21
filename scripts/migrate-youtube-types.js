const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('./data/streamers.db');

try {
  db.prepare("ALTER TABLE youtube_channels ADD COLUMN notification_type TEXT DEFAULT 'live'").run();
  console.log('✅ Successfully added notification_type column to youtube_channels');
} catch (e) {
  console.error('❌ Migration failed:', e.message);
  if (e.message.includes('duplicate column name')) {
    console.log('⚠️ Column already exists, skipping.');
  }
}
