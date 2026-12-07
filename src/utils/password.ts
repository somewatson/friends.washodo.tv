import * as argon2 from 'argon2';

/**
 * Password hashing with argon2id (memory-hard; resistant to GPU cracking).
 * Kept behind a tiny util so the auth service never touches argon2 directly.
 */
type ArgonOptions = NonNullable<Parameters<typeof argon2.hash>[1]>;

const ARGON2_OPTIONS: ArgonOptions = {
    type: argon2.argon2id,
    memoryCost: 19456, // 19 MiB
    timeCost: 2,
    parallelism: 1,
};

export async function hashPassword(plain: string): Promise<string> {
    const hash = await argon2.hash(plain, ARGON2_OPTIONS);
    return hash.toString();
}

/** Never throws: a malformed/missing hash simply fails verification. */
export async function verifyPassword(hash: string | null, plain: string): Promise<boolean> {
    if (!hash) return false;
    try {
        return await argon2.verify(hash, plain);
    } catch {
        return false;
    }
}
