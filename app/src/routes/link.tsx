import { useMutation } from '@apollo/client/react';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { graphql } from '@/__generated__';
import { CenteredCardLayout } from '@/components/centered-card-layout';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { setToken } from '@/lib/auth';
import { ROUTES } from '@/lib/routes';
import { signInLinkToken } from '@/lib/sign-in-link';

const SpendSignInLink = graphql(`
  mutation SpendSignInLink($token: String!) {
    spendSignInLink(token: $token) {
      token
    }
  }
`);

/**
 * Where a link for another device lands, or one from the recovery command. Its token is in the URL's fragment, which
 * no server is sent; this takes it out of the address and trades it for a session, once.
 */
export function LinkPage() {
  const navigate = useNavigate();
  const { hash } = useLocation();
  // Kept, because the address it came in is replaced at once.
  const [token] = useState(() => signInLinkToken(hash));
  const [spend, { error }] = useMutation(SpendSignInLink);
  // StrictMode mounts effects twice in development; a link works once.
  const started = useRef(false);

  useEffect(() => {
    if (token === null || started.current) {
      return;
    }
    started.current = true;
    // Out of the address bar and the history.
    navigate(ROUTES.link, { replace: true });
    spend({ variables: { token } })
      .then(({ data }) => {
        if (!data) {
          return;
        }
        setToken(data.spendSignInLink.token);
        navigate(ROUTES.documents, { replace: true });
      })
      .catch(() => {});
  }, [token, spend, navigate]);

  if (token === null || error) {
    return (
      <CenteredCardLayout
        level={1}
        title="This sign-in link is invalid or has expired"
        description="Links work once, and only for a short while. Make a new one in Settings, under Auth, on a device that is signed in."
        footerActionsSlot={<Button content="Back to sign-in" linkSlot={<Link to={ROUTES.login} />} />}
      />
    );
  }

  return <CenteredCardLayout level={1} title="Signing you in…" contentSlot={<Spinner label="Signing you in" />} />;
}
