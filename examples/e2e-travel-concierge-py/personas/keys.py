# A persona's own key (self custody), Python port of ../personas/keys.ts: the
# signing-key.env helix init wrote to its key directory, with its two
# variables, HELIX_AGENT_DID and HELIX_SIGNING_KEY. Everything the agent signs
# -- its request proofs, the hand-offs it starts, its own status list -- is
# signed here, locally.

from __future__ import annotations

import os
import re
from typing import Dict

from config import key_dir_for
from helix_sdk.credentials import sign_data_integrity
from helix_sdk.crypto.jws import EnvSigner
from helix_sdk.verifier.resolve import create_did_resolver
from helixid import admin, helix_url
from personas.types import Persona

# DID documents are served by HelixID; on a local or compose network its https URLs are read over http.
resolve_did = create_did_resolver(rewrite_url=helix_url)

_signers: Dict[str, EnvSigner] = {}


def _env_file(text: str) -> Dict[str, str]:
    """``NAME=value`` lines of a signing-key.env, comments skipped."""
    found: Dict[str, str] = {}
    for line in text.splitlines():
        match = re.match(r"^([A-Z_][A-Z0-9_]*)=(.*)$", line.strip())
        if match:
            found[match.group(1)] = match.group(2)
    return found


def signer_of(persona: Persona) -> EnvSigner:
    """The persona's Signer: its key from signing-key.env; the key id is found in its DID document, once."""
    signer = _signers.get(persona.id)
    if signer is None:
        with open(os.path.join(key_dir_for(persona.id), "signing-key.env"), "r", encoding="utf-8") as f:
            signer = EnvSigner.from_env(env=_env_file(f.read()), resolve_did=resolve_did)
        _signers[persona.id] = signer
    return signer


def publish_own_status_list(persona: Persona, status_list: str) -> None:
    """A self-custody issuer signs its own status list: HelixID hosts it but
    serves nothing until the issuer has signed the current bits. hand_off signs
    it when the hand-off is made; it is signed again before a call that carries
    the link, as a signed list lapses."""
    unsigned = dict(admin("GET", f"/v1/status-list/{status_list}/unsigned"))
    unsigned.pop("proof", None)
    admin("PUT", f"/v1/status-list/{status_list}", sign_data_integrity(unsigned, signer_of(persona)))
