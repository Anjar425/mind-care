import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { JobQueue } from './job-queue';

// Enqueueing is available to every role; only the worker role claims and runs jobs.
@Module({
	imports: [PrismaModule],
	providers: [JobQueue],
	exports: [JobQueue],
})
export class JobQueueModule {}
