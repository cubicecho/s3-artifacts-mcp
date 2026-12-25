// Every value someone might tune, as plain data. Nothing here computes, reads the environment or imports.

/** Settings for leaving Postgres. Reaching it is the kit's `DATABASE_DEFAULTS`. */
export interface PoolSettings {
  /** How long running queries get at shutdown before they are cancelled. */
  closeTimeoutSeconds: number;
}

/** The shipped values of `PoolSettings`. */
export const POOL_DEFAULTS: Readonly<PoolSettings> = Object.freeze({
  closeTimeoutSeconds: 5,
});

/** What a new instance's settings start as: the `app_settings` row the owner changes in Settings → General. */
export interface AppSettingsSettings {
  /** The largest file an upload may declare, in bytes. The server bounds it by `UPLOAD_DEFAULTS.maxUploadBytes`. */
  maxUploadBytes: number;
  /** How long a share link works when its maker names no expiry, in hours. */
  defaultLinkExpiryHours: number;
  /** What a share link lets its holder do when its maker names nothing. */
  defaultLinkPermission: 'view' | 'download';
  /** The CDNs an artifact page may load scripts and styles from, and connect to: bare hosts, each with an optional port. */
  artifactCdnHosts: readonly string[];
  /** How many of each document's newest versions are kept, besides an older live one. 0 keeps every version. */
  keepVersions: number;
}

/** The shipped values of `AppSettingsSettings`: the columns' defaults. */
export const APP_SETTINGS_DEFAULTS: Readonly<AppSettingsSettings> = Object.freeze({
  maxUploadBytes: 104_857_600,
  defaultLinkExpiryHours: 24,
  defaultLinkPermission: 'download',
  artifactCdnHosts: Object.freeze(['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'unpkg.com']),
  keepVersions: 0,
});
