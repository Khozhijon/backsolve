import type { Engine } from '../engine/types';

export interface EngineChoice {
  id: string;
  label: string;
  /** Shown next to the choice and on the report, so nobody mistakes a script for a model. */
  note: string;
  create(): Promise<Engine>;
}

/**
 * Engines this build can run. Live Gemini (Firebase AI Logic) is added here
 * once its API is enabled for the project. The scripted engine exists only in
 * `npm run dev`; the production bundle does not contain it.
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
  return out;
}
