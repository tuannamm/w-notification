import { Entity, Field, MongoDBRepository } from '@lib-infrastructure/database';
import { Schema } from 'mongoose';
import type { NotificationLink } from '../../../domain/models/notification';

@Entity({
  versionKey: false,
  autoIndex: false,
  bufferCommands: true,
  indexes: [
    {
      fields: { userId: 1, createdAt: -1, _id: -1 },
      options: { name: 'notification_user_created_at_desc' },
    },
    {
      fields: { userId: 1, readAt: 1, createdAt: -1, _id: -1 },
      options: { name: 'notification_user_read_at_created_at_desc' },
    },
    {
      fields: { sourceEventId: 1, userId: 1 },
      options: { name: 'notification_source_event_user_unique', unique: true },
    },
  ],
})
export class NotificationPersistenceEntity {
  @Field({ type: String, required: true }) _id!: string;
  @Field({ type: String, required: true }) userId!: string;
  @Field({ type: String, required: true }) template!: string;
  @Field({ type: String, required: true }) title!: string;
  @Field({ type: String, required: true }) body!: string;
  @Field({ type: Schema.Types.Mixed }) content?: Readonly<
    Record<string, { title: string; body: string }>
  >;
  @Field({ type: Schema.Types.Mixed, required: true }) params!: Readonly<
    Record<string, string | number>
  >;
  @Field({ type: Schema.Types.Mixed }) link?: NotificationLink;
  @Field({ type: String, required: true }) source!: string;
  @Field({ type: String, required: true }) sourceEventId!: string;
  @Field({ type: Date, required: true }) createdAt!: Date;
  @Field({ type: Date, default: null }) readAt!: Date | null;
}

export class NotificationStorage extends MongoDBRepository<NotificationPersistenceEntity> {
  readonly entity = NotificationPersistenceEntity;
  getModel() {
    return this.model;
  }
}
