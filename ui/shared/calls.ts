// Shared by the core and the interface. Calls that do something: they carry a key and are done only once, also when the connection
// breaks and the client sends them again.
export const DOES = new Set(
  (
    "send start answer interrupt configure release unqueue branch takeover handoff crosscheck sendBack ensemble synthesize " +
    "trigger fireTrigger winner machineCancel connectionAdd connectionLogin connectionRemove projectAdd"
  ).split(" "),
);
/** After this time a client no longer sends a call again: the person has moved on, and an old instruction must not surprise them. */
export const PATIENCE = 90_000;
