// LIN-4624: the old-name uses a test's own process heard, read through the one seam production counts through.
//
// lib/wire-names.js keeps no count of its own: every old-name use goes to the recorder server.js installs
// (`setOldNameRecorder`), which is the durable store (lib/wire-name-uses-store.js), the one count R4's gate reads. A
// unit test has no server.js, so it installs this in-memory recorder instead and reads what its inputs counted: the
// same rows, keys and shape as the store's read, without a database. Importing this module installs it;
// `resetOldNameUses` clears it and installs it again (a test that swapped the recorder gets it back).
import { INBOUND_NAMES, INBOUND_VALUES, oldNameUseKey, setOldNameRecorder } from '../../../lib/wire-names.js';

const uses = new Map();
const record = (use) => {
  const was = uses.get(use.key);
  uses.set(use.key, { count: (was?.count ?? 0) + 1, lastAt: new Date().toISOString() });
};
setOldNameRecorder(record);

/** Clears the counts and (re)installs this recorder. */
export function resetOldNameUses() {
  uses.clear();
  setOldNameRecorder(record);
}

/** Every inbound row with what this process counted, an unused row reading zero. */
export function oldNameUses() {
  const view = (key) => ({ count: uses.get(key)?.count ?? 0, lastAt: uses.get(key)?.lastAt ?? null });
  return {
    inputs: INBOUND_NAMES.map(({ input, oldName, newName }) => ({ input, oldName, newName, ...view(oldNameUseKey({ input, oldName })) })),
    values: INBOUND_VALUES.map(({ input, field, oldValue, newValue }) => ({ input, field, oldValue, newValue, ...view(oldNameUseKey({ input, field, oldValue })) }))
  };
}
