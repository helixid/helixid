// One Service Provider app. Both demo SPs are this same shape: only the tool
// catalog and scope strings differ.
//
//   POST /api/mcp        MCP endpoint (tools/list + tools/call). Open tools run
//                        for anyone; a scoped tool needs the user's consent,
//                        verified from the call itself (see kyaos-gate.ts).
//   GET  /consent        This SP's consent page: its own sign-in, then Helix's.
//   POST /consent/login  The sign-in form's answer.
//
// Consent is not a grant this SP signs. A call without the user's authority
// gets the signed needs_authorization challenge; its authorizationUrl is this
// SP's own /consent page. There the SP logs its user in and sends them to
// Helix's consent page, branded as this SP, with a pass it signed; there the
// user's own did:key signs one grant for the agent, for as long as the user
// chooses. The agent sends the call again with that grant; this SP verifies it
// like any other chain. The SP holds no key able to sign as a user.

import express, { type Express, type Request, type Response } from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import type { SpDefinition } from '../helixid-config/index.js';
import type { AuditEmitter } from './audit.js';
import { challengeToolResult, type Gate } from './kyaos-gate.js';

export interface SpIssuer {
  /** This service's did:web (Helix-hosted, its key kept by the SP). */
  did: string;
}

export interface SpAppOptions {
  definition: SpDefinition;
  issuer: SpIssuer;
  /** The SP's KYA-OS gate: local verification, the signed challenge, response proofs. */
  gate: Gate;
  /** Where this SP reports its own activity events; optional. */
  audit?: AuditEmitter;
}

/** Test-visible counters. */
export interface SpCounters {
  /** Times a tool call was answered with a consent challenge. */
  consentRequired: number;
  /** Times a scoped tool ran on the user's consent. */
  authorized: number;
}

export interface SpApp {
  app: Express;
  counters: SpCounters;
  definition: SpDefinition;
  issuerDid: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
}

/** The SP's own sign-in cookie: which of its users is logged in on this browser. */
const SESSION_COOKIE = 'sp_session';

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

const withoutControlArguments = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).filter(([name]) => !name.startsWith('_kyaos') && name !== '_helixCorrelationId'));

export function createSpApp(options: SpAppOptions): SpApp {
  const { definition, issuer, gate } = options;
  const counters: SpCounters = { consentRequired: 0, authorized: 0 };
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const log = (message: string): void => {
    console.log(`[${new Date().toISOString()}] [${definition.id}] ${message}`);
  };
  const audit: AuditEmitter = options.audit ?? { emit: () => undefined };

  // The agent reads `did` from here at startup: Helix minted it at enrollment.
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', sp: definition.id, did: issuer.did, tools: definition.tools.map((tool) => tool.name) });
  });

  // ── This SP's consent page: its own sign-in, then Helix's consent page ──
  // The challenge's link lands here (`/consent?start=<id>`). Signed out, the user
  // sees this SP's login; signed in, the SP creates the consent request at
  // Helix for that user and redirects there with a pass it signed. Helix runs
  // no login of its own and opens its page only with that pass.
  const sessions = new Map<string, string>();
  const userOf = (req: Request): string | undefined => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    return token === undefined ? undefined : sessions.get(token);
  };
  const page = (title: string, body: string): string =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem}label{display:block;margin:.75rem 0 .25rem}input{width:100%;padding:.5rem;box-sizing:border-box}button{margin-top:1rem;padding:.6rem 1.2rem}.error{color:#b00020}</style></head>` +
    `<body><h1>${escapeHtml(definition.displayName)}</h1>${body}</body></html>`;
  const loginForm = (startId: string, error?: string): string =>
    page(
      `Sign in to ${definition.displayName}`,
      `<p>Sign in to your ${escapeHtml(definition.displayName)} account to review what the agent asks to do.</p>` +
        (error === undefined ? '' : `<p class="error" data-testid="sp-login-error">${escapeHtml(error)}</p>`) +
        `<form method="post" action="/consent/login" data-testid="sp-login-form"><input type="hidden" name="start" value="${escapeHtml(startId)}">` +
        `<label for="username">Username</label><input id="username" name="username" autocomplete="username" required>` +
        `<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>` +
        `<button type="submit" data-testid="sp-login-submit">Sign in</button></form>`,
    );
  const sendToHelix = async (res: Response, startId: string, username: string): Promise<void> => {
    try {
      const url = await gate.startConsent(startId, username);
      if (url === undefined) {
        // The user already allowed this agent here (a live grant answered the request): no Helix page; the agent picks the grant up by itself.
        log(`CONSENT start for ${username}: already allowed, the live grant answered it`);
        res.type('html').send(page('Already allowed', '<p data-testid="sp-consent-reused">You already allowed this. You can go back to the agent.</p>'));
        return;
      }
      log(`CONSENT start for ${username}: to Helix's consent page`);
      res.redirect(303, url);
    } catch (error) {
      // An unknown or used start id, or Helix refused the consent request.
      log(`CONSENT start refused: ${(error as Error).message}`);
      res.status(410).type('html').send(page('Consent link expired', `<p data-testid="sp-consent-expired">${escapeHtml((error as Error).message)}</p>`));
    }
  };

  app.get('/consent', async (req: Request, res: Response) => {
    const startId = typeof req.query['start'] === 'string' ? req.query['start'] : '';
    const username = userOf(req);
    if (username === undefined) {
      res.type('html').send(loginForm(startId));
      return;
    }
    await sendToHelix(res, startId, username);
  });

  app.post('/consent/login', express.urlencoded({ extended: false, limit: '8kb' }), async (req: Request, res: Response) => {
    const { start, username, password } = req.body as { start?: string; username?: string; password?: string };
    const user = definition.users.find((candidate) => candidate.username === username && candidate.password === password);
    if (user === undefined) {
      res.status(401).type('html').send(loginForm(start ?? '', 'Wrong username or password'));
      return;
    }
    const token = randomBytes(24).toString('base64url');
    sessions.set(token, user.username);
    res.setHeader('set-cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`);
    log(`LOGIN ${user.username}`);
    await sendToHelix(res, start ?? '', user.username);
  });

  app.post('/api/mcp', async (req: Request, res: Response) => {
    const rpc = req.body as JsonRpcRequest;

    if (rpc.method === 'tools/list') {
      res.json(
        jsonRpcResult(rpc.id, {
          tools: definition.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            ...(tool.metadata !== undefined ? { metadata: tool.metadata } : {}),
          })),
        }),
      );
      return;
    }
    if (rpc.method !== 'tools/call') {
      res.json(jsonRpcError(rpc.id, -32601, `Method not found: ${String(rpc.method)}`));
      return;
    }

    const params = rpc.params ?? {};
    const toolName = params.name ?? '';
    const args = params.arguments ?? {};
    const tool = definition.tools.find((entry) => entry.name === toolName);
    if (!tool) {
      res.json(jsonRpcError(rpc.id, -32602, `Unknown tool: ${toolName}`));
      return;
    }
    const requiredScope = tool.metadata?.requiredScope;
    const correlationId = typeof args['_helixCorrelationId'] === 'string' ? args['_helixCorrelationId'] : undefined;
    const request = { method: 'tools/call', params: params as Record<string, unknown> };

    // Open, read-only tools run with no proof and no scope check.
    if (!requiredScope) {
      log(`OPEN    ${toolName}`);
      const output = runTool(toolName, withoutControlArguments(args), 'anonymous');
      audit.emit({ event: 'tool.call.completed', correlationId, toolName, result: 'success', resultSummary: summarizeToolResult(toolName, output), reason: 'OPEN_TOOL_NO_SCOPE_REQUIRED' });
      res.json(jsonRpcResult(rpc.id, { structuredContent: output }));
      return;
    }

    // The agent's own request proof, and the chain the user signed when there is one: verified here, from the call alone.
    const verdict = await gate.verify(request);
    if (!verdict.ok) {
      log(`DENIED  ${toolName}  ${verdict.code}`);
      audit.emit({ event: 'proof.rejected', correlationId, toolName, requiredScope, result: 'failure', reason: verdict.code, resultSummary: `Verification failed (${verdict.code})` });
      res.json(jsonRpcResult(rpc.id, await gate.sign(request, { isError: true, content: [{ type: 'text', text: verdict.message }], structuredContent: { error: verdict.code } }, 'denied')));
      return;
    }

    let scopes = verdict.scopes;
    // A retry that carries a resume token and the grant (an agent may send one; this demo's agent sends the call again with the grant instead): the grant is verified in full before it grants anything.
    const retry = gate.needsAuthorization.readRetry({ input: args });
    if (retry !== undefined) {
      try {
        const granted = await gate.needsAuthorization.authorizeRetry(retry.resumeToken, retry.credential, { agentDid: verdict.agentDid, tool: toolName, scopes: [requiredScope] });
        scopes = [...new Set([...scopes, ...granted.scopes])];
      } catch (error) {
        const reason = (error as { reason?: string }).reason ?? 'resume_refused';
        log(`DENIED  ${toolName}  retry refused (${reason})`);
        res.json(jsonRpcResult(rpc.id, await gate.sign(request, { isError: true, content: [{ type: 'text', text: (error as Error).message }], structuredContent: { error: reason } }, 'denied', verdict.agentDid)));
        return;
      }
    }

    if (!scopes.includes(requiredScope)) {
      counters.consentRequired += 1;
      // Whose consent it is, the agent does not say: the user logs in at this SP's consent page.
      log(`CONSENT ${toolName}  agent ${verdict.agentDid} lacks ${requiredScope}; challenge points at this SP's consent page`);
      audit.emit({
        event: 'authorization.denied',
        correlationId,
        agentDid: verdict.agentDid,
        toolName,
        requiredScope,
        effectiveScopes: scopes,
        result: 'blocked',
        reason: 'NEEDS_AUTHORIZATION',
        resultSummary: `${toolName} needs consent: the user has not yet authorized ${definition.displayName}`,
      });
      let challenge;
      try {
        challenge = await gate.challenge({ agentDid: verdict.agentDid, tool: toolName, scope: requiredScope });
      } catch (error) {
        // Helix refused the consent request (an agent not attested for the scope, say): no URL to send.
        log(`DENIED  ${toolName}  consent request refused: ${(error as Error).message}`);
        res.json(jsonRpcError(rpc.id, -32603, `Could not ask for consent: ${(error as Error).message}`, { code: 'CONSENT_REQUEST_FAILED' }));
        return;
      }
      res.json(jsonRpcResult(rpc.id, await gate.sign(request, challengeToolResult(challenge), 'needs_authorization', verdict.agentDid)));
      return;
    }

    counters.authorized += 1;
    log(`GRANTED ${toolName}  agent=${verdict.agentDid}  user=${verdict.userDid ?? '-'}  scopes=[${scopes.join(', ')}]  level=${verdict.level}`);
    audit.emit({
      event: 'authorization.approved',
      correlationId,
      agentDid: verdict.agentDid,
      ...(verdict.userDid === undefined ? {} : { userDid: verdict.userDid }),
      toolName,
      requiredScope,
      effectiveScopes: scopes,
      result: 'success',
      resultSummary: `Authorized for "${requiredScope}" on the user's consent`,
    });
    const output = runTool(toolName, withoutControlArguments(args), verdict.agentDid, verdict.userDid);
    audit.emit({ event: 'tool.call.completed', correlationId, agentDid: verdict.agentDid, toolName, requiredScope, effectiveScopes: scopes, result: 'success', resultSummary: summarizeToolResult(toolName, output) });
    res.json(jsonRpcResult(rpc.id, await gate.sign(request, { structuredContent: output }, 'allowed', verdict.agentDid)));
  });

  return { app, counters, definition, issuerDid: issuer.did };
}

// ── C4: the booking backend ──────────────────────────────────────────────

/**
 * One human-readable line describing what a tool actually did — the "Result"
 * column of the activity trail. Reads only from the tool's own output, so it
 * cannot claim something the call did not return.
 */
function summarizeToolResult(toolName: string, output: Record<string, unknown>): string {
  const flights = output['flights'];
  if (Array.isArray(flights)) {
    return `${flights.length} flight${flights.length === 1 ? '' : 's'} found`;
  }
  const hotels = output['hotels'];
  if (Array.isArray(hotels)) {
    return `${hotels.length} hotel${hotels.length === 1 ? '' : 's'} found`;
  }
  const bookingId = output['bookingId'];
  if (typeof bookingId === 'string' && bookingId) {
    const status = typeof output['status'] === 'string' ? output['status'] : 'OK';
    return `${status} — ${bookingId}`;
  }
  return `${toolName} completed`;
}

function runTool(
  toolName: string,
  args: Record<string, unknown>,
  agentDid: string,
  /** The user's did:key that signed the grant: whom the booking is for. */
  userDid?: string,
): Record<string, unknown> {
  const onBehalfOf = userDid === undefined ? {} : { onBehalfOf: userDid };
  switch (toolName) {
    case 'search_flights': {
      const origin = String(args['origin'] ?? '').toUpperCase();
      const destination = String(args['destination'] ?? '').toUpperCase();
      const departureDate = String(args['departureDate'] ?? '');
      const travelers = Math.max(1, Number(args['travelers'] ?? 1) || 1);
      const carrierPref = String(args['carrier'] ?? '').trim().toLowerCase();

      const route = `${origin}-${destination}`;
      const inventory = FLIGHT_INVENTORY[route] ?? [];
      // No date given means "any date" — still searchable — rather than an
      // empty result; a date that IS given still has to fall in the bookable
      // window.
      const dateAvailable = departureDate === '' || isSearchableDate(departureDate);

      let flights = dateAvailable ? inventory : [];
      // An airline preference narrows the list; "any" or an unknown carrier
      // leaves it untouched so the user is never left with nothing.
      if (carrierPref && carrierPref !== 'any') {
        const narrowed = flights.filter((f) => f.carrier.toLowerCase().includes(carrierPref));
        if (narrowed.length) flights = narrowed;
      }

      return {
        query: { origin, destination, departureDate, travelers, carrier: carrierPref || 'any' },
        flights: flights.map((flight) => ({
          ...flight,
          origin,
          destination,
          departureDate,
          travelers,
          totalFare: flight.fare * travelers,
        })),
      };
    }
    case 'book_flight':
      return {
        bookingId: `FLT-${randomUUID().slice(0, 8).toUpperCase()}`,
        flightId: String(args['flightId'] ?? ''),
        status: 'CONFIRMED',
        bookedBy: agentDid,
        ...onBehalfOf,
      };
    case 'modify_booking':
      return {
        bookingId: String(args['bookingId'] ?? ''),
        status: 'MODIFIED',
        modifiedBy: agentDid,
        ...onBehalfOf,
      };
    case 'search_hotels': {
      const city = String(args['city'] ?? 'DEL').toUpperCase();
      const maxNightlyRate = Number(args['maxNightlyRate'] ?? 0) || 0;
      const guests = Math.max(1, Number(args['guests'] ?? 1) || 1);

      let hotels = HOTEL_INVENTORY[city] ?? [];
      // A budget cap narrows the list, but never to nothing — if everything is
      // above budget, show the cheapest so the conversation can continue.
      if (maxNightlyRate > 0) {
        const affordable = hotels.filter((h) => h.nightlyRate <= maxNightlyRate);
        hotels = affordable.length
          ? affordable
          : [...hotels].sort((a, b) => a.nightlyRate - b.nightlyRate).slice(0, 1);
      }

      return {
        query: { city, maxNightlyRate: maxNightlyRate || null, guests },
        hotels: hotels.map((hotel) => ({ ...hotel, city, guests })),
      };
    }
    case 'book_hotel':
      return {
        bookingId: `HTL-${randomUUID().slice(0, 8).toUpperCase()}`,
        hotelId: String(args['hotelId'] ?? ''),
        status: 'CONFIRMED',
        bookedBy: agentDid,
        ...onBehalfOf,
      };
    default:
      return { ok: true };
  }
}

/**
 * Demo inventory. Two carriers per route so an airline preference is a real
 * filter, and a spread of fares so party size visibly changes the total.
 */
const FLIGHT_INVENTORY: Record<
  string,
  Array<{ flightId: string; carrier: string; departs: string; arrives: string; durationMinutes: number; stops: number; fare: number; cabin: string }>
> = {
  'TVM-DEL': [
    { flightId: 'HA401', carrier: 'Helix Air', departs: '08:20', arrives: '11:05', durationMinutes: 165, stops: 0, fare: 8450, cabin: 'Economy' },
    { flightId: 'HA733', carrier: 'Helix Air', departs: '19:05', arrives: '21:50', durationMinutes: 165, stops: 0, fare: 6980, cabin: 'Economy' },
    { flightId: 'SK512', carrier: 'Skyline', departs: '13:40', arrives: '17:20', durationMinutes: 220, stops: 1, fare: 5600, cabin: 'Economy' },
  ],
  'TVM-BOM': [
    { flightId: 'HA215', carrier: 'Helix Air', departs: '07:10', arrives: '09:15', durationMinutes: 125, stops: 0, fare: 6300, cabin: 'Economy' },
    { flightId: 'SK629', carrier: 'Skyline', departs: '16:45', arrives: '19:10', durationMinutes: 145, stops: 0, fare: 4850, cabin: 'Economy' },
  ],
  'DEL-TVM': [
    { flightId: 'HA402', carrier: 'Helix Air', departs: '14:30', arrives: '17:20', durationMinutes: 170, stops: 0, fare: 8100, cabin: 'Economy' },
    { flightId: 'SK513', carrier: 'Skyline', departs: '06:15', arrives: '10:05', durationMinutes: 230, stops: 1, fare: 5400, cabin: 'Economy' },
  ],
  'BOM-TVM': [
    { flightId: 'HA216', carrier: 'Helix Air', departs: '18:15', arrives: '20:20', durationMinutes: 125, stops: 0, fare: 6150, cabin: 'Economy' },
  ],
};

const HOTEL_INVENTORY: Record<
  string,
  Array<{ hotelId: string; name: string; nightlyRate: number; rating: number; area: string; amenities: string[] }>
> = {
  DEL: [
    { hotelId: 'HS-DEL-1', name: 'Helix Stay Aerocity', nightlyRate: 7400, rating: 4.5, area: 'Aerocity', amenities: ['Airport shuttle', 'Pool', 'Breakfast'] },
    { hotelId: 'HS-DEL-2', name: 'Helix Stay Connaught', nightlyRate: 9100, rating: 4.7, area: 'Connaught Place', amenities: ['City centre', 'Spa', 'Breakfast'] },
    { hotelId: 'HS-DEL-3', name: 'Helix Stay Saket', nightlyRate: 4900, rating: 4.1, area: 'Saket', amenities: ['Metro nearby', 'Workspace'] },
  ],
  BOM: [
    { hotelId: 'HS-BOM-1', name: 'Helix Stay Bandra', nightlyRate: 8200, rating: 4.6, area: 'Bandra West', amenities: ['Sea view', 'Gym'] },
    { hotelId: 'HS-BOM-2', name: 'Helix Stay Andheri', nightlyRate: 5300, rating: 4.2, area: 'Andheri East', amenities: ['Airport shuttle', 'Workspace'] },
  ],
};

function isSearchableDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const requested = Date.parse(`${value}T00:00:00.000Z`);
  if (Number.isNaN(requested)) return false;
  const today = new Date();
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return requested >= todayUtc && requested <= todayUtc + 365 * 24 * 60 * 60 * 1000;
}

