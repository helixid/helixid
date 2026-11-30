// Shared enrollment, used by the seeder (initial Concierge), the runtime
// onboarding route (a Console-generated enrollment token) and the delegation
// demo. helixid is self custody: the admin creates the agent (POST /v1/agents,
// keyCustody 'self'), and `helixInit` generates the agent's key locally,
// proves it to HelixID with the enrollment token and writes the DID document,
// card and signing key to the persona's key directory. Only the public key is
// ever sent.
//
// Nothing else is set up: the agent acts at the service on its own credential
// (the scopes its card attests), with no chain. The service allows that by
// default. A chain appears only when another agent hands work to it.
import { helixInit } from '@helixid/sdk-js';
import { env, keyDirFor } from '../config.js';
import { admin, helixFetch } from '../helixid.js';
import type { Persona } from './types.js';

export interface EnrollInput {
  id: string;
  displayName: string;
  /** What to attest; ignored with a Console token (the token carries them). */
  scopes: string[];
  /** A Console-generated enrollment token; without one the admin creates the agent. */
  bootstrapToken?: string;
  /** How many links below it this agent may hand work on (0 to 5); written into each base visa. Default 0. */
  maxDelegationDepth?: number;
}

export interface EnrollResult {
  persona: Persona;
  vcId: string;
  did: string;
}

export async function enrollPersona(input: EnrollInput): Promise<EnrollResult> {
  const token =
    input.bootstrapToken ??
    (
      await admin<{ enrollmentToken?: string }>('POST', '/v1/agents', {
        name: input.displayName,
        scopes: input.scopes,
        keyCustody: 'self',
        ...(input.maxDelegationDepth === undefined ? {} : { maxDelegationDepth: input.maxDelegationDepth }),
      })
    ).enrollmentToken;
  if (!token) throw new Error('POST /v1/agents answered without an enrollment token');

  const init = await helixInit({ apiUrl: env.helixApiUrl, enrollmentToken: token, outDir: keyDirFor(input.id) });
  const card = (await (await helixFetch(init.cardUrl)).json()) as { capabilities?: { name: string }[] };
  const scopes = (card.capabilities ?? []).map((capability) => capability.name);
  const vcId = init.vcId ?? '';
  const persona: Persona = { id: input.id, displayName: input.displayName, scopes, agentDid: init.did, vcId };
  return { persona, vcId, did: init.did };
}
