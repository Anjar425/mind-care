import type { AccountEmailService } from '../../domain/identity/account-email.service';
import type { SecurityEventService } from '../../domain/security-events/security-event.service';
import type { CredentialMaintenanceJob } from '../credential-maintenance.job';
import { failureOf } from '../worker/job-handler';
import { EmailJobHandler } from './email.handler';

const USER = '00000000-0000-4000-8000-000000000001';

describe('EmailJobHandler', () => {
	const accountEmails = { send: jest.fn() };
	const reminders = { deliverReminder: jest.fn() };
	const events = { record: jest.fn().mockResolvedValue(undefined) };
	const handler = new EmailJobHandler(
		accountEmails as unknown as AccountEmailService,
		reminders as unknown as CredentialMaintenanceJob,
		events as unknown as SecurityEventService,
	);
	afterEach(() => jest.clearAllMocks());

	it('should route account emails and reminders and report skips', async () => {
		accountEmails.send.mockResolvedValue('sent');
		await expect(
			handler.run({ kind: 'RESET', userId: USER }),
		).resolves.toBe('done');
		expect(accountEmails.send).toHaveBeenCalledWith('RESET', USER);
		reminders.deliverReminder.mockResolvedValue('skipped');
		await expect(
			handler.run({ kind: 'CREDENTIAL_REMINDER', reminderId: USER }),
		).resolves.toBe('skipped');
		expect(reminders.deliverReminder).toHaveBeenCalledWith(USER);
	});

	it('should turn provider errors into a symbolic code without the original text', async () => {
		accountEmails.send.mockRejectedValue(new Error('550 a@example.test'));
		let error: unknown;
		try {
			await handler.run({ kind: 'VERIFY', userId: USER });
		} catch (caught) {
			error = caught;
		}
		expect(failureOf(error)).toEqual({
			code: 'EMAIL_SEND_FAILED',
			permanent: false,
		});
		expect(String(error)).not.toContain('@');
	});

	it('should record EMAIL_DELIVERY_FAILED with the account id only when a job dies', async () => {
		await handler.onDead({ kind: 'VERIFY', userId: USER });
		await handler.onDead({ kind: 'CREDENTIAL_REMINDER', reminderId: USER });
		expect(events.record.mock.calls).toEqual([
			['EMAIL_DELIVERY_FAILED', { subjectUserId: USER }],
			['EMAIL_DELIVERY_FAILED', {}],
		]);
	});
});
