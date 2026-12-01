import { useMutation } from '@apollo/client/react';
import { useState } from 'react';
import { encode } from 'uqr';
import { graphql } from '@/__generated__';
import { CardLayout } from '@/components/card-layout';
import { DialogLayout } from '@/components/dialog-layout';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { SecretReveal } from '@/components/ui/secret-reveal';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';
import { signInLinkUrl } from '@/lib/sign-in-link';

const CreateSignInLink = graphql(`
  mutation CreateSignInLink {
    createSignInLink {
      token
      expiresAt
    }
  }
`);

/**
 * A QR code. Always dark on white, whatever the theme, because many cameras read no other.
 *
 * @param value - What it says.
 * @param label - What it is, for a screen reader.
 */
function QrCode({ value, label }: { value: string; label: string }) {
  const { data, size } = encode(value, { border: 2 });
  const path = data.flatMap((row, y) => row.map((isDark, x) => (isDark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="mx-auto w-full max-w-56"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}

/** The link, as the dialog shows it. */
interface MadeLink {
  url: string;
  expiresAt: string;
}

/**
 * Shows a link once, as a QR code and as text.
 *
 * @param link - The link.
 * @param onClose - Called when the dialog should go away.
 */
function MadeLinkDialog({ link, onClose }: { link: MadeLink; onClose: () => void }) {
  return (
    <DialogLayout
      open
      onOpenChange={(open) => {
        if (open === false) {
          onClose();
        }
      }}
      title="Sign in on another device"
      description={`Scan this, or open the link there. It works once, until ${formatDateTime(link.expiresAt)}.`}
      contentSlot={
        <div className="grid gap-4">
          <QrCode value={link.url} label="QR code of the sign-in link" />
          <SecretReveal
            value={link.url}
            label="Sign-in link"
            copyLabel="Copy sign-in link"
            description="Whoever opens it first is signed in as you. It is not shown again."
          />
        </div>
      }
      footerActionsSlot={(close) => <Button content="Done" onClick={close} />}
    />
  );
}

/** Settings' card for signing in on another device: makes a link that works once, and shows it once. */
export function DeviceLinkCard() {
  const [createSignInLink, { loading }] = useMutation(CreateSignInLink);
  const [made, setMade] = useState<MadeLink | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  async function make() {
    setRefusal(null);
    try {
      const { data } = await createSignInLink();
      if (data) {
        const { token, expiresAt } = data.createSignInLink;
        // This browser's address for the app, which is the one known to work from here.
        setMade({ url: signInLinkUrl(window.location.origin, token), expiresAt });
      }
    } catch (cause) {
      setRefusal(describeError(cause));
    }
  }

  return (
    <CardLayout
      level={2}
      title="Another device"
      description="Make a link that signs you in on your phone or another computer. It works once, for a few minutes."
      contentSlot={
        refusal ? <Alert variant="destructive" title="Could not make the link" description={refusal} /> : undefined
      }
      footerActionsSlot={
        <>
          <Button variant="outline" content="Make a sign-in link" loading={loading} onClick={() => void make()} />
          {made ? <MadeLinkDialog link={made} onClose={() => setMade(null)} /> : null}
        </>
      }
    />
  );
}
