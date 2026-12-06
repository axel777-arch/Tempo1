import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { User } from "@supabase/supabase-js";
import { Eye, EyeOff, KeyRound, Lock, MailCheck, RefreshCw, ShieldAlert, UserCheck, X } from "lucide-react";
import { checkUsernameAvailability } from "./profileDb";
import {
  formatLockoutRemaining,
  getCredentialFailedAttempts,
  getCredentialLockoutUntil,
  getStoredUserCredentials,
  isValidSixDigitCode,
  isValidUsername,
  MAX_ADMIN_PASSCODE_ATTEMPTS,
} from "./security";

export function AuthSecurityModal({
  user,
  emailVerified,
  defaultUsername = "",
  otpSending,
  otpCooldownSecs,
  otpSent,
  authError,
  interfaceScale,
  onSendOtp,
  onVerifyOtp,
  onCreateCredentials,
  onVerifyCredentials,
  onSignOut,
}: {
  user: User;
  emailVerified: boolean;
  defaultUsername?: string;
  otpSending: boolean;
  otpCooldownSecs: number;
  otpSent: boolean;
  authError: string;
  interfaceScale: number;
  onSendOtp: () => Promise<void>;
  onVerifyOtp: (code: string) => Promise<void>;
  onCreateCredentials: (username: string, password: string) => Promise<void>;
  onVerifyCredentials: (username: string, password: string) => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const existingCredentials = getStoredUserCredentials(user);
  const email = user.email ?? "";
  const lockoutUntil = getCredentialLockoutUntil(email);
  const [otpCode, setOtpCode] = useState("");
  const [username, setUsername] = useState(() =>
    !existingCredentials ? defaultUsername.trim().replace(/\s+/g, ".").slice(0, 32) : "",
  );
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const otpInputRef = useRef<HTMLInputElement>(null);
  const usernameInputRef = useRef<HTMLInputElement>(null);

  const failedAttempts = getCredentialFailedAttempts(email);
  const attemptsRemaining = Math.max(0, MAX_ADMIN_PASSCODE_ATTEMPTS - failedAttempts);

  useEffect(() => {
    setLocalError("");
    if (!emailVerified) {
      window.setTimeout(() => otpInputRef.current?.focus(), 0);
    } else {
      window.setTimeout(() => usernameInputRef.current?.focus(), 0);
    }
  }, [emailVerified]);

  const handleOtpSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const clean = otpCode.replace(/\D/g, "").slice(0, 6);
    if (!isValidSixDigitCode(clean)) {
      setLocalError("Enter the 6-digit verification code sent to your email.");
      return;
    }
    setLocalError("");
    setSubmitting(true);
    try {
      await onVerifyOtp(clean);
      setOtpCode("");
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "Invalid or expired verification code.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCredentialSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLocalError("");
    const cleanUser = username.trim();
    if (!existingCredentials) {
      if (!isValidUsername(cleanUser)) {
        setLocalError("Username must be 3-32 characters (letters, numbers, ., _, or -).");
        return;
      }
      if (password.length < 6) {
        setLocalError("Password must be at least 6 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setLocalError("Passwords do not match.");
        return;
      }
      setSubmitting(true);
      try {
        const availability = await checkUsernameAvailability(cleanUser, user.id, user.email);
        if (!availability.available) {
          setLocalError(availability.reason || "That username is already taken.");
          return;
        }
        await onCreateCredentials(cleanUser, password);
      } catch (error) {
        setLocalError(error instanceof Error ? error.message : "Could not save account credentials.");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!cleanUser || !password) {
      setLocalError("Enter both your username and password.");
      return;
    }
    setSubmitting(true);
    try {
      await onVerifyCredentials(cleanUser, password);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "Verification failed.");
      setPassword("");
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = localError || authError;

  return createPortal(
    <div className="modal-backdrop auth-gate-backdrop" style={{ zoom: interfaceScale }}>
      <div className="modal-dialog auth-gate-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-gate-title">
        <div className="modal-head">
          <div>
            <div className="eyebrow">GOOGLE ACCOUNT SECURITY</div>
            <h2 id="auth-gate-title">
              {!emailVerified
                ? "Verify your email"
                : existingCredentials
                  ? "Verify username & password"
                  : "Create username & password"}
            </h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Cancel and sign out"
            title="Cancel and sign out"
            onClick={() => void onSignOut()}
          >
            <X size={16} />
          </button>
        </div>

        <div className="auth-steps-bar" aria-label="Verification steps">
          <span className="auth-step is-done">1. Google</span>
          <span className={`auth-step ${emailVerified ? "is-done" : "is-active"}`}>2. 6-digit Email Code</span>
          <span className={`auth-step ${emailVerified ? "is-active" : ""}`}>3. Username &amp; Password</span>
        </div>

        {!emailVerified ? (
          <form className="auth-gate-form" onSubmit={event => void handleOtpSubmit(event)}>
            <div className="auth-gate-banner">
              <MailCheck size={16} />
              <div>
                <strong>6-digit code required for {email || "your Google email"}</strong>
                <p>
                  {otpSent
                    ? "Check your inbox and enter the 6-digit verification code from Supabase."
                    : otpSending
                      ? "Sending a 6-digit verification code to your email..."
                      : "Click Resend code to receive your 6-digit email verification code."}
                </p>
              </div>
            </div>

            <label className="form-field">
              <span>6-digit email verification code</span>
              <input
                ref={otpInputRef}
                className="auth-code-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={otpCode}
                onChange={event => setOtpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="000000"
                required
              />
            </label>

            {displayError && (
              <div className="auth-gate-error" role="alert">
                <ShieldAlert size={14} />
                <span>{displayError}</span>
              </div>
            )}

            <p className="auth-gate-hint">
              Tip: If the email only shows a link instead of digits, include <code>{"{{ .Token }}"}</code> in your Supabase Magic Link email template.
            </p>

            <div className="auth-gate-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={otpSending || otpCooldownSecs > 0}
                onClick={() => {
                  setLocalError("");
                  void onSendOtp();
                }}
              >
                <RefreshCw size={14} />
                {otpCooldownSecs > 0 ? `Resend (${otpCooldownSecs}s)` : otpSending ? "Sending..." : "Resend code"}
              </button>
              <button type="button" className="secondary-button" onClick={() => void onSignOut()}>
                Sign out
              </button>
              <button type="submit" className="primary-button" disabled={submitting || otpCode.length !== 6}>
                <UserCheck size={14} />
                {submitting ? "Verifying..." : "Verify code"}
              </button>
            </div>
          </form>
        ) : lockoutUntil > 0 ? (
          <div className="auth-gate-form">
            <div className="auth-gate-error" role="alert">
              <Lock size={15} />
              <span>
                Too many incorrect attempts for {email}. Account login is restricted for{" "}
                {formatLockoutRemaining(lockoutUntil)}. You can still use TEMPO locally as a normal user.
              </span>
            </div>
            <div className="auth-gate-actions">
              <button type="button" className="primary-button" onClick={() => void onSignOut()}>
                Continue as local user
              </button>
            </div>
          </div>
        ) : (
          <form className="auth-gate-form" onSubmit={event => void handleCredentialSubmit(event)}>
            <div className="auth-gate-banner">
              <KeyRound size={16} />
              <div>
                <strong>
                  {existingCredentials
                    ? `Confirm TEMPO credentials for ${email}`
                    : `Finish setting up ${email}`}
                </strong>
                <p>
                  {existingCredentials
                    ? `Enter your TEMPO username and password. ${attemptsRemaining} of ${MAX_ADMIN_PASSCODE_ATTEMPTS} attempts left before a 24-hour lockout.`
                    : "Create a username and password for this account. Future logins enforce a 3-attempt, 24-hour lockout."}
                </p>
              </div>
            </div>

            <label className="form-field">
              <span>{existingCredentials ? "Username or email" : "Username (unique across TEMPO)"}</span>
              <input
                ref={usernameInputRef}
                type="text"
                autoComplete="username"
                maxLength={64}
                value={username}
                onChange={event => setUsername(event.target.value)}
                placeholder={existingCredentials ? "Enter your username or email" : "e.g. ezra.tempo"}
                required
              />
            </label>

            <label className="form-field">
              <span>Password</span>
              <div className="password-input-wrap">
                <input
                  type={showPassword ? "text" : "password"}
                  autoComplete={existingCredentials ? "current-password" : "new-password"}
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                  placeholder={existingCredentials ? "Enter password" : "Minimum 6 characters"}
                  required
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword(value => !value)}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>

            {!existingCredentials && (
              <label className="form-field">
                <span>Confirm password</span>
                <input
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={event => setConfirmPassword(event.target.value)}
                  placeholder="Re-enter password"
                  required
                />
              </label>
            )}

            {displayError && (
              <div className="auth-gate-error" role="alert">
                <ShieldAlert size={14} />
                <span>{displayError}</span>
              </div>
            )}

            <div className="auth-gate-actions">
              <button type="button" className="secondary-button" onClick={() => void onSignOut()}>
                Sign out
              </button>
              <button type="submit" className="primary-button" disabled={submitting}>
                <Lock size={14} />
                {submitting
                  ? "Checking..."
                  : existingCredentials
                    ? "Complete Sign-In"
                    : "Save & Continue"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
