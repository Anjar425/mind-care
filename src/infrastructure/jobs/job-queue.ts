import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '../prisma/generated/client';
import { PrismaService } from '../prisma/prisma.service';
import { metrics } from '../observability/metrics';
import {
	assertJobPayload,
	type JobPayloads,
	type JobType,
} from './job-payloads';
import { DEAD_JOB_RETENTION_DAYS, JOB_POLICIES } from './job-policies';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Anything that can run raw SQL: the Prisma client or an interactive transaction. */
export type QueueDb = Pick<
	Prisma.TransactionClient,
	'$executeRaw' | '$queryRaw'
>;

export interface EnqueueOptions {
	/**
	 * At most one QUEUED or RUNNING job per (type, dedupeKey); a duplicate enqueue is a no-op.
	 * Build it from ids only, e.g. `VERIFY:<userId>`.
	 */
	dedupeKey?: string;
	/** Earliest start; default now (database clock). */
	runAt?: Date;
}

export interface ClaimedJob {
	id: string;
	type: string;
	payload: unknown;
	/** Attempts including this one. */
	attempts: number;
	maxAttempts: number;
	runAt: Date;
}

/**
 * PostgreSQL job queue. Every state change is one statement, and nothing holds a transaction
 * open while a job runs: claims use FOR UPDATE SKIP LOCKED, a running job holds a lease that
 * its worker renews, and completion is a compare-and-swap on the holder so a worker that lost
 * its lease cannot overwrite the result of the worker that took over.
 */
@Injectable()
export class JobQueue {
	constructor(private readonly prisma: PrismaService) {}

	/**
	 * Adds a job inside the caller's transaction (pass `tx`) so state change and job commit
	 * together. Returns false when an identical job (same dedupe key) is already pending.
	 * ON CONFLICT keeps the caller's transaction usable instead of aborting it.
	 */
	async enqueue<T extends JobType>(
		db: QueueDb,
		type: T,
		payload: JobPayloads[T],
		options: EnqueueOptions = {},
	): Promise<boolean> {
		assertJobPayload(type, payload);
		const activeKey =
			options.dedupeKey === undefined
				? null
				: `${type}:${options.dedupeKey}`;
		const inserted = await db.$executeRaw`
			INSERT INTO "Job" ("id", "type", "payload", "runAt", "maxAttempts", "activeKey")
			VALUES (
				${randomUUID()}, ${type}, ${JSON.stringify(payload)}::jsonb,
				COALESCE(${options.runAt ?? null}::timestamptz, now()),
				${JOB_POLICIES[type].maxAttempts}, ${activeKey}
			)
			ON CONFLICT ("activeKey") DO NOTHING`;
		if (inserted === 1) metrics.jobsEnqueued.inc({ type });
		return inserted === 1;
	}

	/** Takes up to `limit` runnable jobs of `types` for `workerId`; never blocks on rows another worker holds. */
	async claim(
		workerId: string,
		types: readonly string[],
		limit: number,
		leaseMs: number,
	): Promise<ClaimedJob[]> {
		if (limit < 1 || !types.length) return [];
		return this.prisma.$queryRaw<ClaimedJob[]>`
			UPDATE "Job"
			SET "status" = 'RUNNING', "holder" = ${workerId},
				"leaseUntil" = now() + ${leaseMs}::integer * INTERVAL '1 millisecond',
				"attempts" = "attempts" + 1
			WHERE "id" IN (
				SELECT "id" FROM "Job"
				WHERE "status" = 'QUEUED' AND "runAt" <= now()
					AND "type" = ANY(${[...types]}::text[])
				ORDER BY "runAt"
				LIMIT ${limit}
				FOR UPDATE SKIP LOCKED
			)
			RETURNING "id", "type", "payload", "attempts", "maxAttempts", "runAt"`;
	}

	/** Extends the lease of a job this worker still holds; false once the lease was lost. */
	async heartbeat(id: string, workerId: string, leaseMs: number) {
		const updated = await this.prisma.$executeRaw`
			UPDATE "Job"
			SET "leaseUntil" = now() + ${leaseMs}::integer * INTERVAL '1 millisecond'
			WHERE "id" = ${id} AND "holder" = ${workerId} AND "status" = 'RUNNING'`;
		return updated === 1;
	}

	/** Marks a held job done; false when another worker owns it now. */
	async complete(id: string, workerId: string): Promise<boolean> {
		const updated = await this.prisma.$executeRaw`
			UPDATE "Job"
			SET "status" = 'SUCCEEDED', "finishedAt" = now(), "holder" = NULL,
				"leaseUntil" = NULL, "activeKey" = NULL, "lastError" = NULL
			WHERE "id" = ${id} AND "holder" = ${workerId} AND "status" = 'RUNNING'`;
		return updated === 1;
	}

	/**
	 * Records a failed attempt. With `retryAt` the job waits for another attempt; without it the
	 * job is DEAD (kept for inspection, its dedupe key released). `code` is symbolic only.
	 */
	async fail(
		id: string,
		workerId: string,
		code: string,
		retryAt: Date | null,
	): Promise<boolean> {
		const updated = retryAt
			? await this.prisma.$executeRaw`
				UPDATE "Job"
				SET "status" = 'QUEUED', "runAt" = ${retryAt}, "holder" = NULL,
					"leaseUntil" = NULL, "lastError" = ${code}
				WHERE "id" = ${id} AND "holder" = ${workerId} AND "status" = 'RUNNING'`
			: await this.prisma.$executeRaw`
				UPDATE "Job"
				SET "status" = 'DEAD', "finishedAt" = now(), "holder" = NULL,
					"leaseUntil" = NULL, "activeKey" = NULL, "lastError" = ${code}
				WHERE "id" = ${id} AND "holder" = ${workerId} AND "status" = 'RUNNING'`;
		return updated === 1;
	}

	/** Hands a held job back without counting the attempt (graceful shutdown). */
	async release(id: string, workerId: string): Promise<boolean> {
		const updated = await this.prisma.$executeRaw`
			UPDATE "Job"
			SET "status" = 'QUEUED', "holder" = NULL, "leaseUntil" = NULL,
				"attempts" = GREATEST("attempts" - 1, 0)
			WHERE "id" = ${id} AND "holder" = ${workerId} AND "status" = 'RUNNING'`;
		return updated === 1;
	}

	/**
	 * Returns jobs whose worker died (lease expired) to the queue, or marks them DEAD when they
	 * have no attempts left. Returns how many became dead.
	 */
	async reap(): Promise<{ requeued: number; dead: number }> {
		const rows = await this.prisma.$queryRaw<{ status: string }[]>`
			UPDATE "Job"
			SET "status" = CASE WHEN "attempts" >= "maxAttempts"
					THEN 'DEAD'::"JobStatus" ELSE 'QUEUED'::"JobStatus" END,
				"finishedAt" = CASE WHEN "attempts" >= "maxAttempts" THEN now() ELSE NULL END,
				"activeKey" = CASE WHEN "attempts" >= "maxAttempts" THEN NULL ELSE "activeKey" END,
				"holder" = NULL, "leaseUntil" = NULL, "lastError" = 'LEASE_EXPIRED'
			WHERE "status" = 'RUNNING' AND "leaseUntil" < now()
			RETURNING "status"::text AS "status"`;
		const dead = rows.filter((row) => row.status === 'DEAD').length;
		return { requeued: rows.length - dead, dead };
	}

	/** Deletes finished jobs past their retention; returns the number removed. */
	async purge(retentionDays: number, now = new Date()): Promise<number> {
		const finished = new Date(now.getTime() - retentionDays * DAY_MS);
		const dead = new Date(now.getTime() - DEAD_JOB_RETENTION_DAYS * DAY_MS);
		return this.prisma.$executeRaw`
			DELETE FROM "Job"
			WHERE ("status" IN ('SUCCEEDED', 'CANCELLED') AND "finishedAt" < ${finished})
				OR ("status" IN ('DEAD', 'FAILED') AND "finishedAt" < ${dead})`;
	}

	/** Pending and dead job counts per type, for the queue depth gauge. */
	async depth(): Promise<{ type: string; status: string; count: number }[]> {
		const rows = await this.prisma.$queryRaw<
			{ type: string; status: string; count: bigint }[]
		>`
			SELECT "type", "status"::text AS "status", count(*) AS "count"
			FROM "Job" WHERE "status" IN ('QUEUED', 'RUNNING', 'DEAD')
			GROUP BY "type", "status"`;
		return rows.map((row) => ({ ...row, count: Number(row.count) }));
	}
}
