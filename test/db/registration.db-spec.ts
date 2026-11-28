import { JwtService } from '@nestjs/jwt';
import { AuthSessionService } from '../../src/domain/identity/auth-session.service';
import { AuthService } from '../../src/domain/identity/auth.service';
import { UserService } from '../../src/domain/identity/user.service';
import { SecurityEventService } from '../../src/domain/security-events/security-event.service';
import type { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { UserRole } from '../../src/shared/types/role';
import { createOutbox } from './outbox';
import { createPrisma, createUser, dbConfig, resetData } from './support';

// API-001 + outbox: sign-up never answers differently for registered emails, the account and
// its email job commit together, and the worker (not the request) sends the email.
describe('Registration without account disclosure on PostgreSQL', () => {
	const config = dbConfig();
	const password = 'Passw0rd123';
	let prisma: PrismaService;
	let auth: AuthService;
	let outbox: ReturnType<typeof createOutbox>;
	const register = (email: string, role = UserRole.USER, name = 'Racer') =>
		auth.register(
			{ name, email, password, confirm_password: password },
			role,
		);

	beforeAll(() => {
		prisma = createPrisma();
		const events = new SecurityEventService(prisma, config);
		outbox = createOutbox(prisma, config);
		auth = new AuthService(
			prisma,
			new UserService(prisma),
			new AuthSessionService(prisma, new JwtService({}), config, events),
			outbox.queue,
			config,
			events,
		);
	});
	beforeEach(async () => {
		jest.clearAllMocks();
		await resetData(prisma);
	});
	afterAll(async () => {
		await prisma.$disconnect();
	});

	it('R1: concurrent sign-ups of one new email create one account and queue one verification email', async () => {
		const variants = [
			'race@example.test',
			'RACE@example.test',
			' Race@Example.test ',
			'race@EXAMPLE.test',
			'race@example.test',
		];
		const results = await Promise.allSettled(
			variants.map((e) => register(e)),
		);
		expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
		const accounts = await prisma.user.findMany({
			where: { email: 'race@example.test' },
		});
		expect(accounts).toHaveLength(1);
		// Every attempt asked for the same VERIFY email; the dedupe key keeps one pending job.
		const jobs = await prisma.job.findMany();
		expect(jobs).toHaveLength(1);
		expect(jobs[0].payload).toEqual({
			kind: 'VERIFY',
			userId: accounts[0].id,
		});
		expect(outbox.mail.sendVerificationEmail).not.toHaveBeenCalled();
		await expect(outbox.deliver()).resolves.toBe(1);
		expect(outbox.mail.sendVerificationEmail).toHaveBeenCalledTimes(1);
	});

	it('R2: a verified email resolves without a conflict, keeps the account unchanged and notifies its owner', async () => {
		const owner = await createUser(prisma, { name: 'Owner' });
		await expect(
			register(
				owner.email.toUpperCase(),
				UserRole.EXPERT,
				'Someone Else',
			),
		).resolves.toBeUndefined();
		const after = await prisma.user.findUniqueOrThrow({
			where: { id: owner.id },
		});
		expect(after).toMatchObject({
			password: owner.password,
			role: 'USER',
			name: 'Owner',
		});
		expect(await prisma.user.count()).toBe(1);
		await outbox.deliver();
		expect(outbox.mail.sendAccountExistsEmail).toHaveBeenCalledWith(
			owner.email,
			'Owner',
		);
		expect(outbox.mail.sendVerificationEmail).not.toHaveBeenCalled();
	});

	it('R3: an unverified email gets a fresh verification token, issued when the email is sent', async () => {
		const pending = await createUser(prisma, {
			name: 'Pending',
			verified: false,
		});
		await register(pending.email, UserRole.USER, 'Pending');
		// The request issued no token: the worker does, at send time.
		expect(
			await prisma.emailVerificationToken.count({
				where: { userId: pending.id },
			}),
		).toBe(0);
		await outbox.deliver();
		expect(outbox.mail.sendVerificationEmail).toHaveBeenCalledWith(
			pending.email,
			expect.stringMatching(/^[a-f0-9]{64}$/),
			'Pending',
		);
		expect(
			await prisma.emailVerificationToken.count({
				where: { userId: pending.id, usedAt: null },
			}),
		).toBe(1);
		expect(outbox.mail.sendAccountExistsEmail).not.toHaveBeenCalled();
	});
});
