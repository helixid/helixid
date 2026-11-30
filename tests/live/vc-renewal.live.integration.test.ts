import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import { HelixClient } from '@helixid/sdk-js';
import { generateKeyPair, publicKeyToMultibase } from '@helixid/core';
import {
  LIVE_HEDERA_TIMEOUT_MS,
  onboardLiveAgent,
  resetLiveTestDatabase,
  startLiveApi,
  type LiveApi,
} from '../utils/liveApi.js';

// Renewal here is HelixClient.renewVC(), and only a user credential renews:
// the Helix issuer re-signs it for the same user with a fresh id and
// validity. An agent has no identity credential, and its base visas
// (capability attestations) are re-issued by their issuer, never renewed here.
describe('VC Renewal Live Integration', () => {
  let api: LiveApi;

  beforeAll(async () => {
    await resetLiveTestDatabase();
    api = await startLiveApi();
  });

  afterAll(async () => {
    await api?.stop();
  });

  /** A user's own did:key, the subject of a user credential. */
  function userDid(): string {
    return `did:key:${publicKeyToMultibase(generateKeyPair().publicKey)}`;
  }

  it('issues a fresh user credential on renewal and links it back to the one it replaces', async () => {
    const client = new HelixClient(api.baseUrl, { adminApiKey: api.adminApiKey });
    const subjectDid = userDid();
    const issued = await client.issueVC({ subjectDid, subjectType: 'user', userId: 'live-renewal-user' });

    const renewed = await client.renewVC(issued.vcId, {});

    expect(renewed.vcId).not.toBe(issued.vcId);
    const renewedVc = renewed.vc as Record<string, unknown>;
    expect(renewedVc['type']).toEqual(expect.arrayContaining(['VerifiableCredential', 'HelixUserCredential']));
    expect(renewedVc['issuer']).toBe(api.issuerDid);
    expect(renewedVc['credentialSubject']).toMatchObject({ id: subjectDid, userId: 'live-renewal-user' });

    const oldVcDetails = await client.getVC(issued.vcId);
    expect(oldVcDetails.renewedByVcId).toBe(renewed.vcId);
    // The renewed credential has the same issuer, subject and user, so it replaces the old one, which is revoked:
    // the user never holds two of the same credential at once.
    expect(oldVcDetails.status).toBe('revoked');
    expect((await client.getVC(renewed.vcId)).status).toBe('active');
  }, LIVE_HEDERA_TIMEOUT_MS);

  it("refuses to renew an agent's base visa, and leaves it as it was", async () => {
    const client = new HelixClient(api.baseUrl, { adminApiKey: api.adminApiKey });
    const http = supertest(api.baseUrl);
    const agent = await onboardLiveAgent(api, {
      agentName: 'Live Renewal Agent',
      requestedScopes: ['read:orders', 'write:orders'],
      requestedDomains: ['https://live-renewal.agent.example.com'],
    });

    await expect(client.renewVC(agent.vcId, {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const details = await client.getVC(agent.vcId);
    expect(details.status).toBe('active');
    expect(details.renewedByVcId ?? null).toBeNull();
    const credentialsRes = await http
      .get(`/v1/agents/${encodeURIComponent(agent.did)}/credentials`)
      .set('x-admin-api-key', api.adminApiKey);
    expect(credentialsRes.statusCode).toBe(200);
    expect(credentialsRes.body).not.toHaveProperty('identity');
    const attested = (credentialsRes.body.attestations as Array<{ credential: { credentialSubject: { capability: string } } }>)
      .map((entry) => entry.credential.credentialSubject.capability)
      .sort();
    expect(attested).toEqual(['read:orders', 'write:orders']);
  }, LIVE_HEDERA_TIMEOUT_MS);

  it('rejects renewing an already-revoked user credential', async () => {
    const client = new HelixClient(api.baseUrl, { adminApiKey: api.adminApiKey });
    const issued = await client.issueVC({ subjectDid: userDid(), subjectType: 'user', userId: 'live-renewal-revoked-user' });

    await client.revokeVC(issued.vcId);
    expect((await client.getVC(issued.vcId)).status).toBe('revoked');

    await expect(client.renewVC(issued.vcId, {})).rejects.toMatchObject({
      code: 'VC_ALREADY_REVOKED',
    });
  }, LIVE_HEDERA_TIMEOUT_MS);
});
