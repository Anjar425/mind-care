import { runtimeConfigProvider } from './runtime-config.mock';
import {
	Controller,
	Get,
	INestApplication,
	Logger,
	Req,
	UseGuards,
	ValidationPipe,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import type { Server } from 'node:http';
import { AuthController } from '@/api/public/auth/auth.controller';
import { AuthService } from '@/domain/identity/auth.service';
import { AuthSessionService } from '@/domain/identity/auth-session.service';
import { ErrorPolicy } from '@/api/common/errors/error-policy.decorator';
import { GlobalExceptionFilter } from '@/api/common/errors/global-exception.filter';
import { configureRouting } from '@/api/app.setup';
import { JwtStrategy } from '@/api/common/auth/jwt.strategy';
import { RefreshStrategy } from '@/api/common/auth/refresh.strategy';
import { JwtAuthGuard } from '@/api/common/auth/jwt-auth.guard';
import { RefreshAuthGuard } from '@/api/common/auth/refresh-auth.guard';
import type {
	AccessPrincipal,
	SessionTokens,
} from '@/domain/identity/identity.types';
import { UserService } from '@/domain/identity/user.service';
import { PrismaService } from '@/infrastructure/prisma/prisma.service';
import { MailService } from '@/infrastructure/mail/mail.service';
import { UserRole } from '@/shared/types/role';
import { ResponseInterceptor } from '@/api/common/interceptors/response.interceptor';
import { createAuthMemoryStore } from './auth-memory-store';
import { createMemoryJobQueue } from './memory-job-queue';
import { AccountEmailService } from '@/domain/identity/account-email.service';
import { JobQueue } from '@/infrastructure/jobs/job-queue';
import { securityEventsProvider } from './security-events.mock';

@Controller('auth-test')
@ErrorPolicy('auth')
class ProtectedTestController {
	@Get('me')
	@UseGuards(JwtAuthGuard)
	me(@Req() req: { user: AccessPrincipal }) {
		return req.user;
	}
}

describe('Authentication HTTP (isolated DB/mail adapters)', () => {
	let app: INestApplication<Server>;
	let logError: jest.SpyInstance;
	let module: TestingModule;
	let store: ReturnType<typeof createAuthMemoryStore>;
	let jobs: ReturnType<typeof createMemoryJobQueue>;
	let jwt: JwtService;
	let mail: jest.Mocked<
		Pick<
			MailService,
			| 'sendVerificationEmail'
			| 'sendPasswordResetEmail'
			| 'sendAccountExistsEmail'
		>
	>;
	const password = 'Passw0rd123';
	const passwordHash = bcrypt.hashSync(password, 4);

	beforeEach(async () => {
		store = createAuthMemoryStore(passwordHash);
		jobs = createMemoryJobQueue();
		mail = {
			sendVerificationEmail: jest.fn(),
			sendPasswordResetEmail: jest.fn(),
			sendAccountExistsEmail: jest.fn(),
		};
		logError = jest
			.spyOn(Logger.prototype, 'error')
			.mockImplementation(() => undefined);
		module = await Test.createTestingModule({
			imports: [
				PassportModule.register({ defaultStrategy: 'jwt' }),
				JwtModule.register({}),
			],
			controllers: [AuthController, ProtectedTestController],
			providers: [
				securityEventsProvider,
				runtimeConfigProvider,
				AuthService,
				AuthSessionService,
				UserService,
				AccountEmailService,
				JwtStrategy,
				RefreshStrategy,
				JwtAuthGuard,
				RefreshAuthGuard,
				ResponseInterceptor,
				{ provide: PrismaService, useValue: store.prisma },
				{ provide: MailService, useValue: mail },
				{ provide: JobQueue, useValue: jobs.queue },
			],
		}).compile();
		jwt = module.get(JwtService);
		app = module.createNestApplication<INestApplication<Server>>({
			logger: false,
		});
		configureRouting(app);
		app.useGlobalPipes(
			new ValidationPipe({
				transform: true,
				whitelist: true,
				forbidNonWhitelisted: true,
			}),
		);
		app.useGlobalFilters(new GlobalExceptionFilter());
		app.useGlobalInterceptors(module.get(ResponseInterceptor));
		await app.init();
		await app.listen(0, '127.0.0.1');
	});
	afterEach(async () => {
		await app.close();
		jest.clearAllMocks();
		jest.restoreAllMocks();
	});

	async function login(role = UserRole.USER): Promise<SessionTokens> {
		const path =
			role === UserRole.USER
				? '/api/v1/auth/login'
				: `/api/v1/auth/${role.toLowerCase()}/login`;
		const response = await request(app.getHttpServer())
			.post(path)
			.send({ email: ` ${role}@Example.com `, password })
			.expect(200);
		expect(response.body).toHaveProperty('message', 'Login successful');
		expect(typeof (response.body as { message: unknown }).message).toBe(
			'string',
		);
		return (response.body as { data: SessionTokens }).data;
	}
	const bearer = (token: string) => `Bearer ${token}`;

	it.each([UserRole.USER, UserRole.EXPERT, UserRole.ADMIN])(
		'should issue role-bound sessions when the matching login endpoint is used (%p)',
		async (role) => {
			const result = await login(role);
			expect(result.user.role).toBe(role);
			expect(result.user).not.toHaveProperty('password');
			expect(result.refreshToken).not.toBe(result.accessToken);
			expect(store.sessions.size).toBe(1);
			expect([...store.sessions.values()][0].token).not.toBe(
				result.refreshToken,
			);
		},
	);

	it.each([
		['/api/v1/auth/login', 'expert@example.com'],
		['/api/v1/auth/login', 'admin@example.com'],
		['/api/v1/auth/expert/login', 'user@example.com'],
		['/api/v1/auth/expert/login', 'admin@example.com'],
		['/api/v1/auth/admin/login', 'user@example.com'],
		['/api/v1/auth/admin/login', 'expert@example.com'],
	])(
		'should deny cross-role sign-in when %s receives %s',
		async (path, email) => {
			await request(app.getHttpServer())
				.post(path)
				.send({ email, password })
				.expect(401);
			expect(store.sessions.size).toBe(0);
		},
	);

	// Requests only queue email (outbox); run the queued jobs the way the worker would.
	const settle = () =>
		jobs.drain((_type, payload) => {
			if (payload.kind === 'CREDENTIAL_REMINDER')
				throw new Error('No reminders in auth tests');
			return module
				.get(AccountEmailService)
				.send(payload.kind, payload.userId);
		});
	const registrationReceived = {
		statusCode: 201,
		message: 'Registration received; check your email to continue',
	};

	it('should create a normalized account and email a verification link when public registration is valid', async () => {
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/user/register')
			.send({
				name: 'New Example',
				email: ' NEW@Example.com ',
				password,
				confirm_password: password,
			})
			.expect(201);
		expect(response.body).toEqual(registrationReceived);
		// Nothing is sent inside the request; the email waits in the queue.
		expect(mail.sendVerificationEmail).not.toHaveBeenCalled();
		expect(jobs.pending).toHaveLength(1);
		const created = [...store.users.values()].find(
			(row) => row.email === 'new@example.com',
		);
		expect(created?.role).toBe('USER');
		await settle();
		expect(mail.sendVerificationEmail).toHaveBeenCalledWith(
			'new@example.com',
			expect.any(String),
			'New Example',
		);
	});

	it('should create only an expert account when expert registration is valid', async () => {
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/expert/register')
			.send({
				name: 'New Expert',
				email: 'newexpert@example.com',
				password,
				confirm_password: password,
			})
			.expect(201);
		expect(response.body).toEqual(registrationReceived);
		expect(
			[...store.users.values()].find(
				(row) => row.email === 'newexpert@example.com',
			)?.role,
		).toBe('EXPERT');
	});

	it('should reject privileged registration and unknown fields when input bypass is attempted', async () => {
		await request(app.getHttpServer())
			.post('/api/v1/auth/user/register')
			.send({
				name: 'Example',
				email: 'new@example.com',
				password,
				confirm_password: password,
				role: 'ADMIN',
			})
			.expect(400);
		await request(app.getHttpServer())
			.post('/api/v1/auth/admin/register')
			.send({})
			.expect(404);
	});

	it('should reject a markup account name before it can reach email templates', async () => {
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/user/register')
			.send({
				name: '<a href="https://evil.test">Example</a>',
				email: 'markup@example.com',
				password,
				confirm_password: password,
			})
			.expect(400);
		expect((response.body as { message: string[] }).message).toContain(
			'name contains unsupported characters',
		);
		expect(mail.sendVerificationEmail).not.toHaveBeenCalled();
	});

	it('should answer a verified existing email exactly like a new one and notify its owner (API-001)', async () => {
		store.users.get(UserRole.USER)!.emailVerifiedAt = new Date();
		const before = store.users.size;
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/expert/register')
			.send({
				name: 'Someone Else',
				email: ' USER@Example.com ',
				password,
				confirm_password: password,
			})
			.expect(201);
		expect(response.body).toEqual(registrationReceived);
		expect(store.users.size).toBe(before);
		expect(store.users.get(UserRole.USER)?.password).toBe(passwordHash);
		await settle();
		expect(mail.sendAccountExistsEmail).toHaveBeenCalledWith(
			'user@example.com',
			'Example USER',
		);
		expect(mail.sendVerificationEmail).not.toHaveBeenCalled();
	});

	it('should resend the verification link when an unverified existing email registers again', async () => {
		store.users.get(UserRole.USER)!.emailVerifiedAt = null;
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/user/register')
			.send({
				name: 'Example',
				email: 'user@example.com',
				password,
				confirm_password: password,
			})
			.expect(201);
		expect(response.body).toEqual(registrationReceived);
		await settle();
		expect(mail.sendVerificationEmail).toHaveBeenCalledWith(
			'user@example.com',
			expect.any(String),
			'Example USER',
		);
		expect(mail.sendAccountExistsEmail).not.toHaveBeenCalled();
	});

	it('should keep another device active when one session logs out', async () => {
		const first = await login();
		const second = await login();
		await request(app.getHttpServer())
			.post('/api/v1/auth/logout')
			.set('Authorization', bearer(first.accessToken))
			.expect(200);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(first.accessToken))
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(first.refreshToken))
			.expect(401);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(second.accessToken))
			.expect(200);
		expect(store.sessions.size).toBe(1);
	});

	it('should rotate tokens and revoke their family when a consumed token is replayed', async () => {
		const first = await login();
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(first.refreshToken))
			.expect(200);
		const rotated = (response.body as { data: SessionTokens }).data;
		expect(rotated.refreshToken).not.toBe(first.refreshToken);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(rotated.accessToken))
			.expect(200);
		await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(first.refreshToken))
			.expect(401);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(rotated.accessToken))
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(rotated.refreshToken))
			.expect(401);
	});

	it('should allow at most one rotation when the same token is refreshed concurrently', async () => {
		const first = await login();
		const results = await Promise.all([
			request(app.getHttpServer())
				.post('/api/v1/auth/refresh')
				.set('Authorization', bearer(first.refreshToken)),
			request(app.getHttpServer())
				.post('/api/v1/auth/refresh')
				.set('Authorization', bearer(first.refreshToken)),
		]);
		expect(
			results.filter((result) => result.status === 200).length,
		).toBeLessThanOrEqual(1);
		expect(results.some((result) => result.status === 401)).toBe(true);
		expect(store.sessions.size).toBe(0);
	});

	it('should reject old tokens and wrong token types when claims do not match the endpoint', async () => {
		const first = await login();
		const oldAccess = jwt.sign(
			{ sub: 'USER', role: 'USER' },
			{ secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
		);
		const oldRefresh = jwt.sign(
			{ sub: 'USER', role: 'USER', type: 'refresh' },
			{ secret: process.env.JWT_REFRESH_SECRET, expiresIn: '7d' },
		);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(oldAccess))
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(oldRefresh))
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/refresh')
			.set('Authorization', bearer(first.accessToken))
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/logout')
			.set('Authorization', bearer(first.refreshToken))
			.expect(401);
	});

	it('should reject expired or forged credentials when authentication is attempted', async () => {
		const first = await login();
		const claims = jwt.decode<{
			sub: string;
			sid: string;
			jti: string;
			role: string;
			type: string;
		}>(first.accessToken);
		const expired = jwt.sign(
			{
				sub: claims.sub,
				sid: claims.sid,
				role: claims.role,
				jti: claims.jti,
				type: 'access',
			},
			{ secret: process.env.JWT_ACCESS_SECRET, expiresIn: -1 },
		);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer(expired))
			.expect(401);
		await request(app.getHttpServer())
			.get('/api/v1/auth-test/me')
			.set('Authorization', bearer('invalid'))
			.expect(401);
	});

	it.each([
		['/api/v1/auth/login', UserRole.USER],
		['/api/v1/auth/expert/login', UserRole.EXPERT],
	] as const)(
		'should refuse %s with EMAIL_NOT_VERIFIED until the email is verified',
		async (path, role) => {
			store.users.get(role)!.emailVerifiedAt = null;
			const email = `${role.toLowerCase()}@example.com`;
			const refused = await request(app.getHttpServer())
				.post(path)
				.send({ email, password })
				.expect(403);
			expect(refused.body).toMatchObject({
				statusCode: 403,
				code: 'EMAIL_NOT_VERIFIED',
				message: ['Verify your email before signing in'],
			});
			expect(store.sessions.size).toBe(0);
			// A wrong password still gets the generic answer, so the 403 needs the password.
			await request(app.getHttpServer())
				.post(path)
				.send({ email, password: 'WrongPass123' })
				.expect(401);
			await request(app.getHttpServer())
				.post('/api/v1/auth/send-verification')
				.send({ email })
				.expect(200);
			await settle();
			const token = mail.sendVerificationEmail.mock.calls[0][1];
			await request(app.getHttpServer())
				.get(`/api/v1/auth/verify?token=${token}`)
				.expect(200);
			await request(app.getHttpServer())
				.post(path)
				.send({ email, password })
				.expect(200);
		},
	);

	it('should verify the email when a password reset completes, so the owner can sign in', async () => {
		store.users.get(UserRole.USER)!.emailVerifiedAt = null;
		await request(app.getHttpServer())
			.post('/api/v1/auth/forgot-password')
			.send({ email: 'user@example.com' })
			.expect(200);
		await settle();
		const token = mail.sendPasswordResetEmail.mock.calls[0][1];
		await request(app.getHttpServer())
			.post('/api/v1/auth/reset-password')
			.send({ token, newPassword: 'DifferentPass123' })
			.expect(200);
		expect(store.users.get(UserRole.USER)?.emailVerifiedAt).toBeInstanceOf(
			Date,
		);
		await request(app.getHttpServer())
			.post('/api/v1/auth/login')
			.send({ email: 'user@example.com', password: 'DifferentPass123' })
			.expect(200);
	});

	it('should invalidate all previous access and refresh sessions when password reset succeeds', async () => {
		const first = await login();
		const second = await login();
		await request(app.getHttpServer())
			.post('/api/v1/auth/forgot-password')
			.send({ email: ' USER@Example.com ' })
			.expect(200);
		await settle();
		const token = mail.sendPasswordResetEmail.mock.calls[0][1];
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/reset-password')
			.send({ token, newPassword: 'DifferentPass123' })
			.expect(200);
		expect(
			(response.body as { data: Record<string, unknown> }).data,
		).not.toHaveProperty('password');
		expect(
			(response.body as { data: Record<string, unknown> }).data,
		).not.toHaveProperty('user');
		expect(JSON.stringify(response.body)).not.toContain(passwordHash);
		for (const session of [first, second]) {
			await request(app.getHttpServer())
				.get('/api/v1/auth-test/me')
				.set('Authorization', bearer(session.accessToken))
				.expect(401);
			await request(app.getHttpServer())
				.post('/api/v1/auth/refresh')
				.set('Authorization', bearer(session.refreshToken))
				.expect(401);
		}
		await request(app.getHttpServer())
			.post('/api/v1/auth/reset-password')
			.send({ token, newPassword: 'DifferentPass123' })
			.expect(400);
		await request(app.getHttpServer())
			.post('/api/v1/auth/login')
			.send({ email: 'user@example.com', password })
			.expect(401);
		await request(app.getHttpServer())
			.post('/api/v1/auth/login')
			.send({ email: 'user@example.com', password: 'DifferentPass123' })
			.expect(200);
	});

	it('should reject reset and registration equally when the password violates the byte or strength policy', async () => {
		for (const invalid of ['Aa1' + 'é'.repeat(35), 'weak']) {
			await request(app.getHttpServer())
				.post('/api/v1/auth/user/register')
				.send({
					name: 'Example',
					email: 'new@example.com',
					password: invalid,
					confirm_password: invalid,
				})
				.expect(400);
			await request(app.getHttpServer())
				.post('/api/v1/auth/reset-password')
				.send({ token: 'a'.repeat(64), newPassword: invalid })
				.expect(400);
		}
		expect(store.resets.size).toBe(0);
	});

	it('should verify email once when a valid link token is consumed', async () => {
		store.users.get(UserRole.USER)!.emailVerifiedAt = null;
		await request(app.getHttpServer())
			.post('/api/v1/auth/send-verification')
			.send({ email: ' USER@Example.com ' })
			.expect(200);
		await settle();
		const token = mail.sendVerificationEmail.mock.calls[0][1];
		await request(app.getHttpServer())
			.get('/api/v1/auth/verify')
			.query({ token })
			.expect(200);
		expect(store.users.get('USER')?.emailVerifiedAt).toBeInstanceOf(Date);
		await request(app.getHttpServer())
			.get('/api/v1/auth/verify')
			.query({ token })
			.expect(400);
		await request(app.getHttpServer())
			.get('/api/v1/auth/verify')
			.expect(400);
	});

	it('should return generic recovery responses when account presence or SMTP availability differs', async () => {
		const unknown = await request(app.getHttpServer())
			.post('/api/v1/auth/forgot-password')
			.send({ email: 'unknown@example.com' })
			.expect(200);
		mail.sendPasswordResetEmail.mockRejectedValue(
			new Error('PRIVATE_SMTP_TOKEN'),
		);
		const known = await request(app.getHttpServer())
			.post('/api/v1/auth/forgot-password')
			.send({ email: 'user@example.com' })
			.expect(200);
		expect(known.body).toEqual(unknown.body);
		// SMTP is not touched by the request: only the known account queued a job.
		expect(mail.sendPasswordResetEmail).not.toHaveBeenCalled();
		expect(jobs.pending).toHaveLength(1);
		await expect(settle()).rejects.toThrow('PRIVATE_SMTP_TOKEN');
		expect(JSON.stringify(logError.mock.calls)).not.toContain(
			'PRIVATE_SMTP_TOKEN',
		);
	});

	it('should redact backend errors when a protected login operation fails', async () => {
		store.prisma.user.findMany.mockRejectedValue(
			new Error('PRIVATE_DB_CONNECTION'),
		);
		const response = await request(app.getHttpServer())
			.post('/api/v1/auth/login')
			.send({ email: 'user@example.com', password })
			.expect(500);
		expect(response.body).toEqual({
			statusCode: 500,
			code: 'INTERNAL_ERROR',
			message: ['Internal server error'],
			error: 'Internal Server Error',
		});
	});

	it('should document actual auth contracts when OpenAPI is generated', () => {
		const document = SwaggerModule.createDocument(
			app,
			new DocumentBuilder()
				.addBearerAuth(undefined, 'access-token')
				.addBearerAuth(undefined, 'refresh-token')
				.build(),
		);
		for (const path of [
			'/api/v1/auth/login',
			'/api/v1/auth/expert/login',
			'/api/v1/auth/admin/login',
			'/api/v1/auth/refresh',
			'/api/v1/auth/logout',
			'/api/v1/auth/reset-password',
		]) {
			expect(document.paths[path]?.post?.responses['200']).toBeDefined();
			expect(
				document.paths[path]?.post?.responses['201'],
			).toBeUndefined();
		}
		expect(
			document.paths['/api/v1/auth/user/register']?.post?.responses[
				'201'
			],
		).toBeDefined();
		for (const role of ['user', 'expert'])
			expect(
				document.paths[`/api/v1/auth/${role}/register`]?.post
					?.responses['409'],
			).toBeUndefined();
		expect(document.paths['/api/v1/auth/refresh']?.post?.security).toEqual([
			{ 'refresh-token': [] },
		]);
		expect(document.components?.schemas?.AuthUserResDto).not.toHaveProperty(
			'properties.password',
		);
		expect(document.components?.schemas?.LoginResDto).toHaveProperty(
			'properties.user',
		);
		expect(document.components?.schemas?.LoginResDto).toHaveProperty(
			'properties.refreshToken',
		);
	});
});
