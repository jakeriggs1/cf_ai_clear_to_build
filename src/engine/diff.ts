// What changed: the build-by-build comparison of two calculated results.
//
// Each build has one headline view: "likely" for an At risk build and "promised" for any other. An At risk build is
// on time on promised dates, so its promised view would hide the delay its status warns about. The board's main
// columns, this diff and the "What changed" panel all read the headline.
//
// `diff` lists exactly the builds whose headline status or days late differ between two results, or whose gating part
// differs while the build is At risk or Short in at least one of them. A build only in the later result is added, and
// a build only in the earlier one is removed. Other fields, such as the earliest start or the view that is not the
// headline, never make a build show up on their own.
//
// Everything here is a pure function of its inputs. Nothing reads a clock, and nothing changes the results passed
// in: every headline and every diff entry is a new object.

import type { BuildResult, CalculatedResult, IsoDate, Status, View } from "./types";

/** One build's result in its headline view, with its status. */
export interface Headline {
  status: Status;
  /** "likely" when the build is At risk, "promised" otherwise. */
  view: View;
  /** Days late in the headline view. Null when a part has no supply. */
  daysLate: number | null;
  /** The gating part in the headline view. Empty when the build needs no parts. */
  gatingPart: string;
  /** The earliest start in the headline view. Null when a part has no supply. */
  earliestStart: IsoDate | null;
  /** The projected site date in the headline view. Null when a part has no supply. */
  projectedSiteDate: IsoDate | null;
}

/** A headline field the diff compares. */
export type HeadlineField = "status" | "daysLate" | "gatingPart";

/** Why a build is in the diff: a compared field that differs, or the build being added or removed. */
export type BuildChange = HeadlineField | "added" | "removed";

/** One build that changed between two calculated results. */
export interface BuildDiff {
  buildId: string;
  /** The build's headline in the earlier result, or null when it was added. */
  before: Headline | null;
  /** The build's headline in the later result, or null when it was removed. */
  after: Headline | null;
  /** ["added"] or ["removed"] for a build in only one result. Otherwise the fields that differ, in the order status,
   * daysLate, gatingPart, where gatingPart counts only when the build is At risk or Short on at least one side.
   * Never empty. */
  changed: BuildChange[];
}

/** The fields the diff compares, in the order they are listed in `BuildDiff.changed`. */
export const HEADLINE_FIELDS: readonly HeadlineField[] = ["status", "daysLate", "gatingPart"];

/** The view the board, the diff and the "What changed" panel use for a build with this status. */
export function headlineView(status: Status): View {
  return status === "AtRisk" ? "likely" : "promised";
}

/** A build's headline: its status and its headline view's days late, gating part, earliest start and projected site
 * date. The result passed in is not changed. */
export function headline(b: BuildResult): Headline {
  const view = headlineView(b.status);
  const v = b.views[view];
  return {
    status: b.status,
    view,
    daysLate: v.daysLate,
    gatingPart: v.gatingPart,
    earliestStart: v.earliestStart,
    projectedSiteDate: v.projectedSiteDate,
  };
}

/** Every build's headline, keyed by build id, in build id order. */
export function headlines(result: CalculatedResult): Record<string, Headline> {
  return Object.fromEntries(sortedIds(result).map((id) => [id, headline(result.builds[id])]));
}

/**
 * The builds whose headline status or days late differ between `before` and `after`, or whose gating part differs
 * while the build is At risk or Short in either, plus the builds in only one of them, sorted by build id. `before`'s
 * values are the entry's "before" and `after`'s are its "after". `diff(r, r)` is empty. Neither result is changed.
 */
export function diff(before: CalculatedResult, after: CalculatedResult): BuildDiff[] {
  const ids = [...new Set([...Object.keys(before.builds), ...Object.keys(after.builds)])].sort(compareText);
  const out: BuildDiff[] = [];
  for (const id of ids) {
    const a = Object.hasOwn(before.builds, id) ? headline(before.builds[id]) : null;
    const b = Object.hasOwn(after.builds, id) ? headline(after.builds[id]) : null;
    if (a === null) {
      out.push({ buildId: id, before: null, after: b, changed: ["added"] });
    } else if (b === null) {
      out.push({ buildId: id, before: a, after: null, changed: ["removed"] });
    } else {
      // A Clear build's gating part is only its latest-covered part. It holds nothing up, so when the build is Clear
      // on both sides a new gating part is noise in "What changed" and doesn't count.
      const gatingCounts = a.status !== "Clear" || b.status !== "Clear";
      const changed = HEADLINE_FIELDS.filter(
        (field) => a[field] !== b[field] && (field !== "gatingPart" || gatingCounts),
      );
      if (changed.length > 0) out.push({ buildId: id, before: a, after: b, changed });
    }
  }
  return out;
}

function sortedIds(result: CalculatedResult): string[] {
  return Object.keys(result.builds).sort(compareText);
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale. It matches the order the
// build calculation uses for ids.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
