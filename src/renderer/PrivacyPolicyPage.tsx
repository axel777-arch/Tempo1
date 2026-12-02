import { ArrowLeft, Check, Copy, ExternalLink, Shield } from "lucide-react";
import { useState } from "react";
import { isDesktopRuntime } from "./webBridge";

export function PrivacyPolicyPage({ onBack }: { onBack: () => void }) {
  const [copied, setCopied] = useState(false);
  const publicUrl =
    !isDesktopRuntime && typeof window !== "undefined"
      ? `${window.location.origin}/privacy`
      : null;

  const copyUrl = async () => {
    if (!publicUrl || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access denied.
    }
  };

  return (
    <section className="content-page privacy-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">LEGAL &amp; GOOGLE OAUTH BRANDING</div>
          <h1>Privacy Policy</h1>
          <p>Effective Date: December 2, 2026 · How TEMPO handles optional Google Sign-In and local workspace data.</p>
        </div>
        <button type="button" className="secondary-button" onClick={onBack}>
          <ArrowLeft size={15} />Back to Profile
        </button>
      </div>

      {publicUrl && (
        <div className="privacy-url-card">
          <div>
            <span className="eyebrow">GOOGLE CLOUD CONSOLE URL</span>
            <strong>{publicUrl}</strong>
          </div>
          <div className="privacy-url-actions">
            <button type="button" className="secondary-button" onClick={() => void copyUrl()}>
              {copied ? <><Check size={14} />Copied</> : <><Copy size={14} />Copy URL</>}
            </button>
            <a className="outline-button" href="/privacy.html" target="_blank" rel="noreferrer">
              Open public page <ExternalLink size={13} />
            </a>
          </div>
        </div>
      )}

      <div className="privacy-sections">
        <section className="privacy-card">
          <h2><Shield size={16} /> 1. Overview &amp; Local-First Storage</h2>
          <p>
            TEMPO is designed with a local-first architecture. Your tasks, notes, schedules, focus sessions,
            timer history, and settings stay stored locally on your own device (in SQLite on TEMPO Desktop,
            or browser <code>localStorage</code> on the Web app).
          </p>
        </section>

        <section className="privacy-card">
          <h2>2. Information Accessed via Google Sign-In</h2>
          <p>
            Connecting a Google account is completely optional and handled via Supabase Authentication using
            minimal identity scopes (<code>openid</code>, <code>email</code>, <code>profile</code>). When you
            sign in, TEMPO receives only:
          </p>
          <ul>
            <li>Your email address</li>
            <li>Your display name and avatar URL (as provided by Google)</li>
            <li>Your authentication account identifier and session tokens</li>
          </ul>
          <p>
            TEMPO does not read or request access to your Gmail messages, Google Drive files, Google Calendar
            events, or Contacts.
          </p>
        </section>

        <section className="privacy-card">
          <h2>3. How Information Is Used</h2>
          <ul>
            <li>To authenticate your session and display your signed-in account in the Profile view.</li>
            <li>To reflect account sign-in status in the workspace Admin Console when enabled.</li>
            <li>TEMPO never sells, rents, or uses your personal data or Google user data for advertisements.</li>
          </ul>
        </section>

        <section className="privacy-card">
          <h2>4. Google API Services User Data Policy</h2>
          <p>
            TEMPO&apos;s use of information received from Google APIs adheres to the{" "}
            <a
              className="profile-privacy-link"
              href="https://developers.google.com/terms/api-services-user-data-policy"
              target="_blank"
              rel="noreferrer"
            >
              Google API Services User Data Policy
            </a>
            , including the Limited Use requirements. Data is never transferred to third parties except
            authentication infrastructure (Supabase) strictly required to establish your login session.
          </p>
        </section>

        <section className="privacy-card">
          <h2>5. Retention, Deletion &amp; Revocation</h2>
          <ul>
            <li>Sign out anytime from <strong>Profile &rarr; Sign out</strong> to remove local session tokens.</li>
            <li>Delete all tasks and history anytime from <strong>Settings &rarr; Clear task data</strong>.</li>
            <li>
              Revoke Google OAuth access anytime in your{" "}
              <a
                className="profile-privacy-link"
                href="https://myaccount.google.com/permissions"
                target="_blank"
                rel="noreferrer"
              >
                Google Account Permissions
              </a>
              .
            </li>
          </ul>
        </section>

        <section className="privacy-card">
          <h2>6. Children&apos;s Privacy &amp; Updates</h2>
          <p>
            TEMPO is not directed to children under 13 and does not knowingly collect personal information
            from children. Updates to this policy will be reflected by the effective date above.
          </p>
        </section>
      </div>
    </section>
  );
}
