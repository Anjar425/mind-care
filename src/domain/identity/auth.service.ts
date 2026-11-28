import {
	BadRequestException,
	ForbiddenException,
	Injectable,
	Logger,
	UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { ConfigService } from '@nestjs/config';
import type { RuntimeEnvironment } from '../../infrastructure/config/environment.config';
import { PrismaService } from '@/infrastructure/prisma/prisma.service';
import { UserService } from '@/domain/identity/user.service';
import { JobQueue, type QueueDb } from '../../infrastructure/jobs/job-queue';
import type { AccountEmailKind } from '../../infrastructure/jobs/job-payloads';
import { UserRole } from '@/shared/types/role';
import {
	assertOpaqueToken,
	assertPassword,
	normalizeEmail,
} from '@/domain/identity/account-validation.util';
import { hashToken } from '@/domain/identity/token.util';
import { AuthSessionService } from './auth-session.service';
import { requiresVerifiedEmail } from './email-verification.policy';
import { withTransaction } from '../../infrastructure/prisma/transaction';
import type {
	AccessPrincipal,
	LoginInput,
	RefreshPrincipal,
	RegisterInput,
} from './identity.types';
import { IDENTITY_TX } from './identity-persistence';
import { SecurityEventService } from '../security-events/security-event.service';

@Injectable()
export class AuthService {
	private readonly logger = new Logger(AuthService.name);

	constructor(
		private readonly prismaService: PrismaService,
		private readonly userService: UserService,
		private readonly sessions: AuthSessionService,
		private readonly jobs: JobQueue,
		private readonly config: ConfigService<RuntimeEnvironment, true>,
		private readonly events: SecurityEventService,
	) {}

	/**
	 * Same response whether or not the email is registered (API-001), so sign-up cannot be used to
	 * find accounts. Only the queued email differs: a new or still unverified account gets a
	 * verification link, a verified one a notice pointing to sign-in and password recovery. The
	 * account and its email job commit together; the worker sends it (no SMTP in the request).
	 */
	async register(dto: RegisterInput, role: UserRole): Promise<void> {
		if (role !== UserRole.USER && role !== UserRole.EXPERT) {
			throw new BadRequestException('Unsupported registration type');
		}
		const prepared = await this.userService.prepareRegistration({
			name: dto.name,
			email: normalizeEmail(dto.email),
			password: dto.password,
			role,
		});
		await withTransaction(
			this.prismaService,
			async (tx) => {
				const { created, account } = await this.userService.register(
					tx,
					prepared,
				);
				const kind =
					created || !account.emailVerifiedAt
						? 'VERIFY'
						: 'ACCOUNT_EXISTS';
				await this.enqueueEmail(tx, kind, account.id);
			},
			IDENTITY_TX,
		);
	}

	/** One pending email per kind and account; repeated requests coalesce while it waits. */
	private enqueueEmail(
		db: QueueDb,
		kind: AccountEmailKind,
		userId: string,
	): Promise<boolean> {
		return this.jobs.enqueue(
			db,
			'email.send',
			{ kind, userId },
			{ dedupeKey: `${kind}:${userId}` },
		);
	}

	async login(dto: LoginInput, role: UserRole) {
		if (
			typeof dto.password !== 'string' ||
			Buffer.byteLength(dto.password, 'utf8') > 72
		) {
			throw new BadRequestException(
				'password must not exceed 72 UTF-8 bytes',
			);
		}
		const user = await this.userService.findForAuthentication(
			normalizeEmail(dto.email),
		);
		if (
			!user ||
			user.role !== (role as string) ||
			!(await bcrypt.compare(dto.password, user.password))
		) {
			// The subject is known only when the email belongs to an account.
			await this.events.record('LOGIN_FAILED', {
				subjectUserId: user?.id,
			});
			throw new UnauthorizedException('Invalid credentials');
		}
		// Self-registered accounts must prove the email first; administrators are provisioned by
		// operators. Checked only after the password matched, so it reveals nothing about which
		// emails are registered.
		if (requiresVerifiedEmail(user.role) && !user.emailVerifiedAt) {
			await this.events.record('LOGIN_FAILED', {
				subjectUserId: user.id,
			});
			throw new ForbiddenException({
				message: 'Verify your email before signing in',
				error: 'Forbidden',
				code: 'EMAIL_NOT_VERIFIED',
			});
		}
		const tokens = await this.sessions.create(user.id, user.password, role);
		await this.events.record('LOGIN_SUCCEEDED', {
			actorUserId: user.id,
			subjectUserId: user.id,
		});
		return tokens;
	}

	refresh(principal: RefreshPrincipal) {
		return this.sessions.rotate(principal);
	}

	async logout(principal: AccessPrincipal) {
		await this.sessions.revoke(principal.sub, principal.sid);
		await this.events.record('SESSION_REVOKED', {
			actorUserId: principal.sub,
			subjectUserId: principal.sub,
		});
		return { message: 'Logged out successfully' };
	}

	/**
	 * Queues a new verification link for an unverified account. Unknown and already verified
	 * addresses do nothing; every path is one lookup plus at most one insert, and the response
	 * never waits for SMTP, so its timing does not reveal the account state.
	 */
	async sendVerificationEmail(email: string): Promise<void> {
		try {
			const user = await this.userService.findForAuthentication(
				normalizeEmail(email),
			);
			if (!user || user.emailVerifiedAt) return;
			await this.enqueueEmail(this.prismaService, 'VERIFY', user.id);
		} catch {
			// Never log email, token, provider errors or request contents.
			this.logger.error('Verification request could not be completed');
		}
	}

	async verifyAccount(token: string): Promise<void> {
		assertOpaqueToken(token);
		let verifiedUserId: string | undefined;
		await withTransaction(
			this.prismaService,
			async (tx) => {
				const verification = await tx.emailVerificationToken.findFirst({
					where: {
						tokenHash: hashToken(token),
						usedAt: null,
						expiresAt: { gt: new Date() },
					},
				});
				if (!verification)
					throw new BadRequestException(
						'Invalid or expired verification token',
					);
				const now = new Date();
				const consumed = await tx.emailVerificationToken.updateMany({
					where: {
						id: verification.id,
						usedAt: null,
						expiresAt: { gt: now },
					},
					data: { usedAt: now },
				});
				if (consumed.count !== 1)
					throw new BadRequestException(
						'Invalid or expired verification token',
					);
				await tx.user.update({
					where: { id: verification.userId },
					data: { emailVerifiedAt: now },
					select: { id: true },
				});
				verifiedUserId = verification.userId;
			},
			IDENTITY_TX,
		);
		await this.events.record('EMAIL_VERIFIED', {
			actorUserId: verifiedUserId,
			subjectUserId: verifiedUserId,
		});
	}

	/** Queues a reset link for an existing account; the token is issued when the email is sent. */
	async forgotPassword(email: string): Promise<void> {
		try {
			const user = await this.userService.findForAuthentication(
				normalizeEmail(email),
			);
			if (!user) return;
			await this.enqueueEmail(this.prismaService, 'RESET', user.id);
			await this.events.record('PASSWORD_RESET_REQUESTED', {
				subjectUserId: user.id,
			});
		} catch {
			this.logger.error(
				'Password recovery request could not be completed',
			);
		}
	}

	async resetPassword(token: string, newPassword: string) {
		assertPassword(newPassword);
		assertOpaqueToken(token);
		const reset = await this.prismaService.passwordResetToken.findFirst({
			where: {
				tokenHash: hashToken(token),
				usedAt: null,
				expiresAt: { gt: new Date() },
			},
		});
		if (!reset)
			throw new BadRequestException('Invalid or expired reset token');
		const password = await bcrypt.hash(newPassword, 10);
		await withTransaction(
			this.prismaService,
			async (tx) => {
				const now = new Date();
				const consumed = await tx.passwordResetToken.updateMany({
					where: {
						id: reset.id,
						usedAt: null,
						expiresAt: { gt: now },
					},
					data: { usedAt: now },
				});
				if (consumed.count !== 1)
					throw new BadRequestException(
						'Invalid or expired reset token',
					);
				await tx.user.update({
					where: { id: reset.userId },
					data: { password },
					select: { id: true },
				});
				// The reset link proved control of the mailbox, which is what verification proves.
				await tx.user.updateMany({
					where: { id: reset.userId, emailVerifiedAt: null },
					data: { emailVerifiedAt: now },
				});
				await tx.refreshToken.deleteMany({
					where: { userId: reset.userId },
				});
				await tx.passwordResetToken.updateMany({
					where: { userId: reset.userId, usedAt: null },
					data: { usedAt: now },
				});
			},
			IDENTITY_TX,
		);
		await this.events.record('PASSWORD_RESET_COMPLETED', {
			subjectUserId: reset.userId,
		});
		await this.events.record('SESSIONS_REVOKED_ALL', {
			subjectUserId: reset.userId,
		});
		return { message: 'Password reset successfully' };
	}
}
