import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import {
	appRoleOf,
	type RuntimeEnvironment,
} from '../../infrastructure/config/environment.config';
import { RuntimeConfigModule } from '../../infrastructure/config/runtime-config.module';
import { LoggingModule } from '../../infrastructure/observability/logging.module';
import { startMetricsServer } from '../../infrastructure/observability/metrics';
import { JobsModule } from '../jobs.module';
import { JobWorker } from './job-worker';

/** Worker-only process (APP_ROLE=worker): scheduler + job worker, no HTTP API. */
@Module({ imports: [RuntimeConfigModule, LoggingModule, JobsModule] })
export class WorkerRootModule {}

async function bootstrap() {
	if (appRoleOf() === 'api')
		throw new Error('APP_ROLE=api serves HTTP only; start dist/main.js');
	const app = await NestFactory.createApplicationContext(WorkerRootModule, {
		bufferLogs: true,
	});
	app.useLogger(app.get(PinoNestLogger));
	app.enableShutdownHooks();
	const config = app.get(ConfigService<RuntimeEnvironment, true>);
	const metricsPort = config.get('METRICS_PORT', { infer: true });
	if (metricsPort > 0) startMetricsServer(metricsPort);
	app.get(JobWorker).start();
}

bootstrap().catch((error: unknown) => {
	// Role errors carry a fixed message; anything else stays generic.
	const message =
		error instanceof Error && error.message.startsWith('APP_ROLE=')
			? error.message
			: 'Worker startup failed';
	Logger.error(message, 'WorkerBootstrap');
	process.exitCode = 1;
});
