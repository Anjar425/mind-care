import type { JobType } from './job-payloads';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface JobPolicy {
	/** Total attempts, including the first. */
	maxAttempts: number;
	/** Wait before attempt n+1 after attempt n failed; the last value repeats. */
	retryDelaysMs: readonly number[];
	/** How long a claim lasts without a heartbeat; a dead worker frees the job after this. */
	leaseMs: number;
}

export const JOB_POLICIES: Readonly<Record<JobType, JobPolicy>> = {
	// About 9 hours of retries: covers an SMTP outage of a working day.
	'email.send': {
		maxAttempts: 6,
		retryDelaysMs: [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR],
		leaseMs: MINUTE,
	},
};

/** Delay after `attempt` (1-based) failed, with ±20 % jitter so retries do not align. */
export function retryDelayMs(
	type: JobType,
	attempt: number,
	random: () => number = Math.random,
): number {
	const delays = JOB_POLICIES[type].retryDelaysMs;
	const base = delays[Math.min(Math.max(attempt, 1), delays.length) - 1];
	return Math.round(base * (0.8 + 0.4 * random()));
}

/** Days a dead or failed job is kept for inspection before it is purged. */
export const DEAD_JOB_RETENTION_DAYS = 30;
