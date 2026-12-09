import { Schema } from 'mongoose';

export function createNotificationSchema(collection: string): Schema {
  return new Schema(
    {
      _id: { type: String, required: true },
      userId: { type: String, required: true },
      template: { type: String, required: true },
      title: { type: String, required: true },
      body: { type: String, required: true },
      params: { type: Schema.Types.Mixed, required: true },
      link: { type: Schema.Types.Mixed, required: false },
      source: { type: String, required: true },
      sourceEventId: { type: String, required: true },
      createdAt: { type: Date, required: true },
      readAt: { type: Date, required: false, default: null },
    },
    {
      collection,
      versionKey: false,
      autoIndex: false,
    },
  );
}
