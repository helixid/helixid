// Copyright 2026 DgVerse LLP
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Revoking an agent's base visa, and what renewal means for it. A base visa
// is a capability attestation, one per scope, issued by the controller the
// agent's DID document names; the agent's card lists them as `capabilities`.
//
//   1. setup: a service, two self-custody agents (`helix init`): a dispatcher
//      and the catalog agent; the dispatcher hands the catalog agent the work
//      (a hand-off it signs itself, the chain the agent carries), and one
//      accepted call;
//   2. revoke the catalog agent's base visa for the scope (POST
//      /v1/vcs/:id/revoke): helixid flips its bit on the issuer's status list;
//      the status reads `revoked`, and the next call is refused: the service
//      reads the list live, and the agent no longer holds the scope;
//   3. a replacement agent is enrolled and the dispatcher hands it the work,
//      and its calls pass; the old agent stays refused;
//   4. a base visa does not renew: POST /v1/vcs/:id/renew on the replacement's
//      base visa is refused (VALIDATION_ERROR; its issuer re-issues it
//      instead), and the base visa stays active, so its calls still pass.
//
// Revoking a whole agent (all its base visas and the links it issued) is
// POST /v1/agents/:did/revoke.
//
// The service verifies through POST /v1/verify with live status reads and
// accepts only L3 (see request-proof.ts; self-verify.ts runs the same
// verifier in-process).
//
// Run: HELIX_ADMIN_API_KEY=... pnpm example:revocation-check
// (HELIX_API_URL defaults to http://localhost:3000.)

import {
  acceptable,
  call,
  createSelfCustodyAgent,
  createService,
  fail,
  finish,
  requireAdminKey,
  runSuffix,
  show,
  signCall,
  startHandOff,
  type Agent,
  type Hop,
  type Verdict,
} from './kyaos-example-utils.js';

const SCOPE = 'read:catalog';

interface AgentCredentials {
  attestations: { vcId: string; status: string; credential: { credentialSubject: { capability: string } } }[];
}

/** The agent's active base visa for `scope`, from Helix's copy of what was issued to it. */
async function baseVisaOf(agentDid: string, scope: string): Promise<string> {
  const { attestations } = await call<AgentCredentials>('GET', `/v1/agents/${encodeURIComponent(agentDid)}/credentials`);
  const visa = attestations.find((entry) => entry.status === 'active' && entry.credential.credentialSubject.capability === scope);
  if (!visa) throw new Error(`No active base visa for ${scope} on ${agentDid}`);
  return visa.vcId;
}

const statusOf = async (vcId: string): Promise<string> => (await call<{ status: string }>('GET', `/v1/vcs/${encodeURIComponent(vcId)}/status`, undefined, false)).status;

async function main(): Promise<void> {
  requireAdminKey();
  const suffix = runSuffix();

  console.log('[1] setup: a service, a dispatcher and a catalog agent, the hand-off between them...');
  const service = await createService(`catalog-${suffix}`, [SCOPE]);
  const dispatcher = await createSelfCustodyAgent(`dispatcher-${suffix}`, [SCOPE]);
  const agent = await createSelfCustodyAgent(`catalog-agent-${suffix}`, [SCOPE]);
  const chain: Hop[] = await startHandOff(dispatcher, agent.did, service.did, [SCOPE]);
  const callAs = async (who: Agent, whoseChain: Hop[]): Promise<Verdict> => {
    const signed = await signCall(who.signer, service.did, whoseChain);
    return call<Verdict>('POST', '/v1/verify', { proof: signed.proof, request: signed.request, chain: whoseChain, expectedAudience: service.did, action: SCOPE, liveStatus: true }, false);
  };
  const holdsScope = (verdict: Verdict): boolean => acceptable(verdict) && (verdict.effectiveScopes ?? []).includes(SCOPE);
  const before = await callAs(agent, chain);
  show('a call', before);

  console.log(`[2] revoking its base visa for ${SCOPE}...`);
  const visa = await baseVisaOf(agent.did, SCOPE);
  await call('POST', `/v1/vcs/${encodeURIComponent(visa)}/revoke`, {});
  const status = await statusOf(visa);
  console.log(`    status of ${visa}: ${status}`);
  const afterRevoke = await callAs(agent, chain);
  show('a call after the revocation', afterRevoke);

  console.log('[3] enrolling a replacement agent...');
  const replacement = await createSelfCustodyAgent(`catalog-agent-${suffix}-2`, [SCOPE]);
  const replacementChain: Hop[] = await startHandOff(dispatcher, replacement.did, service.did, [SCOPE]);
  const replaced = await callAs(replacement, replacementChain);
  show('the replacement agent', replaced);
  const oldAgain = await callAs(agent, chain);
  show('the revoked agent, again', oldAgain);

  console.log("[4] renewing the replacement's base visa...");
  const replacementVisa = await baseVisaOf(replacement.did, SCOPE);
  let renewalRefused = false;
  try {
    await call('POST', `/v1/vcs/${encodeURIComponent(replacementVisa)}/renew`, {});
    console.log('    renewed (unexpected)');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    renewalRefused = message.includes('VALIDATION_ERROR');
    console.log(`    refused: ${message}`);
  }
  const stillActive = (await statusOf(replacementVisa)) === 'active';
  console.log(`    status of ${replacementVisa}: ${stillActive ? 'active' : 'not active'}`);
  const afterRenew = await callAs(replacement, replacementChain);
  show('the replacement agent after the refused renewal', afterRenew);

  finish(
    holdsScope(before) &&
      status === 'revoked' &&
      !holdsScope(afterRevoke) &&
      holdsScope(replaced) &&
      !holdsScope(oldAgain) &&
      renewalRefused &&
      stillActive &&
      holdsScope(afterRenew),
    'eight',
  );
}

main().catch(fail('revocation-check'));
