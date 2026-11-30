"""The badge issuer list answers to its own pinned owner key, never to the catalog's roles.

The release pins the owner's public key in core/registry/badge-owner.json. Only a list that key signed
appoints anyone; a list the catalog's main (root) key signed counts for nothing, and a build without the
pinned key shows no badge while Browse keeps working.
"""
import json

import pytest

from core.registry import badges
from core.registry.codec import RegistryError, digest
from core.runtime_paths import PROJECT_ROOT
from tests.registry.badge_helpers import browse, entry, issuer_list, payload, raw_document, relay, shown, world
from tests.registry.helpers import NOW


@pytest.fixture
def w(tmp_path, monkeypatch):
    return world(tmp_path, monkeypatch)


def both(w):
    return [entry("tested", w.sha[-1], w.people), entry("editors_choice", w.sha[-1], w.people)]


def test_this_release_pins_the_owners_key_and_nothing_else():
    pinned = json.loads((PROJECT_ROOT / "core" / "registry" / badges.OWNER_NAME).read_text())
    public = "1c1d180aa0fdb4cff1033601f0ba0a0e211149a300177490590558725454ba3c"
    assert pinned == {"schema": badges.OWNER_SCHEMA, "keys": {digest({"ed25519": public}): public}, "threshold": 1}
    owner = badges.pinned_owner(PROJECT_ROOT / "core" / "registry" / badges.OWNER_NAME)
    assert owner["roles"] == {"badge_owner": {"keyids": [digest({"ed25519": public})], "threshold": 1}}
    # Not one of the catalog's keys: appointing badge people is its own job.
    root = json.loads((PROJECT_ROOT / "core" / "registry" / "trusted-root.json").read_text())["signed"]
    assert not set(owner["keys"]) & set(root["keys"])


def test_a_list_the_owner_signed_appoints_the_people(w):
    assert relay(w, payload(w, raw_document(both(w)))).status_code == 200
    assert shown(w) == ["tested", "editors_choice"]
    issuer = badges.issuers(w.issuers, badges.pinned_owner(), w.root["signed"], now=NOW)
    assert set(issuer["keys"]) == {keyid for keyid, _, _ in w.people}


def test_a_list_the_catalogs_root_key_signed_appoints_no_one(w):
    rooted = issuer_list(w.people, w.keys, role="root")
    with pytest.raises(RegistryError, match="signature threshold not met"):
        badges.issuers(rooted, badges.pinned_owner(), w.root["signed"], now=NOW)
    value = payload(w, raw_document(both(w)), issuers=rooted)
    assert relay(w, value).status_code == 400
    w.served = value
    assert shown(w) == []


def test_without_the_pinned_owner_key_there_are_no_badges_and_browse_still_works(w, monkeypatch):
    assert relay(w, payload(w, raw_document(both(w)))).status_code == 200
    assert shown(w) == ["tested", "editors_choice"]
    monkeypatch.setenv(badges.OWNER_FILE_ENV, str(w.tmp / "nowhere" / badges.OWNER_NAME))
    with pytest.raises(RegistryError, match="no badge owner key is pinned"):
        badges.pinned_owner()
    rows = browse(w)
    assert "alice/echo" in rows and rows["alice/echo"]["badges"] == []  # listed, never badged
    listing = w.http.get("/registry/api/listing", params={"id": "alice/echo"})
    assert listing.status_code == 200 and listing.json()["badges"]["editors_choice"] is False
    # And the service takes no new document while it has no owner key to check the list against.
    assert relay(w, payload(w, raw_document(both(w), sequence=2, previous=raw_document(both(w))))).status_code == 400


@pytest.mark.parametrize("text", ["{", json.dumps({"schema": badges.OWNER_SCHEMA, "keys": {}, "threshold": 1}),
                                  json.dumps({"schema": "vool.registry.root.v1", "keys": {}, "threshold": 1})])
def test_a_malformed_owner_file_is_refused_not_guessed(w, monkeypatch, text):
    (w.tmp / "bad-owner.json").write_text(text)
    monkeypatch.setenv(badges.OWNER_FILE_ENV, str(w.tmp / "bad-owner.json"))
    with pytest.raises(RegistryError):
        badges.pinned_owner()
    assert browse(w)["alice/echo"]["badges"] == []


def test_the_owner_key_cannot_also_be_a_badge_key(w):
    with_owner = issuer_list([w.people[0], w.owner], w.keys)
    with pytest.raises(RegistryError, match="must not be the badge owner key"):
        badges.issuers(with_owner, badges.pinned_owner(), w.root["signed"], now=NOW)
    w.people[1] = w.owner
    assert relay(w, payload(w, raw_document(both(w)), issuers=with_owner)).status_code == 400
