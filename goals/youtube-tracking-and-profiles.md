# Feature Plan: YouTube Tracking & Streamer Profiles

## Objective
Expand the bot's capabilities to track YouTube channels associated with Twitch streamers, provide detailed public profile pages, and implement granular notification routing.

## 1. Backend Architecture

### Data Model (SQLite)
We will implement a relational structure centered around the `streamers` table.

#### New Tables
- **`youtube_channels`**
    - `id` (PK)
    - `streamer_id` (FK -> `streamers.id`)
    - `channel_id` (YouTube unique ID)
    - `channel_name` (Display name)
    - `url` (Full link)
    - `order_index` (Integer for custom reordering)
    - `is_visible` (Boolean/Integer: 1 = public, 0 = hidden)
    - `notifications_enabled` (Boolean/Integer: track for new videos)
    - `last_notified_video_id` (Text: to prevent duplicate notifications)

- **`streamer_links`**
    - `id` (PK)
    - `streamer_id` (FK -> `streamers.id`)
    - `label` (e.g., "Twitter", "Merch")
    - `url` (The link)
    - `order_index` (Integer for custom reordering)

### YouTube API Integration
To reliably track new videos and enrich profile data, we will integrate with the YouTube Data API v3.

- **Mechanism**: **Polling-based tracking**. 
    - *Note on Push vs Poll*: While YouTube supports PubSubHubbub (Push), it requires a publicly accessible endpoint and complex subscription renewals. For our scale, polling is simpler, more reliable, and fits well within the free quota.
- **Quota Management & Optimization**:
    - **Forbidden**: Do NOT use `search.list` for polling (costs 100 units/call).
    - **Required**: Use `playlistItems.list` to check the "Uploads" playlist of enabled channels (costs 1 unit/call).
    - **Batching**: Implement request batching (comma-separated IDs) for `channels.list` and other endpoints to minimize API calls.
- **Capabilities**: 
    - Automatic fetching of channel name and thumbnails.
    - Real-time detection of new video uploads.
    - Enrichment of notifications with video titles and high-res thumbnails.
- **Configuration**: Requires `YOUTUBE_API_KEY` in the environment variables.

### Notification Routing
Decouple the event from the target to allow different notification streams.

- **Notification Types**: `TWITCH_LIVE`, `YOUTUBE_VIDEO`.
- **Target Updates**: 
    - Update Discord/Mattermost target tables to include `notify_twitch` and `notify_youtube` boolean flags.
    - A single target can have both enabled to act as a "catch-all" channel.
- **Logic**: The `NotificationService` will filter targets based on the event type before sending.

### Bot Integration
- **Command**: `!youtube <name>`
    - Logic: Find streamer $\rightarrow$ get all `is_visible` YouTube channels $\rightarrow$ return list of links.

---

## 2. User Experience (Frontend)

### Public Interface
- **Homepage**: Link streamers to a new detailed profile page: `/streamer/[id]`.
- **Profile Page**:
    - Header with name and current Twitch status.
    - **Links Section**: List of associated social/web links.
    - **YouTube Section**: List/Grid of associated YouTube channels.

### Admin Panel (Warden)
- **Streamer Detail View**: Dedicated management page per streamer.
- **YouTube Management**:
    - CRUD interface for channels.
    - "Fetch" button to automatically populate channel name/details via API using the Channel ID.
    - Drag-and-drop reordering (updating `order_index`).
    - Toggles for `Visibility` and `Notifications`.
- **Links Management**:
    - Simple CRUD for profile links.
- **Target Configuration**:
    - Checkboxes in Discord/Mattermost setup: `[ ] Send Twitch Alerts`, `[ ] Send YouTube Alerts`.

---

## 3. Self-Hosting & Setup Guide

To enable YouTube integration, the following steps are required:

1. **Google Cloud Console Setup**:
    - Create a project in the [Google Cloud Console](https://console.cloud.google.com/).
    - Enable the **YouTube Data API v3**.
    - Create **API Credentials** $\rightarrow$ **API Key**.
2. **Environment Configuration**:
    - Add `YOUTUBE_API_KEY=your_api_key_here` to the `.env` file.
3. **Deployment**:
    - Restart the bot to apply the new environment variable and trigger database migrations.

---

## 4. Implementation Roadmap
1. **Database Migrations**: Create new tables (`youtube_channels`, `streamer_links`) and update existing target tables.
2. **Service Layer**: 
    - Implement `YouTubeClient` utilizing the Data API v3.
    - Update `NotificationService` for type-based routing.
    - Create a new cron job for YouTube polling in `src/index.ts`.
3. **API Development**:
    - Endpoints for streamer profile data.
    - Admin endpoints for managing channels and links (including the API "Fetch" functionality).
4. **Frontend Implementation**:
    - Build the public Profile page.
    - Expand the Admin Panel with the Streamer Detail view.
5. **Bot Command**: Add the `!youtube` handler.
