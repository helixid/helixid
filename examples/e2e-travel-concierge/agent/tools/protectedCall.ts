// The single choke point where a tool call is signed. The selected persona
// signs a request proof with its own key (self custody, locally) naming the
// service as audience. On its own credential it carries no chain: the service
// grants what its card attests. When another agent handed work to it, it
// carries that hand-off, and the service grants what the hand-off allows,
// within its own card and the starting agent's. The MCP server verifies all
// of it in-process.
import { kyaos } from '@helixid/sdk-js';
import { sendMcpCall } from '../mcpClient.js';
import { handOffTo } from '../../personas/handOffs.js';
import { getPersona } from '../../personas/store.js';
import { publishOwnStatusList, signerOf } from '../../personas/keys.js';
import { loadService } from '../../service/identity.js';
import type { Persona } from '../../personas/types.js';

export interface ProtectedResult {
  success: boolean;
  detail: string;
  code?: string;
  data?: unknown;
}

export async function callProtectedTool(
  persona: Persona,
  toolName: string,
  input: Record<string, unknown>,
): Promise<ProtectedResult> {
  const service = await loadService();
  const handOff = handOffTo(persona.id);
  // The link the starting agent signed is read against its own list, which it keeps signed.
  const starter = handOff ? getPersona(handOff.fromPersonaId) : undefined;
  if (handOff && starter) await publishOwnStatusList(starter, handOff.statusList);
  const call = await kyaos.withRequestProof({ method: 'tools/call', params: { name: toolName, arguments: input } }, await signerOf(persona), {
    audience: service.did,
    ...(handOff ? { chain: handOff.chain } : {}),
  });
  const result = await sendMcpCall(call as { method: string; params: Record<string, unknown> });
  // Surface the real result (success or the real refusal) so the model reports
  // it truthfully -- the agent never writes the outcome itself.
  const code = (result.structured as { code?: string } | undefined)?.code;
  return {
    success: !result.isError,
    detail: result.text,
    ...(result.isError ? { code: code ?? 'REFUSED' } : { data: result.structured }),
  };
}
