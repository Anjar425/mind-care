import { Injectable } from '@nestjs/common';
import { AccountEmailService } from '../../domain/identity/account-email.service';
import { SecurityEventService } from '../../domain/security-events/security-event.service';
import type { EmailJobPayload } from '../../infrastructure/jobs/job-payloads';
import { CredentialMaintenanceJob } from '../credential-maintenance.job';
import {
	JobFailure,
	type JobHandler,
	type JobOutcome,
} from '../worker/job-handler';

/** `email.send`: every email of the application goes through here (outbox). */
@Injectable()
export class EmailJobHandler implements JobHandler<'email.send'> {
	constructor(
		private readonly accountEmails: AccountEmailService,
		private readonly reminders: CredentialMaintenanceJob,
		private readonly events: SecurityEventService,
	) {}

	async run(payload: EmailJobPayload): Promise<JobOutcome> {
		let result: 'sent' | 'skipped';
		try {
			result =
				payload.kind === 'CREDENTIAL_REMINDER'
					? await this.reminders.deliverReminder(payload.reminderId)
					: await this.accountEmails.send(
							payload.kind,
							payload.userId,
						);
		} catch {
			// Provider errors can echo the address; only a symbolic code leaves this handler.
			throw new JobFailure('EMAIL_SEND_FAILED');
		}
		return result === 'sent' ? 'done' : 'skipped';
	}

	async onDead(payload: EmailJobPayload): Promise<void> {
		await this.events.record(
			'EMAIL_DELIVERY_FAILED',
			payload.kind === 'CREDENTIAL_REMINDER'
				? {}
				: { subjectUserId: payload.userId },
		);
	}
}
