"""Resolving one version checks one signature: the Skill Codex list resolves every version on each request."""
import copy

import pytest

from core.registry import trust
from core.registry.admission import admit
from core.registry.artifact import inspect
from core.registry.codec import RegistryError, digest
from core.registry.trust import TrustedCatalog
from tests.registry.helpers import NOW, TARGET, artifact_fixture, evidence_fixture, signed, trust_fixture

VERSIONS = 40


def many_versions(raw, policy, keys):
    base = admit(inspect(raw), policy, evidence_fixture(raw, policy), now=NOW)
    base.update(schema="vool.registry.admission.v1", issued_at=NOW, expires=NOW + 7200)
    entries = []
    for patch in range(VERSIONS):
        entry = copy.deepcopy(base)
        entry["metadata"]["version"] = "1.0.%d" % patch
        entries.append(signed(entry, keys["admission"]))
    authorization = {"schema": "vool.registry.catalog_authorization.v1", "root_version": 1, "epoch": 1,
                     "issued_at": NOW, "expires": NOW + 7200, "entries_sha256": digest(entries),
                     "revoked_sha256": digest([])}
    value = {"schema": "vool.registry.catalog.v1", "root_version": 1, "sequence": 1, "issued_at": NOW,
             "expires": NOW + 3600, "entries": entries, "revoked": [],
             "authorization": signed(authorization, keys["admission"])}
    return signed(value, keys["catalog"])


def test_resolving_every_version_checks_each_signature_once_and_still_checks_it(tmp_path, monkeypatch):
    raw, _, _ = artifact_fixture(tmp_path)
    policy, keys, root = trust_fixture()
    client = TrustedCatalog(root, tmp_path / "state.sqlite", now=NOW)
    client.accept(many_versions(raw, policy, keys), now=NOW)
    calls = []
    real = trust.verify
    monkeypatch.setattr(trust, "verify", lambda *args: calls.append(args[2]) or real(*args))
    for patch in range(VERSIONS):
        assert client.resolve_any("alice/echo", "1.0.%d" % patch, now=NOW)["metadata"]["version"] == "1.0.%d" % patch
    # Linear, not quadratic: the list grows with every upload and is resolved whole on each catalog request.
    assert calls == ["admission"] * VERSIONS
    # The version handed out is still verified: a changed entry is refused, the others are unaffected.
    client.current["entries"][7]["signed"]["artifact_length"] += 1
    with pytest.raises(RegistryError, match="invalid registry signature"):
        client.resolve("alice/echo", "1.0.7", target=TARGET, now=NOW)
    assert client.resolve("alice/echo", "1.0.8", target=TARGET, now=NOW)["metadata"]["version"] == "1.0.8"
