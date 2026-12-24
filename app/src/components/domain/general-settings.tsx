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
    }
    appSettingsLimits {
      minUploadBytes
      maxUploadBytes
      minLinkExpiryHours
      maxLinkExpiryHours
      maxArtifactCdnHosts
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

/** How many hosts the CDN field shows before it scrolls. */
const CDN_FIELD_ROWS = 4;

/** The form's values, as they are typed: the upload limit in whole MiB, and the CDN hosts one to a line. */
interface GeneralDraft {
  maxUploadMebibytes: number | null;
  defaultLinkExpiryHours: number | null;
  defaultLinkPermission: string;
  artifactCdnHosts: string;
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
  const defaultValues: GeneralDraft = {
    maxUploadMebibytes: settings.maxUploadBytes / BYTES_PER_MEBIBYTE,
    defaultLinkExpiryHours: settings.defaultLinkExpiryHours,
    defaultLinkPermission: settings.defaultLinkPermission,
    artifactCdnHosts: formatCdnHosts(settings.artifactCdnHosts),
  };
  const form = useAppForm({
    defaultValues,
    listeners: { onChange: () => setSaved(false) },
    onSubmit: async ({ value }) => {
      setRefusal(undefined);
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
      description="The upload limit, what a new share link gets when nobody says otherwise, and what artifact pages may load."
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
 * Settings' General tab: the upload limit, the defaults a share link takes and the CDNs artifact pages may use, as
 * one form with a Save.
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
