import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONSENT_PASS_TYP,
  CONSENT_REQUEST_TYP,
  CONSENT_WITHDRAWAL_TYP,
  EnvSigner,
  derivePublicKey,
  didKeyDocument,
  generateKeyPair,
  publicKeyBytesToJwk,
  signRequest,
  verifyDelegationHop,
  type DidResolver,
} from '@helixid/core';
import { LIVE_HEDERA_TIMEOUT_MS, onboardLiveAgent, resetLiveTestDatabase, startLiveApi, type LiveApi } from '../utils/liveApi.js';

// KYA-OS story L3-H on the open-source server: a self-custody service whose did:web helixid hosts asks a
// user's consent; after logging its user in, the service sends them to the consent page with a pass it signed;
// the user approves there, the root hop is signed by the user's pairwise
// did:key (the one key helixid holds), and the service withdraws it under that key. The service's did:web
// is served by helixid itself, so this runs with LIVE_DID_METHOD=web.
describe.skipIf(process.env['LIVE_DID_METHOD'] !== 'web')('User consent (L3-H) live integration', () => {
  let api: LiveApi;

  beforeAll(async () => {
    await resetLiveTestDatabase();
    api = await startLiveApi();
  });

  afterAll(async () => {
    await api?.stop();
  });

  const json = async (path: string, init: RequestInit): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${api.baseUrl}${path}`, init);
    return { status: res.status, body: await res.json() };
  };
  const signed = (path: string, request: string) => json(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request }) });

  it('a consent approved on the page is signed by the user did:key and withdrawn under that key', async () => {
    const keys = generateKeyPair();
    const created = await json('/v1/services', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-api-key': api.adminApiKey },
      body: JSON.stringify({ name: 'live-consent-shop', domain: 'shop.example', requiredScopes: ['read:orders'], keyCustody: 'self', didHosting: 'helix', publicKeyJwk: publicKeyBytesToJwk(Buffer.from(derivePublicKey(keys.privateKey), 'hex')) }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const serviceDid = (created.body.did ?? created.body.service?.did) as string;
    const service = new EnvSigner({ did: serviceDid, envVar: 'K', env: { K: keys.privateKey } });
    const agent = await onboardLiveAgent(api, { agentName: 'Live Consent Agent', requestedScopes: ['read:orders'], requestedDomains: ['https://live-consent.agent.example.com'] });

    const grant = { validUntil: new Date(Date.now() + 3_600_000).toISOString(), credentialSubject: { invoker: agent.did, invocationTarget: serviceDid, parentCapability: serviceDid, allowedAction: ['read:orders'] } };
    const request = await signed('/v1/consent/requests', await signRequest({ serviceUserId: 'live-user', grant }, service, CONSENT_REQUEST_TYP, `${api.baseUrl}/v1/consent/requests`));
    expect(request.status, JSON.stringify(request.body)).toBe(201);

    const pagePath = `/consent/${request.body.id}`;
    // Without the service's pass the page does not open: the user starts at the service, which logs them in.
    expect((await fetch(`${api.baseUrl}${pagePath}`)).status).toBe(403);

    // The service, having logged in its user, signs a pass for this request and that user and redirects there.
    const pass = await signRequest(
      { consentRequestId: request.body.id, serviceUserId: 'live-user', exp: Math.floor(Date.now() / 1000) + 120 },
      service,
      CONSENT_PASS_TYP,
      `${api.baseUrl}${pagePath}`,
    );
    const started = await fetch(`${api.baseUrl}${pagePath}?pass=${encodeURIComponent(pass)}`, { redirect: 'manual' });
    expect(started.status, await started.clone().text()).toBe(303);
    const cookie = String(started.headers.get('set-cookie')).split(';')[0]!;
    const page = await fetch(`${api.baseUrl}${pagePath}`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    const field = (name: string): string => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
    const approve = await fetch(`${api.baseUrl}/consent/${request.body.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      // The user picks how long the grant lasts and ticks the scopes it covers.
      body: new URLSearchParams({ pageToken: field('pageToken'), grantDigest: field('grantDigest'), duration: '1h', scope: 'read:orders' }).toString(),
    });
    expect(approve.status, await approve.clone().text()).toBe(200);

    const result = (await json(`/v1/consent/requests/${request.body.id}`, {})).body as { status: string; consentId: string; hop: Record<string, any> };
    expect(result.status).toBe('approved');
    expect(result.hop.issuer).toMatch(/^did:key:z6Mk/);
    expect(await verifyDelegationHop(result.hop, (async (did: string) => didKeyDocument(did)) as unknown as DidResolver)).toMatchObject({ ok: true, invoker: agent.did });
    // One grant, valid for as long as the user chose (an hour).
    expect(Math.abs(Date.parse(result.hop.validUntil) - (Date.now() + 3_600_000))).toBeLessThan(60_000);

    const withdrawn = await signed('/v1/consent/withdrawals', await signRequest({ consentId: result.consentId }, service, CONSENT_WITHDRAWAL_TYP, `${api.baseUrl}/v1/consent/withdrawals`));
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    expect(withdrawn.body.revoked).toEqual([result.hop.id]);
  }, LIVE_HEDERA_TIMEOUT_MS);
});
