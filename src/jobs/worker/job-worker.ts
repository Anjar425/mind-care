import {
	BeforeApplicationShutdown,
	Inject,
	Injectable,
	Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { RuntimeEnvironment } from '../../infrastructure/config/environment.config';
import {
	assertJobPayload,
	isJobType,
	JOB_TYPES,
	type JobPayloads,
	type JobType,
} from '../../infrastructure/jobs/job-payloads';
import {
	JOB_POLICIES,
	retryDelayMs,
} from '../../infrastructure/jobs/job-policies';
import { JobQueue, type ClaimedJob } from '../../infrastructure/jobs/job-queue';
import { metrics } from '../../infrastructure/observability/metrics';
import {
	failureOf,
	JOB_HANDLERS,
	JobFailure,
	type JobHandler,
	type JobHandlers,
} from './job-handler';

const MAX_IDLE_MS = 5000;
const REAP_EVERY_MS = 15_000;
const DEPTH_EVERY_MS = 15_000;
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Claims and runs queued jobs. Started explicitly by the entry point of a role that runs jobs
 * (never by module init, so tests and the API-only role never poll). Each job keeps its lease
 * alive with a heartbeat; on shutdown the worker stops claiming, waits briefly for running jobs
 * and hands the rest back to the queue.
 */
@Injectable()
export class JobWorker implements BeforeApplicationShutdown {
	private readonly logger = new Logger(JobWorker.name);
	/** Host, process and a random suffix: unique per process, no personal data. */
	readonly id = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
	private readonly inFlight = new Map<string, Promise<void>>();
	private timer: NodeJS.Timeout | undefined;
	private started = false;
	private stopping = false;
	private idleMs = 0;
	private lastReap = 0;
	private lastDepth = 0;
	private readonly leaseMs = Math.max(
		...JOB_TYPES.map((type) => JOB_POLICIES[type].leaseMs),
	);

	constructor(
		private readonly queue: JobQueue,
		@Inject(JOB_HANDLERS) private readonly handlers: JobHandlers,
		private readonly config: ConfigService<RuntimeEnvironment, true>,
	) {}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.idleMs = this.pollMs();
		this.schedule(0);
		this.logger.log('Job worker started');
	}

	/**
	 * One poll: reap expired leases, claim up to the free slots, run what was claimed and wait
	 * for it. Used by tests; the loop runs the same poll without waiting for the jobs.
	 */
	async drainOnce(): Promise<number> {
		const claimed = await this.poll();
		await Promise.allSettled([...this.inFlight.values()]);
		return claimed;
	}

	async beforeApplicationShutdown(): Promise<void> {
		this.stopping = true;
		if (this.timer) clearTimeout(this.timer);
		if (!this.inFlight.size) return;
		await Promise.race([
			Promise.allSettled([...this.inFlight.values()]),
			new Promise((done) => setTimeout(done, SHUTDOWN_GRACE_MS)),
		]);
		for (const id of this.inFlight.keys())
			await this.queue.release(id, this.id).catch(() => false);
	}

	private pollMs(): number {
		return this.config.get('WORKER_POLL_MS', { infer: true });
	}

	private schedule(ms: number): void {
		if (this.stopping) return;
		this.timer = setTimeout(() => void this.loop(), ms);
	}

	private async loop(): Promise<void> {
		let claimed = 0;
		try {
			claimed = await this.poll();
		} catch {
			this.logger.warn('Job queue poll failed; retrying');
		}
		// Busy queue: poll again at once. Empty queue: back off up to MAX_IDLE_MS.
		this.idleMs = claimed
			? this.pollMs()
			: Math.min(this.idleMs * 2, MAX_IDLE_MS);
		this.schedule(claimed ? 0 : this.idleMs);
	}

	private async poll(): Promise<number> {
		const now = Date.now();
		if (now - this.lastReap >= REAP_EVERY_MS) {
			this.lastReap = now;
			const reaped = await this.queue.reap();
			if (reaped.requeued || reaped.dead)
				this.logger.warn(
					`Recovered ${reaped.requeued} job(s) from expired leases; ${reaped.dead} dead`,
				);
		}
		if (now - this.lastDepth >= DEPTH_EVERY_MS) {
			this.lastDepth = now;
			await this.refreshDepth();
		}
		const free =
			this.config.get('WORKER_CONCURRENCY', { infer: true }) -
			this.inFlight.size;
		if (free <= 0 || this.stopping) return 0;
		const jobs = await this.queue.claim(
			this.id,
			JOB_TYPES,
			free,
			this.leaseMs,
		);
		for (const job of jobs) {
			const run = this.execute(job).finally(() => {
				this.inFlight.delete(job.id);
				// A slot freed up: look for more work soon instead of waiting out the backoff.
				if (!this.stopping && this.idleMs > this.pollMs()) {
					if (this.timer) clearTimeout(this.timer);
					this.idleMs = this.pollMs();
					this.schedule(0);
				}
			});
			this.inFlight.set(job.id, run);
		}
		return jobs.length;
	}

	private async execute(job: ClaimedJob): Promise<void> {
		const type = job.type as JobType;
		metrics.jobQueueLag.observe(
			{ type },
			Math.max(0, (Date.now() - new Date(job.runAt).getTime()) / 1000),
		);
		const stopTimer = metrics.jobDuration.startTimer({ type });
		const heartbeat = setInterval(() => {
			this.queue
				.heartbeat(job.id, this.id, this.leaseMs)
				.catch(() => false);
		}, this.leaseMs / 3);
		let handler: JobHandler<JobType> | undefined;
		let payload: JobPayloads[JobType] | undefined;
		try {
			if (!isJobType(type))
				throw new JobFailure('UNKNOWN_JOB_TYPE', true);
			handler = this.handlers[type];
			try {
				assertJobPayload(type, job.payload);
			} catch {
				throw new JobFailure('INVALID_PAYLOAD', true);
			}
			payload = job.payload;
			const outcome = await handler.run(payload);
			const recorded = await this.queue.complete(job.id, this.id);
			metrics.jobRuns.inc({
				job: type,
				result: !recorded
					? 'lost'
					: outcome === 'skipped'
						? 'skipped'
						: 'succeeded',
			});
		} catch (error) {
			const { code, permanent } = failureOf(error);
			const last = permanent || job.attempts >= job.maxAttempts;
			const retryAt = last
				? null
				: new Date(Date.now() + retryDelayMs(type, job.attempts));
			const recorded = await this.queue
				.fail(job.id, this.id, code, retryAt)
				.catch(() => false);
			metrics.jobRuns.inc({
				job: type,
				result: !recorded ? 'lost' : last ? 'dead' : 'retried',
			});
			// Job id, type, attempt and code only: never the payload or the error message.
			this.logger.warn(
				`Job ${job.id} (${type}) attempt ${job.attempts}/${job.maxAttempts} failed: ${code}${last ? '; giving up' : '; retry scheduled'}`,
			);
			if (recorded && last && handler?.onDead && payload)
				await handler.onDead(payload, code).catch(() => undefined);
		} finally {
			clearInterval(heartbeat);
			stopTimer();
		}
	}

	private async refreshDepth(): Promise<void> {
		metrics.jobQueueDepth.reset();
		for (const row of await this.queue.depth())
			metrics.jobQueueDepth.set(
				{ type: row.type, status: row.status },
				row.count,
			);
	}
}
