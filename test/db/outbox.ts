import type { ConfigService } from '@nestjs/config';
import { AccountEmailService } from '../../src/domain/identity/account-email.service';
import { SecurityEventService } from '../../src/domain/security-events/security-event.service';
import type { RuntimeEnvironment } from '../../src/infrastructure/config/environment.config';
import { JobQueue } from '../../src/infrastructure/jobs/job-queue';
import type { MailService } from '../../src/infrastructure/mail/mail.service';
import type { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import type { CredentialMaintenanceJob } from '../../src/jobs/credential-maintenance.job';
import { EmailJobHandler } from '../../src/jobs/handlers/email.handler';
import { JobWorker } from '../../src/jobs/worker/job-worker';

type Config = ConfigService<RuntimeEnvironment, true>;

/** Mocked SMTP transport methods, as MailService exposes them. */
export function mailMock() {
	return {
		sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
		sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
		sendAccountExistsEmail: jest.fn().mockResolvedValue(undefined),
		sendCredentialExpiryReminder: jest.fn().mockResolvedValue(undefined),
	};
}

/**
 * The real outbox on PostgreSQL (JobQueue + JobWorker + EmailJobHandler) with a mocked SMTP
 * transport. `deliver()` runs worker polls until nothing runnable is left, so a test can
 * assert what the worker sent.
 */
export function createOutbox(
	prisma: PrismaService,
	config: Config,
	options: {
		mail?: ReturnType<typeof mailMock>;
		reminders?: CredentialMaintenanceJob;
	} = {},
) {
	const mail = options.mail ?? mailMock();
	const queue = new JobQueue(prisma);
	const accountEmails = new AccountEmailService(
		prisma,
		mail as unknown as MailService,
		config,
	);
	const handler = new EmailJobHandler(
		accountEmails,
		options.reminders ??
			({
				deliverReminder: () =>
					Promise.reject(new Error('no reminders here')),
			} as unknown as CredentialMaintenanceJob),
		new SecurityEventService(prisma, config),
	);
	const worker = () =>
		new JobWorker(queue, { 'email.send': handler }, config);
	return {
		mail,
		queue,
		worker,
		/** Polls one worker until no runnable job is left; returns how many ran. */
		async deliver(): Promise<number> {
			const w = worker();
			let total = 0;
			for (;;) {
				const ran = await w.drainOnce();
				if (!ran) return total;
				total += ran;
			}
		},
	};
}
