import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { hashToken } from '../../src/domain/identity/token.util';
import { JobQueue } from '../../src/infrastructure/jobs/job-queue';
import type { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { createOutbox } from './outbox';
import { createPrisma, createUser, dbConfig, resetData } from './support';

const DAY = 24 * 60 * 60 * 1000;

describe('Job queue and email outbox on PostgreSQL', () => {
	let prisma: PrismaService;
	let queue: JobQueue;
	const verify = (userId: string) => ({ kind: 'VERIFY' as const, userId });

	beforeAll(() => {
		prisma = createPrisma();
		queue = new JobQueue(prisma);
	});
	beforeEach(() => resetData(prisma));
	afterAll(() => prisma.$disconnect());

	it('J1: two workers claiming at once never receive the same job', async () => {
		for (let i = 0; i < 50; i++)
			await queue.enqueue(prisma, 'email.send', verify(randomUUID()));
		const [a, b] = await Promise.all([
			queue.claim('worker-a', ['email.send'], 30, 60_000),
			queue.claim('worker-b', ['email.send'], 30, 60_000),
		]);
		const ids = [...a, ...b].map((job) => job.id);
		expect(ids).toHaveLength(50);
		expect(new Set(ids).size).toBe(50);
		expect(a.every((job) => job.attempts === 1)).toBe(true);
	});

	it('J2: an expired lease returns the job to the queue and the stale worker cannot complete it', async () => {
		await queue.enqueue(prisma, 'email.send', verify(randomUUID()));
		const [job] = await queue.claim('worker-a', ['email.send'], 1, 60_000);
		await prisma.job.update({
			where: { id: job.id },
			data: { leaseUntil: new Date(Date.now() - 1000) },
		});
		await expect(queue.reap()).resolves.toEqual({ requeued: 1, dead: 0 });
		const [again] = await queue.claim(
			'worker-b',
			['email.send'],
			1,
			60_000,
		);
		expect(again).toMatchObject({ id: job.id, attempts: 2 });
		await expect(queue.complete(job.id, 'worker-a')).resolves.toBe(false);
		await expect(queue.complete(job.id, 'worker-b')).resolves.toBe(true);
		expect(
			await prisma.job.findUniqueOrThrow({ where: { id: job.id } }),
		).toMatchObject({ status: 'SUCCEEDED', holder: null, activeKey: null });
	});

	it('J3: a job enqueued in a rolled-back transaction never exists; a duplicate does not abort the transaction', async () => {
		const userId = randomUUID();
		await expect(
			prisma.$transaction(async (tx) => {
				await queue.enqueue(tx, 'email.send', verify(userId));
				throw new Error('registration failed');
			}),
		).rejects.toThrow('registration failed');
		expect(await prisma.job.count()).toBe(0);

		await prisma.$transaction(async (tx) => {
			await expect(
				queue.enqueue(tx, 'email.send', verify(userId), {
					dedupeKey: `VERIFY:${userId}`,
				}),
			).resolves.toBe(true);
			await expect(
				queue.enqueue(tx, 'email.send', verify(userId), {
					dedupeKey: `VERIFY:${userId}`,
				}),
			).resolves.toBe(false);
			// Still usable after the conflict (ON CONFLICT DO NOTHING, no aborted transaction).
			await tx.$queryRaw`SELECT 1`;
		});
		expect(await prisma.job.count()).toBe(1);
	});

	it('J4: failed attempts back off, the last one is dead and frees the dedupe key', async () => {
		const userId = randomUUID();
		const key = { dedupeKey: `VERIFY:${userId}` };
		await queue.enqueue(prisma, 'email.send', verify(userId), key);
		const [job] = await queue.claim('w', ['email.send'], 1, 60_000);
		const later = new Date(Date.now() + 60_000);
		await queue.fail(job.id, 'w', 'EMAIL_SEND_FAILED', later);
		expect(
			await prisma.job.findUniqueOrThrow({ where: { id: job.id } }),
		).toMatchObject({ status: 'QUEUED', lastError: 'EMAIL_SEND_FAILED' });
		expect(await queue.claim('w', ['email.send'], 1, 60_000)).toEqual([]);

		await prisma.job.update({
			where: { id: job.id },
			data: { runAt: new Date() },
		});
		const [retry] = await queue.claim('w', ['email.send'], 1, 60_000);
		await queue.fail(retry.id, 'w', 'EMAIL_SEND_FAILED', null);
		expect(
			await prisma.job.findUniqueOrThrow({ where: { id: job.id } }),
		).toMatchObject({ status: 'DEAD', activeKey: null });
		await expect(
			queue.enqueue(prisma, 'email.send', verify(userId), key),
		).resolves.toBe(true);
	});

	it('J5: purge removes finished jobs past their retention and keeps the rest', async () => {
		const old = new Date(Date.now() - 10 * DAY);
		const recent = new Date(Date.now() - DAY);
		const row = (
			status: 'SUCCEEDED' | 'DEAD' | 'QUEUED',
			finishedAt: Date | null,
		) => ({
			type: 'email.send',
			payload: verify(randomUUID()),
			status,
			maxAttempts: 6,
			finishedAt,
		});
		await prisma.job.createMany({
			data: [
				row('SUCCEEDED', old),
				row('SUCCEEDED', recent),
				row('DEAD', old),
				row('DEAD', new Date(Date.now() - 40 * DAY)),
				row('QUEUED', null),
			],
		});
		await expect(queue.purge(7)).resolves.toBe(2);
		expect(
			(await prisma.job.findMany()).map((j) => j.status).sort(),
		).toEqual(['DEAD', 'QUEUED', 'SUCCEEDED']);
	});

	it('J6: an SMTP outage is retried with a fresh token; the token from the failed attempt no longer works', async () => {
		const user = await createUser(prisma, {
			verified: false,
			name: 'Retry',
		});
		const outbox = createOutbox(prisma, dbConfig());
		const warn = jest
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined);
		outbox.mail.sendVerificationEmail.mockRejectedValueOnce(
			new Error('smtp down for retry@example'),
		);
		await queue.enqueue(prisma, 'email.send', verify(user.id));

		await outbox.deliver();
		const job = await prisma.job.findFirstOrThrow();
		expect(job).toMatchObject({ status: 'QUEUED', attempts: 1 });
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(/smtp down|@/);
		warn.mockRestore();

		await prisma.job.update({
			where: { id: job.id },
			data: { runAt: new Date() },
		});
		await outbox.deliver();
		expect(outbox.mail.sendVerificationEmail).toHaveBeenCalledTimes(2);
		const [failedToken, sentToken] =
			outbox.mail.sendVerificationEmail.mock.calls.map(
				(call) => (call as [string, string, string])[1],
			);
		expect(sentToken).not.toBe(failedToken);
		const tokens = await prisma.emailVerificationToken.findMany({
			where: { userId: user.id },
		});
		const byHash = (raw: string) =>
			tokens.find((t) => t.tokenHash === hashToken(raw));
		expect(byHash(failedToken)?.usedAt).not.toBeNull();
		expect(byHash(sentToken)?.usedAt).toBeNull();
		expect(
			await prisma.job.findUniqueOrThrow({ where: { id: job.id } }),
		).toMatchObject({ status: 'SUCCEEDED', attempts: 2 });
	});

	it('J7: a dead email job records EMAIL_DELIVERY_FAILED for the account and nothing personal', async () => {
		const user = await createUser(prisma);
		const outbox = createOutbox(prisma, dbConfig());
		jest.spyOn(Logger.prototype, 'warn').mockImplementation(
			() => undefined,
		);
		outbox.mail.sendAccountExistsEmail.mockRejectedValue(new Error('down'));
		await queue.enqueue(prisma, 'email.send', {
			kind: 'ACCOUNT_EXISTS',
			userId: user.id,
		});
		await prisma.job.updateMany({ data: { maxAttempts: 1 } });
		await outbox.deliver();
		expect(await prisma.job.findFirstOrThrow()).toMatchObject({
			status: 'DEAD',
			lastError: 'EMAIL_SEND_FAILED',
		});
		const events = await prisma.securityEvent.findMany();
		expect(events.map((e) => [e.type, e.subjectUserId])).toEqual([
			['EMAIL_DELIVERY_FAILED', user.id],
		]);
		jest.restoreAllMocks();
	});
});
