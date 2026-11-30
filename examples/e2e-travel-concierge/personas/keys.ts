// A persona's own key (self custody): the `signing-key.env` helix init wrote
// to its key directory, with its two variables, HELIX_AGENT_DID and
// HELIX_SIGNING_KEY. Everything the agent signs -- its request proofs, the
// hand-offs it starts, its own status list -- is signed here, locally.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EnvSigner, base58btcEncode, kyaos } from '@helixid/sdk-js';
import { keyDirFor } from '../config.js';
import { admin, helixFetch } from '../helixid.js';
import type { Persona } from './types.js';

/** DID documents are served by HelixID; on a local or compose network its https URLs are read over http. */
export const resolveDid = kyaos.verifier.createDidResolver({ fetch: helixFetch });

/** `NAME=value` lines of a signing-key.env, comments skipped. */
function envFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) env[match[1]!] = match[2]!;
  }
  return env;
}

const signers = new Map<string, Promise<kyaos.Signer>>();

/** The persona's Signer: its key from signing-key.env; the key id is found in its DID document, once. */
export function signerOf(persona: Persona): Promise<kyaos.Signer> {
  let signer = signers.get(persona.id);
  if (!signer) {
    signer = readFile(join(keyDirFor(persona.id), 'signing-key.env'), 'utf8').then((text) => EnvSigner.fromEnv({ env: envFile(text), resolveDid }));
    signer.catch(() => signers.delete(persona.id));
    signers.set(persona.id, signer);
  }
  return signer;
}

/** An eddsa-jcs-2022 Data Integrity proof by `signer` (the document's issuer): what HelixID verifies on a self-signed status list. */
async function signDataIntegrity(document: Record<string, unknown>, signer: kyaos.Signer): Promise<Record<string, unknown>> {
  const { proof: _ignored, ...unsecured } = document;
  void _ignored;
  const proof = {
    type: 'DataIntegrityProof',
    cryptosuite: 'eddsa-jcs-2022',
    created: new Date().toISOString(),
    verificationMethod: `${signer.did}#${signer.kid.replace(/^#/, '')}`,
    proofPurpose: 'assertionMethod',
  };
  const options = { ...proof, ...(unsecured['@context'] === undefined ? {} : { '@context': unsecured['@context'] }) };
  const signature = await signer.sign(kyaos.verifier.hashData(options, unsecured));
  return { ...unsecured, proof: { ...proof, proofValue: `z${base58btcEncode(signature)}` } };
}

/**
 * A self-custody issuer signs its own status list: HelixID hosts it but holds
 * no key for it, and serves nothing until the issuer has signed the current
 * bits. kyaos.handOff signs it when the hand-off is made; it is signed again
 * before a call that carries the link, as a signed list lapses.
 */
export async function publishOwnStatusList(persona: Persona, statusList: string): Promise<void> {
  const signer = await signerOf(persona);
  const unsigned = await admin<Record<string, unknown>>('GET', `/v1/status-list/${statusList}/unsigned`);
  await admin('PUT', `/v1/status-list/${statusList}`, await signDataIntegrity(unsigned, signer));
}
