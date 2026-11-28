import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { CredentialsModule } from '../domain/credentials/credentials.module';
import { IdentityModule } from '../domain/identity/identity.module';
import { SecurityEventsModule } from '../domain/security-events/security-events.module';
import { JobQueueModule } from '../infrastructure/jobs/job-queue.module';
import { MailModule } from '../infrastructure/mail/mail.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { JobLeaseService } from '../infrastructure/prisma/job-lease.service';
import { RateLimitStoreModule } from '../infrastructure/rate-limit/rate-limit-store.module';
import { CredentialMaintenanceJob } from './credential-maintenance.job';
import { EmailJobHandler } from './handlers/email.handler';
import { JOB_HANDLERS, type JobHandlers } from './worker/job-handler';
import { JobWorker } from './worker/job-worker';

/**
 * Background work: the scheduler (cron) and the job worker. Imported only by roles that run
 * jobs (APP_ROLE all or worker), and the only place that registers the scheduler. Background
 * work never lives in api/ or domain/.
 */
@Module({
	imports: [
		ScheduleModule.forRoot(),
		PrismaModule,
		MailModule,
		CredentialsModule,
		IdentityModule,
		JobQueueModule,
		RateLimitStoreModule,
		SecurityEventsModule,
	],
	providers: [
		JobLeaseService,
		CredentialMaintenanceJob,
		EmailJobHandler,
		{
			provide: JOB_HANDLERS,
			inject: [EmailJobHandler],
			useFactory: (email: EmailJobHandler): JobHandlers => ({
				'email.send': email,
			}),
		},
		JobWorker,
	],
	exports: [JobWorker],
})
export class JobsModule {}
