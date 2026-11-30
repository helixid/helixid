# The agent's consent-aware tool call.
# Python port of examples/e2e-consent-demo/agent/consentAwareCall.ts.
#
# Every call carries a request proof signed by the agent's own key (the key
# helix init generated, never sent to Helix) and, once the user consented at
# this SP, the grant: the one link the user's did:key signed on Helix's
# consent page, valid for as long as the user chose there. The SDK's
# call_with_consent runs the loop: it carries the grant it holds, checks the
# SP's signature on a needs_authorization answer (so the consent URL the
# agent shows is the one the SP sent), reads back from Helix a grant the user
# already gave, or hands back the link for the user to open.
#
# The grants live in memory (helix_sdk.consent.ConsentGrants), per user and
# SP. Nothing is written to a file: after a restart the SDK reads a grant back
# from Helix the first time the SP asks. A grant is never renewed; when it
# ends, or the user withdraws it, the user is asked again.
#
# The second booking at the same SP is the grant held in memory: the SP
# verifies it on the first attempt and asks nothing.

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

import requests

from helix_sdk import consent as helix_consent
from helix_sdk.crypto.jws import Signer
from helix_sdk.needs_authorization import is_needs_authorization

# Which of the SP's users the agent acts for (see helixid_config.DEMO_SERVICE_USER).
SERVICE_USER_META_KEY = "org.helixid/service-user"


@dataclass
class CallSpToolOptions:
    signer: Signer
    # The grants this agent holds, one store per agent process.
    grants: helix_consent.ConsentGrants
    service_user_id: str
    sp_mcp_url: str
    service_did: str
    tool_name: str
    # Resolves the SP's did:web document, to check its response proofs.
    resolve_did: Callable[[str], Any]
    args: Dict[str, Any] = field(default_factory=dict)
    correlation_id: Optional[str] = None


@dataclass
class ConsentPrompt:
    authorization_url: str
    scopes: List[str]


class SpCallError(Exception):
    """The SP refused the call. ``status`` 403 marks a refused proof or grant, which call_with_consent reads as
    "drop the grant"."""

    def __init__(self, code: str, message: str, status: Optional[int] = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


def grant_key(service_did: str, service_user_id: str) -> helix_consent.ConsentGrantKey:
    """The key the grant is held under: this user, at this SP."""
    return helix_consent.ConsentGrantKey(service_did, service_user_id)


def _send(url: str, request: Dict[str, Any]) -> Dict[str, Any]:
    """Posts one signed tools/call and returns its result; raises SpCallError when the SP refused it."""
    body = requests.post(url, json={"jsonrpc": "2.0", "id": 1, **request}, timeout=60).json()
    error = body.get("error")
    if error:
        raise SpCallError((error.get("data") or {}).get("code", "CALL_FAILED"), error.get("message", "Tool call failed"))
    result = body.get("result") or {}
    # The challenge is an error result too; call_with_consent handles it.
    if is_needs_authorization(result):
        return result
    if result.get("isError"):
        code = (result.get("structuredContent") or {}).get("error", "CALL_FAILED")
        content = result.get("content") or [{}]
        raise SpCallError(code, content[0].get("text", code), 403)
    return result


def call_sp_tool(options: CallSpToolOptions) -> Dict[str, Any]:
    """{status: ok, data, consentReused} | {status: consent_required, prompt: ConsentPrompt} | {status: error, error}.

    ``consent_required`` carries the consent page link when the user has still to decide; the next call picks
    the grant up once the user approved (complete_consent waits for it)."""
    arguments = dict(options.args or {})
    if options.correlation_id is not None:
        arguments["_helixCorrelationId"] = options.correlation_id
    # _meta is not covered by the proof's request hash, so it travels next to it.
    call = {"name": options.tool_name, "arguments": arguments, "_meta": {SERVICE_USER_META_KEY: options.service_user_id}}
    try:
        result = helix_consent.call_with_consent(
            call,
            signer=options.signer,
            service_did=options.service_did,
            send=lambda request: _send(options.sp_mcp_url, request),
            resolve_did=options.resolve_did,
            grants=options.grants,
            user=options.service_user_id,
            # The web page shows the link; the call answers at once.
            wait_for_user=False,
        )
    except SpCallError as error:
        return {"status": "error", "error": {"code": error.code, "message": str(error)}}
    if result.status == "authorization_required":
        return {"status": "consent_required", "prompt": ConsentPrompt(authorization_url=result.authorization_url, scopes=list(result.scopes))}
    out: Dict[str, Any] = {"status": "ok", "consentReused": result.grant is not None}
    data = (result.response or {}).get("structuredContent")
    if data is not None:
        out["data"] = data
    return out


def complete_consent(options: CallSpToolOptions, prompt: ConsentPrompt) -> Dict[str, Any]:
    """After the user opened Helix's consent page: waits for the decision, keeps the grant the user's did:key
    signed, and sends the call again with it. Raises ConsentFlowError (reason consent_not_approved) when the
    user declined."""
    approved = helix_consent.await_consent_hop(prompt.authorization_url, options.signer.did, options.service_did, timeout_seconds=300)
    options.grants.put(grant_key(options.service_did, options.service_user_id), approved["hop"])
    result = call_sp_tool(options)
    return {**result, "consentReused": False} if result["status"] == "ok" else result
