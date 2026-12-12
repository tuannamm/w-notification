import { Entity, Field, MongoDBRepository } from '@lib-infrastructure/database';
import { Schema } from 'mongoose';
import type { NotificationLink } from '../../../domain/models/notification';

@Entity({
  versionKey: false,
  autoIndex: false,
  bufferCommands: true,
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
