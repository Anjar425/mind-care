import type {
	JobPayloads,
	JobType,
} from '../src/infrastructure/jobs/job-payloads';
import type { EnqueueOptions } from '../src/infrastructure/jobs/job-queue';

interface PendingJob {
	type: JobType;
	payload: JobPayloads[JobType];
	dedupeKey?: string;
}

/**
 * In-memory stand-in for JobQueue in HTTP tests: keeps enqueued jobs (with the same dedupe
 * rule) so a test can prove a request only queued work, then run it explicitly with drain().
 */
export function createMemoryJobQueue() {
	const pending: PendingJob[] = [];
	const queue = {
		enqueue: jest.fn(
			<T extends JobType>(
				_db: unknown,
				type: T,
				payload: JobPayloads[T],
				options: EnqueueOptions = {},
			): Promise<boolean> => {
				if (
					options.dedupeKey !== undefined &&
					pending.some(
						(job) =>
							job.type === type &&
							job.dedupeKey === options.dedupeKey,
					)
				)
					return Promise.resolve(false);
				pending.push({ type, payload, dedupeKey: options.dedupeKey });
				return Promise.resolve(true);
			},
		),
	};
	return {
		queue,
		pending,
		/** Runs every pending job in order with `run` (one handler per test suite). */
		async drain(
			run: (
				type: JobType,
				payload: JobPayloads[JobType],
			) => Promise<unknown>,
		): Promise<number> {
			let ran = 0;
			while (pending.length) {
				const job = pending.shift()!;
				await run(job.type, job.payload);
				ran++;
			}
			return ran;
		},
	};
}
