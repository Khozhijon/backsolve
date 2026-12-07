import type { RehearsalTurn } from '../agents/investor';

/**
 * What the founder told Backsolve: rehearsal answers and "this is not a mistake" notes. Kept in the
 * browser only, per deck file and per problem, so it follows the deck from one version to the next.
 */

export interface Note {
  turns?: RehearsalTurn[];
  /** The founder's reason for setting the problem aside. */
  setAside?: string;
}

export interface TextStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const PREFIX = 'backsolve.note.';

function memoryStore(): TextStore {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

export class Notebook {
  constructor(private readonly store: TextStore) {}

  /** `scope` keeps recorded sample rehearsals apart from live ones of the same file. */
  read(scope: string, problem: string): Note {
    try {
      return (JSON.parse(this.store.getItem(`${PREFIX}${scope}|${problem}`) ?? '{}') as Note) ?? {};
    } catch {
      return {};
    }
  }

  write(scope: string, problem: string, note: Note): void {
    try {
      this.store.setItem(`${PREFIX}${scope}|${problem}`, JSON.stringify(note));
    } catch {
      // Storage full or blocked: the rehearsal still works, it is only not remembered.
    }
  }
}

export function browserNotebook(): Notebook {
  try {
    if (typeof localStorage !== 'undefined') return new Notebook(localStorage);
  } catch {
    // Some privacy modes throw on access.
  }
  return new Notebook(memoryStore());
}
