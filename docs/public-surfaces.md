# Helix ID Public Surfaces

This document lists the outside-facing API, SDK, LangChain, MCP, and CLI surfaces. It is a quick reference, not a full protocol guide.

## helix-api HTTP APIs

Base paths are mounted from `helix-api/src/server.ts`.

| Method | Path | Purpose | Main input | Main output / notes |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | Check API health and runtime adapters. | None. | Status, version, environment, storage, database, cache adapter. |
| `GET` | `/.well-known/did.json` | Serve issuer DID document for `did:web`. | None. | DID document or `DID_NOT_FOUND`. Cacheable for 1 hour. |
| `POST` | `/v1/dids` | Create a DID from an Ed25519 public key. | `publicKeyHex`, `subjectType`, optional HTTPS `domains`. | DID record, DID document, Hedera transaction id. |
| `GET` | `/v1/dids/:did` | Resolve DID to DID document. | DID path param, optional `?live=true`. | DID document. Returns `410` if deactivated. |
| `POST` | `/v1/dids/:did/services` | Add service endpoint to DID document. | `id`, `type`, HTTPS `serviceEndpoint`. | Updated DID document. |
| `DELETE` | `/v1/dids/:did/services/:endpointId` | Remove service endpoint. | DID and endpoint id path params. | Updated DID document. |
| `POST` | `/v1/dids/:did/deactivate` | Permanently deactivate DID. | DID path param. | `{ did, deactivated: true }`. |
| `POST` | `/v1/vcs` | Issue credential. | `subjectDid`, `subjectType`, scopes/name/user/expiry fields. | VC, VC id, status index, expiry. Requires `x-admin-api-key`. |
| `GET` | `/v1/vcs` | List credential summaries. | Optional `subjectDid`, `status`, `limit`. | Array of VC summaries with DID, scopes, status, issue/expiry time, and delegation parent. Requires `x-admin-api-key`. |
| `GET` | `/v1/vcs/:vcId` | Fetch credential details. | VC id path param. | Stored VC response. |
| `POST` | `/v1/vcs/:vcId/revoke` | Revoke credential by setting its bit on its issuer's status list. | VC id path param. | Updated VC status; the list is republished and a revocation signal goes out. Requires `x-admin-api-key`. |
| `POST` | `/v1/vcs/:vcId/renew` | Issue renewed credential from an existing VC. | VC id, optional `privilegeScopes`, `expiresInSeconds`. | New/renewed VC response. Requires `x-admin-api-key`. |
| `GET` | `/v1/status-list/:listId` | Serve an issuer's signed Bitstring Status List v1.0 credential (one list per issuer DID, `DataIntegrityProof` `eddsa-jcs-2022` by that issuer). | Status list id. | Signed list with `validFrom`/`validUntil`. `Cache-Control: no-cache` and an `ETag` (`304` on `If-None-Match`). `503 STATUS_LIST_UNSIGNED` while a self-custody issuer has not signed the current bits. |
| `GET` | `/v1/status-list/:listId/unsigned` | The unsigned list a self-custody issuer signs. | Status list id. | Unsigned list credential. |
| `PUT` | `/v1/status-list/:listId` | A self-custody issuer submits its signed list. | Signed list credential. | Accepted only with the stored bits and a proof by the issuer's `assertionMethod` key. |
| `POST` | `/v1/status-list/entries` | Claim a status entry on an issuer's list. | `issuer` (a DID). | `credentialStatus` entry. Requires `x-admin-api-key`. |
| `POST` | `/v1/status-list` | Create a status list if it is missing; an existing list is never reset. | Optional `listId`. | The signed list (`201`). Requires `x-admin-api-key`. |
| `POST` | `/v1/revocations` | Revoke a credential and every delegation hop below it, in one transaction. | `{ request }`: a JWS the revoker signed (`typ: kya-os-revocation+jwt`, `{iss, credentialId, iat, jti, aud}`), or `{ credentialId, revoker }` with `x-admin-api-key` for a revoker whose key Helix holds. | `{ credentialId, revoker, revoked }`. Allowed revokers: the direct issuer, any ancestor issuer, the root Responsible Party, an identity credential's `responsibleParty`; never the subject (`403`). `409` when already revoked. |
| `GET` | `/v1/events/revocations` | Revocation signal stream (Server-Sent Events). | Optional `Last-Event-ID`. | One RFC 8417 SET per revoked credential (`event: revocation`), signed by the Helix issuer; missed events replayed; heartbeat comments. |
| `GET`/`POST`/`DELETE` | `/v1/events/revocations/webhooks` | Endpoints that receive every SET by push (RFC 8935, `application/secevent+jwt`). | `url`. | Requires `x-admin-api-key`. `REVOCATION_WEBHOOK_URLS` adds endpoints from config. |
| `POST` | `/v1/verify` | Verify a request proof and its delegation chain with the SDK verifier (KYA-OS F-2; replaces `/v1/vp/verify`). | `proof`, `request`, `expectedAudience`, optional `chain`, `card`. | Verification result. Reads no database; status lists are read with their proofs verified. |
| `GET` | `/v1/sessions/public-key` | Return API session JWT verification public key. | None. | Ed25519 public key metadata. Cacheable for 1 hour. |
| `POST` | `/v1/enrollment-tokens` | Create enrollment token for an agent. | `agentName`, `requestedScopes`, optional `requestedDomains`, `expiry` (whole days), `maxDelegationDepth` (whole number 0 to 5, default 0, as for `POST /v1/agents`; every base visa the redeemed agent gets carries it). | `{ token, expiresAt? }`. A bad `maxDelegationDepth` is a `400 VALIDATION_ERROR`. |
| `POST` | `/v1/onboard` | Onboard an agent (server-custody): redeem an enrollment token in a single call. | `enrollmentToken`, optional `domains`. | `{ agentDid, vcId }`. Server generates and holds the agent's key; no separate challenge/verify step (agent self-custody is retired). |
| `POST` | `/v1/agents/:did/vp` | Sign a Verifiable Presentation on behalf of a server-custody agent. | DID path param, VP options. | Signed VP. Requires `x-admin-api-key`. |
| `POST` | `/v1/agents/:did/delegate` | Delegate a slice of a server-custody agent's authority to another DID. | DID path param, `to`, `scopes`, `expiresIn`, optional `vcId`. | Delegated VC. Requires `x-admin-api-key`. |
| `POST` | `/v1/challenges` | Issue user verification challenge. | `did`, `purpose: "user_verification"`. | Challenge id, nonce, expiry. |
| `POST` | `/v1/challenges/:challengeId/verify` | Verify user challenge signature. | Challenge id, `signature`. | Verified DID and optional VC. |
| `GET` | `/v1/audit-log` | List recorded audit events (KYA-OS typed events, story A-1, recorded through the A-2 recorder). | Optional `eventType`, `family`, `correlationId`, `ledgerId`, `since`, `cursor`, `limit`. | One page, newest first: `{ items, nextCursor }`, each item `{ id, recordedAt, eventDigest, event, ledgerId, ledgerEpochId, sequence, entryDigest, receipt }`; pass `nextCursor` back as `cursor` (null on the last page). Requires `x-admin-api-key` (or the same key as a bearer token). |
| `POST` | `/v1/audit-log/events` | Record one typed producer event. | The event itself (`audit-event.schema.json`; an unknown member is a 400). | `201 { recorded, eventId, eventDigest, entry }`, the recorder's signed entry; a redelivery returns the original one, the same id with other content is a 409. Requires the admin key. |
| `POST`, `GET` | `/v1/audit-log/evidence`, `/v1/audit-log/evidence/:objectId` | Store and read an encrypted evidence object an event references. | `{ ref, ciphertextBase64url }`. | The reference and ciphertext; a disposed object is a 404. Requires the admin key. |
| `POST` | `/v1/audit/submissions` | Submit one producer event to the authoritative recorder (story A-2). | `{ ledgerId?, expectedLedgerEpochId?, producerEvent, encryptedEvidence? }`. | `201 { entry }`: the entry with its sequence, epoch, predecessor digest and the recorder's signed receipt. Requires the admin key. |
| `GET` | `/v1/audit/ledgers`, `/v1/audit/ledgers/:ledgerId/epochs`, `/v1/audit/ledgers/:ledgerId/epochs/:epochId/entries` | Ledgers, their epochs, and one epoch's entries exactly as stored (an export for offline verification). | Path params. | JSON. Requires the admin key. |
| `GET` | `/v1/audit/ledgers/:ledgerId/verify` | Walk the ledger and report the first broken link (the `helix-audit verify` check). | Optional `trustedRecorder` (repeatable). | `{ ok, epochs, entriesVerified, brokenLink?, warnings }`. Requires the admin key. |
| `POST` | `/v1/audit/ledgers/:ledgerId/epochs` | Open a successor epoch. | `reason`: `failover`, `retention_rollover`, `key_rotation` or `restore`. | The transition, with the new genesis. Requires the admin key. |
| `POST` | `/v1/audit/ledgers/:ledgerId/legal-holds`, `/v1/audit/legal-holds/:holdId/release`, `/v1/audit/ledgers/:ledgerId/disposals` | Retention administration, each recorded in the ledger. | `{ holdId, target }`; none; `{ target }`. | The recorded entry; a disposal under hold or below the retention floor is a 409. Requires the admin key. |

## SDK Methods

Public SDK exports come from `helix-sdk-js/src/index.ts`.

### `HelixClient`

API-backed client. Construct with no args for SDK-only mode, or with API base URL and optional `{ adminApiKey }`.

| Method | Purpose |
| --- | --- |
| `createDID(options)` | Generate keypair and call `POST /v1/dids`. |
| `resolveDID(did, options?)` | Resolve DID through API, optionally live. |
| `addServiceEndpoint(did, endpoint)` | Add DID service endpoint. |
| `removeServiceEndpoint(did, endpointId)` | Remove DID service endpoint. |
| `deactivateDID(did, reason)` | Deactivate DID. |
| `issueVC(options)` | Issue VC through API. |
| `getVC(vcId)` | Fetch VC details. |
| `listVCs(filters?)` | List VC summaries through API. |
| `revokeVC(vcId)` | Revoke VC through API. |
| `renewVC(vcId, overrides?)` | Renew VC with optional scope/expiry overrides. |
| `getStatusList(listId)` | Fetch status list credential. |
| `createStatusList(options?)` | Create or replace the active status list credential through the API. |
| `getAuditLog(filters?)` | List API audit events. |
| `verifyVP(vp, options?)` | Verify VP via `POST /v1/vp/verify`; the API records the `VP_VERIFIED` / `VP_REJECTED` audit entry. |
| `checkVCStatus(vc)` | Return `active`, `revoked`, or `expired`. |
| `fetchSessionPublicKey()` | Fetch public key for API-issued session JWTs. |
| `verifySessionToken(token, publicKeyHex)` | Verify API session token locally. |
| `onboardAgent(enrollmentToken, domains?)` | Redeem an enrollment token; the legacy route, where the server generates and holds the agent's key. New agents use `helix init` and hold their own key. |
| `signVP(did, targetService, options?)` | Sign a VP on behalf of a server-custody agent; options `userDid`, `grantVC`, `vcId` (server- or enterprise-side, depending on `apiKey`). |
| `delegateAuthority(did, to, scopes, expiresIn, options?)` | Delegate a slice of a server-custody agent's authority to another DID. |
| `requestUserChallenge(userDid)` | Request user verification challenge. |
| `verifyUserChallenge(challengeId, signature)` | Verify user challenge signature. |

### `AgentWallet`

Local encrypted wallet and credential store for a DID whose key the caller holds (e.g. an issuer/SP DID from `helix did create`). Agents don't use one — their keys are server-held.

| Method | Purpose |
| --- | --- |
| `credentials` | Getter returning parsed signed VCs. |
| `did` / `getDID()` | Return wallet DID. |
| `getPublicKey()` | Return public key hex. |
| `getPrivateKeyHex()` | Return private key hex in memory. |
| `createDID(subjectType)` | Create DID through attached `HelixClient`. |
| `addService(endpoint)` | Add service endpoint for wallet DID. |
| `removeService(endpointId)` | Remove service endpoint for wallet DID. |
| `deactivate(reason?)` | Deactivate wallet DID through client. |
| `sign(data)` | Sign string or bytes with wallet key. |
| `save(data, passphrase, filePath)` | Encrypt and write wallet file. |
| `load(passphrase, filePath)` | Decrypt wallet data. |
| `getPrivateKey(passphrase, filePath)` | Load and return private key. |
| `addCredential(vc)` / `addCredential(vcId, vcJson, path, passphrase)` | Add VC to in-memory/file wallet. |
| `updateCredential(vcId, vcJson, path, passphrase)` | Replace stored credential. |
| `removeCredential(vcId, path, passphrase)` | Remove stored credential. |
| `listCredentials(passphrase, path)` | List stored credential metadata. |
| `getCredential(vcId, passphrase, path)` | Fetch one stored credential metadata entry. |
| `getLatestCredential(options, passphrase, path)` | Fetch latest credential, optionally by VC type. |
| `AgentWallet.credentialFromVC(vcId, vc)` | Build wallet metadata from VC JSON. |
| `AgentWallet.load(path, passphrase)` | Load wallet as an `AgentWallet` instance. |

### VP, delegation, scopes, sessions, resolver

| Export | Purpose |
| --- | --- |
| `new VPBuilder({ credentials, holderDid, targetService, userDid? }).sign(privateKeyHex, verificationMethodId)` | Build and sign a short-lived VP for a target service. `credentials` carries 1–2 entries: exactly one agent-authority VC, plus at most one consent grant VC. `userDid` is optional; when omitted, `delegatedBy` is absent from the payload. |
| `verifyVP(vp, client, options?)` | Verify VP signature, VC signature, expiry, revocation, target service, and delegation chain via `POST /v1/vp/verify` (no local fallback). |
| `checkScope(result, requiredScope)` | Boolean scope check on `VerifyVPResult`. |
| `requireScope(result, requiredScope)` | Throw if required scope is missing. |
| `new SessionManager({ secret, ttl }).issue(input)` | Issue HMAC session JWT from verified agent/scopes. |
| `SessionManager.verify(token)` | Verify session JWT and return claims. |
| `new HelixDidResolver({ baseUrl }).resolve(did, options?)` | Resolve DID via Helix API into DID Resolution result. |
| `mapApiError(body)` | Convert API error response into SDK `HelixError`. |

## LangChain Adapter

Package: `@helixid/langchain`.

| Export | Purpose |
| --- | --- |
| `HelixIDMiddleware(options)` | Returns LangChain callback config that injects `_helixVP` into object tool input before tool start. |
| `HelixIDToolWrapper(tool, options)` | Wraps a structured tool and injects `_helixVP` before calling the original `_call`. |
| `filterToolsByScope(tools, client, agentDid)` | Filters tools by `tool.metadata.requiredScope` or tool name against the scopes of the agent's active VC (`client.listVCs()`). |
| `encodeBase64UrlJson(value)` | Encodes VP/object as base64url JSON. |

Options: `client` (`HelixClient`), `agentDid`, `targetService`, optional `userDid`. VPs are signed server-side via `client.signVP()`.

## MCP Adapter

Package: `@helixid/mcp`.

| Export | Purpose |
| --- | --- |
| `attachHelixVP(toolCall, options)` | Client-side helper that requests a server-signed VP (`client.signVP()`) and attaches `_helixVP` to MCP tool input. |
| `helixidMCPMiddleware(options)` | Server-side middleware that requires `_helixVP`, verifies it, and enforces optional scopes. |

Options:

- `AttachHelixVPOptions`: `client`, `agentDid`, `targetService`, optional `userDid`.
- `MCPMiddlewareOptions`: `client`, optional `requiredScopes`, optional `allowSelfSigned`.

## Consent Widget

Package: `@helixid/widget`. Two entry points — the server module must not be
bundled into the browser.

| Export | Entry point | Purpose |
| --- | --- | --- |
| `resolveConsentScopes(options)` | `@helixid/widget/server` | Resolves the SP's full grantable-scope catalog: curated fallback ∪ MCP `tools/list` scopes ∪ `accept-terms`. Takes no requested-scope or agent input. |
| `humanizeScope(scope)` | `@helixid/widget/server` | Last-resort label for a scope neither source describes (`book:flights` → `book flights`). |
| `createConsentController(props)` | `@helixid/widget` | Headless consent-selection state: scope checkboxes with required handling, durability choice, fetch/error state, `onAccept`/`onDecline`. |
| `DEFAULT_DURABILITY_OPTIONS` | `@helixid/widget` | The two durability choices offered by default. |

Options and types:

- `ResolveConsentScopesOptions`: optional `mcpServerUrl`, `curatedFallback` (SP-owned).
- `HelixConsentWidgetProps`: `agentDid`, `agentName`, `userIdentifier`, `serviceDid`, exactly one of `scopeOptions`/`scopesEndpoint`, optional `agentAvatarUrl`, `durabilityOptions`, `defaultDurability`, plus `onAccept`/`onDecline`.
- `ConsentSelection`: `scopes`, `durability`.

The SP owns the scope-resolution route itself (HelixID ships only its
contract): `GET <scopesEndpoint>?agentDid=<did>` → `{ scopeOptions }`, running
under the consent page's own session auth. `agentDid` is carried for audit
correlation only and must not change the returned catalog.

## CLI Commands

Binary: `helix`.

| Command | Purpose | Required options | Optional options |
| --- | --- | --- | --- |
| `helix did create` | Create DID and encrypted wallet. For `--method web`, also creates the SP's initial status list by default. | `--method <web|hedera>`, `--wallet <path>` | `--domain <domain>`, `--network <testnet|previewnet|mainnet>`, `--no-status-list`, `--status-list-length <bits>`, `--status-list-output <path>`, `--status-list-base-url <url>` |
| `helix issuer init` | Validate issuer wallet readiness. | `--wallet <path>` | None. |
| `helix status-list create` | Create signed BitstringStatusList credential file. | `--length <bits>`, `--output <path>`, `--base-url <url>`, `--wallet <path>` | None. |
| `helix vc issue` | Issue `HelixAgentCredential` to agent DID. | `--agent-did <did>`, `--scopes <csv>`, `--expires <duration>`, `--status-list <path>`, `--base-url <url>`, `--wallet <path>` | `--output <path>`, `--max-delegation-depth <depth>` |
| `helix revoke` | Revoke credential by flipping status-list bit. | `--vc-id <vcId>`, `--status-list <path>`, `--wallet <path>` | None. |
| `helix wallet inspect` | Inspect wallet without printing private key. | `--wallet <path>` | None. |
