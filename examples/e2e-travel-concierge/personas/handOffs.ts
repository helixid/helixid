// The hand-offs agents of this app have received, in memory only. A hand-off
// is a chain another agent signed with its own key (kyaos.handOff): the
// receiving agent carries it in every call it makes at the service, and the
// service checks every link. Nothing is written to a file: after a restart
// the starting agent hands off again.
import type { kyaos } from '@helixid/sdk-js';

export type Chain = kyaos.HandedOff['chain'];

export interface HeldHandOff {
  /** The persona that started the hand-off. */
  fromPersonaId: string;
  /** What the receiving agent carries, first link first. */
  chain: Chain;
  /** What the last link allows. */
  scopes: string[];
  /** The id of the starting agent's own status list, which it keeps signed. */
  statusList: string;
}

const held = new Map<string, HeldHandOff>();

export function handOffTo(personaId: string): HeldHandOff | undefined {
  return held.get(personaId);
}

export function keepHandOff(personaId: string, handOff: HeldHandOff): void {
  held.set(personaId, handOff);
}

export function dropHandOff(personaId: string): void {
  held.delete(personaId);
}
