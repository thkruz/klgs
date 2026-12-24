import { StationSite } from '@klgs/station';
import type { GroundStationConfig, GroundStationOutput, SiteSaved } from '@klgs/station';

/** The state of the first site at the top, then the further ones by id. */
export type SitesSaved = SiteSaved & { sites?: Record<string, SiteSaved> };

/** One ground site with its equipment. Its dish follows one spacecraft at a time. */
export interface GroundSiteState {
  readonly id: string;
  readonly site: StationSite;
  /** What the station gave in its last step. Null before the first one. */
  last: GroundStationOutput | null;
}

/**
 * The ground sites, which all spacecraft share, and the assignment of each dish to a spacecraft. The first spacecraft gets
 * every dish; one that comes later waits until somebody assigns a dish to it.
 */
export class GroundSites {
  readonly all: readonly GroundSiteState[];
  /** Changes with every change from outside, so that no link goes on with an older reading of a site. */
  version = 0;
  /** Which spacecraft each site is assigned to. The first one that comes gets a site with no entry. */
  private readonly assigned: Map<string, string>;
  /** The spacecraft that have a link now, in the order in which they came. */
  private readonly present: string[] = [];

  constructor(seed: string, now: () => number, sites: readonly { id: string; config: Readonly<GroundStationConfig> }[], saved?: SitesSaved, assigned: Readonly<Record<string, string>> = {}) {
    this.all = sites.map(({ id, config }, i) => {
      if (sites.findIndex((s) => s.id === id) !== i) throw new RangeError(`two sites have the id ${id}`);
      return { id, site: new StationSite(i ? `${seed} ${id}` : seed, now, config, i ? saved?.sites?.[id] : saved), last: null };
    });
    this.assigned = new Map(Object.entries(assigned).filter(([id]) => sites.some((s) => s.id === id)));
  }

  /** The spacecraft that the dish of site `i` follows. While the assigned one has no link, the site serves the first one that has. */
  follows(i: number): string | null {
    const wanted = this.assigned.get(this.all[i]!.id);
    return wanted !== undefined && this.present.includes(wanted) ? wanted : this.present[0] ?? null;
  }

  /** The spacecraft share the sites, so one can have to wait. */
  get isShared(): boolean { return this.present.length > 1; }

  join(craft: string) {
    this.change(() => {
      if (!this.present.includes(craft)) this.present.push(craft);
      for (const { id } of this.all) if (!this.assigned.has(id)) this.assigned.set(id, craft);
    });
  }

  leave(craft: string) {
    this.change(() => { const at = this.present.indexOf(craft); if (at >= 0) this.present.splice(at, 1); });
  }

  /** From the next step on the dish of the site follows this spacecraft. */
  assign(id: string, craft: string) {
    if (!this.all.some((s) => s.id === id)) throw new RangeError(`unknown site ${id}`);
    this.change(() => this.assigned.set(id, craft));
  }

  assignments(): Record<string, string> { return Object.fromEntries(this.assigned); }

  snapshot(): SitesSaved {
    const [first, ...others] = this.all;
    const saved = first!.site.snapshot();
    return others.length ? { ...saved, sites: Object.fromEntries(others.map((s) => [s.id, s.site.snapshot()])) } : saved;
  }

  private change(act: () => void) {
    const before = this.all.map((_, i) => this.follows(i));
    act();
    this.all.forEach(({ site }, i) => { if (this.follows(i) !== before[i]) site.changed(); });
    this.version++;
  }
}
