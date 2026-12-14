import { describeHttpError } from '../src/services/copyparty.client';

describe('describeHttpError (Copyparty UX messages)', () => {
    it('says the server answered an HTTP status when it responded', () => {
        expect(describeHttpError({ response: { status: 502 } })).toBe('server answered HTTP 502');
        expect(describeHttpError({ response: { status: 401 } })).toBe('server answered HTTP 401');
    });

    it('calls out an unreachable/down server with the code and URL', () => {
        const detail = describeHttpError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 192.168.1.166:3500' }, 'https://cp.example');
        expect(detail).toContain('server is unreachable (ECONNREFUSED)');
        expect(detail).toContain('https://cp.example');
        expect(detail).toContain('is Copyparty running and reachable from this app?');
    });

    it('calls out a timeout as the server not responding', () => {
        expect(describeHttpError({ code: 'ETIMEDOUT' })).toContain('server is down or not responding (timed out)');
        expect(describeHttpError({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' })).toContain('server is down or not responding (timed out)');
    });

    it('falls back to the raw message for anything else', () => {
        expect(describeHttpError({ message: 'some strange failure' })).toBe('some strange failure');
    });
});
