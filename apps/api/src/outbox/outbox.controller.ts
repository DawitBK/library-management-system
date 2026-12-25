import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { ZodValidationPipe } from '@library/kit';
import { CurrentUser, Roles, type Principal } from '../common/auth.js';
import {
  listOutboxQuerySchema,
  outboxParamsSchema,
  type ListOutboxQuery,
} from './outbox.contract.js';
import { OutboxService } from './outbox.service.js';

const eventParams = new ZodValidationPipe(outboxParamsSchema);

@Roles('admin')
@Controller('api/v1/outbox-events')
export class OutboxController {
  constructor(@Inject(OutboxService) private readonly outbox: OutboxService) {}

  @Get()
  list(@Query(new ZodValidationPipe(listOutboxQuerySchema)) query: ListOutboxQuery) {
    return this.outbox.list(query);
  }

  @Post(':id/retry')
  @HttpCode(200)
  retry(@CurrentUser() user: Principal, @Param(eventParams) p: { id: number }) {
    return this.outbox.retry(user, p.id);
  }

  @Post(':id/dismiss')
  @HttpCode(200)
  dismiss(@CurrentUser() user: Principal, @Param(eventParams) p: { id: number }) {
    return this.outbox.dismiss(user, p.id);
  }
}
