import { parse } from 'graphql';

// The hand-written half of the settings API. The `AppSettings` type and its `appSettings` read are generated from
// the table; the descriptions of its columns are in docs.ts.

/** The SDL `applyAppSettingsExtension` adds to the generated schema. */
export const APP_SETTINGS_SDL = parse(`
  "The bounds the settings are checked against, which no setting can move."
  type AppSettingsLimits {
    "The smallest upload limit that may be set, in bytes."
    minUploadBytes: Float!
    "The largest upload limit that may be set, in bytes."
    maxUploadBytes: Float!
    "The shortest a share link may last, in hours."
    minLinkExpiryHours: Int!
    "The longest a share link may last, in hours: 168 (7 days), SigV4's own limit, so no link outlives it."
    maxLinkExpiryHours: Int!
    "The most hosts \`artifactCdnHosts\` may list."
    maxArtifactCdnHosts: Int!
    "The most versions of a document \`keepVersions\` may keep, short of all of them."
    maxKeepVersions: Int!
  }

  "What \`updateAppSettings\` changes. A field left out, or sent as null, keeps its value."
  input AppSettingsInput {
    "The largest file an upload may declare, in bytes, a whole number within \`AppSettingsLimits\`."
    maxUploadBytes: Float
    "How long a new share link lasts when its maker names no expiry, in whole hours within \`AppSettingsLimits\`."
    defaultLinkExpiryHours: Int
    "What a new share link lets its holder do when its maker names nothing."
    defaultLinkPermission: ShareLinkPermission
    """
    The CDNs an artifact page may load scripts and styles from, and connect to: hosts such as \`cdn.example.com\`, with
    a port if it is not the default one. It replaces the whole list, and an empty one allows no CDN.
    """
    artifactCdnHosts: [String!]
    """
    How many of each document's newest versions are kept: 1 to \`maxKeepVersions\`, or 0 for every version. Older ones
    are deleted within minutes, once they are an hour old, and their share links stop working. The live version is
    always kept, even when it is older than those.
    """
    keepVersions: Int
  }

  extend type Query {
    "The bounds the settings are checked against."
    appSettingsLimits: AppSettingsLimits!
  }

  extend type Mutation {
    """
    Changes the caller's settings and answers them. BAD_USER_INPUT for an upload limit or a default expiry outside
    \`appSettingsLimits\`, an expiry that is not a whole number of hours, a CDN list that is too long or holds
    anything but a bare host, or a number of versions below 0 or past \`maxKeepVersions\`.
    """
    updateAppSettings(input: AppSettingsInput!): AppSettings!
  }
`);
