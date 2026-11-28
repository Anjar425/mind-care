import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MailService } from '../infrastructure/mail/mail.service';
import { CredentialStorageService } from '../domain/credentials/credential-storage.service';
import { DAY_MS } from '../domain/credentials/credential-policy';
import type { RuntimeEnvironment } from '../infrastructure/config/environment.config';
import { JobLeaseService } from '../infrastructure/prisma/job-lease.service';
import { PostgresThrottlerStorage } from '../infrastructure/rate-limit/postgres-throttler.storage';
import { metrics } from '../infrastructure/observability/metrics';
import { SecurityEventService } from '../domain/security-events/security-event.service';
import { JobQueue } from '../infrastructure/jobs/job-queue';

// Longer than one tick needs; frees itself if the holding instance dies mid-run.
const LEASE_MS = 10 * 60 * 1000;

@Injectable()
export class CredentialMaintenanceJob {
	private readonly logger = new Logger(CredentialMaintenanceJob.name);
	constructor(
		private readonly prisma: PrismaService,
		private readonly mail: MailService,
		private readonly storage: CredentialStorageService,
		private readonly config: ConfigService<RuntimeEnvironment, true>,
		private readonly leases: JobLeaseService,
		private readonly rateLimits: PostgresThrottlerStorage,
		private readonly securityEvents: SecurityEventService,
		private readonly jobs: JobQueue,
	) {}
	@Cron('0 * * * * *', {
		name: 'credential-maintenance',
		waitForCompletion: true,
	})
	async tick() {
		try {
			// One instance at a time; the others skip this tick.
			const ran = await this.leases.run(
				'credential-maintenance',
				LEASE_MS,
				() => this.maintain(),
			);
			metrics.jobRuns.inc({
				job: 'credential-maintenance',
				result: ran ? 'ran' : 'skipped',
			});
		} catch {
			metrics.jobRuns.inc({
				job: 'credential-maintenance',
				result: 'failed',
			});
			this.logger.warn(
				'Credential maintenance incomplete; retry scheduled',
			);
		}
	}
	private async maintain() {
		await this.purge();
		await this.rateLimits.purgeExpired();
		await this.securityEvents.purgeExpired();
		await this.jobs.purge(
			this.config.get('JOB_RETENTION_DAYS', { infer: true }),
		);
		await this.reconcile();
		const hour = Number(
			new Intl.DateTimeFormat('en-GB', {
				timeZone: 'Asia/Jakarta',
				hour: '2-digit',
				hourCycle: 'h23',
			}).format(new Date()),
		);
		if (
			hour ===
			this.config.get('CREDENTIAL_REMINDER_HOUR', { infer: true })
		)
			await this.remind();
	}
	async purge(now = new Date()) {
		const rows = await this.prisma.credentialRevision.findMany({
			where: {
				status: { in: ['REJECTED', 'SUPERSEDED'] },
				purgeAfter: { lte: now },
				purgedAt: null,
			},
			take: 100,
			orderBy: { purgeAfter: 'asc' },
		});
		for (const row of rows) {
			await this.storage.remove(row.objectKey);
			await this.prisma.credentialRevision.updateMany({
				where: {
					id: row.id,
					purgedAt: null,
					status: { in: ['REJECTED', 'SUPERSEDED'] },
				},
				data: { purgedAt: now },
			});
		}
	}
	async reconcile(now = new Date()) {
		for (const key of await this.storage.orphanCandidates(
			new Date(now.getTime() - DAY_MS),
		)) {
			if (
				!(await this.prisma.credentialRevision.findUnique({
					where: { objectKey: key },
					select: { id: true },
				}))
			)
				await this.storage.remove(key);
		}
	}
	/**
	 * Queues one email job per due reminder; the worker delivers it with retries (outbox).
	 * A reminder that already has a pending job is skipped by the job dedupe key.
	 */
	async remind(now = new Date()) {
		const lead = this.config.get('CREDENTIAL_REMINDER_LEAD_DAYS', {
			infer: true,
		});
		const rows = await this.prisma.credentialReminder.findMany({
			where: {
				deliveredAt: null,
				attempts: { lt: 5 },
				revision: {
					status: 'APPROVED',
					expiresAt: {
						gt: now,
						lte: new Date(now.getTime() + lead * DAY_MS),
					},
				},
			},
			select: { id: true },
			orderBy: { id: 'asc' },
			take: 100,
		});
		for (const row of rows)
			await this.jobs.enqueue(
				this.prisma,
				'email.send',
				{ kind: 'CREDENTIAL_REMINDER', reminderId: row.id },
				{ dedupeKey: `CREDENTIAL_REMINDER:${row.id}` },
			);
	}

	/**
	 * Delivers one reminder from the email job. Re-checks eligibility at send time; a reminder
	 * that no longer applies is closed without sending. Throws on delivery failure (retried).
	 */
	async deliverReminder(reminderId: string): Promise<'sent' | 'skipped'> {
		const reminder = await this.prisma.credentialReminder.findUnique({
			where: { id: reminderId },
			include: {
				revision: { include: { expert: { include: { user: true } } } },
			},
		});
		if (!reminder || reminder.deliveredAt) return 'skipped';
		const current = reminder.revision;
		if (
			current.status !== 'APPROVED' ||
			current.expiresAt <= new Date() ||
			current.expert.user.role !== 'EXPERT' ||
			!current.expert.user.emailVerifiedAt
		) {
			await this.prisma.credentialReminder.updateMany({
				where: { id: reminder.id, deliveredAt: null },
				data: { lastFailure: 'NO_LONGER_ELIGIBLE', attempts: 5 },
			});
			return 'skipped';
		}
		await this.mail.sendCredentialExpiryReminder(
			current.expert.user.email,
			current.type,
			current.expiryDate,
		);
		await this.prisma.credentialReminder.updateMany({
			where: { id: reminder.id, deliveredAt: null },
			data: { deliveredAt: new Date(), lastFailure: null },
		});
		return 'sent';
	}
}
