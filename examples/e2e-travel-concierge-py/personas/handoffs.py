# The hand-offs agents of this app have received, in memory only. Python port
# of ../e2e-travel-concierge/personas/handOffs.ts. A hand-off is a chain
# another agent signed with its own key (helix_sdk.hand_off.hand_off): the
# receiving agent carries it in every call it makes at the service, and the
# service checks every link. Nothing is written to a file: after a restart the
# starting agent hands off again.

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional


@dataclass
class HeldHandOff:
    # The persona that started the hand-off.
    from_persona_id: str
    # What the receiving agent carries, first link first.
    chain: List[Dict[str, Any]]
    # What the last link allows.
    scopes: List[str]
    # The id of the starting agent's own status list, which it keeps signed.
    status_list: str


_held: Dict[str, HeldHandOff] = {}


def hand_off_to(persona_id: str) -> Optional[HeldHandOff]:
    return _held.get(persona_id)


def keep_hand_off(persona_id: str, hand_off: HeldHandOff) -> None:
    _held[persona_id] = hand_off


def drop_hand_off(persona_id: str) -> None:
    _held.pop(persona_id, None)
