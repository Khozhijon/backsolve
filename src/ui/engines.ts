import { GEMINI_MODEL } from '../engine/firebase';
import type { Engine } from '../engine/types';

export interface EngineChoice {
  id: string;
  label: string;
  /** Shown next to the choice and on the report, so nobody mistakes a script for a model. */
  note: string;
  create(): Promise<Engine>;
}

/**
 * Engines this build can run: live Gemini through Firebase AI Logic, and in
 * `npm run dev` also the scripted stand-in (listed first there, so a dev
 * session does not spend quota by accident). The production bundle does not
 * contain the scripted engine.
 */
export function engineChoices(): EngineChoice[] {
  const out: EngineChoice[] = [];
  if (import.meta.env.DEV) {
    out.push({
      id: 'scripted',
      label: 'Scripted demo (dev only)',
      note: 'Hand-written replies for the platewren and lessonmoor dev decks. Not a model.',
      create: async () => (await import('../dev/scripted')).scriptedDemo(),
    });
  }
  if (import.meta.env.DEV) {
    out.push({
      id: 'firebase-pinned',
      label: 'Gemini (live, pinned model, no fallback)',
      note: `For the pre-registered evaluation run: always ${GEMINI_MODEL}, never another model.`,
      create: async () => (await import('../engine/firebase-init')).createFirebaseEngine([GEMINI_MODEL]),
    });
  }
  out.push({
    id: 'firebase',
    label: 'Gemini (live)',
    note: 'Slide text and the images of image-only slides go to Gemini through Firebase AI Logic. On the free tier Google may use inputs to improve its products: use the samples or non-confidential decks.',
    create: async () => (await import('../engine/firebase-init')).createFirebaseEngine(),
  });
  return out;
}
