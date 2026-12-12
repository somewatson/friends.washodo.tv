import { Logger } from './logger.service';
import { LlmRepository, ChatFlagRow } from '../repositories/llmRepository';
import { LlmClient } from './llm.client';
import { getEnvPrefix } from '../utils/env';
import { DEFAULT_CATEGORIES } from '../repositories/llmRepository';

/**
 * `!mod` command logic for the Mattermost moderation channel.
 *
 * Everything is human-in-the-loop: this service only reports, records, and —
 * on explicit request — asks the manually-called verifier LLM for a second
 * opinion. It never acts on a flag by itself.
 */

const VERDICT_LABEL: Record<string, string> = {
    pending: 'pending',
    verified: 'verified ✓',
    dismissed: 'dismissed',
    review: 'needs review',
};

export class ModerationService {
    constructor(private llmRepo: LlmRepository, private llm: LlmClient) {}

    /** Handle `!mod <sub> [arg]` and return the chat reply (or null → no reply). */
    async handle(parts: string[]): Promise<string | null> {
        const sub = String(parts?.[1] || 'list').toLowerCase().replace(/[^a-z]/g, '');
        const arg = String(parts?.[2] || '').trim();
        switch (sub) {
            case 'list': return this.list(parts?.[2] ? String(parts[2]) : null);
            case 'show': return this.show(arg);
            case 'accept': return arg ? this.accept(arg) : 'Usage: `!mod accept <id>`';
            case 'dismiss': return arg ? this.dismiss(arg) : 'Usage: `!mod dismiss <id>`';
            case 'verify': return arg ? this.verify(arg) : 'Usage: `!mod verify <id>` — asks the verifier LLM for a 2nd opinion on that flag';
            case 'status': return this.status();
            default:
                return `Unknown \`!mod ${sub}\`. Try \`!mod list\`, \`!mod show <id>\`, \`!mod accept <id>\`, \`!mod dismiss <id>\`, \`!mod verify <id>\`, \`!mod status\`.`;
        }
    }

    private async list(channel?: string | null): Promise<string> {
        const ch = channel ? String(channel).toLowerCase().replace(/^#/, '') : null;
        const rows = this.llmRepo.listFlags({ limit: 10, verdict: 'pending', ...(ch ? { channel: ch } : {}) });
        if (!rows.length) return `${getEnvPrefix()}No pending chat flags right now.`;
        const lines = rows.map((f) => `• [${f.id}] #${f.channel} @${f.username || '?'} — ${f.category} (conf ${f.confidence.toFixed(2)}): “${f.evidence || ''}”`).join('\n');
        return `${getEnvPrefix()}**Pending chat flags**\n${lines}\nReview: \`!mod show <id>\` · dismiss false positives: \`!mod dismiss <id>\``;
    }

    private async show(arg: string): Promise<string> {
        const flag = this.llmRepo.getFlag(Number(arg));
        if (!flag) return `${getEnvPrefix()}No flag with id \`${arg}\`.`;
        const lines = [
            `${getEnvPrefix()}**Flag #${flag.id}** — #${flag.channel} · verdict: **${VERDICT_LABEL[flag.verdict] || flag.verdict}**`,
            `User: @${flag.username || '?'} · category: \`${flag.category}\` · rule violation: ${flag.rule_violation ? 'yes' : 'no'} · confidence: ${flag.confidence.toFixed(2)}`,
            `Message: ${flag.message || '?'}`,
            `Evidence: “${flag.evidence || ''}”`,
            `Reason: ${flag.reason || '—'}`,
        ];
        if (flag.second_opinion) {
            try {
                const op = JSON.parse(flag.second_opinion);
                lines.push(`Verifier 2nd opinion: \`${op.category}\` (violation ${op.rule_violation ? 'yes' : 'no'}, conf ${Number(op.confidence || 0).toFixed(2)}) — ${op.reason || ''}`);
            } catch { /* ignore */ }
        }
        lines.push(`Actions: \`!mod accept ${flag.id}\` · \`!mod dismiss ${flag.id}\` · \`!mod verify ${flag.id}\``);
        return lines.join('\n');
    }

    private async accept(arg: string): Promise<string> {
        const flag = this.llmRepo.getFlag(Number(arg));
        if (!flag) return `${getEnvPrefix()}No flag with id \`${arg}\`.`;
        this.llmRepo.setFlagVerdict(Number(arg), 'verified');
        Logger.info('Moderation', `Flag #${arg} verified by human (${flag.rule_violation ? 'violation confirmed' : 'noted'}).`);
        return `${getEnvPrefix()}✅ Flag #${arg} marked **verified** — ${flag.category}${flag.rule_violation ? ' (rule violation)' : ''}.`;
    }

    private async dismiss(arg: string): Promise<string> {
        const flag = this.llmRepo.getFlag(Number(arg));
        if (!flag) return `${getEnvPrefix()}No flag with id \`${arg}\`.`;
        this.llmRepo.setFlagVerdict(Number(arg), 'dismissed');
        Logger.info('Moderation', `Flag #${arg} dismissed as false positive.`);
        return `${getEnvPrefix()}🗑️ Flag #${arg} **dismissed** (false positive).`;
    }

    /** Manual, human-requested verifier second opinion on ONE flag. */
    private async verify(arg: string): Promise<string> {
        const id = Number(arg);
        const flag = this.llmRepo.getFlag(id);
        if (!flag) return `${getEnvPrefix()}No flag with id \`${arg}\`.`;
        const verifier = this.llm.endpoint('verifier');
        if (!verifier) {
            return `${getEnvPrefix()}No verifier LLM is configured/enabled — add one (e.g. DeepSeek) under Warden → Chat Intelligence → endpoints, with \`enabled\` on.`;
        }
        try {
            const cfg = this.llmRepo.getChannelConfig(flag.channel) || this.llmRepo.upsertChannelConfig({ channel: flag.channel });
            const categories = (() => {
                try { const arr = JSON.parse(cfg.categories || '[]'); return Array.isArray(arr) && arr.length ? arr : DEFAULT_CATEGORIES; } catch { return DEFAULT_CATEGORIES; }
            })();
            const schema = {
                name: 'verifier_opinion',
                schema: {
                    type: 'object',
                    properties: {
                        category: { type: 'string' },
                        rule_violation: { type: 'boolean' },
                        confidence: { type: 'number' },
                        reason: { type: 'string' },
                    },
                    required: ['category', 'rule_violation', 'confidence', 'reason'],
                },
            };
            const primaryVerdict = `${flag.category} (rule_violation=${flag.rule_violation ? 'yes' : 'no'}, confidence=${flag.confidence.toFixed(2)})\nReason from first pass: ${flag.reason || '—'}`;
            const result = await this.llm.complete(verifier, {
                systemPrompt: 'You are a second-opinion moderator verifier. Review the original flag; you may THINK carefully (thinking is enabled for you). Categorize into exactly one of: ' + categories.join(', ') + '. Return category, rule_violation (true only for moderation-relevant violations), confidence 0..1, and a short reason. Quote only text you were given.',
                userContent: `Channel rules: ${String(cfg.rules_text || '').trim() || '(none)'}\n\nMessage: ${flag.message || ''}\nEvidence quoted by first pass: ${flag.evidence || ''}\n\nFirst pass verdict: ${primaryVerdict}`,
                jsonSchema: schema,
                maxTokens: 128,
            });
            const opinion = {
                endpoint: String(verifier.name || 'verifier'),
                category: String(result.data?.category || '').slice(0, 40),
                rule_violation: Boolean(result.data?.rule_violation),
                confidence: Number.isFinite(Number(result.data?.confidence)) ? Number(result.data?.confidence) : 0,
                reason: String(result.data?.reason || '').slice(0, 300),
                created_at: new Date().toISOString(),
            };
            const disagree = opinion.category && opinion.category !== flag.category
                || Number(opinion.confidence) < 0.5;
            this.llmRepo.setFlagVerdict(id, disagree ? 'review' : 'pending', opinion);
            this.llmRepo.logLlmRequest({
                endpoint: String(verifier.name || 'verifier'), channel: flag.channel,
                status: 'ok', durationMs: result.durationMs,
                promptTokens: result.promptTokens, completionTokens: result.completionTokens,
            });
            return `${getEnvPrefix()}🔍 Verifier (${opinion.endpoint}) on flag #${id}:\n- \`${opinion.category}\` · violation ${opinion.rule_violation ? 'yes' : 'no'} · conf ${Number(opinion.confidence).toFixed(2)}\n- ${opinion.reason}\n${disagree ? '⚠️ **Disagrees with the first pass — marked for human review.**' : '✅ Agrees with the first pass — still awaiting your verdict.'}`;
        } catch (err: any) {
            Logger.warn('Moderation', `Verifier call failed for flag #${id} | Context: ${err?.message || err}`);
            return `${getEnvPrefix()}❌ Verifier call failed: ${err?.message || String(err)}`;
        }
    }

    private async status(): Promise<string> {
        const pending = this.llmRepo.countFlags('pending');
        const verified = this.llmRepo.countFlags('verified');
        const dismissed = this.llmRepo.countFlags('dismissed');
        const review = this.llmRepo.countFlags('review');
        const mode = this.llm.isConfigured() ? 'primary LLM configured' : 'primary LLM NOT configured (analysis off)';
        const verifier = this.llm.endpoint('verifier') ? 'verifier ready' : 'verifier not configured';
        return `${getEnvPrefix()}**Moderation queue** · ${mode} · ${verifier}\n- pending: ${pending}\n- waiting on verifier / review: ${review}\n- verified: ${verified}\n- dismissed: ${dismissed}`;
    }
}
