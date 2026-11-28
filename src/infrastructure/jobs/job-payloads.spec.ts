import { assertJobPayload, InvalidJobPayloadError } from './job-payloads';
import { JOB_POLICIES, retryDelayMs } from './job-policies';

const USER = '00000000-0000-4000-8000-000000000001';

describe('job payloads', () => {
	it.each([
		{ kind: 'VERIFY', userId: USER },
		{ kind: 'RESET', userId: USER },
		{ kind: 'ACCOUNT_EXISTS', userId: USER },
		{ kind: 'CREDENTIAL_REMINDER', reminderId: USER },
	])('should accept an id-only email payload (%p)', (payload) => {
		expect(() => assertJobPayload('email.send', payload)).not.toThrow();
	});

	it.each([
		[
			'an address',
			{ kind: 'VERIFY', userId: USER, email: 'a@example.test' },
		],
		['a token', { kind: 'RESET', userId: USER, token: 'a'.repeat(64) }],
		[
			'free text instead of an id',
			{ kind: 'VERIFY', userId: 'a@example.test' },
		],
		['an unknown kind', { kind: 'NEWSLETTER', userId: USER }],
		[
			'a reminder without its id',
			{ kind: 'CREDENTIAL_REMINDER', userId: USER },
		],
		['no object', 'VERIFY'],
		['null', null],
	])(
		'should refuse a payload with %s and never echo it',
		(_label, payload) => {
			let error: unknown;
			try {
				assertJobPayload('email.send', payload);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(InvalidJobPayloadError);
			expect(String((error as Error).message)).toBe(
				'Invalid payload for job type email.send',
			);
		},
	);

	it('should refuse an unknown job type', () => {
		expect(() =>
			assertJobPayload('sms.send' as 'email.send', {
				kind: 'VERIFY',
				userId: USER,
			}),
		).toThrow(InvalidJobPayloadError);
	});
});

describe('job retry policy', () => {
	it('should back off 1m, 5m, 30m, 2h, 6h and give up after 6 attempts', () => {
		expect(JOB_POLICIES['email.send'].maxAttempts).toBe(6);
		const base = [1, 5, 30, 120, 360].map((m) => m * 60_000);
		base.forEach((ms, i) =>
			expect(retryDelayMs('email.send', i + 1, () => 0.5)).toBe(ms),
		);
		// Later attempts keep the last delay.
		expect(retryDelayMs('email.send', 9, () => 0.5)).toBe(base[4]);
	});

	it('should spread retries by ±20 %', () => {
		expect(retryDelayMs('email.send', 1, () => 0)).toBe(48_000);
		expect(retryDelayMs('email.send', 1, () => 1)).toBe(72_000);
	});
});
