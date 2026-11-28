import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CredentialMaintenanceJob } from './credential-maintenance.job';
import { CredentialStorageService } from '../domain/credentials/credential-storage.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MailService } from '../infrastructure/mail/mail.service';
import { JobQueue } from '../infrastructure/jobs/job-queue';
import { JobLeaseService } from '../infrastructure/prisma/job-lease.service';
import { PostgresThrottlerStorage } from '../infrastructure/rate-limit/postgres-throttler.storage';
import { SecurityEventService } from '../domain/security-events/security-event.service';
import { createCredentialMocks } from '../../test/credential-mocks';
import { runtimeConfigProvider } from '../../test/runtime-config.mock';

describe('CredentialMaintenanceJob', () => {
	let module: TestingModule;
	let service: CredentialMaintenanceJob;
	let mocks: ReturnType<typeof createCredentialMocks>;
	const mail = { sendCredentialExpiryReminder: jest.fn() };
	const jobs = {
		enqueue: jest.fn().mockResolvedValue(true),
		purge: jest.fn().mockResolvedValue(0),
	};
	// Runs the work as if this instance always obtained the lease.
	const lease = {
		run: jest.fn(
			async (_name: string, _ms: number, work: () => Promise<void>) => {
				await work();
				return true;
			},
		),
	};
	beforeEach(async () => {
		mocks = createCredentialMocks();
		jest.spyOn(Logger.prototype, 'warn').mockImplementation(
			() => undefined,
		);
		mail.sendCredentialExpiryReminder.mockResolvedValue(undefined);
		module = await Test.createTestingModule({
			providers: [
				CredentialMaintenanceJob,
				runtimeConfigProvider,
				{ provide: PrismaService, useValue: mocks.prisma },
				{ provide: CredentialStorageService, useValue: mocks.storage },
				{ provide: MailService, useValue: mail },
				{ provide: JobLeaseService, useValue: lease },
				{ provide: JobQueue, useValue: jobs },
				{
					provide: SecurityEventService,
					useValue: { purgeExpired: jest.fn().mockResolvedValue(0) },
				},
				{
					provide: PostgresThrottlerStorage,
					useValue: { purgeExpired: jest.fn().mockResolvedValue(0) },
				},
			],
		}).compile();
		service = module.get(CredentialMaintenanceJob);
	});
	afterEach(async () => {
		await module.close();
		jest.restoreAllMocks();
		jest.clearAllMocks();
	});
	it('should be defined', () => expect(service).toBeDefined());
	it('should purge only due rejected/replaced bytes and mark idempotent completion', async () => {
		await service.purge();
		expect(mocks.prisma.credentialRevision.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					status: { in: ['REJECTED', 'SUPERSEDED'] },
					purgedAt: null,
				}) as unknown,
			}) as unknown,
		);
		expect(mocks.storage.remove).toHaveBeenCalledWith(mocks.row.objectKey);
		expect(mocks.prisma.credentialRevision.updateMany).toHaveBeenCalled();
	});
	it('should retain the purge marker when storage deletion fails', async () => {
		mocks.storage.remove.mockRejectedValue(new Error('PRIVATE_IO'));
		await expect(service.purge()).rejects.toThrow();
		expect(
			mocks.prisma.credentialRevision.updateMany,
		).not.toHaveBeenCalled();
	});
	it('should preserve expired approvals because expiry alone is not a retention trigger', async () => {
		mocks.prisma.credentialRevision.findMany.mockResolvedValue([]);
		await service.purge();
		expect(mocks.storage.remove).not.toHaveBeenCalled();
		expect(
			(
				mocks.prisma.credentialRevision.findMany.mock
					.calls as unknown as { where: unknown }[][]
			)[0][0].where,
		).not.toHaveProperty('expiresAt');
	});
	it('should reconcile only old generated objects with no database reference', async () => {
		mocks.storage.orphanCandidates.mockResolvedValue(['generated.bin']);
		mocks.prisma.credentialRevision.findUnique.mockResolvedValue(null);
		await service.reconcile();
		expect(mocks.storage.remove).toHaveBeenCalledWith('generated.bin');
	});
	it('should stop orphan deletion when database reference lookup fails', async () => {
		mocks.storage.orphanCandidates.mockResolvedValue(['generated.bin']);
		mocks.prisma.credentialRevision.findUnique.mockRejectedValue(
			new Error('DB'),
		);
		await expect(service.reconcile()).rejects.toThrow();
		expect(mocks.storage.remove).not.toHaveBeenCalled();
	});
	const due = () => ({
		id: 'reminder',
		revisionId: mocks.row.id,
		revision: mocks.row,
		deliveredAt: null as Date | null,
	});
	const REMINDER_ID = '11111111-1111-4111-8111-111111111111';
	it('should queue one email job per due reminder instead of sending in the tick', async () => {
		mocks.prisma.credentialReminder.findMany.mockResolvedValue([
			{ id: REMINDER_ID },
		]);
		await service.remind();
		expect(jobs.enqueue).toHaveBeenCalledWith(
			mocks.prisma,
			'email.send',
			{ kind: 'CREDENTIAL_REMINDER', reminderId: REMINDER_ID },
			{ dedupeKey: `CREDENTIAL_REMINDER:${REMINDER_ID}` },
		);
		expect(mail.sendCredentialExpiryReminder).not.toHaveBeenCalled();
	});
	it('should send a durable owner-only reminder for a current approval', async () => {
		mocks.row.status = 'APPROVED';
		mocks.prisma.credentialReminder.findUnique.mockResolvedValue(due());
		await expect(service.deliverReminder(REMINDER_ID)).resolves.toBe(
			'sent',
		);
		expect(mail.sendCredentialExpiryReminder).toHaveBeenCalledWith(
			'synthetic@example.test',
			'STR',
			'2090-01-01',
		);
		expect(
			mocks.prisma.credentialReminder.updateMany,
		).toHaveBeenLastCalledWith({
			where: { id: 'reminder', deliveredAt: null },
			data: {
				deliveredAt: expect.any(Date) as unknown,
				lastFailure: null,
			},
		});
	});
	it('should skip reminders that are gone or already delivered', async () => {
		await expect(service.deliverReminder(REMINDER_ID)).resolves.toBe(
			'skipped',
		);
		mocks.prisma.credentialReminder.findUnique.mockResolvedValue({
			...due(),
			deliveredAt: new Date(),
		});
		await expect(service.deliverReminder(REMINDER_ID)).resolves.toBe(
			'skipped',
		);
		expect(mail.sendCredentialExpiryReminder).not.toHaveBeenCalled();
	});
	it('should close obsolete reminders without sending when the revision is no longer approved', async () => {
		mocks.row.status = 'SUPERSEDED';
		mocks.prisma.credentialReminder.findUnique.mockResolvedValue(due());
		await expect(service.deliverReminder(REMINDER_ID)).resolves.toBe(
			'skipped',
		);
		expect(mail.sendCredentialExpiryReminder).not.toHaveBeenCalled();
		expect(
			mocks.prisma.credentialReminder.updateMany,
		).toHaveBeenLastCalledWith({
			where: { id: 'reminder', deliveredAt: null },
			data: { lastFailure: 'NO_LONGER_ELIGIBLE', attempts: 5 },
		});
	});
	it('should leave a failed delivery undelivered so the email job retries it', async () => {
		mocks.row.status = 'APPROVED';
		mocks.prisma.credentialReminder.findUnique.mockResolvedValue(due());
		mail.sendCredentialExpiryReminder.mockRejectedValue(
			new Error('PRIVATE_PROVIDER'),
		);
		await expect(service.deliverReminder(REMINDER_ID)).rejects.toThrow();
		expect(
			mocks.prisma.credentialReminder.updateMany,
		).not.toHaveBeenCalled();
	});
	it('should purge finished jobs during maintenance with the configured retention', async () => {
		await service.tick();
		expect(jobs.purge).toHaveBeenCalledWith(7);
	});
	it('should recover the scheduler after an isolated maintenance failure', async () => {
		mocks.prisma.credentialRevision.findMany.mockRejectedValueOnce(
			new Error('DB'),
		);
		await service.tick();
		await service.tick();
		expect(mocks.prisma.credentialRevision.findMany).toHaveBeenCalledTimes(
			2,
		);
	});
	it('should skip the whole tick when another instance holds the lease', async () => {
		lease.run.mockResolvedValueOnce(false);
		await service.tick();
		expect(lease.run).toHaveBeenCalledWith(
			'credential-maintenance',
			expect.any(Number),
			expect.any(Function),
		);
		expect(mocks.prisma.credentialRevision.findMany).not.toHaveBeenCalled();
	});
});
