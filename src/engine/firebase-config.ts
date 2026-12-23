/**
 * Firebase web app config for project backsolve-c01af (app backsolve-web).
 * These values identify the project to Google; they are not secrets. What
 * protects the Gemini key is that it never leaves Google's side and that App
 * Check (reCAPTCHA Enterprise) is meant to limit calls to this site; today it
 * is in monitoring mode with no site key, so only the shared free-tier quota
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
 * reCAPTCHA Enterprise site key for App Check. Empty until the key is created
 * and registered in the Firebase console; with no key the engine runs without
 * App Check (monitor mode on the server side only).
 */
export const RECAPTCHA_ENTERPRISE_SITE_KEY: string = '';
