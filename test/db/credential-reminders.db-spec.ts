import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { CredentialMaintenanceJob } from '../../src/jobs/credential-maintenance.job';
import type { CredentialStorageService } from '../../src/domain/credentials/credential-storage.service';
import type { MailService } from '../../src/infrastructure/mail/mail.service';
import type { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { JobLeaseService } from '../../src/infrastructure/prisma/job-lease.service';
import { PostgresThrottlerStorage } from '../../src/infrastructure/rate-limit/postgres-throttler.storage';
import { SecurityEventService } from '../../src/domain/security-events/security-event.service';
import { createPrisma, createUser, dbConfig, resetData } from './support';
import { JobQueue } from '../../src/infrastructure/jobs/job-queue';
import { createOutbox } from './outbox';

const DAY = 24 * 60 * 60 * 1000;

describe('Credential expiry reminders on PostgreSQL', () => {
	let prisma: PrismaService;
	const storage = {} as CredentialStorageService;

	beforeAll(() => {
		prisma = createPrisma();
	});
	beforeEach(() => resetData(prisma));
	afterAll(() => prisma.$disconnect());

	async function approvedRevisionWithReminder() {
		const user = await createUser(prisma, {
			role: 'EXPERT',
			name: 'Siti Rahma, S.Psi.',
		});
		const expert = await prisma.expert.create({
			data: { userId: user.id },
		});
		const identity = await prisma.credentialIdentity.create({
			data: { type: 'STR', lookup: randomUUID(), expertId: expert.id },
		});
		const expiresAt = new Date(Date.now() + 10 * DAY);
		const revision = await prisma.credentialRevision.create({
			data: {
				expertId: expert.id,
				identityId: identity.id,
				type: 'STR',
				status: 'APPROVED',
				numberCipher: 'synthetic-cipher',
				holderName: user.name,
				expiresAt,
				expiryDate: expiresAt.toISOString().slice(0, 10),
				objectKey: randomUUID(),
				digest: 'synthetic-digest',
				mime: 'application/pdf',
				size: 1,
				reviewedAt: new Date(),
			},
		});
		const reminder = await prisma.credentialReminder.create({
			data: { revisionId: revision.id },
		});
		return { user, reminder };
	}

	function maintenance(send: jest.Mock) {
		return new CredentialMaintenanceJob(
			prisma,
			{ sendCredentialExpiryReminder: send } as unknown as MailService,
			storage,
			dbConfig(),
			new JobLeaseService(prisma),
			new PostgresThrottlerStorage(prisma),
			new SecurityEventService(prisma, dbConfig()),
			new JobQueue(prisma),
		);
	}
	/** The worker side: email jobs routed to this maintenance instance's reminder delivery. */
	const outboxFor = (job: CredentialMaintenanceJob) =>
		createOutbox(prisma, dbConfig(), { reminders: job });

	it('D5: concurrent ticks queue one job per reminder and concurrent workers send it exactly once', async () => {
		const { user, reminder } = await approvedRevisionWithReminder();
		const send = jest.fn().mockResolvedValue(undefined);
		const job = maintenance(send);

		await Promise.all([maintenance(send).remind(), job.remind()]);
		expect(await prisma.job.count()).toBe(1);
		expect(send).not.toHaveBeenCalled();

		const outbox = outboxFor(job);
		await Promise.all([
			outbox.worker().drainOnce(),
			outbox.worker().drainOnce(),
		]);

		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			user.email,
			'STR',
			expect.any(String),
		);
		const stored = await prisma.credentialReminder.findUniqueOrThrow({
			where: { id: reminder.id },
		});
		expect(stored.deliveredAt).not.toBeNull();
		const done = await prisma.job.findFirstOrThrow();
		expect(done).toMatchObject({ status: 'SUCCEEDED', activeKey: null });
		// A later tick does not queue a delivered reminder again.
		await job.remind();
		expect(await prisma.job.count()).toBe(1);
	});

	it('D5: an SMTP outage schedules a retry, and the reminder is sent once SMTP is back', async () => {
		const { reminder } = await approvedRevisionWithReminder();
		const send = jest.fn().mockRejectedValue(new Error('smtp down'));
		const warn = jest
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined);
		const job = maintenance(send);
		await job.remind();
		await outboxFor(job).deliver();

		const failed = await prisma.job.findFirstOrThrow();
		expect(failed).toMatchObject({
			status: 'QUEUED',
			attempts: 1,
			lastError: 'EMAIL_SEND_FAILED',
		});
		expect(failed.runAt.getTime()).toBeGreaterThan(Date.now() + 40_000);
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(/smtp down|@/);
		warn.mockRestore();
		// The pending job blocks a duplicate from the next tick.
		await job.remind();
		expect(await prisma.job.count()).toBe(1);
		expect(
			(
				await prisma.credentialReminder.findUniqueOrThrow({
					where: { id: reminder.id },
				})
			).deliveredAt,
		).toBeNull();

		send.mockResolvedValue(undefined);
		await prisma.job.updateMany({ data: { runAt: new Date() } });
		await outboxFor(job).deliver();
		expect(send).toHaveBeenCalledTimes(2);
		expect(
			(
				await prisma.credentialReminder.findUniqueOrThrow({
					where: { id: reminder.id },
				})
			).deliveredAt,
		).not.toBeNull();
	});
});
