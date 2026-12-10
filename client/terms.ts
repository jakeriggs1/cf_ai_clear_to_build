// One-line definitions of the supply chain terms on the board and in the build detail (Requirement 5.7), in plain
// words, from the terms list and planning rules in IDEA.md. Pure data: render/terms.ts builds the buttons.

export const TERMS = {
  clearToBuild: {
    label: "Status",
    definition:
      "Whether the build is clear to build: every part it needs is at the partner, or arrives before the build starts.",
  },
  gatingPart: {
    label: "Gating part",
    definition: "The part that arrives last for this build, so it sets the earliest start.",
  },
  earliestStart: {
    label: "Earliest start",
    definition: "The later of the planned start and the day the last part is covered plus the kit days.",
  },
  daysLate: {
    label: "Days late",
    definition: "How many days the earliest start falls after the planned start.",
  },
  siteDate: {
    label: "Site date",
    definition: "The day the racks are due at the data center site, moved later by the days late.",
  },
  needDate: {
    label: "Need date",
    definition: "The planned start minus the partner's kit days: the day every part should be on hand.",
  },
  kitDays: {
    label: "Kit days",
    definition: "The days a partner needs to receive and stage parts before a build starts.",
  },
  likelyDate: {
    label: "likely dates",
    definition: "A lot's promised date plus its supplier's usual delay over its last 8 deliveries.",
  },
  lot: {
    label: "lots",
    definition: "A lot is one inbound delivery of a part on a purchase order, with a quantity and a date.",
  },
  bom: {
    label: "BOM",
    definition: "Bill of materials: the parts list for one rack, with a quantity per rack.",
  },
  coveredDate: {
    label: "Covered",
    definition:
      "The first day the partner's supply of the part reaches what this build and the builds ahead of it need.",
  },
} as const;

export type TermKey = keyof typeof TERMS;
