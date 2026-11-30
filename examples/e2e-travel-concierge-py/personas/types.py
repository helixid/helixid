# A "persona" is a selectable onboarded-agent context: its own DID, its own key
# (self custody, in its key directory on the shared volume) and the scopes its
# card attests. Python port of ../personas/types.ts -- the JSON shape
# (camelCase keys) must match exactly: the manifest on the shared volume is
# written by the JS seeder and read here. A hand-off another agent signed for
# it is held in this process's memory (personas/handoffs.py), never in the
# manifest.

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from personas.handoffs import hand_off_to


@dataclass
class Persona:
    id: str
    display_name: str
    # What its Entity Card attests. What it may do never exceeds it.
    scopes: List[str]
    agent_did: str
    # Its first base visa (the vcId helix init answers); empty for an agent attested for nothing.
    # Revoking the agent is POST /v1/agents/:did/revoke, which revokes all its base visas.
    vc_id: str = ""
    revoked_at: Optional[str] = None
    extra: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        d: Dict[str, Any] = {**self.extra, "id": self.id, "displayName": self.display_name, "scopes": self.scopes, "agentDid": self.agent_did, "vcId": self.vc_id}
        if self.revoked_at is not None:
            d["revokedAt"] = self.revoked_at
        return d

    @staticmethod
    def from_dict(d: Dict[str, Any]) -> "Persona":
        known = {"id", "displayName", "scopes", "agentDid", "vcId", "revokedAt"}
        # Fields older manifests kept (a chain, a status list, delegation labels) are dropped: credentials live in memory.
        dropped = {"chain", "statusList", "delegatedFromPersonaId", "delegatedScopes"}
        return Persona(
            id=d["id"],
            display_name=d["displayName"],
            scopes=list(d.get("scopes") or []),
            agent_did=d["agentDid"],
            vc_id=d.get("vcId") or "",
            revoked_at=d.get("revokedAt"),
            extra={k: v for k, v in d.items() if k not in known and k not in dropped},
        )

    def to_public(self) -> Dict[str, Any]:
        held = hand_off_to(self.id)
        # What it may do at the service now: what the hand-off it carries allows, else its own attested scopes.
        d: Dict[str, Any] = {"id": self.id, "displayName": self.display_name, "scopes": self.scopes, "authority": list(held.scopes if held else self.scopes)}
        if held is not None:
            d["delegatedFromPersonaId"] = held.from_persona_id
            d["delegatedScopes"] = list(held.scopes)
        return d
