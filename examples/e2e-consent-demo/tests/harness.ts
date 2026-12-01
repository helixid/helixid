// The two-SP harness: a real helix-api (in process, SQLite, did:web so it can
// host the SPs' and the agent's DID documents), both SP servers on real
// ports, and a self-custody agent, so every assertion runs the shipped code
// paths end to end: Helix's consent page, the user's did:key, request proofs,
// local verification and response proofs. No LLM.

import type { Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvSigner, helixInit, kyaos } from '@helixid/sdk-js';
import { AGENT_PRIVILEGE_SCOPES, AIRLINE, DEMO_SERVICE_USER, HOTEL, type SpDefinition } from '../helixid-config/index.js';
import { createSpApp, type SpApp } from '../sp-shared/app.js';
import { createAuditEmitter } from '../sp-shared/audit.js';
import { enrollSpService } from '../sp-shared/identity.js';
import { createGate } from '../sp-shared/kyaos-gate.js';
import type { CallSpToolOptions } from '../agent/consentAwareCall.js';
import { startLiveApi } from '../../../tests/utils/liveApi.js';

export interface RunningSp {
  spApp: SpApp;
  server: Server;
  mcpUrl: string;
  serviceDid: string;
  definition: SpDefinition;
  /** The SP's activity log lines (sp-shared/audit.ts), parsed. */
  audit: Array<Record<string, unknown>>;
}

export interface Harness {
  workDir: string;
  helixApiUrl: string;
  airline: RunningSp;
  hotel: RunningSp;
  agentDid: string;
  signer: kyaos.Signer;
  /** The grants the agent holds, in memory. */
  grants: kyaos.consent.ConsentGrants;
  /** The grant held for the demo user at `sp`. */
  grantAt(sp: RunningSp): kyaos.consent.ConsentHop | undefined;
  /** The options callSpTool/completeConsent take for `sp`, minus the tool. */
  callOptions(sp: RunningSp, toolName: string, args?: Record<string, unknown>): CallSpToolOptions;
  /**
   * Plays the user: signs in at the SP's consent page (the challenge's link), follows its redirect to Helix's
   * page with the pass (page cookie, form token), and presses Allow or Decline there. `username` is the SP
   * account to sign in as (the demo user by default). When the SP answers "Already allowed" (a grant this
   * user gave before), there is no Helix page and nothing to press.
   */
  decide(authorizationUrl: string, decision: 'approve' | 'deny', username?: string): Promise<void>;
  stop(): Promise<void>;
}

const resolveDid = kyaos.verifier.createDidResolver({ rewriteUrl: (url) => url.replace(/^https:\/\/(localhost|127\.0\.0\.1)([:/])/, 'http://$1$2') });

async function startSp(workDir: string, definition: SpDefinition, port: number, helixApiUrl: string, adminApiKey: string): Promise<RunningSp> {
  const { identity } = await enrollSpService({ dir: workDir, definition, host: '127.0.0.1', port, helixApiUrl, adminApiKey });
  const gate = await createGate({
    serviceDid: identity.did,
    signingKey: identity.signingKey,
    helixApiUrl,
    displayName: definition.displayName,
    catalog: definition.scopeCatalog.map((entry) => entry.scope),
    windowSeconds: 30 * 24 * 3600,
    allowLoopbackHttp: true,
    loginUrl: `http://127.0.0.1:${port}/consent`,
  });
  const audit: Array<Record<string, unknown>> = [];
  const spApp = createSpApp({
    definition: { ...definition, port },
    issuer: { did: identity.did },
    gate,
    audit: createAuditEmitter({ serviceDid: identity.did, serviceName: definition.displayName, write: (line) => audit.push(JSON.parse(line) as Record<string, unknown>) }),
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = spApp.app.listen(port, '127.0.0.1', () => resolve(listening));
  });
  return { spApp, server, mcpUrl: `http://127.0.0.1:${port}/api/mcp`, serviceDid: identity.did, definition, audit };
}

async function onboardAgent(workDir: string, helixApiUrl: string, adminApiKey: string): Promise<{ did: string; signer: kyaos.Signer }> {
  const res = await fetch(`${helixApiUrl}/v1/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-api-key': adminApiKey },
    body: JSON.stringify({ name: 'Travel Planner Agent (test)', scopes: AGENT_PRIVILEGE_SCOPES, keyCustody: 'self' }),
  });
  const created = (await res.json()) as { enrollmentToken?: string };
  if (!created.enrollmentToken) throw new Error(`agent creation failed: HTTP ${res.status}`);
  const outDir = join(workDir, 'agent');
  const init = await helixInit({ apiUrl: helixApiUrl, enrollmentToken: created.enrollmentToken, outDir });
  const keyEnv = Object.fromEntries(
    (await readFile(init.files.signingKey, 'utf8')).split('\n').filter((line) => line.includes('=') && !line.startsWith('#')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  // HELIX_AGENT_DID and HELIX_SIGNING_KEY; the key id is read from the agent's DID document.
  return { did: init.did, signer: await EnvSigner.fromEnv({ env: keyEnv, resolveDid }) };
}

/** Signs in as `username` at the SP whose consent page `authorizationUrl` is, and plays the user on Helix's page. */
async function decideAs(sps: readonly SpDefinition[], authorizationUrl: string, decision: 'approve' | 'deny', username = DEMO_SERVICE_USER): Promise<void> {
  const link = new URL(authorizationUrl);
  const sp = sps.find((candidate) => String(candidate.port) === link.port);
  const user = sp?.users.find((candidate) => candidate.username === username);
  if (sp === undefined || user === undefined) throw new Error(`no SP user ${username} for ${authorizationUrl}`);
  // The SP's own sign-in: it answers with a redirect to Helix's page, carrying the pass it signed.
  const signedIn = await fetch(`${link.origin}/consent/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ start: link.searchParams.get('start') ?? '', username: user.username, password: user.password }).toString(),
  });
  // A live grant this user already gave the agent: the SP answers the request with it, and shows no Helix page.
  if (signedIn.status === 200 && (await signedIn.text()).includes('data-testid="sp-consent-reused"')) return;
  if (signedIn.status !== 303) throw new Error(`SP sign-in: HTTP ${signedIn.status}`);
  // Helix spends the pass, starts the page session (a cookie), and redirects to the page without it.
  const arrival = await fetch(signedIn.headers.get('location')!, { redirect: 'manual' });
  if (arrival.status !== 303) throw new Error(`consent page refused the pass: HTTP ${arrival.status}`);
  const cookie = arrival.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const pageUrl = new URL(arrival.headers.get('location')!, signedIn.headers.get('location')!).toString();
  const page = await fetch(pageUrl, { headers: { cookie } });
  const html = await page.text();
  if (!page.ok) throw new Error(`consent page: HTTP ${page.status}`);
  const field = (name: string): string => (html.match(new RegExp(`name="${name}" value="([^"]*)"`)) ?? [])[1] ?? '';
  const form = new URLSearchParams({ pageToken: field('pageToken'), ...(decision === 'approve' ? { grantDigest: field('grantDigest'), duration: 'window' } : {}) });
  // Allow sends the scopes left ticked (all of them, as the page starts); with none, Helix signs nothing.
  if (decision === 'approve') for (const [, scope] of html.matchAll(/name="scope" value="([^"]*)"/g)) form.append('scope', scope!);
  const answer = await fetch(`${pageUrl}/${decision}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: form.toString() });
  if (!answer.ok) throw new Error(`consent page refused the ${decision}: HTTP ${answer.status} ${(await answer.text()).slice(0, 300)}`);
}

export async function startHarness(airlinePort: number, hotelPort: number): Promise<Harness> {
  const workDir = await mkdtemp(join(tmpdir(), 'helix-consent-demo-'));
  const api = await startLiveApi();
  const airline = await startSp(workDir, AIRLINE, airlinePort, api.baseUrl, api.adminApiKey);
  const hotel = await startSp(workDir, HOTEL, hotelPort, api.baseUrl, api.adminApiKey);
  const agent = await onboardAgent(workDir, api.baseUrl, api.adminApiKey);
  const grants = new kyaos.consent.ConsentGrants();
  return {
    workDir,
    helixApiUrl: api.baseUrl,
    airline,
    hotel,
    agentDid: agent.did,
    signer: agent.signer,
    grants,
    grantAt: (sp) => grants.get({ serviceDid: sp.serviceDid, user: DEMO_SERVICE_USER }),
    callOptions: (sp, toolName, args) => ({
      signer: agent.signer,
      grants,
      forUser: DEMO_SERVICE_USER,
      spMcpUrl: sp.mcpUrl,
      serviceDid: sp.serviceDid,
      toolName,
      resolveDid,
      ...(args ? { args } : {}),
    }),
    decide: (authorizationUrl, decision, username) => decideAs([{ ...AIRLINE, port: airlinePort }, { ...HOTEL, port: hotelPort }], authorizationUrl, decision, username),
    stop: async () => {
      await Promise.all([airline, hotel].map((sp) => new Promise<void>((resolve) => sp.server.close(() => resolve()))));
      await api.stop();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}
