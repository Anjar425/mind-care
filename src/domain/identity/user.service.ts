import {
	ConflictException,
	BadRequestException,
	Injectable,
	NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '@/infrastructure/prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import type { Prisma } from '../../infrastructure/prisma/generated/client';
import type {
	CreateUserInput,
	PreparedRegistration,
	RegistrationOutcome,
	UpdateUserInput,
} from './identity.types';
import {
	assertPassword,
	normalizeEmail,
} from '@/domain/identity/account-validation.util';

const REGISTRATION_SELECT = {
	id: true,
	name: true,
	email: true,
	emailVerifiedAt: true,
} as const;

@Injectable()
export class UserService {
	constructor(private readonly prismaService: PrismaService) {}

	/**
	 * Validates and hashes sign-up input before any transaction starts, so the slow bcrypt step
	 * never holds a database transaction open. Runs for new and existing emails alike, which
	 * keeps both registration paths the same length (API-001).
	 */
	async prepareRegistration(
		input: CreateUserInput,
	): Promise<PreparedRegistration> {
		assertPassword(input.password);
		return {
			email: normalizeEmail(input.email),
			name: input.name,
			role: input.role,
			passwordHash: await bcrypt.hash(input.password, 10),
		};
	}

	/**
	 * Inserts the account or finds the existing one, inside the caller's transaction, so the
	 * follow-up email job commits with it. A duplicate never raises (skipDuplicates is ON
	 * CONFLICT DO NOTHING), so the transaction stays usable; a concurrent sign-up that wins
	 * surfaces as a serialization failure that the identity transaction policy retries.
	 */
	async register(
		tx: Prisma.TransactionClient,
		prepared: PreparedRegistration,
	): Promise<RegistrationOutcome> {
		const existing = await this.findExisting(prepared.email, tx);
		if (existing) return { created: false, account: existing };
		const inserted = await tx.user.createMany({
			data: [
				{
					email: prepared.email,
					name: prepared.name,
					password: prepared.passwordHash,
					role: prepared.role,
					createdAt: new Date(),
				},
			],
			skipDuplicates: true,
		});
		const account = await this.findExisting(prepared.email, tx);
		if (!account)
			throw new ConflictException('Account identity already exists');
		return { created: inserted.count === 1, account };
	}

	async findForAuthentication(email: string) {
		const canonical = normalizeEmail(email);
		if (!canonical) return null;
		// Include legacy surrounding whitespace, then compare exact canonical identities.
		const candidates = await this.prismaService.user.findMany({
			where: { email: { contains: canonical, mode: 'insensitive' } },
		});
		const matches = candidates.filter(
			(user) => normalizeEmail(user.email) === canonical,
		);
		return matches.length === 1 ? matches[0] : null;
	}

	async findAll() {
		const users = await this.prismaService.user.findMany({
			select: {
				id: true,
				name: true,
				email: true,
				role: true,
				createdAt: true,
			},
		});

		return users;
	}

	async findOneById(id: string) {
		const user = await this.prismaService.user.findUnique({
			where: { id: id },
			select: {
				id: true,
				name: true,
				email: true,
				role: true,
				createdAt: true,
			},
		});

		if (!user) {
			throw new NotFoundException('User not found');
		}

		return user;
	}

	async findOneByEmail(email: string) {
		const user = await this.findForAuthentication(email);

		if (!user) {
			throw new NotFoundException('User not found');
		}

		return {
			id: user.id,
			name: user.name,
			email: user.email,
			role: user.role,
			createdAt: user.createdAt,
		};
	}

	async update(id: string, updateUserDto: UpdateUserInput) {
		const user = await this.prismaService.user.findUnique({
			where: { id: id },
		});

		if (!user) {
			throw new NotFoundException('User not found');
		}

		const data: UpdateUserInput = { ...updateUserDto };
		if (data.email !== undefined) {
			if (typeof data.email !== 'string')
				throw new BadRequestException('email must be a string');
			data.email = normalizeEmail(data.email);
			await this.assertEmailAvailable(data.email, id);
		}

		try {
			return await this.prismaService.user.update({
				where: { id: id },
				data: data,
				select: {
					id: true,
					name: true,
					email: true,
					role: true,
					createdAt: true,
				},
			});
		} catch (error: unknown) {
			this.rethrowWriteError(error);
		}
	}

	/** First account whose canonical email matches, including legacy case/whitespace variants. */
	private async findExisting(
		email: string,
		db: Prisma.TransactionClient | PrismaService = this.prismaService,
	) {
		const candidates = await db.user.findMany({
			where: { email: { contains: email, mode: 'insensitive' } },
			select: REGISTRATION_SELECT,
		});
		return (
			candidates.find((user) => normalizeEmail(user.email) === email) ??
			null
		);
	}

	private async assertEmailAvailable(
		email: string,
		exceptId?: string,
	): Promise<void> {
		const candidates = await this.prismaService.user.findMany({
			where: { email: { contains: email, mode: 'insensitive' } },
			select: { id: true, email: true },
		});
		if (
			candidates.some(
				(user) =>
					user.id !== exceptId &&
					normalizeEmail(user.email) === email,
			)
		) {
			throw new ConflictException('Account identity already exists');
		}
	}

	private rethrowWriteError(error: unknown): never {
		if (
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			error.code === 'P2002'
		) {
			throw new ConflictException('Account identity already exists');
		}
		throw error;
	}

	async remove(id: string) {
		const user = await this.prismaService.user.findUnique({
			where: { id: id },
		});

		if (!user) {
			throw new NotFoundException('User not found');
		}

		await this.prismaService.user.delete({
			where: { id: id },
		});

		return;
	}
}
