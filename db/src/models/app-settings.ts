import { id } from '@cubicecho/server-kit/columns';
import { bigint, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { APP_SETTINGS_DEFAULTS } from '../defaults.ts';
import { shareLinkPermission } from './share-links.ts';
import { users } from './users.ts';

/** The `keep_versions` that keeps every version of a document. */
export const KEEP_EVERY_VERSION = 0;

/**
 * The values the owner may change in Settings → General: one row per user (the unique `user_id`), made when the
 * account is (server/src/app-settings/app-settings.ts). With one owner that is the instance's single row, but it is
 * scoped by `user_id` like every other table, so more accounts later is additive. The server checks each value
 * against a bound in `core/defaults.ts` before it is saved.
 */
export const appSettings = pgTable(
  'app_settings',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    maxUploadBytes: bigint('max_upload_bytes', { mode: 'number' })
      .notNull()
      .default(APP_SETTINGS_DEFAULTS.maxUploadBytes),
    defaultLinkExpiryHours: integer('default_link_expiry_hours')
      .notNull()
      .default(APP_SETTINGS_DEFAULTS.defaultLinkExpiryHours),
    defaultLinkPermission: shareLinkPermission('default_link_permission')
      .notNull()
      .default(APP_SETTINGS_DEFAULTS.defaultLinkPermission),
    artifactCdnHosts: text('artifact_cdn_hosts')
      .array()
      .notNull()
      .default([...APP_SETTINGS_DEFAULTS.artifactCdnHosts]),
    keepVersions: integer('keep_versions').notNull().default(APP_SETTINGS_DEFAULTS.keepVersions),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  // Also the foreign key's index.
  (table) => [uniqueIndex('uq_app_settings_user_id').on(table.userId)],
);

/** A settings row as read. */
export type AppSettings = typeof appSettings.$inferSelect;
