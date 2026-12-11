import axios from 'axios';
import { Logger } from '../services/logger.service';

/**
 * TwitchChatClient — a proxy to the decoupled Twitch Chat Runner process
 * (mirrors DiscordNotifier → bot-runner). The runner owns the single tmi.js
 * connection (identity = the connected Twitch chatbot); this class only
 * forwards send/broadcast/status requests over the internal HTTP API.
 */
const CHAT_RUNNER_URL = process.env.TWITCH_CHAT_RUNNER_URL || 'http://localhost:3002';

export class TwitchChatClient {
    // Kept for backward compatibility with the old constructor signature.
    constructor(stateRepo?: any, twitchClient?: any) { /* no-op: runner owns the connection */ }

    private async post(path: string, body: any): Promise<any> {
        const res = await axios.post(`${CHAT_RUNNER_URL}${path}`, body, { timeout: 15000 });
        return res.data || {};
    }

    /** Send a single chat message into one channel (best-effort, never throws). */
    async sendMessage(channel: string, message: string): Promise<void> {
        try {
            await this.post('/send', { channel: String(channel), message: String(message) });
            Logger.info('TwitchChatClient', `Sent message to ${channel}.`);
        } catch (error: any) {
            Logger.warn('TwitchChatClient', `Failed to send message to ${channel} | Context: ${error?.message}`);
        }
    }

    /**
     * Broadcast `text` into `channels` via the chat-runner (paced per channel).
     * Returns per-channel results; never throws.
     */
    async broadcast(text: string, channels: string[]): Promise<{ sent: string[], skipped: string[], failed: { channel: string, error: string }[], sentCount: number, skippedCount: number, failedCount: number }> {
        try {
            const data = await this.post('/broadcast', { text: String(text), channels: channels || [] });
            const sent = Array.isArray(data.sent) ? data.sent : [];
            const skipped = Array.isArray(data.skipped) ? data.skipped : [];
            const failed = Array.isArray(data.failed) ? data.failed : [];
            return { sent, skipped, failed, sentCount: sent.length, skippedCount: skipped.length, failedCount: failed.length };
        } catch (error: any) {
            Logger.warn('TwitchChatClient', `Broadcast failed | Context: ${error?.message}`);
            return { sent: [], skipped: [], failed: [], sentCount: 0, skippedCount: 0, failedCount: 0 };
        }
    }

    /** Runner connectivity + identity status (for the admin panel). */
    async getStatus(): Promise<any> {
        try {
            const res = await axios.get(`${CHAT_RUNNER_URL}/status`, { timeout: 5000 });
            return res.data || {};
        } catch (error: any) {
            Logger.warn('TwitchChatClient', `Chat runner status unavailable | Context: ${error?.message}`);
            return { status: 'offline', connected: false, authenticated: false };
        }
    }

    /** Ask the runner to re-read the chatbot/tracked channels and reconnect. */
    async reload(): Promise<boolean> {
        try {
            await this.post('/reload', {});
            return true;
        } catch (error: any) {
            Logger.warn('TwitchChatClient', `Chat runner reload failed | Context: ${error?.message}`);
            return false;
        }
    }

    /**
     * Ask the runner to re-query each channel's moderator list (tmi `/mods`)
     * and persist fresh statuses — fixes stale "awaiting /mod" after a
     * streamer mods the bot post-join. Never throws.
     */
    async recheckMods(): Promise<{ success: boolean, checked: string[], modded: string[], awaitingMod: string[], [k: string]: any }> {
        try {
            const data = await this.post('/mod-check', {});
            return {
                success: data.success !== false,
                checked: Array.isArray(data.checked) ? data.checked : [],
                modded: Array.isArray(data.modded) ? data.modded : [],
                awaitingMod: Array.isArray(data.awaitingMod) ? data.awaitingMod : [],
            };
        } catch (error: any) {
            Logger.warn('TwitchChatClient', `Chat runner mod re-check failed | Context: ${error?.message}`);
            return { success: false, checked: [], modded: [], awaitingMod: [], error: error?.message || 'Mod re-check failed' };
        }
    }

    async stop(): Promise<void> { /* runner owns the connection; nothing to tear down here */ }
}
