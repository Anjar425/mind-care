import type {
	JobPayloads,
	JobType,
} from '../../infrastructure/jobs/job-payloads';

/** 'done' = work performed; 'skipped' = nothing to do any more (still a success). */
export type JobOutcome = 'done' | 'skipped';

export interface JobHandler<T extends JobType> {
	/** Runs one attempt. Throwing schedules a retry, or ends the job when attempts are used up. */
	run(payload: JobPayloads[T]): Promise<JobOutcome>;
	/** Called once when the job will not be retried any more. Must not throw. */
	onDead?(payload: JobPayloads[T], code: string): Promise<void>;
}

export type JobHandlers = { [T in JobType]: JobHandler<T> };

/** Injection token for the map of job type → handler, built in JobsModule. */
export const JOB_HANDLERS = Symbol('JOB_HANDLERS');

/**
 * A failure with a symbolic code (logged and stored as Job.lastError). `permanent` skips the
 * remaining attempts. Never put an address, token or provider message into the code.
 */
export class JobFailure extends Error {
	constructor(
		readonly code: string,
		readonly permanent = false,
	) {
		super(code);
		this.name = 'JobFailure';
	}
}

export function failureOf(error: unknown): {
	code: string;
	permanent: boolean;
} {
	// Duck-typed so it also works across module realms (Jest VM contexts).
	if (
		typeof error === 'object' &&
		error !== null &&
		(error as { name?: unknown }).name === 'JobFailure' &&
		typeof (error as { code?: unknown }).code === 'string'
	)
		return {
			code: (error as JobFailure).code,
			permanent: (error as JobFailure).permanent === true,
		};
	return { code: 'HANDLER_FAILED', permanent: false };
}
