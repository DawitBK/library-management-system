import { Module, type DynamicModule } from '@nestjs/common';
import { CLOCK, type Clock } from '../common/clock.js';
import { MAILER, type Mailer } from '../outbox/mailer.js';
import { OutboxController } from '../outbox/outbox.controller.js';
import { OutboxDispatcher } from '../outbox/outbox.dispatcher.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { NoticeWriter } from './notice.writer.js';
import { NoticesController, ReminderPreferencesController } from './notices.controller.js';
import { NoticesService } from './notices.service.js';
import { NOTICE_OPTIONS, type NoticeOptions } from './options.js';
import { ReminderPlanner } from './reminder.planner.js';

export interface NoticesConfig {
  options: NoticeOptions;
  mailer: Mailer;
  clock: Clock;
}

/** Messages to members: planning reminders, sending the outbox, and what the desk sees of both. */
@Module({})
export class NoticesModule {
  static register({ options, mailer, clock }: NoticesConfig): DynamicModule {
    return {
      module: NoticesModule,
      controllers: [NoticesController, ReminderPreferencesController, OutboxController],
      providers: [
        { provide: NOTICE_OPTIONS, useValue: options },
        { provide: MAILER, useValue: mailer },
        { provide: CLOCK, useValue: clock },
        NoticeWriter,
        NoticesService,
        ReminderPlanner,
        OutboxDispatcher,
        OutboxService,
      ],
    };
  }
}
