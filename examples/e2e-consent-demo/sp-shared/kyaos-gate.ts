// The SP's KYA-OS gate, one per SP.
//
// Every tools/call carries a request proof the agent signed and, once the
// user consented, the grant: the one link the user's own did:key signed on
// Helix's consent page, valid for as long as the user chose there. The SP verifies both in-process with
// @helixid/mcp-middleware's local verifier (no call to Helix: the cross-border
// rule). A call without the user's authority gets the signed
// needs_authorization challenge, whose authorizationUrl is this SP's own
// consent page (createServiceLoginConsent). There the SP logs its user in,
// creates the consent request at Helix for that user, and sends them to
// Helix's consent page with a pass it signed. Every answer carries this SP's
// response proof, so the agent can check that the consent URL it shows the
// user is the one this SP sent.
//
// The SP keeps its own key (self custody, its did:web hosted by Helix): it
// signs its consent requests and its response proofs. It holds no key able to
// sign as a user.

import { kyaos } from '@helixid/sdk-js';
import {
  MemoryResumeTokenStore,
  attachResponseProof,
  buildResponseProof,
  challengeToolResult,
  consentRetryAuthorizer,
  createLocalVerifier,
  createServiceLoginConsent,
  createNeedsAuthorization,
  type LocalVerifier,
  type NeedsAuthorization,
  type NeedsAuthorizationChallenge,
} from '@helixid/mcp-middleware';

export interface GateOptions {
  serviceDid: string;
  /** This SP's Ed25519 private key (hex); its did:web document lists it as key-1. */
  signingKey: string;
  helixApiUrl: string;
  displayName: string;
  /** The scopes this SP offers: effective scopes are intersected with it. */
  catalog: readonly string[];
  /** The longest a user may allow the agent here; the user picks this or less on the consent page. */
  windowSeconds: number;
  /** Local runs: DID documents, cards and status lists on loopback http. */
  allowLoopbackHttp: boolean;
  /** This SP's own consent page: it logs the user in, then sends them to Helix's page with a pass. */
  loginUrl: string;
}

export type Verdict =
  | { ok: true; agentDid: string; userDid: string | undefined; scopes: string[]; level: string }
  | { ok: false; code: string; message: string };

export interface Gate {
  verifier: LocalVerifier;
  needsAuthorization: NeedsAuthorization;
  /** The call's agent and what it may do here: its own proof, and the chain the user signed. */
  verify(request: { method: string; params: Record<string, unknown> }): Promise<Verdict>;
  /** The signed challenge for a call lacking `scope`: it points at this SP's own consent page. */
  challenge(input: { agentDid: string; tool: string; scope: string }): Promise<NeedsAuthorizationChallenge>;
  /** After this SP logged its user in: the Helix consent page URL (with the pass) to send them to. */
  startConsent(startId: string, username: string, returnUrl?: string): Promise<string | undefined>;
  /** `result` with this SP's response proof. */
  sign(request: { method: string; params: Record<string, unknown> }, result: Record<string, unknown>, outcome: 'allowed' | 'needs_authorization' | 'denied', clientDid?: string): Promise<Record<string, unknown>>;
}

export async function createGate(options: GateOptions): Promise<Gate> {
  const signer = new kyaos.EnvSigner({ did: options.serviceDid, envVar: 'SP_KEY', env: { SP_KEY: options.signingKey } });
  const verifier = createLocalVerifier({
    serviceDid: options.serviceDid,
    catalog: options.catalog,
    allowLoopbackHttp: options.allowLoopbackHttp,
    // Every scope here is the user's: an agent gets it only through the user's consent, never on its own authority.
    allowOwnAuthority: false,
    log: () => undefined,
  });
  // The challenge points at this SP's own page; the user is who logs in there, not anyone the agent names.
  const consent = createServiceLoginConsent({
    helixUrl: options.helixApiUrl,
    serviceDid: options.serviceDid,
    signer,
    windowSeconds: options.windowSeconds,
    loginUrl: options.loginUrl,
    display: { serviceName: options.displayName },
  });
  const needsAuthorization = createNeedsAuthorization({
    authorizationUrl: consent.authorizationUrl,
    authorizer: consentRetryAuthorizer(verifier),
    store: new MemoryResumeTokenStore(),
    serviceDid: options.serviceDid,
  });

  const verify: Gate['verify'] = async (request) => {
    const params = request.params;
    const result = await verifier.verifyCall({
      name: params['name'] as string,
      input: params['arguments'] as Record<string, unknown>,
      _meta: params['_meta'] as Record<string, unknown>,
      request,
      liveStatus: true,
    });
    if (result === undefined) return { ok: false, code: 'proof_missing', message: 'the call carries no request proof' };
    if (!result.ok || result.agentDid === undefined) return { ok: false, code: result.reasons[0] ?? 'refused', message: result.messages.join('; ') };
    // The user the grant acts for: the did:key that signed it.
    const user = result.chainSummary.startedBy === 'user' ? result.chainSummary.onBehalfOf : undefined;
    return { ok: true, agentDid: result.agentDid, userDid: user, scopes: result.effectiveScopes, level: result.level };
  };

  const challenge: Gate['challenge'] = async (input) => {
    const error = await needsAuthorization.challenge({ agentDid: input.agentDid, tool: input.tool, scopes: [input.scope] });
    return error.challenge;
  };

  const startConsent: Gate['startConsent'] = async (startId, username, returnUrl) =>
    (await consent.start(startId, username, returnUrl === undefined ? {} : { returnUrl })).url;

  const sign: Gate['sign'] = async (request, result, outcome, clientDid) => {
    const proof = await buildResponseProof(
      {
        did: options.serviceDid,
        kid: `${options.serviceDid}#key-1`,
        ts: Math.floor(Date.now() / 1000),
        nonce: kyaos.generateNonce(),
        audience: options.serviceDid,
        sessionId: 'none',
        requestHash: kyaos.hashRequest(request),
        ...(outcome === 'denied' ? {} : { responseHash: kyaos.hashResponse(result, kyaos.RESPONSE_PROOF_ENVELOPE_PROFILE), prf: kyaos.RESPONSE_PROOF_ENVELOPE_PROFILE }),
        outcome,
        ...(clientDid === undefined ? {} : { clientDid }),
      } as kyaos.ProofMeta,
      signer,
    );
    return attachResponseProof(result, proof);
  };

  return { verifier, needsAuthorization, verify, challenge, startConsent, sign };
}

export { challengeToolResult };
