// What every renderer receives: the synced state, the connection phase, which controls are enabled, and the actions
// the controls call. The actions live in main.ts; they ask for confirmation where needed, call the Plan_Agent and
// show the notice when it refuses.

import type { ClientState, OptionView } from "../../src/shared/protocol";
import type { ConnectionPhase, Controls } from "../ui-state";

export interface Actions {
  loadSample(): void;
  reset(): void;
  runReview(): void;
  setSchedule(on: boolean): void;
  /** Null closes the build detail. */
  selectBuild(buildId: string | null): void;
  applyOption(buildId: string, option: OptionView): void;
}

export interface View {
  state: ClientState;
  phase: ConnectionPhase;
  controls: Controls;
  actions: Actions;
}
