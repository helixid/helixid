// The agent's consent-aware tool call.
//
// Every call carries a request proof signed by the agent's own key (the key
// helix init generated, never sent to Helix) and, once the user consented at
// this SP, the grant: the one link the user's did:key signed on Helix's
// consent page, valid for as long as the user chose there. The SDK's
// callWithConsent runs the loop: it carries the grant it holds, checks the
// SP's signature on a needs_authorization answer (so the consent URL the
// agent shows is the one the SP sent), reads back from Helix a grant the user
// already gave, or hands back the link for the user to open.
//
// The grants live in memory (kyaos.consent.ConsentGrants), per user and SP.
// Nothing is written to a file: after a restart the SDK reads a grant back
// from Helix the first time the SP asks. A grant is never renewed; when it
// ends, or the user withdraws it, the user is asked again.
//
// The second booking at the same SP is the grant held in memory: the SP
// verifies it on the first attempt and asks nothing.

import { kyaos } from '@helixid/sdk-js';

/** Which of the SP's users the agent acts for (see helixid-config DEMO_SERVICE_USER). */
export const SERVICE_USER_META_KEY = 'org.helixid/service-user';

export interface CallSpToolOptions {
  signer: kyaos.Signer;
  /** The grants this agent holds, one store per agent process. */
  grants: kyaos.consent.ConsentGrants;
  serviceUserId: string;
  spMcpUrl: string;
  serviceDid: string;
  toolName: string;
  args?: Record<string, unknown>;
  correlationId?: string;
  /** Resolves the SP's did:web document, to check its response proofs. */
  resolveDid: kyaos.DidResolver;
}

export interface ConsentPrompt {
  authorizationUrl: string;
  scopes: string[];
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
export function grantKey(options: Pick<CallSpToolOptions, 'serviceDid' | 'serviceUserId'>): kyaos.consent.ConsentGrantKey {
  return { serviceDid: options.serviceDid, user: options.serviceUserId };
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
 * consent page link when the user has still to decide; the next call picks
 * the grant up once the user approved ({@link completeConsent} waits for it).
 */
export async function callSpTool(options: CallSpToolOptions): Promise<CallSpToolResult> {
  const call = {
    name: options.toolName,
    arguments: { ...(options.args ?? {}), ...(options.correlationId !== undefined ? { _helixCorrelationId: options.correlationId } : {}) },
    // Not covered by the proof's request hash, so it travels next to it.
    _meta: { [SERVICE_USER_META_KEY]: options.serviceUserId },
  };
  try {
    const result = await kyaos.consent.callWithConsent(call, {
      signer: options.signer,
      serviceDid: options.serviceDid,
      send: (request) => send(options.spMcpUrl, request),
      resolveDid: options.resolveDid,
      grants: options.grants,
      user: options.serviceUserId,
      // The web page shows the link; the call answers at once.
      waitForUser: false,
    });
    if (result.status === 'authorization_required') {
      return { status: 'consent_required', prompt: { authorizationUrl: result.authorizationUrl, scopes: result.scopes } };
    }
    const data = (result.response as Record<string, unknown> | undefined)?.['structuredContent'] as Record<string, unknown> | undefined;
    return { status: 'ok', consentReused: result.grant !== undefined, ...(data !== undefined ? { data } : {}) };
  } catch (error) {
    if (error instanceof SpCallError) return { status: 'error', error: { code: error.code, message: error.message } };
    throw error;
  }
}

/**
 * After the user opened Helix's consent page: waits for the decision, keeps
 * the grant the user's did:key signed, and sends the call again with it.
 * Throws ConsentFlowError (reason `consent_not_approved`) when the user
 * declined.
 */
export async function completeConsent(options: CallSpToolOptions, prompt: ConsentPrompt): Promise<CallSpToolResult> {
  const approved = await kyaos.consent.awaitConsentHop(prompt.authorizationUrl, { agentDid: options.signer.did, serviceDid: options.serviceDid, timeoutMs: 300_000 });
  options.grants.put(grantKey(options), approved.hop);
  const result = await callSpTool(options);
  return result.status === 'ok' ? { ...result, consentReused: false } : result;
}
