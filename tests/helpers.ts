import { initialState, type AppState } from "../src/state/store";

/** The initial state with the bridge connected: most tests are not about being offline. */
export function online(): AppState {
  return { ...initialState(), conn: "connected" };
}
