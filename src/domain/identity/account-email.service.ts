import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RuntimeEnvironment } from '../../infrastructure/config/environment.config';
import type { AccountEmailKind } from '../../infrastructure/jobs/job-payloads';
import { MailService } from '../../infrastructure/mail/mail.service';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { withTransaction } from '../../infrastructure/prisma/transaction';
import { normalizeEmail } from './account-validation.util';
import { IDENTITY_TX } from './identity-persistence';
import { generateToken, hashToken } from './token.util';

export type AccountEmailResult = 'sent' | 'skipped';

/**
 * Sends account emails from the job worker, never from a request. Everything personal is
 * read at send time: the current address and name, and a link token issued only now. A
 * retry therefore sends a fresh token, which invalidates the one from the failed attempt,
 * and a token's lifetime starts when it is actually sent.
 */
@Injectable()
export class AccountEmailService {
	constructor(
		private readonly prisma: PrismaService,
		private readonly mail: MailService,
		private readonly config: ConfigService<RuntimeEnvironment, true>,
	) {}

	/** Sends `kind` to the account `userId`; 'skipped' when it no longer applies. Throws on delivery failure. */
	async send(
		kind: AccountEmailKind,
		userId: string,
	): Promise<AccountEmailResult> {
		const user = await this.prisma.user.findUnique({
			where: { id: userId },
			select: {
				id: true,
				name: true,
				email: true,
				emailVerifiedAt: true,
			},
		});
		if (!user) return 'skipped';
		const email = normalizeEmail(user.email);
		switch (kind) {
			case 'VERIFY': {
				if (user.emailVerifiedAt) return 'skipped';
				const token = await this.issueVerificationToken(user.id);
				await this.mail.sendVerificationEmail(email, token, user.name);
				return 'sent';
			}
			case 'RESET': {
				const token = await this.issueResetToken(user.id);
				await this.mail.sendPasswordResetEmail(email, token, user.name);
				return 'sent';
			}
			case 'ACCOUNT_EXISTS':
				await this.mail.sendAccountExistsEmail(email, user.name);
				return 'sent';
		}
	}

	private async issueVerificationToken(userId: string): Promise<string> {
		const token = generateToken();
		const expiresAt = this.expiry('VERIFICATION_TOKEN_EXPIRY_MINUTES');
		await withTransaction(
			this.prisma,
			async (tx) => {
				await tx.emailVerificationToken.updateMany({
					where: { userId, usedAt: null },
					data: { usedAt: new Date() },
				});
				await tx.emailVerificationToken.create({
					data: { userId, tokenHash: hashToken(token), expiresAt },
				});
			},
			IDENTITY_TX,
		);
		return token;
	}

	private async issueResetToken(userId: string): Promise<string> {
		const token = generateToken();
		const expiresAt = this.expiry('RESET_TOKEN_EXPIRY_MINUTES');
		await withTransaction(
			this.prisma,
			async (tx) => {
				await tx.passwordResetToken.updateMany({
					where: { userId, usedAt: null },
					data: { usedAt: new Date() },
				});
				await tx.passwordResetToken.create({
					data: { userId, tokenHash: hashToken(token), expiresAt },
				});
			},
			IDENTITY_TX,
		);
		return token;
	}

	private expiry(
		key: 'VERIFICATION_TOKEN_EXPIRY_MINUTES' | 'RESET_TOKEN_EXPIRY_MINUTES',
	): Date {
		// Same rule as before the outbox: 15 minutes when unset, refuse anything not a positive integer.
		const configured = this.config.get(key, { infer: true });
		const minutes = configured ? Number(configured) : 15;
		const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
		if (
			!Number.isInteger(minutes) ||
			minutes <= 0 ||
			!Number.isFinite(expiresAt.getTime())
		)
			throw new Error('Token lifetime configuration is invalid');
		return expiresAt;
	}
}
