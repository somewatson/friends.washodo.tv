import axios from 'axios';
import { OAuthService } from '../src/services/oauth.service';

let postSpy: jest.SpyInstance;
let getSpy: jest.SpyInstance;
const service = new OAuthService('http://localhost:3000');

function makeJwt(payload: unknown): string {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.sig`;
}

const saved: Record<string, string | undefined> = {};

beforeAll(() => {
    for (const k of ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'DISCORD_LOGIN_CLIENT_ID', 'DISCORD_LOGIN_CLIENT_SECRET', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
        saved[k] = process.env[k];
    }
    process.env.TWITCH_CLIENT_ID = 'twitch-id';
    process.env.TWITCH_CLIENT_SECRET = 'twitch-secret';
    process.env.DISCORD_LOGIN_CLIENT_ID = '';
    process.env.DISCORD_LOGIN_CLIENT_SECRET = '';
    process.env.DISCORD_CLIENT_ID = 'discord-id';
    process.env.DISCORD_CLIENT_SECRET = 'discord-secret';
    process.env.GOOGLE_CLIENT_ID = 'google-id';
    process.env.GOOGLE_CLIENT_SECRET = 'google-secret';
});

afterAll(() => {
    for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
    postSpy?.mockRestore();
    getSpy?.mockRestore();
});

beforeEach(() => {
    postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: {} });
    getSpy = jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
});

describe('configuration', () => {
    it('offers the configured providers', () => {
        expect(service.configuredProviders()).toEqual(['twitch', 'discord', 'google']);
    });

    it('falls back to the main Discord app when login keys are empty', () => {
        expect(service.isConfigured('discord')).toBe(true);
        expect(service.authorizeUrl('discord', 's1')).toContain('client_id=discord-id');
    });

    it('reports unconfigured providers', () => {
        const old = process.env.GOOGLE_CLIENT_ID;
        delete process.env.GOOGLE_CLIENT_ID;
        expect(service.isConfigured('google')).toBe(false);
        expect(service.authorizeUrl('google', 's1')).toBeNull();
        // The login/signup "Continue with" buttons come from configuredProviders().
        expect(service.configuredProviders()).not.toContain('google');
        process.env.GOOGLE_CLIENT_ID = old;
    });
});

describe('authorizeUrl', () => {
    it('builds a Twitch URL with OIDC scope + claims + state', () => {
        const url = service.authorizeUrl('twitch', 'st8')!;
        expect(url).toContain('https://id.twitch.tv/oauth2/authorize');
        expect(url).toContain('client_id=twitch-id');
        expect(url).toContain('state=st8');
        expect(url).toContain('scope=openid+user%3Aread%3Aemail');
        expect(url).toContain(`redirect_uri=${encodeURIComponent('http://localhost:3000/api/auth/oauth/twitch/callback')}`);
        expect(url).toContain('preferred_username');
        expect(url).toContain(encodeURIComponent('http://localhost:3000/api/auth/oauth/twitch/callback'));
    });

    it('builds Discord + Google URLs with their scopes', () => {
        expect(service.authorizeUrl('discord', 's')!).toContain('https://discord.com/oauth2/authorize?');
        expect(service.authorizeUrl('discord', 's')!).toContain('scope=identify+email');
        expect(service.authorizeUrl('google', 's')!).toContain('https://accounts.google.com/o/oauth2/v2/auth?');
        expect(service.authorizeUrl('google', 's')!).toContain('scope=openid+email+profile');
    });
});

describe('exchange (token + profile)', () => {
    it('decodes the Twitch id_token into a profile (no extra round-trip)', async () => {
        const tokens = {
            access_token: 'at',
            refresh_token: 'rt',
            id_token: makeJwt({ sub: '123', preferred_username: 'alice', email: 'alice@x.tv', picture: 'https://pic/alice' }),
        };
        postSpy.mockResolvedValueOnce({ data: tokens });

        const profile = await service.exchange('twitch', 'code');
        expect(profile).toMatchObject({
            provider: 'twitch',
            providerUserId: '123',
            displayName: 'alice',
            email: 'alice@x.tv',
            emailVerified: true,
            avatarUrl: 'https://pic/alice',
        });
        expect(getSpy).not.toHaveBeenCalled();
    });

    it('exchanges Discord and fetches /users/@me', async () => {
        postSpy.mockResolvedValueOnce({ data: { access_token: 'at' } });
        getSpy.mockResolvedValueOnce({ data: { id: '456', username: 'bob', global_name: 'Bob', email: 'BOB@x.com', verified: true, avatar: 'a1b2' } });

        const profile = await service.exchange('discord', 'code');
        expect(profile.providerUserId).toBe('456');
        expect(profile.displayName).toBe('Bob');
        expect(profile.email).toBe('bob@x.com'); // lowercased
        expect(profile.emailVerified).toBe(true);
        expect(profile.avatarUrl).toBe('https://cdn.discordapp.com/avatars/456/a1b2.png?size=128');
    });

    it('exchanges Google and reads the userinfo endpoint', async () => {
        postSpy.mockResolvedValueOnce({ data: { access_token: 'at' } });
        getSpy.mockResolvedValueOnce({ data: { sub: '789', name: 'Carol', email: 'carol@example.com', email_verified: true, picture: 'https://pic/carol' } });

        const profile = await service.exchange('google', 'code');
        expect(profile).toMatchObject({ providerUserId: '789', displayName: 'Carol', email: 'carol@example.com', emailVerified: true, avatarUrl: 'https://pic/carol' });
    });

    it('handles a provider that returns no email (unverified, falls back cleanly)', async () => {
        postSpy.mockResolvedValueOnce({ data: { access_token: 'at' } });
        getSpy.mockResolvedValueOnce({ data: { sub: '999', name: 'NoMail' } });

        const profile = await service.exchange('google', 'code');
        expect(profile.email).toBeNull();
        expect(profile.emailVerified).toBe(false);
    });

    it('surfaces provider errors', async () => {
        postSpy.mockRejectedValueOnce(new Error('invalid_grant'));
        await expect(service.exchange('google', 'bad-code')).rejects.toThrow();
    });
});

describe('selfTest (admin tester)', () => {
    it('reports a missing provider without touching the network', async () => {
        const old = process.env.GOOGLE_CLIENT_ID;
        delete process.env.GOOGLE_CLIENT_ID;
        postSpy.mockClear();
        try {
            const result = await service.selfTest('google');
            expect(result.ok).toBe(false);
            expect(result.redirectUri).toContain('/api/auth/oauth/google/callback');
            expect(result.checks[0].name).toBe('Client credentials (.env)');
            expect(result.checks[0].ok).toBe(false);
            expect(postSpy).not.toHaveBeenCalled();
        } finally {
            process.env.GOOGLE_CLIENT_ID = old;
        }
    });

    it('passes when the provider accepts the client (Google: invalid_grant)', async () => {
        postSpy.mockResolvedValueOnce({ status: 400, data: { error: 'invalid_grant' } });
        const result = await service.selfTest('google');
        expect(result.ok).toBe(true);
        expect(result.checks.map((c) => c.ok)).toEqual([true, true]);
        expect(result.hint).toBeUndefined();
    });

    it('passes for the Twitch error shape (HTTP 400 "invalid code")', async () => {
        postSpy.mockResolvedValueOnce({ status: 400, data: { status: 400, message: 'invalid code' } });
        expect((await service.selfTest('twitch')).ok).toBe(true);
    });

    it('passes for Twitch\'s real phrasing (HTTP 400 "Invalid authorization code")', async () => {
        postSpy.mockResolvedValueOnce({ status: 400, data: { status: 400, message: 'Invalid authorization code' } });
        expect((await service.selfTest('twitch')).ok).toBe(true);
    });

    it('fails when Twitch rejects the client secret (HTTP 400 "Invalid client secret")', async () => {
        postSpy.mockResolvedValueOnce({ status: 400, data: { status: 400, message: 'Invalid client secret' } });
        const result = await service.selfTest('twitch');
        expect(result.ok).toBe(false);
        expect(result.checks[1].ok).toBe(false);
    });

    it('fails when the provider rejects the credentials (invalid_client)', async () => {
        postSpy.mockResolvedValueOnce({ status: 401, data: { error: 'invalid_client' } });
        const result = await service.selfTest('discord');
        expect(result.ok).toBe(false);
        expect(result.checks[1].ok).toBe(false);
        expect(result.checks[1].detail).toContain('invalid_client');
        expect(result.hint).toBeDefined();
    });

    it('flags an unregistered redirect URI (Google: redirect_uri_mismatch)', async () => {
        postSpy.mockResolvedValueOnce({ status: 400, data: { error: 'redirect_uri_mismatch' } });
        const result = await service.selfTest('google');
        expect(result.ok).toBe(false);
        expect(result.checks[1].detail).toContain('callback isn\'t registered');
    });

    it('surfaces a network-level failure separately', async () => {
        postSpy.mockRejectedValueOnce(new Error('connect ETIMEDOUT'));
        const result = await service.selfTest('twitch');
        expect(result.ok).toBe(false);
        expect(result.checks[1].name).toBe('Provider reachable');
        expect(result.checks[1].detail).toContain('ETIMEDOUT');
    });
});
