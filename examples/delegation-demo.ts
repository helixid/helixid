// Copyright 2026 DgVerse LLP
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//    http://www.apache.org/licenses/LICENSE-2.0
//
// Agent-to-agent delegation with self-custody agents (KYA-OS §6.10), with
// no LLM and no Docker. Every link of the chain is signed by the agent that
// hands work on, with its own key (`kyaos.handOff`); Helix signs nothing. It
// hosts each link's revocation entry on the signing agent's own status list
// (which that agent signs too) and keeps a copy of the link.
//
//   1. setup: a service offering two scopes, and three agents (each made with
//      `helix init`): a planner, a research agent and a booking agent;
//   2. the planner starts a hand-off to the research agent, narrowed to one
//      scope: the first link of the chain, signed by the planner;
//   3. the research agent calls with the chain [link]: accepted for the scope
//      it was given, refused (`action_not_delegated`) for the one the planner
//      kept;
//   4. a hand-off of a scope the planner does not hold itself is refused at
//      verification (`starting_agent_unauthorized`): a hand-off gives nothing
//      the agent that starts it does not have;
//   5. the research agent passes its chain on to the booking agent, asking
//      for more than it was given: Helix refuses to keep that link (a link may
//      only narrow), so the hand-off fails before any call is made.
//
// The service verifies through POST /v1/verify with live status reads and
// accepts only L3 (see request-proof.ts).
//
// Run: HELIX_ADMIN_API_KEY=... pnpm example:delegation-demo
// (HELIX_API_URL defaults to http://localhost:3000.)

import { kyaos } from '@helixid/sdk-js';
import {
  acceptable,
  call,
  createSelfCustodyAgent,
  createService,
  fail,
  finish,
  passOn,
  requireAdminKey,
  runSuffix,
  show,
  signCall,
  startHandOff,
  type Agent,
  type Hop,
  type Verdict,
} from './kyaos-example-utils.js';

const READ = 'read:catalog';
const WRITE = 'write:orders';

async function main(): Promise<void> {
  requireAdminKey();
  const suffix = runSuffix();

  console.log('[1] setup: a service, a planner, a research agent and a booking agent...');
  const service = await createService(`travel-${suffix}`, [READ, WRITE]);
  const planner = await createSelfCustodyAgent(`planner-${suffix}`, [READ, WRITE]);
  const research = await createSelfCustodyAgent(`research-${suffix}`, [READ, WRITE]);
  const booking = await createSelfCustodyAgent(`booking-${suffix}`, [READ, WRITE]);
  console.log(`    planner  ${planner.did}`);
  console.log(`    research ${research.did}`);
  console.log(`    booking  ${booking.did}`);
  const callAs = async (agent: Agent, chain: Hop[], action: string): Promise<Verdict> => {
    const signed = await signCall(agent.signer, service.did, chain);
    return call<Verdict>('POST', '/v1/verify', { proof: signed.proof, request: signed.request, chain, expectedAudience: service.did, action, liveStatus: true }, false);
  };

  console.log(`[2] the planner hands [${READ}] to the research agent, signing the link itself...`);
  const chain = await startHandOff(planner, research.did, service.did, [READ]);
  const link = chain[0]!;
  console.log(`    link ${link.id}, its status on the planner's own list ${String(link.credentialStatus?.statusListCredential ?? '').split('/').pop()}`);

  console.log('[3] the research agent calls with the chain [link]...');
  const delegated = await callAs(research, chain, READ);
  show(`for ${READ}`, delegated);
  const kept = await callAs(research, chain, WRITE);
  show(`for ${WRITE}, which the planner kept`, kept);

  console.log('[4] a hand-off of a scope the planner does not hold...');
  const wider = await startHandOff(planner, research.did, service.did, [READ, 'delete:orders']);
  const widened = await callAs(research, wider, READ);
  show('a call carrying that hand-off', widened);

  console.log(`[5] the research agent passes the chain on to the booking agent, asking for [${READ}, ${WRITE}]...`);
  let broadeningRefused = false;
  try {
    await passOn(research, chain, booking.did, [READ, WRITE]);
    console.log('    Helix kept the link (unexpected)');
  } catch (error) {
    broadeningRefused = error instanceof kyaos.HandOffError && error.step === 'copy';
    console.log(`    refused: ${error instanceof Error ? error.message : String(error)}`);
  }

  const refusedWith = (verdict: Verdict, reason: string): boolean => !acceptable(verdict) && (verdict.reasons ?? []).includes(reason);
  finish(
    acceptable(delegated) && refusedWith(kept, 'action_not_delegated') && refusedWith(widened, 'starting_agent_unauthorized') && broadeningRefused,
    'four',
  );
}

main().catch(fail('delegation-demo'));
