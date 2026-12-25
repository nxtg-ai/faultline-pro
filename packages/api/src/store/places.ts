/**
 * What the API keeps in memory is counted in places: a place is taken before anything is
 * spent, and what is promised ends by time, never to make room for others. Nobody can take
 * them all: each person (lib/person.ts) has a share.
 */
export interface Place {
  /** Give it back. Does nothing the second time. */
  free(): void;
}

export class Places {
  private used = 0;
  private readonly byPerson = new Map<string, number>();
  private readonly line: Array<(place: Place) => void> = [];

  /** `sayAt`: each time this many are taken, `say` is called once. */
  constructor(readonly total: number, readonly share: number = total, private readonly sayAt = Infinity, private readonly say = (): void => {}) {}

  get taken(): number {
    return this.used;
  }

  takenBy(person: string): number {
    return this.byPerson.get(person) ?? 0;
  }

  /** Why `n` more cannot be taken: `person` would have more than a share, or there are not enough. */
  full(n: number, person?: string): 'share' | 'all' | undefined {
    if (person !== undefined && this.takenBy(person) + n > this.share) return 'share';
    return this.used + n > this.total ? 'all' : undefined;
  }

  /** `n` places in one step, or undefined. Without a `person` they count for the total only. */
  take(n = 1, person?: string): Place | undefined {
    return this.full(n, person) === undefined ? this.place(n, person) : undefined;
  }

  /** The next free place, in the order it was asked for: for work that nobody waits for. */
  async turn(): Promise<Place> {
    return (this.line.length === 0 ? this.take() : undefined) ?? new Promise((resolve) => this.line.push(resolve));
  }

  private place(n: number, person?: string): Place {
    this.change(n, person);
    let open = true;
    return {
      free: () => {
        if (!open) return;
        open = false;
        this.change(-n, person);
        while (this.line.length > 0 && this.used < this.total) this.line.shift()!(this.place(1));
      },
    };
  }

  private change(n: number, person?: string): void {
    const before = this.used;
    this.used += n;
    if (before < this.sayAt && this.used >= this.sayAt) this.say();
    if (person === undefined) return;
    const now = this.takenBy(person) + n;
    if (now > 0) this.byPerson.set(person, now); else this.byPerson.delete(person);
  }
}

const table = () => ({
  /** Prices of deep scans, for 30 minutes or until used. */
  quotes: new Places(200, 20),
  /** Deep scans from their start until their result ends, one for each hundred facts begun (placesFor). */
  results: new Places(300, 60, 200, () => console.warn('[places] 200 of 300 places for the results of deep scans are taken')),
  /** Requests that ask a model. */
  scans: new Places(40, 15),
  /** Queue, schedules, recurring jobs and the files of archives at work: the rest waits its turn. */
  background: new Places(8),
  /** Queued scans that wait. */
  queued: new Places(200, 100),
  archives: new Places(3, 1),
  /** Uploaded files waiting to be read, or being read. */
  uploads: new Places(8, 3),
  /** Schedules and recurring jobs. */
  standing: new Places(400, 20),
  /** The bodies of requests, in bytes. */
  bodies: new Places(60_000_000, 20_000_000),
});

export const places = table();

/** Tests only: all places free again, `smaller` rows in place of the real ones. */
export function resetPlaces(smaller: Partial<typeof places> = {}): void {
  Object.assign(places, table(), smaller);
}

/** What a deep scan of `facts` facts takes. At most one person's share, so that nobody has a price for a scan that can never start. */
export const placesFor = (facts: number): number => Math.min(places.results.share, Math.max(1, Math.ceil(facts / 100)));
