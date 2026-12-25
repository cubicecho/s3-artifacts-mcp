import { useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { graphql } from '@/__generated__';
import type { GeneralSettingsQuery, ShareLinkPermission } from '@/__generated__/graphql';
import { NumberField, TextareaField, useAppForm } from '@/components/app-form';
import { CardLayout } from '@/components/card-layout';
import { LinkExpiryField } from '@/components/domain/link-expiry-field';
import { LoadState } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { FormElement } from '@/components/ui/form-element';
import { RadioGroupField } from '@/components/ui/radio-group-field';
import { VERSION_DEFAULTS } from '@/defaults';
import { cdnHostsError, formatCdnHosts, parseCdnHosts } from '@/lib/cdn-hosts';
import { messageOf } from '@/lib/error-message';
import { queryLike } from '@/lib/query';
import { expiryError, PERMISSION_LABELS } from '@/lib/share-links';
import { BYTES_PER_MEBIBYTE, describeUploadLimit } from '@/lib/upload-limit';

const GeneralSettingsQueryDocument = graphql(`
  query GeneralSettings {
    appSettings {
      userId
      maxUploadBytes
      defaultLinkExpiryHours
      defaultLinkPermission
      artifactCdnHosts
      keepVersions
    }
    appSettingsLimits {
      minUploadBytes
      maxUploadBytes
      minLinkExpiryHours
      maxLinkExpiryHours
      maxArtifactCdnHosts
      maxKeepVersions
    }
  }
`);

const UpdateAppSettings = graphql(`
  mutation UpdateAppSettings($input: AppSettingsInput!) {
    updateAppSettings(input: $input) {
      userId
      maxUploadBytes
      defaultLinkExpiryHours
      defaultLinkPermission
      artifactCdnHosts
      keepVersions
    }
  }
`);

const PERMISSION_OPTIONS = [
  {
    value: 'view',
    label: PERMISSION_LABELS.view,
    description: 'Opens in the browser where it can. Not copy protection: the file can still be saved.',
  },
  { value: 'download', label: PERMISSION_LABELS.download, description: 'Saves under its own name.' },
];

/** The `keepVersions` that keeps every version of a document. */
const KEEP_EVERY_VERSION = 0;

/** What happens to a document's old versions, as the form asks it. */
const Retention = { Every: 'every', Last: 'last' } as const;

const RETENTION_OPTIONS = [
  { value: Retention.Every, label: 'Keep every version', description: 'No version is ever deleted by itself.' },
  {
    value: Retention.Last,
    label: 'Keep the last versions',
    description:
      'Older ones are deleted from the bucket for good, within minutes, once they are an hour old. Share links to them stop working.',
  },
];

/** How many hosts the CDN field shows before it scrolls. */
const CDN_FIELD_ROWS = 4;

/** The form's values, as they are typed: the upload limit in whole MiB, the CDN hosts one to a line. */
interface GeneralDraft {
  maxUploadMebibytes: number | null;
  defaultLinkExpiryHours: number | null;
  defaultLinkPermission: string;
  artifactCdnHosts: string;
  retention: string;
  /** How many versions to keep. Read only while `retention` is `last`. */
  keepVersions: number | null;
}

/**
 * What is wrong with an upload limit as typed. The server checks it too.
 *
 * @param mebibytes - The limit in MiB, or null when nothing that reads as a number was typed.
 * @param limits - The smallest and largest the server allows, in bytes.
 * @returns The problem, or undefined when there is none.
 */
export function uploadLimitError(
  mebibytes: number | null,
  limits: { minUploadBytes: number; maxUploadBytes: number },
): string | undefined {
  const range = `from ${describeUploadLimit(limits.minUploadBytes)} to ${describeUploadLimit(limits.maxUploadBytes)}`;
  if (mebibytes === null || Number.isInteger(mebibytes) === false) {
    return `Enter a whole number of MiB, ${range}`;
  }
  const bytes = mebibytes * BYTES_PER_MEBIBYTE;
  return bytes < limits.minUploadBytes || bytes > limits.maxUploadBytes ? `Choose ${range}` : undefined;
}

/**
 * What is wrong with a number of versions as typed.
 *
 * @param count - How many to keep, or null when nothing that reads as a number was typed.
 * @param maxKeepVersions - The most the server allows.
 * @returns The problem, or undefined when there is none.
 */
export function keepVersionsError(count: number | null, maxKeepVersions: number): string | undefined {
  const isNotWhole = count === null || !Number.isInteger(count);
  if (isNotWhole) {
    return 'Enter a whole number of versions';
  }
  const isInRange = count >= 1 && count <= maxKeepVersions;
  return isInRange ? undefined : `Choose from 1 to ${maxKeepVersions} versions`;
}

/** A permission from the radio group, which hands back a string. */
function permissionOf(value: string): ShareLinkPermission {
  return value === 'view' ? 'view' : 'download';
}

interface GeneralSettingsFormProps {
  settings: NonNullable<GeneralSettingsQuery['appSettings']>;
  limits: GeneralSettingsQuery['appSettingsLimits'];
}

/**
 * The form itself, mounted once the settings are in, so it opens on them.
 *
 * @param props - The settings as saved, and the bounds they are checked against.
 * @returns The card with the form in it.
 */
function GeneralSettingsForm({ settings, limits }: GeneralSettingsFormProps) {
  const [updateAppSettings] = useMutation(UpdateAppSettings);
  const [refusal, setRefusal] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const isKeepingEvery = settings.keepVersions === KEEP_EVERY_VERSION;
  const defaultValues: GeneralDraft = {
    maxUploadMebibytes: settings.maxUploadBytes / BYTES_PER_MEBIBYTE,
    defaultLinkExpiryHours: settings.defaultLinkExpiryHours,
    defaultLinkPermission: settings.defaultLinkPermission,
    artifactCdnHosts: formatCdnHosts(settings.artifactCdnHosts),
    retention: isKeepingEvery ? Retention.Every : Retention.Last,
    keepVersions: isKeepingEvery ? VERSION_DEFAULTS.suggestedKeepVersions : settings.keepVersions,
  };
  const form = useAppForm({
    defaultValues,
    listeners: { onChange: () => setSaved(false) },
    onSubmit: async ({ value }) => {
      setRefusal(undefined);
      const isLimited = value.retention === Retention.Last;
      const artifactCdnHosts = parseCdnHosts(value.artifactCdnHosts);
      let savedHosts: readonly (string | null)[] = artifactCdnHosts;
      try {
        const { data } = await updateAppSettings({
          variables: {
            input: {
              maxUploadBytes: (value.maxUploadMebibytes ?? 0) * BYTES_PER_MEBIBYTE,
              defaultLinkExpiryHours: value.defaultLinkExpiryHours,
              defaultLinkPermission: permissionOf(value.defaultLinkPermission),
              artifactCdnHosts,
              keepVersions: isLimited ? value.keepVersions : KEEP_EVERY_VERSION,
            },
          },
        });
        // The server tidies the list, so the field shows it as it was saved.
        savedHosts = data?.updateAppSettings.artifactCdnHosts ?? artifactCdnHosts;
      } catch (error) {
        setRefusal(messageOf(error) ?? 'The server refused it');
        return;
      }
      // What was saved is the form's new starting point, so Save waits for the next change.
      form.reset({ ...value, artifactCdnHosts: formatCdnHosts(savedHosts) });
      setSaved(true);
    },
  });

  return (
    <CardLayout
      level={2}
      title="General"
      description="The upload limit, what a new share link gets when nobody says otherwise, what artifact pages may load, and how many versions of a document are kept."
      wrapperSlot={(parts, { className }) => (
        <form.AppForm>
          <FormElement onSubmit={() => form.handleSubmit()} className={className}>
            {parts}
          </FormElement>
        </form.AppForm>
      )}
      contentSlot={
        <div className="grid gap-6">
          <NumberField
            form={form}
            name="maxUploadMebibytes"
            label="Largest upload"
            integer
            suffixText="MiB"
            className="max-w-xs"
            description={`A larger file is refused before any of it is sent. From ${describeUploadLimit(limits.minUploadBytes)} to ${describeUploadLimit(limits.maxUploadBytes)}.`}
            validators={{ onChange: ({ value }) => uploadLimitError(value, limits) }}
          />
          <LinkExpiryField
            form={form}
            name="defaultLinkExpiryHours"
            label="Default link expiry"
            limits={limits}
            validators={{ onChange: ({ value }) => expiryError(value, limits) }}
          />
          <RadioGroupField
            form={form}
            name="defaultLinkPermission"
            label="Default link permission"
            options={PERMISSION_OPTIONS}
          />
          <TextareaField
            form={form}
            name="artifactCdnHosts"
            label="CDNs for artifact pages"
            rows={CDN_FIELD_ROWS}
            className="max-w-md"
            spellCheck={false}
            description="A page may load scripts and styles from these hosts, and connect to them. One host to a line; leave it empty to allow none."
            validators={{ onChange: ({ value }) => cdnHostsError(value, limits.maxArtifactCdnHosts) }}
          />
          <div className="grid gap-4">
            <RadioGroupField
              form={form}
              name="retention"
              label="Versions of a document"
              options={RETENTION_OPTIONS}
              // A number left invalid under a choice nobody can see any more would keep Save disabled.
              listeners={{ onChange: () => form.resetField('keepVersions') }}
            />
            <form.Subscribe selector={(state) => state.values.retention === Retention.Last}>
              {(isLimited) =>
                isLimited && (
                  <NumberField
                    form={form}
                    name="keepVersions"
                    label="Versions to keep"
                    integer
                    className="max-w-xs"
                    description={`For each document, from 1 to ${limits.maxKeepVersions}. A live version older than these is kept too.`}
                    validators={{ onChange: ({ value }) => keepVersionsError(value, limits.maxKeepVersions) }}
                  />
                )
              }
            </form.Subscribe>
          </div>
          {refusal && <Alert variant="destructive" title="Could not save the settings" description={refusal} />}
        </div>
      }
      footerActionsSlot={
        <>
          <p className="text-foreground/60 text-sm" role="status">
            {saved ? 'Saved' : ''}
          </p>
          <form.SubmitButton requireChanges />
        </>
      }
    />
  );
}

/**
 * Settings' General tab: the upload limit, the defaults a share link takes, the CDNs artifact pages may use and how
 * many versions are kept, as one form with a Save.
 *
 * @returns The card, or the load state while the settings are on their way.
 */
export function GeneralSettings() {
  const result = useQuery(GeneralSettingsQueryDocument);
  const settings = result.data?.appSettings;
  const limits = result.data?.appSettingsLimits;
  if (!settings || !limits) {
    return (
      <LoadState query={queryLike(result)} what="the general settings" record={settings} notFoundLabel="No settings" />
    );
  }
  return <GeneralSettingsForm settings={settings} limits={limits} />;
}
