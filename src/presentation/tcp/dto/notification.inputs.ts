import { Transform } from 'class-transformer';
import { IsBoolean, IsIn } from 'class-validator';
import {
  CursorPageQuery,
  IsUuidV4,
  OptionalField,
} from '@lib-infrastructure/gateway-rpc/worker';
import { notificationListSpec } from '../../../bootstrap/list-specs';

export class ListNotificationsInput extends CursorPageQuery(
  notificationListSpec,
) {
  @OptionalField()
  @IsIn(['desc'])
  declare order: 'desc';

  @OptionalField()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  declare unread?: boolean;
}

export class NotificationIdInput {
  @IsUuidV4()
  id!: string;
}
