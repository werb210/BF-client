// BF_PHONE_OTP_INLINE_v31 — Block 31
// Inline OTP form with three new properties vs v29:
//   1. /api/public/application/start is called WITHOUT Authorization header
//      and WITHOUT credentials. The endpoint is public; sending an Auth
//      header forced a CORS preflight that stalled, leaving the form stuck
//      on "Starting...".
//   2. AbortController with a 15s ceiling on every fetch. Hangs become
//      visible errors that let the user retry.
//   3. Auto-submit: once the user types 6 digits in the code field, we
//      verifyAndStart() automatically — no second button press.
import React, { useState, useEffect, useRef } from 'react';
import { setApplicationToken } from "@/auth/applicationToken";
import { useNavigate } from 'react-router-dom';
import QuickSignIn from './QuickSignIn'; // BF_CLIENT_ONE_SIGN_IN_v737
import { clearToken, getToken, setToken } from '@/auth/token';
import { signInOnly } from '@/lib/platform'; // BF_CLIENT_IOS_SIGN_IN_ONLY_v1 // BF_CLIENT_SIGNIN_LOOKUP_TOKEN_v742 - getToken
// BF_CLIENT_OTP_ATTRIBUTION_v1
import { getAttribution } from '@/lib/attribution';
import { openExternal } from "@/native/openExternal"; // BF_CLIENT_v805_PHONE_FIXES - Terms and Privacy open in the in-app browser
import { SMS_UPDATES_CONSENT_TEXT } from "@/lib/smsUpdatesConsent"; // BF_CLIENT_v809_SMS_UPDATES_CONSENT
import { trackUsage } from "@/lib/appUsage"; // BF_CLIENT_v811_APP_USAGE

const API_BASE =
  ((import.meta as any).env?.VITE_API_URL) || 'https://server.boreal.financial';

type Phase = 'phone' | 'code' | 'submitting' | 'noaccount'; // BF_CLIENT_IOS_SIGN_IN_ONLY_v1

function tenDigits(raw: string): string {
  const d = (raw || '').replace(/\D+/g, '');
  if (d.length === 11 && d.startsWith('1')) return d.slice(1);
  if (d.length > 10) return d.slice(-10);
  return d;
}

function formatDisplay(raw: string): string {
  const d = tenDigits(raw);
  if (d.length === 0) return '';
  if (d.length <= 3) return '(' + d;
  if (d.length <= 6) return '(' + d.slice(0, 3) + ') ' + d.slice(3);
  return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6, 10);
}

function toE164(raw: string): string | null {
  const d = tenDigits(raw);
  if (d.length !== 10) return null;
  return '+1' + d;
}

// Fetch wrapper that hard-aborts after `timeoutMs` and surfaces a clean error.
async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number, phaseTag: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // eslint-disable-next-line no-console
    console.log('[otp] ' + phaseTag + '.send', { url: input });
    const res = await fetch(input, { ...init, signal: controller.signal });
    // eslint-disable-next-line no-console
    console.log('[otp] ' + phaseTag + '.status', { status: res.status });
    return res;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      // eslint-disable-next-line no-console
      console.warn('[otp] ' + phaseTag + '.timeout', { ms: timeoutMs });
      throw new Error('Network is taking too long. Please try again.');
    }
    // eslint-disable-next-line no-console
    console.warn('[otp] ' + phaseTag + '.error', { msg: err?.message });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// BF_CLIENT_OTP_GUARD_MESSAGES_v741 - codes whose server message is shown as-is on the sign-in screen:
// landline / not a real number (BF-Server v771), outside Canada/US and too many codes (BF-Server v772).
const SERVER_MESSAGE_CODES = ['landline_number', 'invalid_number', 'unsupported_country', 'otp_phone_daily_limit', 'otp_busy'];

export default function PhoneOTPInline() {
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>('phone');
  const [phoneDisplay, setPhoneDisplay] = useState<string>('');
  const [code, setCode] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [phoneE164, setPhoneE164] = useState<string>('');
  const [smsUpdates, setSmsUpdates] = useState<boolean>(false); // BF_CLIENT_v809_SMS_UPDATES_CONSENT - never pre-ticked

  // Guard against double-fire when auto-submit and user click race.
  const submittingRef = useRef<boolean>(false);
  // BF_CLIENT_BLOCK_v77_OTP_PHONE_AUTOFORWARD_v1 — remember which
  // phone digits we already sent a code to, so the phone-stage
  // auto-fire effect does not re-send when the user returns to
  // the phone stage without changing the number. Mirrors v325
  // (BI-Website NewApplication.tsx + LenderLogin.tsx).
  const sentForDigitsRef = useRef<string | null>(null);
  // BF_OTP_AUTOSUBMIT_ONCE_v32 — remember which exact code we already auto-fired
  // for. After a failed attempt the catch block restores phase=='code' while
  // `code` is still the same string, which previously re-triggered the effect
  // and hammered /api/auth/otp/verify with the same single-use code (401 flood).
  const autoSubmittedCodeRef = useRef<string | null>(null);

  async function sendCode(): Promise<void> {
    setError(null);
    const e164 = toE164(phoneDisplay);
    if (!e164) {
      setError('Please enter a valid 10-digit phone number.');
      return;
    }
    setPhoneE164(e164);
    setBusy(true);
    try {
      // eslint-disable-next-line no-console
      // BF_CLIENT_BLOCK_v51_OTP_LONGER_TIMEOUT_v1
      // Azure App Service cold-start can take 30-45s on first hit after idle.
      // 15s was too tight and produced "Network is taking too long" errors
      // even though the server eventually responded. The real fix is
      // Always-On on the BF-Server App Service; this is the client-side
      // safety net so a cold-start never blocks an applicant.
      const OTP_START_TIMEOUT_MS = 60000;

      // BF_CLIENT_v823_SMS_CODE - Android: listen for the code text before it is sent; one tap fills it in (and the
      // 6-digit auto-submit below signs in).
      void import('../native/smsCode').then(async (m) => {
        const smsCode = await m.waitForSmsCode();
        if (smsCode) setCode(smsCode);
      }).catch((): void => undefined);

      const res = await fetchWithTimeout(
        API_BASE + '/api/auth/otp/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ phone: e164, channel: 'sms' }),
        },
        OTP_START_TIMEOUT_MS,
        'start',
      );
      if (!res.ok) {
        const body = await res.text().catch(() => String(res.status));
        // eslint-disable-next-line no-console
        console.warn('[otp] start.fail', { status: res.status });
        // BF_CLIENT_OTP_START_MESSAGE_v740 - the server says why a number cannot get a code (a landline, or a number
        // that does not exist); show that instead of the generic line.
        let serverMessage = '';
        try { const parsed = JSON.parse(body); if (parsed && SERVER_MESSAGE_CODES.includes(String(parsed.error)) && typeof parsed.message === 'string') serverMessage = parsed.message; } catch { /* not JSON */ }
        throw new Error(serverMessage || 'Could not send code. Please double-check your number and try again.');
      }
      // eslint-disable-next-line no-console
      console.log('[otp] start.ok');
      autoSubmittedCodeRef.current = null; // BF_OTP_AUTOSUBMIT_ONCE_v32 — fresh code, allow auto-submit
      // BF_CLIENT_BLOCK_v77 — record the digits we just sent to so the
      // phone-auto-fire useEffect bails on the next render if nothing
      // changed (handles the user clicking back to the phone stage).
      {
        const d = (e164 || '').replace(/\D/g, '');
        sentForDigitsRef.current = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
      }
      setPhase('code');
    } catch (err: any) {
      setError(err?.message || 'Failed to send code');
    } finally {
      setBusy(false);
    }
  }

  async function verifyAndStart(): Promise<void> {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setError(null);
    if (!/^\d{4,8}$/.test(code.trim())) {
      setError('Enter the code you received.');
      submittingRef.current = false;
      return;
    }
    if (!phoneE164) {
      setError('Phone number missing — start over.');
      setPhase('phone');
      submittingRef.current = false;
      return;
    }
    setBusy(true);
    setPhase('submitting');
    try {
      // 1. Verify the OTP.
      // eslint-disable-next-line no-console
      const verifyRes = await fetchWithTimeout(
        API_BASE + '/api/auth/otp/verify',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          // BF_CLIENT_INLINE_OTP_CLIENT_v346 - the landing page's own sign-in. Without
          // userType the server treats a phone that is also a staff user as staff and
          // mints a staff token, which the client app then can't use for Face ID.
          // BF_CLIENT_v809_SMS_UPDATES_CONSENT - the "Text me updates" choice is saved when the code checks out.
          body: JSON.stringify({ phone: phoneE164, code, userType: 'client', sms_updates_consent: smsUpdates === true }),
        },
        15000,
        'verify',
      );
      const verifyBody = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok) {
        throw new Error((verifyBody as any)?.message || 'Code is incorrect');
      }
      const jwt =
        (verifyBody as any)?.token ??
        (verifyBody as any)?.jwt ??
        (verifyBody as any)?.data?.token;
      // BF_CLIENT_OTP_INLINE_STORAGE_SAFE_v1 — store the OTP JWT via setToken(), which
      // sets the in-memory token FIRST and then tries localStorage in a try/catch. Writing
      // localStorage directly meant a storage-blocking browser lost the token entirely, so
      // the very next guarded route (RequireOTP -> hasToken()) bounced the just-authenticated
      // client back to /otp — the login loop.
      if (jwt) {
        setToken(String(jwt));
      }
      trackUsage("sign_in", { method: "code" }); // BF_CLIENT_v811_APP_USAGE
      // BF_CLIENT_ONE_SIGNIN_ONLY_v743 - moved here from the old OtpPage (deleted): it was the only place these ran, and
      // it stopped being used when this became the one sign-in screen (v737).
      //  - verified_phone: Step 1 pre-fills from the Capital Readiness check by phone, and drafts are filed under it.
      //  - Clarity: tag the session recording with the phone so staff can find it from the CRM record.
      //  - drafts: adopt anything typed before signing in, and drop the old unscoped keys shared by everyone on this device.
      try { sessionStorage.setItem('verified_phone', phoneE164); } catch { /* storage unavailable */ } // BF_CLIENT_v789_ANALYTICS_GATES - never sent to Clarity
      try {
        const { adoptAnonDrafts, currentDraftScope, purgeLegacyDrafts } = await import('@/client/autosave');
        purgeLegacyDrafts();
        adoptAnonDrafts(currentDraftScope());
      } catch { /* never let draft housekeeping block a successful sign-in */ }
      // eslint-disable-next-line no-console
      console.log('[otp] verify.ok', { hasJwt: !!jwt });

      const hasSubmitted =
        (verifyBody as any)?.hasSubmittedApplication === true ||
        (verifyBody as any)?.data?.hasSubmittedApplication === true;
      const submittedApplicationId =
        (verifyBody as any)?.submittedApplicationId ??
        (verifyBody as any)?.data?.submittedApplicationId ??
        null;
      if (hasSubmitted && typeof submittedApplicationId === 'string' && submittedApplicationId.length > 0) {
        try {
          setApplicationToken(submittedApplicationId);
          localStorage.removeItem('bf_application_pending_submit');
        } catch { /* storage blocked — token already in memory via setToken */ }
        // eslint-disable-next-line no-console
        console.log('[otp] route.miniportal', { submittedApplicationId });
        navigate('/application/' + submittedApplicationId);
        return;
      }

      // BF_CLIENT_ONE_SIGN_IN_v737 - look for the client's existing application BEFORE minting a new one; minting
      // first left an empty draft behind every time a returning client signed in.
      // v163: route to mini-portal if the phone already has a non-draft
      // application. Falls through to /apply/step-1 on lookup failure so
      // OTP success isn't blocked by an API hiccup.
      try {
        const lookup = await fetchWithTimeout(
          (import.meta.env.VITE_API_BASE_URL || '') + '/api/client/applications/by-phone',
          // BF_CLIENT_SIGNIN_LOOKUP_TOKEN_v742 - read the token where setToken() keeps it. This read the old 'auth_token' key,
          // which setToken() deletes, so the lookup always went out with no token, got a 401, and every sign-in made a new
          // blank application instead of opening the client's existing one.
          { method: 'GET', headers: { Authorization: 'Bearer ' + (getToken() ?? '') } },
          5000,
          'by-phone',
        );
        if (lookup.ok) {
          const lb = await lookup.json().catch(() => ({} as any));
          if (lb?.found && lb?.application?.id) {
            // eslint-disable-next-line no-console
            console.log('[otp] existing.application.found', { id: lb.application.id, state: lb.application.pipeline_state });
            navigate('/application/' + String(lb.application.id)); // BF_CLIENT_ONE_SIGN_IN_v737 - /portal/<id> is not a route
            return;
          }
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('[otp] by-phone lookup failed; falling through to wizard', e);
      }
      // BF_CLIENT_IOS_SIGN_IN_ONLY_v1 - the iPhone app opens existing files only. An unfinished file the client already
      // has (started on the website, made by an advisor, or sent by a broker) still opens; a number with nothing on
      // file is told to contact their advisor, and no new account or application is made in the app.
      if (signInOnly()) {
        let hasFile = false;
        try {
          const any = await fetchWithTimeout(
            (import.meta.env.VITE_API_BASE_URL || '') + '/api/client/applications/by-phone?includeDrafts=true',
            { method: 'GET', headers: { Authorization: 'Bearer ' + (getToken() ?? '') } },
            5000,
            'by-phone-drafts',
          );
          if (any.ok) {
            const ab = await any.json().catch(() => ({} as any));
            hasFile = Boolean(ab?.found || (Array.isArray(ab?.applications) && ab.applications.length > 0));
          }
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn('[otp] draft lookup failed (iOS sign-in only)', e);
        }
        if (!hasFile) {
          try { clearToken(); } catch { /* nothing to clear */ }
          setPhase('noaccount');
          return;
        }
      }
      // 2. Mint the application row. PUBLIC endpoint — DO NOT send
      // Authorization or credentials. Doing so triggers a CORS preflight
      // that the public endpoint isn't configured to satisfy, and the call
      // hangs indefinitely (the bug Block 31 was created to fix).
      const startRes = await fetchWithTimeout(
        API_BASE + '/api/public/application/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // No credentials, no Authorization. Endpoint is public.
          // BF_CLIENT_BLOCK_v130b_STEP5_SCROLL_AND_OTP_PHONE_CLAIM_v1 — (B)
          // Field name MUST be readiness_phone — not phone — to match the
          // server schema in routes/publicApplication.ts (StartSchema).
          // zod strips unknown keys silently; the previous "phone" payload
          // never reached the phone-claim code path, so the server fell
          // through to create_blank_application and minted a fresh app
          // instead of claiming the website's draft (the row v134's
          // submitCreditReadiness now correctly creates with
          // metadata.readiness_phone). This rename activates the claim
          // path so the wizard receives the same uuid the staff portal
          // already sees.
          // BF_CLIENT_OTP_ATTRIBUTION_v1 - this is the call that actually mints
          // the application row. Step1_KYC builds the same request and does
          // attach attribution, but the wizard mounts after this has already
          // created the row, so its copy never takes effect. Without this the
          // gclid captured on boreal.financial and carried across the domain
          // hop was discarded at the last step, and every application - 52 of
          // them - was recorded as coming from nowhere.
          body: JSON.stringify({
            source: 'client_direct',
            readiness_phone: phoneE164,
            ...(() => {
              try {
                const attr = getAttribution();
                return attr && Object.keys(attr).length ? { attribution: attr } : {};
              } catch {
                // Attribution must never block a login.
                return {};
              }
            })(),
          }),
        },
        15000,
        'mint',
      );
      const startBody = await startRes.json().catch(() => ({}));
      if (!startRes.ok) {
        // eslint-disable-next-line no-console
        console.warn('[otp] mint.fail', { status: startRes.status });
        throw new Error((startBody as any)?.message || ('Could not start application: ' + startRes.status));
      }
      const appToken =
        (startBody as any)?.applicationToken ??
        (startBody as any)?.applicationId ??
        (startBody as any)?.id ??
        (startBody as any)?.data?.applicationToken ??
        (startBody as any)?.data?.applicationId ??
        (startBody as any)?.data?.id;
      if (!appToken) {
        throw new Error('Application start response missing token');
      }
      trackUsage("application_started"); // BF_CLIENT_v811_APP_USAGE
      try {
        setApplicationToken(String(appToken));
        localStorage.removeItem('bf_application_pending_submit');
      } catch { /* storage blocked — token already in memory via setToken */ }
      try {
        const { reconcileWithBootToken } = await import("../state/useApplicationStore");
        reconcileWithBootToken();
      } catch { /* defensive — don't block OTP on store errors */ }
      // BF_CLIENT_WIZARD_TOKEN_RECONCILE_v58_OTP_ANCHOR
      // eslint-disable-next-line no-console
      // BF_CLIENT_BLOCK_v523_BROKER_IMPORT
      const brokerStart = (startBody as any)?.data ?? startBody;
      if (brokerStart?.brokerImport) {
        try {
          const { applyBrokerImport } = await import("../wizard/brokerPrefill");
          applyBrokerImport(String(appToken), brokerStart.brokerPrefill ?? null, brokerStart.brokerName ?? null);
        } catch (e) { console.warn('[otp] broker prefill failed; opening the wizard anyway', e); }
        navigate('/apply/step-1');
        return;
      }

      navigate('/apply/step-1');
    } catch (err: any) {
      setPhase('code');
      setError(err?.message || 'Something went wrong');
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  }

  // BF_CLIENT_v823_SMS_CODE - stop listening for the code text when this screen goes away.
  useEffect(() => () => { void import('../native/smsCode').then((m) => m.cancelSmsCode()).catch((): void => undefined); }, []);

  // BF_OTP_AUTOSUBMIT_v31 + BF_OTP_AUTOSUBMIT_ONCE_v32 — auto-fire
  // verifyAndStart when the user finishes typing the 6-digit OTP, but only
  // once per unique code value. After a failed attempt phase is restored to
  // 'code' while `code` is unchanged — without this guard the effect would
  // re-fire and burn through Twilio Verify with the same single-use digits.
  useEffect(() => {
    if (phase !== 'code') return;
    if (busy) return;
    const trimmed = code.trim();
    if (!/^\d{6}$/.test(trimmed)) return;
    if (autoSubmittedCodeRef.current === trimmed) return;
    autoSubmittedCodeRef.current = trimmed;
    void verifyAndStart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, phase]);

  // BF_CLIENT_BLOCK_v77_OTP_PHONE_AUTOFORWARD_v1
  // Auto-fire sendCode the moment the applicant has typed a full NANPA
  // phone (10 digits, or 11 with leading 1) -- matches BF-Website /
  // BI-Website behaviour. Guarded by sentForDigitsRef so returning to
  // the phone stage doesn't trigger a re-send (the v325 loop bug).
  useEffect(() => {
    if (phase !== 'phone') return;
    if (busy) return;
    const digits = (phoneDisplay || '').replace(/\D/g, '');
    const normalized =
      digits.length === 10 ? digits :
      digits.length === 11 && digits.startsWith('1') ? digits.slice(1) :
      '';
    if (!normalized) return;
    if (sentForDigitsRef.current === normalized) return;
    void sendCode();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneDisplay, phase]);

  const legalLink = (href: string, label: string) => (
    <a href={href} target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); void openExternal(e.currentTarget.href); }} style={{ color: '#1E3A8A' }}>{label}</a>
  );
  // BF_CLIENT_v809_SMS_UPDATES_CONSENT - the optional, unticked "Text me updates" box, right next to its disclosure.
  const smsUpdatesBox = (
    <label data-testid="sms-updates-consent" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginTop: 2, marginBottom: 14, fontSize: "var(--bf-text-label)", color: '#334155', lineHeight: 1.45, textAlign: 'left', cursor: 'pointer' }}>
      <input
        type="checkbox"
        checked={smsUpdates}
        onChange={(e) => setSmsUpdates(e.target.checked)}
        disabled={phase === 'submitting'}
        data-testid="sms-updates-consent-checkbox"
        style={{ width: 18, height: 18, marginTop: 1, flex: '0 0 auto' }}
      />
      <span>{SMS_UPDATES_CONSENT_TEXT}</span>
    </label>
  );
  // BF_CLIENT_SMS_DISCLOSURE_v690 + v809 - the sign-in code itself; texts about the application need the box above.
  const signInCodeNote = (
    <p data-testid="sms-disclosure" style={{ fontSize: "var(--bf-text-caption)", color: '#64748b', marginTop: 10, marginBottom: 0, textAlign: 'center', lineHeight: 1.5 }}>
      We&apos;ll text a one-time sign-in code to this number. Message and data rates may apply. See our{' '}
      {legalLink('https://www.boreal.financial/terms', 'Terms')} and{' '}
      {legalLink('https://www.boreal.financial/privacy', 'Privacy Policy')}.
    </p>
  );

  return (
    <div
      style={{
        background: '#fff',
        border: '1px solid #e2e8f0',
        borderRadius: 12,
        padding: 24,
        boxShadow: '0 4px 12px rgba(15,23,42,0.06)',
      }}
    >
      {phase === 'noaccount' && (
        <div data-testid="otp-no-account" style={{ color: '#0f172a' }}>
          <p style={{ fontSize: 18, fontWeight: 700, margin: '0 0 8px' }}>We couldn&apos;t find a Boreal Financial file for this number.</p>
          <p style={{ fontSize: "var(--bf-text-body-sm)", color: '#334155', margin: '0 0 16px', lineHeight: 1.5 }}>
            This app is for clients who already work with a Boreal Financial advisor. If you do, sign in with the mobile number
            your advisor has on file, or call us at (866) 631-8939.
          </p>
          <button type="button" onClick={() => { setError(null); setCode(''); setPhase('phone'); }}
            style={{ width: '100%', padding: '14px 20px', fontSize: 17, fontWeight: 700, background: '#1E3A8A', color: '#fff', border: 0, borderRadius: 8, cursor: 'pointer' }}>
            Try another number
          </button>
        </div>
      )}
      {phase === 'phone' && (
        <>
          <QuickSignIn />
          <label style={{ display: 'block', fontSize: "var(--bf-text-body-sm)", color: '#334155', marginBottom: 6 }}>
            Mobile phone number
          </label>
          <input
            type="tel"
            inputMode="tel"
            name="tel"
            autoComplete="tel"
            placeholder="(555) 000-0000"
            value={phoneDisplay}
            onChange={(e) => setPhoneDisplay(formatDisplay(e.target.value))}
            onKeyDown={(e) => { if (e.key === 'Enter' && !busy) { void sendCode(); } }}
            style={{
              width: '100%', padding: '12px 14px', fontSize: 16,
              border: '1px solid #cbd5e1', borderRadius: 8, marginBottom: 12,
              boxSizing: 'border-box',
            }}
          />
          {error && <div role="alert" style={{ color: '#b91c1c', fontSize: "var(--bf-text-label)", marginBottom: 8 }}>{error}</div>}
          {/* BF_CLIENT_v815_CONSENT_ABOVE_BUTTON - the optional "Text me updates" box sits under the phone number,
              above "Start Your Application", so it is seen before the button is tapped. */}
          {smsUpdatesBox}
          <button
            type="button"
            disabled={busy}
            onClick={sendCode}
            style={{
              /* BF_CLIENT_BLOCK_v_LANDING_BUTTON_BRAND_BLUE_v1 — was amber #f59e0b */
              width: '100%', padding: '14px 20px', fontSize: 17, fontWeight: 700,
              background: '#1E3A8A', color: '#fff', border: 0, borderRadius: 8,
              cursor: busy ? 'wait' : 'pointer',
            }}
          >
            {busy ? 'Sending…' : (signInOnly() ? 'Send my sign-in code →' : 'Start Your Application →')}
          </button>
          {signInCodeNote}
        </>
      )}

      {(phase === 'code' || phase === 'submitting') && (
        <>
          <label style={{ display: 'block', fontSize: "var(--bf-text-body-sm)", color: '#334155', marginBottom: 6 }}>
            Enter the code we sent to {phoneDisplay}
          </label>
          {/* BF_OTP_AUTOFILL_v341 — autoComplete="one-time-code" + inputMode="numeric"
              are REQUIRED for the iOS / Chrome SMS-autofill bubble to fire. A prior change
              removed them (mistaking them for the cause); their ABSENCE is what suppressed
              the bubble. Do not remove these attributes. */}
          <input
            type="text"
            name="otp"
            autoComplete="one-time-code"
            inputMode="numeric"
            placeholder="Enter code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D+/g, '').slice(0, 6))}
            maxLength={6}
            disabled={busy}
            style={{
              width: '100%', padding: '12px 14px', fontSize: 18,
              border: '1px solid #cbd5e1', borderRadius: 8, marginBottom: 12,
              textAlign: 'center', boxSizing: 'border-box',
            }}
          />
          {error && <div role="alert" style={{ color: '#b91c1c', fontSize: "var(--bf-text-label)", marginBottom: 8 }}>{error}</div>}
          <button
            type="button"
            disabled={busy}
            onClick={verifyAndStart}
            style={{
              /* BF_CLIENT_BLOCK_v_LANDING_BUTTON_BRAND_BLUE_v1 — was amber #f59e0b */
              width: '100%', padding: '14px 20px', fontSize: 17, fontWeight: 700,
              background: '#1E3A8A', color: '#fff', border: 0, borderRadius: 8,
              cursor: busy ? 'wait' : 'pointer',
            }}
          >
            {phase === 'submitting' ? 'Starting…' : 'Verify & Continue →'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => { setPhase('phone'); setCode(''); setError(null); submittingRef.current = false; autoSubmittedCodeRef.current = null; /* BF_OTP_AUTOSUBMIT_ONCE_v32 */ }}
            style={{
              marginTop: 10, background: 'transparent', border: 0,
              color: '#1e3a8a', fontSize: "var(--bf-text-label)", cursor: 'pointer', padding: 0,
              display: 'block', marginLeft: 'auto', marginRight: 'auto',
            }}
          >
            ← Use a different number
          </button>
          <p style={{ fontSize: "var(--bf-text-help)", color: '#64748b', marginTop: 10, marginBottom: 0, textAlign: 'center' }}>
            Code arrives automatically — we&apos;ll continue once you finish typing.
          </p>
          {/* BF_CLIENT_v809_SMS_UPDATES_CONSENT - still choosable here: the code is sent as soon as 10 digits are typed. */}
          <div style={{ marginTop: 14 }}>{smsUpdatesBox}</div>
        </>
      )}
    </div>
  );
}
