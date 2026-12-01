// The agent's consent-aware tool call.
//
// Every call carries a request proof signed by the agent's own key (the key
// helix init generated, never sent to Helix) and, once the user consented at
// this SP, the grant: the one link the user's did:key signed on Helix's
// consent page, valid for as long as the user chose there. The SDK's
// callWithConsent runs the loop: it carries the grant it holds, checks the
// SP's signature on a needs_authorization answer and that the Helix the
// answer names is the SP's own (its DID document says so), and hands back the
// link for the user to open: the SP's own consent page, where the user signs
// in first and is then sent on to Helix's page.
//
// The agent does not tell the SP who the user is. `forUser` is the agent's
// own name for its user, only to keep that user's grants apart; the SP learns
// who consents when the user signs in there.
//
// The grants live in memory (kyaos.consent.ConsentGrants), per user and SP.
// Nothing is written to a file: after a restart, the SP answers a new
// challenge with the grant the user already gave (no second Allow), and the
// SDK picks it up the same way. A grant is never renewed; when it ends, or
// the user withdraws it, the user is asked again.
//
// The second booking at the same SP is the grant held in memory: the SP
// verifies it on the first attempt and asks nothing.

import { kyaos } from '@helixid/sdk-js';

export interface CallSpToolOptions {
  signer: kyaos.Signer;
  /** The grants this agent holds, one store per agent process. */
  grants: kyaos.consent.ConsentGrants;
  /** The agent's own id for the person it acts for (see helixid-config DEMO_SERVICE_USER); never sent to the SP. */
  forUser: string;
  spMcpUrl: string;
  serviceDid: string;
  toolName: string;
  args?: Record<string, unknown>;
  correlationId?: string;
  /** Resolves the SP's did:web document, to check its response proofs. */
  resolveDid: kyaos.DidResolver;
}

export interface ConsentPrompt {
  /** The SP's own consent page: the user signs in there, then the SP sends them on to Helix's page. */
  authorizationUrl: string;
  scopes: string[];
  /** The SP's Helix (already checked against its DID document) and the challenge's reference, where the agent reads the user's answer. */
  helixConsent?: { helixUrl: string; ref: string } | undefined;
}

export type CallSpToolResult =
  | { status: 'ok'; data?: Record<string, unknown>; consentReused: boolean }
  | { status: 'consent_required'; prompt: ConsentPrompt }
  | { status: 'error'; error: { code: string; message: string } };

interface JsonRpcResponse {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: { code?: string } };
}

/** The SP refused the call. `status` 403 marks a refused proof or grant, which callWithConsent reads as "drop the grant". */
class SpCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** The key the grant is held under: this user, at this SP. */
export function grantKey(options: Pick<CallSpToolOptions, 'serviceDid' | 'forUser'>): kyaos.consent.ConsentGrantKey {
  return { serviceDid: options.serviceDid, user: options.forUser };
}

/** Posts one signed tools/call and answers its result; throws SpCallError when the SP refused it. */
async function send(spMcpUrl: string, request: kyaos.ProofRequest): Promise<Record<string, unknown>> {
  const response = await fetch(spMcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }),
  });
  const body = (await response.json()) as JsonRpcResponse;
  if (body.error) throw new SpCallError(body.error.data?.code ?? 'CALL_FAILED', body.error.message ?? 'Tool call failed');
  const result = body.result ?? {};
  // The challenge is an error result too; callWithConsent handles it.
  if (kyaos.isNeedsAuthorization(result)) return result;
  if (result['isError']) {
    const code = (result['structuredContent'] as { error?: string } | undefined)?.error ?? 'CALL_FAILED';
    throw new SpCallError(code, (result['content'] as { text?: string }[] | undefined)?.[0]?.text ?? code, 403);
  }
  return result;
}

/**
 * One call at the SP for the user. Returns `consent_required` with the
 * SP's consent page link when the user has still to decide; the next call picks
 * the grant up once the user approved ({@link completeConsent} waits for it).
 */
export async function callSpTool(options: CallSpToolOptions): Promise<CallSpToolResult> {
  const call = {
    name: options.toolName,
    arguments: { ...(options.args ?? {}), ...(options.correlationId !== undefined ? { _helixCorrelationId: options.correlationId } : {}) },
  };
  try {
    const result = await kyaos.consent.callWithConsent(call, {
      signer: options.signer,
      serviceDid: options.serviceDid,
      send: (request) => send(options.spMcpUrl, request),
      resolveDid: options.resolveDid,
      grants: options.grants,
      forUser: options.forUser,
      // The web page shows the link; the call answers at once.
      waitForUser: false,
    });
    if (result.status === 'authorization_required') {
      return {
        status: 'consent_required',
        prompt: { authorizationUrl: result.authorizationUrl, scopes: result.scopes, ...(result.helixConsent !== undefined ? { helixConsent: result.helixConsent } : {}) },
      };
    }
    const data = (result.response as Record<string, unknown> | undefined)?.['structuredContent'] as Record<string, unknown> | undefined;
    return { status: 'ok', consentReused: result.grant !== undefined, ...(data !== undefined ? { data } : {}) };
  } catch (error) {
    if (error instanceof SpCallError) return { status: 'error', error: { code: error.code, message: error.message } };
    throw error;
  }
}

/**
 * After the user opened the SP's consent page: waits (through the SP's Helix)
 * until the user decided, keeps the grant the user's did:key signed, and sends
 * the call again with it. A decline shows at once: throws ConsentFlowError
 * (reason `consent_not_approved`).
 */
export async function completeConsent(options: CallSpToolOptions, prompt: ConsentPrompt): Promise<CallSpToolResult> {
  if (prompt.helixConsent === undefined) throw new Error("the SP's challenge names no Helix to wait through");
  const approved = await kyaos.consent.awaitChallengeConsent({ signer: options.signer, serviceDid: options.serviceDid, helixConsent: prompt.helixConsent, forUser: options.forUser, timeoutMs: 300_000 });
  options.grants.put(grantKey(options), approved.hop);
  const result = await callSpTool(options);
  return result.status === 'ok' ? { ...result, consentReused: false } : result;
}
