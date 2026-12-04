/**
 * Homepage "build your own network" CTA config — the second join card shown on
 * the status page, where visitors leave their email and the operator gets pinged
 * in a Mattermost channel. All values are DB-driven (bot_settings) and editable
 * from /warden/join, so no redeploy is needed to change copy or retarget the
 * notification channel.
 */

export interface JoinConfig {
    enabled: boolean;
    /** 'webhook' posts via the incoming-webhook URL; 'bot' posts as the configured Mattermost bot. */
    mode: 'webhook' | 'bot';
    title: string;
    sub: string;
    cta: string;
    success: string;
    /** Mattermost incoming-webhook URL (webhook mode). */
    webhook: string;
    /** Done when a Mattermost channel is specified for the bot-account mode. */
    botChannel: string;
    /** server_url of the Mattermost integration to post as (bot mode); empty = first active. */
    botServer: string;
    /** Optional @mention text prepended to the Mattermost post (e.g. "@alice"). */
    mention: string;
}

export const DEFAULT_JOIN_CONFIG: JoinConfig = {
    enabled: false,
    mode: 'webhook',
    title: 'Start your own friend stream network',
    sub: 'Want the same live-status page and go-live bot for your own group of streamers? Leave your email and we\u2019ll help you get it set up.',
    cta: 'Email me the details',
    success: 'Got it! We\u2019ll be in touch to help you get your network up and running.',
    webhook: '',
    botChannel: '',
    botServer: '',
    mention: '',
};

export const SETTINGS_KEYS = {
    enabled: 'join_network_enabled',
    mode: 'join_network_mode',
    title: 'join_network_title',
    sub: 'join_network_sub',
    cta: 'join_network_cta',
    success: 'join_network_success',
    webhook: 'join_network_mm_webhook',
    botChannel: 'join_network_mm_channel',
    botServer: 'join_network_mm_server',
    mention: 'join_network_mm_mention',
};

let configCache: { at: number, cfg: JoinConfig } | null = null;
const CONFIG_CACHE_TTL_MS = 15_000;

/** Invalidate the cached join config (call after saving settings from the admin). */
export function resetJoinConfigCache(): void {
    configCache = null;
}

/** Load join-CTA settings from the repository, cached for a few seconds. */
export async function loadJoinConfig(stateRepo: any): Promise<JoinConfig> {
    if (configCache && Date.now() - configCache.at < CONFIG_CACHE_TTL_MS) return configCache.cfg;
    let cfg: JoinConfig = { ...DEFAULT_JOIN_CONFIG };
    try {
        if (stateRepo?.getBotSetting) {
            const [enabled, mode, title, sub, cta, success, webhook, botChannel, botServer, mention] = await Promise.all([
                stateRepo.getBotSetting(SETTINGS_KEYS.enabled),
                stateRepo.getBotSetting(SETTINGS_KEYS.mode),
                stateRepo.getBotSetting(SETTINGS_KEYS.title),
                stateRepo.getBotSetting(SETTINGS_KEYS.sub),
                stateRepo.getBotSetting(SETTINGS_KEYS.cta),
                stateRepo.getBotSetting(SETTINGS_KEYS.success),
                stateRepo.getBotSetting(SETTINGS_KEYS.webhook),
                stateRepo.getBotSetting(SETTINGS_KEYS.botChannel),
                stateRepo.getBotSetting(SETTINGS_KEYS.botServer),
                stateRepo.getBotSetting(SETTINGS_KEYS.mention),
            ]);
            cfg = {
                enabled: enabled ? enabled.value === '1' : DEFAULT_JOIN_CONFIG.enabled,
                mode: mode?.value === 'bot' ? 'bot' : 'webhook',
                title: (title?.value || '').trim() || DEFAULT_JOIN_CONFIG.title,
                sub: (sub?.value || '').trim() || DEFAULT_JOIN_CONFIG.sub,
                cta: (cta?.value || '').trim() || DEFAULT_JOIN_CONFIG.cta,
                success: (success?.value || '').trim() || DEFAULT_JOIN_CONFIG.success,
                webhook: (webhook?.value || '').trim(),
                botChannel: (botChannel?.value || '').trim(),
                botServer: (botServer?.value || '').trim(),
                mention: (mention?.value || '').trim(),
            };
        }
    } catch { /* defaults */ }
    configCache = { at: Date.now(), cfg };
    return cfg;
}

/** Public-safe slice of the config — never exposes the webhook URL to the browser. */
export function publicJoinConfig(cfg: JoinConfig): Pick<JoinConfig, 'enabled' | 'title' | 'sub' | 'cta' | 'success'> {
    return {
        enabled: cfg.enabled,
        title: cfg.title,
        sub: cfg.sub,
        cta: cfg.cta,
        success: cfg.success,
    };
}
