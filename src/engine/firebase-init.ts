import type { Engine } from './types';
import { FallbackEngine, FirebaseEngine, GEMINI_FALLBACK_MODELS, GEMINI_MODEL, type GeminiModelLike, type ModelParamsLike } from './firebase';
import { FIREBASE_CONFIG, RECAPTCHA_ENTERPRISE_SITE_KEY } from './firebase-config';

/**
 * Builds the live engine. The Firebase SDK is imported here, on demand, so the
 * app shell stays small and tests of `firebase.ts` never load it.
 *
 * App Check: with a reCAPTCHA Enterprise site key configured, every call carries
 * an App Check token. On localhost (`npm run dev`) the SDK's debug provider is
 * used; it prints a debug token to the console once, which must be registered in
 * the Firebase console. That token is never committed.
 */
export async function createFirebaseEngine(models: readonly string[] = [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS]): Promise<Engine> {
  const [{ initializeApp, getApps, getApp }, ai] = await Promise.all([import('firebase/app'), import('firebase/ai')]);
  const app = getApps().length > 0 ? getApp() : initializeApp(FIREBASE_CONFIG);

  if (RECAPTCHA_ENTERPRISE_SITE_KEY) {
    const { initializeAppCheck, ReCaptchaEnterpriseProvider } = await import('firebase/app-check');
    if (import.meta.env.DEV) (self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    try {
      initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(RECAPTCHA_ENTERPRISE_SITE_KEY), isTokenAutoRefreshEnabled: true });
    } catch {
      // Already initialised (a second audit in the same tab): the first provider stays in force.
    }
  }

  const service = ai.getAI(app, { backend: new ai.GoogleAIBackend() });
  const make = (model: string): Engine =>
    new FirebaseEngine({
      model,
      getModel: (params: ModelParamsLike): GeminiModelLike =>
        ai.getGenerativeModel(service, params as unknown as Parameters<typeof ai.getGenerativeModel>[1]) as unknown as GeminiModelLike,
    });
  const engines = models.map(make);
  return engines.length === 1 ? engines[0]! : new FallbackEngine(engines);
}
