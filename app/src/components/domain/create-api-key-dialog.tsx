import { useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { graphql } from '@/__generated__';
import { ComboboxField, InputField, SelectField, useAppForm } from '@/components/app-form';
import { DialogLayout } from '@/components/dialog-layout';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { SecretReveal } from '@/components/ui/secret-reveal';
import { messageOf } from '@/lib/error-message';
import { sortBuckets } from '@/lib/library';

const CreateApiKey = graphql(`
  mutation CreateApiKey($name: String!, $expiresInDays: Int, $bucketIds: [UUID!]) {
    createApiKey(name: $name, expiresInDays: $expiresInDays, bucketIds: $bucketIds) {
      key
      apiKey {
        id
      }
    }
  }
`);

const ApiKeyBuckets = graphql(`
  query ApiKeyBuckets {
    buckets {
      id
      name
      slug
      mcpEnabled
    }
  }
`);

/** What a new key may reach. */
const Reach = { All: 'all', Chosen: 'chosen' } as const;

/** The choices of `Reach`, as the field lists them. */
const REACH_OPTIONS = [
  { value: Reach.All, label: 'All buckets' },
  { value: Reach.Chosen, label: 'Only chosen buckets' },
];

/** What is said about a new key, by what it reaches. */
const REACH_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [Reach.All]: 'An MCP client with it can reach the buckets you open to MCP, and nothing else.',
  [Reach.Chosen]:
    'An MCP client with it can reach the buckets you chose, while they are open to MCP, and nothing else.',
};

/** The expiry choice for a key that never expires: it sends no `expiresInDays`. */
const NO_EXPIRY = 'never';

/** How long a key lasts: a number of days, or `NO_EXPIRY`. */
const EXPIRY_OPTIONS = [
  { value: NO_EXPIRY, label: 'Never' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
];

/** The longest name the server takes. */
const NAME_MAX_LENGTH = 60;

/** What the form holds. */
interface NewKeyValues {
  name: string;
  /** Days, or `NO_EXPIRY`. */
  expiry: string;
  /** One of `Reach`. */
  reach: string;
  /** The chosen buckets' ids. Read only when `reach` is `Reach.Chosen`. */
  bucketIds: string[];
}

const BLANK: NewKeyValues = { name: '', expiry: NO_EXPIRY, reach: Reach.All, bucketIds: [] };

interface CreateApiKeyDialogProps {
  /** Called once a key exists, so the list can show it. */
  onCreated: () => Promise<unknown>;
  onClose: () => void;
}

/**
 * Makes an API key in two steps: its name and how long it lasts, then the key itself, shown this
 * once. Only the key's hash is stored, so closing the dialog is the last chance to copy it.
 * Mounted only while open, so each opening starts blank.
 *
 * @param props - What to call once the key exists, and when the dialog closes.
 * @returns The dialog.
 */
export function CreateApiKeyDialog({ onCreated, onClose }: CreateApiKeyDialogProps) {
  const [key, setKey] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | undefined>();
  const [createApiKey] = useMutation(CreateApiKey);
  const bucketResult = useQuery(ApiKeyBuckets, { fetchPolicy: 'cache-and-network' });
  const bucketOptions = sortBuckets(bucketResult.data?.buckets ?? []).map((bucket) => ({
    value: bucket.id,
    label: bucket.name,
    keywords: [bucket.slug],
    hint: bucket.mcpEnabled ? undefined : 'MCP is off for this bucket, so the key reaches it once you turn it on.',
  }));
  const bucketsFailed = bucketResult.error !== undefined && bucketResult.data === undefined;
  const noBucketsMessage = bucketResult.data ? 'You have no buckets yet.' : 'Your buckets are not loaded.';

  const form = useAppForm({
    defaultValues: BLANK,
    onSubmit: async ({ value }) => {
      setRefusal(undefined);
      try {
        const result = await createApiKey({
          variables: {
            name: value.name.trim(),
            expiresInDays: value.expiry === NO_EXPIRY ? null : Number(value.expiry),
            bucketIds: value.reach === Reach.Chosen ? value.bucketIds : null,
          },
        });
        const made = result.data?.createApiKey.key;
        if (made) {
          setKey(made);
          await onCreated();
        }
      } catch (error) {
        setRefusal(messageOf(error) ?? 'The server refused it');
      }
    },
  });

  const onOpenChange = (open: boolean) => {
    if (open === false) {
      onClose();
    }
  };

  if (key !== null) {
    return (
      <DialogLayout
        open
        onOpenChange={onOpenChange}
        title="Your new API key"
        description={REACH_DESCRIPTIONS[form.state.values.reach]}
        contentSlot={
          <SecretReveal
            value={key}
            label="API key"
            title="Copy it now"
            description="Only its hash is kept, so it will not be shown again. A lost key is revoked and replaced."
          />
        }
        footerActionsSlot={(close) => <Button content="Done" onClick={close} />}
      />
    );
  }

  return (
    <form.AppForm>
      <DialogLayout
        open
        onOpenChange={onOpenChange}
        title="New API key"
        description="For one MCP client: Claude Code, Claude Desktop, or any other. Give each client its own, so one can be revoked alone."
        hasUnsavedChanges={() => form.state.isDefaultValue === false}
        contentSlot={
          <FormElement className="grid gap-4" onSubmit={() => form.handleSubmit()}>
            <InputField
              form={form}
              name="name"
              label="Name"
              placeholder="Claude Code on my laptop"
              required
              autoFocus
              maxLength={NAME_MAX_LENGTH}
              validators={{ onSubmit: ({ value }) => (value.trim() === '' ? 'Give the key a name' : undefined) }}
            />
            <SelectField form={form} name="expiry" label="Expires" options={EXPIRY_OPTIONS} />
            <SelectField form={form} name="reach" label="Reaches" options={REACH_OPTIONS} />
            <form.Subscribe selector={(state) => state.values.reach === Reach.Chosen}>
              {(isLimited) =>
                isLimited && (
                  <>
                    <ComboboxField
                      form={form}
                      name="bucketIds"
                      label="Buckets"
                      multiple
                      required
                      options={bucketOptions}
                      placeholder={bucketResult.loading ? 'Loading your buckets…' : 'Choose buckets'}
                      searchPlaceholder="Find a bucket…"
                      searchLabel="Find a bucket"
                      emptyMessage={bucketOptions.length === 0 ? noBucketsMessage : 'No bucket by that name.'}
                      description="This cannot be changed later. To reach other buckets, make a new key."
                      validators={{
                        onSubmit: ({ value }) => (value.length === 0 ? 'Choose at least one bucket' : undefined),
                      }}
                    />
                    {bucketsFailed && (
                      <Alert
                        variant="destructive"
                        title="Could not load your buckets"
                        description={messageOf(bucketResult.error) ?? 'The server refused it'}
                      />
                    )}
                  </>
                )
              }
            </form.Subscribe>
            {refusal && <Alert variant="destructive" title="Could not make the key" description={refusal} />}
          </FormElement>
        }
        footerActionsSlot={(close) => (
          <>
            <Button variant="outline" content="Cancel" onClick={close} />
            <form.SubmitButton createLabel="Make key" loadingLabel="Making…" />
          </>
        )}
      />
    </form.AppForm>
  );
}
