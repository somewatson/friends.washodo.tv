import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { hashToken, randomToken, toPublicUser, UserRepository } from '../src/repositories/userRepository';

let tmpPath: string;
let repo: UserRepository;

beforeAll(async () => {
    tmpPath = path.join(os.tmpdir(), `user-repo-test-${Date.now()}.db`);
    process.env.DATABASE_PATH = tmpPath;
    repo = new UserRepository();
    await repo.init();
});

afterAll(() => {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
});

beforeEach(async () => {
    const cleaner = new DatabaseSync(tmpPath);
    cleaner.exec('DELETE FROM auth_tokens');
    cleaner.exec('DELETE FROM user_sessions');
    cleaner.exec('DELETE FROM users');
    cleaner.close();
});

describe('users', () => {
    it('creates and retrieves a user with safe defaults', async () => {
        const row = await repo.createUser({ email: 'a@example.com', passwordHash: 'x', displayName: 'Alice' });
        expect(row.id).toBeGreaterThan(0);
        expect(row.email).toBe('a@example.com');
        expect(repo.getUserByEmail('a@example.com')?.id).toBe(row.id);
        expect(repo.getUserById(row.id)?.display_name).toBe('Alice');

        const pub = toPublicUser(row);
        expect(pub.emailVerified).toBe(false);
        expect(pub.isAdmin).toBe(false);
        expect(pub.tier).toBe('free');
        expect(pub).not.toHaveProperty('password_hash');
    });

    it('rejects a duplicate email', async () => {
        await repo.createUser({ email: 'dup@example.com', passwordHash: 'x', displayName: 'Dup' });
        await expect(repo.createUser({ email: 'dup@example.com', passwordHash: 'y', displayName: 'Dup2' })).rejects.toThrow();
    });

    it('updates selected fields only', async () => {
        const u = await repo.createUser({ email: 'u@example.com', passwordHash: 'x', displayName: 'U' });
        expect(repo.updateUser(u.id, { emailVerified: true, displayName: 'U2' })).toBe(true);
        const row = repo.getUserById(u.id)!;
        expect(Number(row.email_verified)).toBe(1);
        expect(row.display_name).toBe('U2');
        // untouched fields keep their values
        expect(row.email).toBe('u@example.com');
        expect(repo.updateUser(u.id, {})).toBe(false);
    });
});

describe('tokens', () => {
    it('hashToken is deterministic, randomToken is not', () => {
        expect(hashToken('a')).toBe(hashToken('a'));
        expect(hashToken('a')).not.toBe(hashToken('b'));
        expect(randomToken()).not.toBe(randomToken());
    });
});

describe('sessions', () => {
    it('creates a session and resolves the user from the token', async () => {
        const u = await repo.createUser({ email: 's@example.com', passwordHash: 'x', displayName: 'S' });
        const { token } = await repo.createSession(u.id, {});
        const user = repo.getUserFromSession(hashToken(token));
        expect(user?.email).toBe('s@example.com');
        expect(user?.displayName).toBe('S');
    });

    it('rejects expired sessions and cleans them up', async () => {
        const u = await repo.createUser({ email: 'e@example.com', passwordHash: 'x', displayName: 'E' });
        const { token } = await repo.createSession(u.id, {});
        const hash = hashToken(token);
        expect(repo.getUserFromSession(hash)).not.toBeNull();

        const db = new DatabaseSync(tmpPath);
        db.prepare('UPDATE user_sessions SET expires_at = ? WHERE token_hash = ?')
            .run(new Date(Date.now() - 1000).toISOString(), hash);
        db.close();

        expect(repo.getUserFromSession(hash)).toBeNull();
        expect(repo.deleteExpiredSessions()).toBeGreaterThan(0);
    });

    it('deletes a session on logout', async () => {
        const u = await repo.createUser({ email: 'l@example.com', passwordHash: 'x', displayName: 'L' });
        const { token } = await repo.createSession(u.id, {});
        const hash = hashToken(token);
        expect(repo.getUserFromSession(hash)).not.toBeNull();
        repo.deleteSession(hash);
        expect(repo.getUserFromSession(hash)).toBeNull();
    });

    it('deleteUserSessions keeps the current session when asked', async () => {
        const u = await repo.createUser({ email: 'm@example.com', passwordHash: 'x', displayName: 'M' });
        const a = await repo.createSession(u.id, {});
        const b = await repo.createSession(u.id, {});
        repo.deleteUserSessions(u.id, hashToken(a.token));
        expect(repo.getUserFromSession(hashToken(a.token))).not.toBeNull();
        expect(repo.getUserFromSession(hashToken(b.token))).toBeNull();
    });
});

describe('auth tokens (verify / reset one-time links)', () => {
    it('consumes a token exactly once', async () => {
        const u = await repo.createUser({ email: 't@example.com', passwordHash: 'x', displayName: 'T' });
        const { token } = await repo.createAuthToken(u.id, 'email_verification', 3600_000);
        const hash = hashToken(token);
        expect(repo.getUserIdByToken(hash, 'email_verification')).toBe(u.id);
        expect(repo.markTokenUsed(hash)).toBe(true);
        expect(repo.getUserIdByToken(hash, 'email_verification')).toBeUndefined();
    });

    it('rejects a token used for the wrong purpose', async () => {
        const u = await repo.createUser({ email: 'p@example.com', passwordHash: 'x', displayName: 'P' });
        const { token } = await repo.createAuthToken(u.id, 'password_reset', 3600_000);
        const hash = hashToken(token);
        expect(repo.getUserIdByToken(hash, 'password_reset')).toBe(u.id);
        expect(repo.getUserIdByToken(hash, 'email_verification')).toBeUndefined();
    });

    it('rejects expired tokens and cleans them up', async () => {
        const u = await repo.createUser({ email: 'x@example.com', passwordHash: 'x', displayName: 'X' });
        const { token } = await repo.createAuthToken(u.id, 'password_reset', 3600_000);
        const hash = hashToken(token);

        const db = new DatabaseSync(tmpPath);
        db.prepare('UPDATE auth_tokens SET expires_at = ?').run(new Date(Date.now() - 1000).toISOString());
        db.close();

        expect(repo.getUserIdByToken(hash, 'password_reset')).toBeUndefined();
        expect(repo.deleteExpiredTokens()).toBeGreaterThan(0);
    });
});
