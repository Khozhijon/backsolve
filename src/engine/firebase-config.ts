/**
 * Firebase web app config for project backsolve-c01af (app backsolve-web).
 * These values identify the project to Google; they are not secrets. What
 * protects the Gemini key is that it never leaves Google's side and that App
 * Check (reCAPTCHA Enterprise) limits calls to this site once Google enforces
 * it (21 Jan 2027); until then it only monitors, and the shared free-tier quota
 * limits use of the public key (see docs/ARCHITECTURE.md).
 */
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCHLbakCW5JvLnsVTxDEJeSIxNQEr6hk3I',
  authDomain: 'backsolve-c01af.firebaseapp.com',
  projectId: 'backsolve-c01af',
  storageBucket: 'backsolve-c01af.firebasestorage.app',
  messagingSenderId: '341767985977',
  appId: '1:341767985977:web:41b74a62313f26fbc8e6e8',
} as const;

/**
 * reCAPTCHA Enterprise site key for App Check (public, score-based, allowed
 * only on khozhijon.github.io; registered in the Firebase console). With an
 * empty string the engine runs without App Check.
 */
export const RECAPTCHA_ENTERPRISE_SITE_KEY: string = '6Lc7oVIuAAAAAMs5PMrzio7Uo214iPMcWDa7_ft0';
