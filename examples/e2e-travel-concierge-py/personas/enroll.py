# Shared enrollment, Python port of ../personas/enroll.ts. Used by the agent's
# runtime onboarding route (POST /onboard-agent) and the delegation demo; the
# initial Concierge persona is seeded by the JS helixid-setup service (see
# docker-compose.yml), whose manifest entry and key directory this reads
# unchanged.
#
# helixid is self custody: the admin creates the agent (POST /v1/agents,
# keyCustody 'self'), and helix_init generates the agent's key locally, proves
# it to HelixID with the enrollment token and writes the DID document, card and
# signing key to the persona's key directory. Only the public key is sent.
# Nothing else is set up: the agent acts at the service on its own credential
# (the scopes its card attests), with no chain.

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from config import env, key_dir_for
from helix_sdk.custody import helix_init
from helixid import admin, helix_fetch_json
from personas.types import Persona


@dataclass
class EnrollInput:
    id: str
    display_name: str
    scopes: List[str]
    bootstrap_token: Optional[str] = None
    # How many links below it this agent may hand work on (0 to 5); written into each base visa. Default 0.
    max_delegation_depth: Optional[int] = None


@dataclass
class EnrollResult:
    persona: Persona
    vc_id: str
    did: str


def enroll_persona(input: EnrollInput) -> EnrollResult:
    body: Dict[str, Any] = {"name": input.display_name, "scopes": input.scopes, "keyCustody": "self"}
    if input.max_delegation_depth is not None:
        body["maxDelegationDepth"] = input.max_delegation_depth
    token = input.bootstrap_token or admin("POST", "/v1/agents", body).get("enrollmentToken")
    if not token:
        raise RuntimeError("POST /v1/agents answered without an enrollment token")
    init = helix_init(env.helix_api_url, token, key_dir_for(input.id))
    card = helix_fetch_json(init.card_url)
    scopes = [c["name"] for c in card.get("capabilities") or []]
    persona = Persona(id=input.id, display_name=input.display_name, scopes=scopes, agent_did=init.did, vc_id=init.vc_id or "")
    return EnrollResult(persona=persona, vc_id=init.vc_id or "", did=init.did)
