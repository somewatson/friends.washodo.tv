import axios from 'axios';
import { getEnvPrefix } from './utils/env';
import { Logger } from './services/logger.service';

export class WebhookNotifier {
    private stateRepo: any;

    constructor(stateRepo?: any) {
        this.stateRepo = stateRepo;
    }

    async sendMattermostTest(message: string, config: any) {
        try {
            await axios.post(`${config.server_url.replace(/\/$/, '')}/api/v4/posts`, {
                channel_id: config.channel_id,
                message: message,
            }, {
                headers: {
                    'Authorization': `Bearer ${config.bot_token}`,
                    'Content-Type': 'application/json',
                }
            });
            return true;
        } catch (error: any) {
            throw new Error(`Mattermost test failed: ${error.response?.data || error.message}`);
        }
    }

    async sendNotification(streamer: any, tier: string = 'Streamer', cachedThumbnail: string = '') {
        // Both sinks come from the database: webhooks table + mattermost_configs.
        // The legacy WEBHOOK_URLS / MATTERMOST_BOTS env vars are gone — all
        // notification targets are managed in the Warden panel.
        const webhooks = this.stateRepo ? (await this.stateRepo.getWebhooks?.() || []) : [];
        const mattermostConfigs = this.stateRepo ? (await this.stateRepo.getMattermostConfigs?.() || []) : [];

        if (webhooks.length === 0 && mattermostConfigs.length === 0) {
            Logger.error('NOTIFIER', 'No notification endpoints configured (webhooks or bots)');
            return;
        }

        const username = streamer.user_login;
        const baseUrl = process.env.BASE_URL || 'https://friends.washodo.tv';
        const thumbnail = `${baseUrl}/api/thumbnail/${username}`;
        
        const uptimeInfo = streamer.uptime ? `\n**${streamer.uptime}**` : '';
        const imageMarkdown = `![Stream Thumbnail](${thumbnail})\n`;
        const envPrefix = getEnvPrefix();
        const message = `${envPrefix}### 🔴 ${streamer.user_name} [${tier}] is LIVE!${uptimeInfo}\n${imageMarkdown}\n**Game:** ${streamer.game_name}\n**Title:** ${streamer.title}\n\n[Watch Now](https://twitch.tv/${streamer.user_login})\n[View all streamers](${baseUrl}/)\n\nVisit our website: https://friends.washodo.tv`;

        const notifications: Promise<any>[] = [];

        // 1. Standard Webhooks (from the DB)
        const activeWebhooks = webhooks.filter((w: any) => w.is_active !== 0);
        if (activeWebhooks.length > 0) {
            notifications.push(...activeWebhooks.map(async (w: any) => {
                try {
                    await axios.post(w.url, { text: message }, { timeout: 10000 });
                    Logger.info('NOTIFIER', `Notification sent to webhook ${w.url} for ${streamer.user_name}`);
                } catch (error: any) {
                    Logger.error('NOTIFIER', `Error sending to webhook ${w.url}: ${error.response?.data || error.message}`);
                }
            }));
        }

        // 2. Mattermost Bots (from the DB)
        const bots = mattermostConfigs.map((cfg: any) => ({
            token: cfg.bot_token,
            url: cfg.server_url,
            channelId: cfg.channel_id
        }));

        if (bots.length > 0) {
            notifications.push(...bots.map(async (bot: any) => {
                try {
                    await axios.post(`${bot.url.replace(/\/$/, '')}/api/v4/posts`, {
                        channel_id: bot.channelId,
                        message: message,
                    }, {
                        headers: {
                            'Authorization': `Bearer ${bot.token}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 10000,
                    });
                    Logger.info('NOTIFIER', `Notification sent to Mattermost bot at ${bot.url} for ${streamer.user_name}`);
                } catch (error: any) {
                    Logger.error('NOTIFIER', `Error sending to Mattermost bot at ${bot.url}: ${error.response?.data || error.message}`);
                }
            }));
        }

        await Promise.allSettled(notifications);
    }
}
