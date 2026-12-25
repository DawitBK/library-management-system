import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { ZodValidationPipe } from '@library/kit';
import { CurrentUser, Public, Roles, STAFF, type Principal } from '../common/auth.js';
import {
  idParamsSchema,
  listNoticesQuerySchema,
  setPreferenceSchema,
  type ListNoticesQuery,
  type SetPreference,
} from './notices.contract.js';
import { NoticesService } from './notices.service.js';

/** What members were told, and what the desk still has to tell them. */
@Roles(...STAFF)
@Controller('api/v1/notices')
export class NoticesController {
  constructor(@Inject(NoticesService) private readonly notices: NoticesService) {}

  @Get()
  list(@Query(new ZodValidationPipe(listNoticesQuerySchema)) query: ListNoticesQuery) {
    return this.notices.list(query);
  }

  @Post(':id/told')
  @HttpCode(200)
  told(
    @CurrentUser() actor: Principal,
    @Param(new ZodValidationPipe(idParamsSchema)) p: { id: string },
  ) {
    return this.notices.markTold(actor, p.id);
  }
}

/** Opened by the link in a reminder. The signed token is the permission, so there is no sign-in. */
@Controller('api/v1/reminder-preferences')
export class ReminderPreferencesController {
  constructor(@Inject(NoticesService) private readonly notices: NoticesService) {}

  @Public()
  @Post()
  @HttpCode(200)
  set(@Body(new ZodValidationPipe(setPreferenceSchema)) body: SetPreference) {
    return this.notices.setPreference(body);
  }
}
