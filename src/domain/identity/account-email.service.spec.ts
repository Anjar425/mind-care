import type { MailService } from '../../infrastructure/mail/mail.service';
import type { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { createPrismaMock } from '../../../test/auth-mocks';
import { runtimeConfigMock } from '../../../test/runtime-config.mock';
import { AccountEmailService } from './account-email.service';
import { hashToken } from './token.util';

const USER = '00000000-0000-4000-8000-000000000001';

describe('AccountEmailService', () => {
	let prisma: ReturnType<typeof createPrismaMock>;
	let mail: {
		sendVerificationEmail: jest.Mock;
		sendPasswordResetEmail: jest.Mock;
		sendAccountExistsEmail: jest.Mock;
	};
	let service: AccountEmailService;
	const user = (verified: boolean) => ({
		id: USER,
		name: 'Example',
		email: ' User@Example.com ',
		emailVerifiedAt: verified ? new Date() : null,
	});

	beforeEach(() => {
		prisma = createPrismaMock();
		mail = {
			sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
			sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
			sendAccountExistsEmail: jest.fn().mockResolvedValue(undefined),
		};
		service = new AccountEmailService(
			prisma as unknown as PrismaService,
			mail as unknown as MailService,
			runtimeConfigMock as never,
		);
	});

	it('should issue a verification token at send time and email the current address', async () => {
		prisma.user.findUnique.mockResolvedValue(user(false));
		await expect(service.send('VERIFY', USER)).resolves.toBe('sent');
		const [to, token, name] = mail.sendVerificationEmail.mock.calls[0] as [
			string,
			string,
			string,
		];
		expect([to, name]).toEqual(['user@example.com', 'Example']);
		expect(prisma.emailVerificationToken.updateMany).toHaveBeenCalledWith({
			where: { userId: USER, usedAt: null },
			data: { usedAt: expect.any(Date) as unknown },
		});
		expect(prisma.emailVerificationToken.create).toHaveBeenCalledWith({
			data: {
				userId: USER,
				tokenHash: hashToken(token),
				expiresAt: expect.any(Date) as unknown,
			},
		});
	});

	it('should issue a reset token at send time', async () => {
		prisma.user.findUnique.mockResolvedValue(user(true));
		await expect(service.send('RESET', USER)).resolves.toBe('sent');
		const token = (
			mail.sendPasswordResetEmail.mock.calls[0] as string[]
		)[1];
		expect(prisma.passwordResetToken.create).toHaveBeenCalledWith({
			data: {
				userId: USER,
				tokenHash: hashToken(token),
				expiresAt: expect.any(Date) as unknown,
			},
		});
	});

	it('should send the account notice without any token', async () => {
		prisma.user.findUnique.mockResolvedValue(user(true));
		await expect(service.send('ACCOUNT_EXISTS', USER)).resolves.toBe(
			'sent',
		);
		expect(mail.sendAccountExistsEmail).toHaveBeenCalledWith(
			'user@example.com',
			'Example',
		);
		expect(prisma.$transaction).not.toHaveBeenCalled();
	});

	it.each([
		['a deleted account', null, 'VERIFY'],
		['an already verified account', user(true), 'VERIFY'],
		['a deleted account', null, 'RESET'],
	] as const)('should skip %s (%s)', async (_label, row, kind) => {
		prisma.user.findUnique.mockResolvedValue(row);
		await expect(service.send(kind, USER)).resolves.toBe('skipped');
		expect(mail.sendVerificationEmail).not.toHaveBeenCalled();
		expect(mail.sendPasswordResetEmail).not.toHaveBeenCalled();
	});

	it('should propagate delivery failures so the job is retried', async () => {
		prisma.user.findUnique.mockResolvedValue(user(false));
		mail.sendVerificationEmail.mockRejectedValue(new Error('smtp'));
		await expect(service.send('VERIFY', USER)).rejects.toThrow('smtp');
	});
});
