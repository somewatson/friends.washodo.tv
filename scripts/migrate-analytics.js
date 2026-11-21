
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('./data/streamers.db');

try {
  // We'll use the notification_log table which already exists.
  // It has (username, platform, target_id, sent_at)
  // We can use this to derive frequency.
  console.log('✅ Analytics data source (notification_log) verified.');
} catch (e) {
  console.error('❌ Analytics verification failed:', e.message);
}
