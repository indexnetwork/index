import { useEffect, useState, type FormEvent } from "react";

import { authClient } from "@/lib/auth-client";
import { SiteSignInCard, SiteSignInPage, SiteSignInPanel } from "@/components/SiteSignIn";

function normalizeCode(raw: string | null): string {
  return (raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function formatCode(clean: string): string {
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

function Status({ title, message, ok, action }: {
  title: string;
  message: string;
  ok?: boolean;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <SiteSignInPage bar="device sign-in" title={title}>
      <div className="signin-status">
        {ok && (
          <div className="signin-check" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 6L9 17l-5-5" />
            </svg>
          </div>
        )}
        <p className="site-p">{message}</p>
        {action && <button type="button" className="site-btn" onClick={action.onClick}>{action.label}</button>}
      </div>
    </SiteSignInPage>
  );
}

/**
 * RFC 8628 device authorization page.
 *
 * Used by remote/web Hermes installs and CLI logins that cannot receive a
 * localhost callback. Unlike `/cli-auth`, the device mints the code and the
 * owner explicitly confirms it here so an untrusted link cannot silently
 * authorize a foreign device.
 */
function DeviceAuthPage() {
  const [initialCode] = useState(() =>
    normalizeCode(new URLSearchParams(window.location.search).get("user_code")),
  );
  const [status, setStatus] = useState<"loading" | "login" | "enter" | "confirm" | "approved" | "denied" | "error">("loading");
  const [code, setCode] = useState(initialCode);
  const [input, setInput] = useState(() => formatCode(initialCode));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkSentTo, setLinkSentTo] = useState<string | null>(null);

  async function verifyCode(raw: string, fromForm: boolean) {
    const clean = normalizeCode(raw);
    if (!clean) {
      setError("enter the code shown on your device.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await authClient.device({ query: { user_code: clean } });
      if (res.error || !res.data) {
        const msg = "this code is invalid or expired. start again from your device.";
        setError(msg);
        if (!fromForm) setStatus("error");
        return;
      }
      if (res.data.status !== "pending") {
        const msg = "this sign-in code was already used. start again from your device.";
        setError(msg);
        if (!fromForm) setStatus("error");
        return;
      }
      setCode(clean);
      setStatus("confirm");
    } catch {
      const msg = "couldn't check that code. try again.";
      setError(msg);
      if (!fromForm) setStatus("error");
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    let alive = true;
    authClient.getSession().then(async (session) => {
      if (!alive) return;
      if (!session.data?.session) {
        setStatus("login");
        return;
      }
      if (!initialCode) {
        setStatus("enter");
        return;
      }
      await verifyCode(initialCode, false);
    }).catch(() => {
      if (!alive) return;
      setError("couldn't check your sign-in status. try again.");
      setStatus("error");
    });
    return () => { alive = false; };
  }, [initialCode]);

  async function onSubmitCode(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    await verifyCode(input, true);
  }

  async function decide(approve: boolean) {
    if (submitting || !code) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = approve
        ? await authClient.device.approve({ userCode: code })
        : await authClient.device.deny({ userCode: code });
      if (res.error || !res.data?.success) {
        setError(
          res.error?.error_description
            || (approve
              ? "couldn't approve this device. try again, or start over from your device."
              : "couldn't deny this request. try again."),
        );
        setSubmitting(false);
        return;
      }
      setStatus(approve ? "approved" : "denied");
    } catch {
      setError("sign-in didn't go through. try again, or start over from your device.");
      setSubmitting(false);
    }
  }

  if (status === "login") {
    const returnQuery = initialCode ? `?user_code=${encodeURIComponent(formatCode(initialCode))}` : "";
    return (
      <SiteSignInPage
        bar="device sign-in"
        title="sign in to index"
        meta={<p className="site-p">sign in here to finish connecting your device.</p>}
      >
        <SiteSignInCard
          bar="sign in"
          sentTo={linkSentTo}
          sentNote="open the link in the email to finish signing in. it expires in 10 minutes."
          callbackURL={`${window.location.origin}/device${returnQuery}`}
          onAuthenticated={() => window.location.reload()}
          onMagicLinkSent={setLinkSentTo}
          onBack={() => setLinkSentTo(null)}
        />
      </SiteSignInPage>
    );
  }

  if (status === "enter") {
    return (
      <SiteSignInPage
        bar="device sign-in"
        title="connect your device"
        meta={<p className="site-p">enter the code shown on your device to sign it into your index account.</p>}
      >
        <SiteSignInPanel bar="device code">
          <form onSubmit={onSubmitCode} className="signin-card__body--stack">
            <input
              type="text"
              className="av-input signin-code-input"
              placeholder="ABCD-EFGH"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={submitting}
            />
            {error && <p role="alert" className="signin-error">{error}</p>}
            <div className="signin-actions">
              <button type="submit" className="site-btn" disabled={submitting}>
                {submitting ? "checking…" : "continue"}
              </button>
            </div>
          </form>
        </SiteSignInPanel>
      </SiteSignInPage>
    );
  }

  if (status === "confirm") {
    return (
      <SiteSignInPage bar="device sign-in" title="approve this device">
        <SiteSignInPanel bar="device code">
          <p className="signin-code" aria-label="Device code">{formatCode(code)}</p>
          <p className="site-p">
            confirm this code matches what you see on your device, then approve to connect it to your index account.
          </p>
          {error && <p role="alert" className="signin-error">{error}</p>}
          <div className="signin-actions signin-actions--sticky">
            <button type="button" className="site-btn site-btn--secondary" disabled={submitting} onClick={() => decide(false)}>
              deny
            </button>
            <button type="button" className="site-btn" disabled={submitting} onClick={() => decide(true)}>
              {submitting ? "approving…" : "approve"}
            </button>
          </div>
        </SiteSignInPanel>
      </SiteSignInPage>
    );
  }

  if (status === "approved") {
    return <Status ok title="you're signed in" message="you can close this tab and go back to your device." />;
  }

  if (status === "denied") {
    return <Status title="sign-in denied" message="the device wasn't connected. you can close this tab." />;
  }

  if (status === "error") {
    return (
      <Status
        title="sign-in didn't go through"
        message={error ?? "this code isn't valid."}
        action={{
          label: "enter a code",
          onClick: () => {
            setError(null);
            setInput("");
            setStatus("enter");
          },
        }}
      />
    );
  }

  return <Status title="checking code" message="connecting to your account…" />;
}

export const Component = DeviceAuthPage;
