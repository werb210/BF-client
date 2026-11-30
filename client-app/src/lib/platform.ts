// BF_CLIENT_CHROME_v168
// Single source of truth for "are we inside the iOS/Android shell". Capacitor
// wraps the same web build, so anything that should not appear in the app has
// to ask. Guarded so it cannot throw during SSR, tests, or a plain web load.
import { Capacitor } from "@capacitor/core";

export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

// BF_CLIENT_IOS_SIGN_IN_ONLY_v1 (Todd 2026-11-30) - App Review (guideline 3.1.1, Nov 26) asked for the account
// registration for businesses to be removed from the iPhone app. In the iOS app, sign-in is for clients who already
// have a Boreal Financial file (started on the website, by an advisor, or by a broker); new applications start on the
// website or with an advisor. The web app and Android are unchanged.
export function signInOnly(): boolean {
  try {
    return Capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
}
