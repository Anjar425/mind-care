/**
 * The closed set of background job types and their payloads. A payload carries ids and enums
 * only: addresses, names, tokens and free text are looked up when the job runs, so the job
 * table never holds personal data and a changed address is honoured.
 */
export const ACCOUNT_EMAIL_KINDS = [
	'VERIFY',
	'RESET',
	'ACCOUNT_EXISTS',
] as const;
export type AccountEmailKind = (typeof ACCOUNT_EMAIL_KINDS)[number];

export type EmailJobPayload =
	| { kind: AccountEmailKind; userId: string }
	| { kind: 'CREDENTIAL_REMINDER'; reminderId: string };

export interface JobPayloads {
	'email.send': EmailJobPayload;
}

export type JobType = keyof JobPayloads;
export const JOB_TYPES: readonly JobType[] = ['email.send'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidJobPayloadError extends Error {
	constructor(type: string) {
		// The payload itself is never part of the message.
		super(`Invalid payload for job type ${type}`);
		this.name = 'InvalidJobPayloadError';
	}
}

function hasExactKeys(value: object, keys: readonly string[]): boolean {
	const actual = Object.keys(value);
	return (
		actual.length === keys.length &&
		keys.every((key) => actual.includes(key))
	);
}

function isEmailPayload(value: unknown): value is EmailJobPayload {
	if (typeof value !== 'object' || value === null) return false;
	const payload = value as Record<string, unknown>;
	if (payload.kind === 'CREDENTIAL_REMINDER')
		return (
			hasExactKeys(payload, ['kind', 'reminderId']) &&
			typeof payload.reminderId === 'string' &&
			UUID.test(payload.reminderId)
		);
	return (
		(ACCOUNT_EMAIL_KINDS as readonly unknown[]).includes(payload.kind) &&
		hasExactKeys(payload, ['kind', 'userId']) &&
		typeof payload.userId === 'string' &&
		UUID.test(payload.userId)
	);
}

const VALIDATORS: {
	[T in JobType]: (value: unknown) => value is JobPayloads[T];
} = { 'email.send': isEmailPayload };

export function isJobType(value: unknown): value is JobType {
	return (JOB_TYPES as readonly unknown[]).includes(value);
}

/** Throws unless `payload` matches the schema of `type` exactly (no extra fields). */
export function assertJobPayload<T extends JobType>(
	type: T,
	payload: unknown,
): asserts payload is JobPayloads[T] {
	if (!isJobType(type) || !VALIDATORS[type](payload))
		throw new InvalidJobPayloadError(String(type));
}
