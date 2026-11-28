import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { RuntimeEnvironment } from '../../infrastructure/config/environment.config';
import type { ClaimedJob, JobQueue } from '../../infrastructure/jobs/job-queue';
import { JobFailure, failureOf } from './job-handler';
import { JobWorker } from './job-worker';

const USER = '00000000-0000-4000-8000-000000000001';

function job(overrides: Partial<ClaimedJob> = {}): ClaimedJob {
	return {
		id: 'job-1',
		type: 'email.send',
		payload: { kind: 'VERIFY', userId: USER },
		attempts: 1,
		maxAttempts: 6,
		runAt: new Date(),
		...overrides,
	};
}

describe('JobWorker', () => {
	let queue: jest.Mocked<
		Pick<
			JobQueue,
			| 'claim'
			| 'complete'
			| 'fail'
			| 'heartbeat'
			| 'reap'
			| 'release'
			| 'depth'
		>
	>;
	let run: jest.Mock;
	let onDead: jest.Mock;
	let warn: jest.SpyInstance;
	const config = {
		get: (key: keyof RuntimeEnvironment) =>
			({ WORKER_CONCURRENCY: 2, WORKER_POLL_MS: 1000 })[key as string],
	} as unknown as ConfigService<RuntimeEnvironment, true>;
	const worker = () =>
		new JobWorker(
			queue as unknown as JobQueue,
			{ 'email.send': { run, onDead } },
			config,
		);

	beforeEach(() => {
		queue = {
			claim: jest.fn().mockResolvedValue([]),
			complete: jest.fn().mockResolvedValue(true),
			fail: jest.fn().mockResolvedValue(true),
			heartbeat: jest.fn().mockResolvedValue(true),
			reap: jest.fn().mockResolvedValue({ requeued: 0, dead: 0 }),
			release: jest.fn().mockResolvedValue(true),
			depth: jest.fn().mockResolvedValue([]),
		};
		run = jest.fn().mockResolvedValue('done');
		onDead = jest.fn().mockResolvedValue(undefined);
		warn = jest
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined);
	});
	afterEach(() => jest.restoreAllMocks());

	it('should claim only free slots, run the handler and complete the job', async () => {
		queue.claim.mockResolvedValueOnce([job()]);
		const w = worker();
		await expect(w.drainOnce()).resolves.toBe(1);
		expect(queue.reap).toHaveBeenCalled();
		expect(queue.claim).toHaveBeenCalledWith(
			w.id,
			['email.send'],
			2,
			60_000,
		);
		expect(run).toHaveBeenCalledWith({ kind: 'VERIFY', userId: USER });
		expect(queue.complete).toHaveBeenCalledWith('job-1', w.id);
	});

	it('should schedule a retry with back-off and log only id, type, attempt and code', async () => {
		queue.claim.mockResolvedValueOnce([job()]);
		run.mockRejectedValue(new JobFailure('EMAIL_SEND_FAILED'));
		const before = Date.now();
		await worker().drainOnce();
		const [, , code, retryAt] = queue.fail.mock.calls[0];
		expect(code).toBe('EMAIL_SEND_FAILED');
		expect((retryAt as Date).getTime()).toBeGreaterThanOrEqual(
			before + 48_000,
		);
		expect(onDead).not.toHaveBeenCalled();
		expect((warn.mock.calls[0] as unknown[])[0]).toBe(
			'Job job-1 (email.send) attempt 1/6 failed: EMAIL_SEND_FAILED; retry scheduled',
		);
	});

	it('should give up after the last attempt and call onDead once', async () => {
		queue.claim.mockResolvedValueOnce([job({ attempts: 6 })]);
		run.mockRejectedValue(
			new Error('PRIVATE provider text a@example.test'),
		);
		await worker().drainOnce();
		expect(queue.fail).toHaveBeenCalledWith(
			'job-1',
			expect.any(String),
			'HANDLER_FAILED',
			null,
		);
		expect(onDead).toHaveBeenCalledWith(
			{ kind: 'VERIFY', userId: USER },
			'HANDLER_FAILED',
		);
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(/PRIVATE|@/);
	});

	it('should end a job with an invalid payload at once without running the handler', async () => {
		queue.claim.mockResolvedValueOnce([
			job({ payload: { kind: 'VERIFY', userId: USER, email: 'x@y' } }),
		]);
		await worker().drainOnce();
		expect(run).not.toHaveBeenCalled();
		expect(queue.fail).toHaveBeenCalledWith(
			'job-1',
			expect.any(String),
			'INVALID_PAYLOAD',
			null,
		);
		expect(onDead).not.toHaveBeenCalled();
	});

	it('should not call onDead when another worker took the job over', async () => {
		queue.claim.mockResolvedValueOnce([job({ attempts: 6 })]);
		queue.fail.mockResolvedValue(false);
		run.mockRejectedValue(new Error('x'));
		await worker().drainOnce();
		expect(onDead).not.toHaveBeenCalled();
	});

	it('should claim nothing when every slot is busy, and hand running jobs back on shutdown', async () => {
		let finish: () => void = () => undefined;
		run.mockReturnValue(
			new Promise((done) => {
				finish = () => done('done');
			}),
		);
		queue.claim.mockResolvedValueOnce([job(), job({ id: 'job-2' })]);
		const w = worker();
		// One loop iteration without waiting for the claimed jobs to finish.
		const first = (): Promise<number> =>
			(w as unknown as { poll(): Promise<number> }).poll();
		await expect(first()).resolves.toBe(2);
		await expect(first()).resolves.toBe(0);
		expect(queue.claim).toHaveBeenCalledTimes(1);
		jest.useFakeTimers();
		const shutdown = w.beforeApplicationShutdown();
		await jest.advanceTimersByTimeAsync(10_000);
		await shutdown;
		jest.useRealTimers();
		expect(queue.release).toHaveBeenCalledWith('job-1', w.id);
		expect(queue.release).toHaveBeenCalledWith('job-2', w.id);
		finish();
	});

	it('should map only JobFailure codes and treat everything else as HANDLER_FAILED', () => {
		expect(failureOf(new JobFailure('X', true))).toEqual({
			code: 'X',
			permanent: true,
		});
		expect(failureOf(new Error('secret'))).toEqual({
			code: 'HANDLER_FAILED',
			permanent: false,
		});
		expect(failureOf(null)).toEqual({
			code: 'HANDLER_FAILED',
			permanent: false,
		});
	});
});
