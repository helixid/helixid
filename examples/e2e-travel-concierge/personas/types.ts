// A "persona" is a selectable onboarded-agent context: its own DID, its own
// key (self custody, in its key directory on the shared volume) and the
// scopes its card attests. Switching personas in the UI switches which agent
// signs the next tool call. A hand-off another agent signed for it is held in
// this process's memory (personas/handOffs.ts), never in the manifest.
import { handOffTo } from './handOffs.js';

export interface Persona {
  id: string;
  displayName: string;
  /** What its Entity Card attests (its capability attestations). What it may do never exceeds them. */
  scopes: string[];
  /** The agent's DID; its key is in its key directory, never sent anywhere. */
  agentDid: string;
  /**
   * Its first base visa (the vcId `helix init` answers); empty for an agent attested for nothing.
   * Revoking the agent is POST /v1/agents/:did/revoke, which revokes all its base visas.
   */
  vcId: string;
  revokedAt?: string;
}

/** The safe projection sent to the browser: no key, no credential material, ever. */
export interface PersonaPublic {
  id: string;
  displayName: string;
  scopes: string[];
  /** What it may do at the service now: what the hand-off it carries allows, else its own attested scopes. */
  authority: string[];
  delegatedFromPersonaId?: string;
  delegatedScopes?: string[];
}

export function toPublic(p: Persona): PersonaPublic {
  const handOff = handOffTo(p.id);
  return {
    id: p.id,
    displayName: p.displayName,
    scopes: p.scopes,
    authority: handOff ? handOff.scopes : p.scopes,
    ...(handOff ? { delegatedFromPersonaId: handOff.fromPersonaId, delegatedScopes: handOff.scopes } : {}),
  };
}
