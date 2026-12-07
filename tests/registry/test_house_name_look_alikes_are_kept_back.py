"""A public name that only looks like VOOL's, Parad0x Labs', or an official source is kept back.

The namespace rules once refused only the exact names (vool, vool-team, parad0x-labs, official,
native), so voolteam, v00l-team or paradox-labs got through. One skeleton check now serves both doors:
the website's public-name choice (registry_service.store.Store.profile) and the package id's
publisher part (core.registry.artifact.metadata).
"""
from __future__ import annotations

import json

import pytest

from core.registry.artifact import metadata
from core.registry.codec import TEAM_PUBLISHER, RegistryError, name_skeleton, reads_as_house_name
from registry_service.store import Store
from tests.registry.helpers import NOW
from tests.test_a_skill_says_what_it_will_not_use import GOOD

LOOK_ALIKES = (
    # Fresh spellings, not the ones in the report: endings, digits for letters, separators, case.
    "voolhq", "vool-studio", "v00lteam", "vo0l-labs", "voo1", "v-o-o-l", "VooL-Pro",
    "parad0xlabs", "paradox", "parad0x-team", "p-a-r-a-d-o-x",
    "official-skills", "0fficial", "nativetools", "native-pack",
    # Unicode letters drawn like Latin ones, and full-width or accented forms.
    "vооl",          # Cyrillic о о
    "рaradox",            # Cyrillic р
    "νool",               # Greek nu
    "ｖｏｏｌ-team",  # full-width
    "vóol",              # combining accent
)

ORDINARY = (
    "alice", "bob-tools", "volunteer", "vol", "voltage", "paradise", "paradigm", "naive", "nation",
    "offline-maps", "natural-notes", "travel-desk", "tool-shed", "evool",
)


@pytest.mark.parametrize("name", LOOK_ALIKES)
def test_a_look_alike_reads_as_a_house_name(name):
    assert reads_as_house_name(name), name_skeleton(name)


@pytest.mark.parametrize("name", ORDINARY)
def test_an_ordinary_name_is_not_kept_back(name):
    assert not reads_as_house_name(name), name_skeleton(name)


def _profile(namespace):
    return {"namespace": namespace, "bio": "", "handles": {}}


@pytest.mark.parametrize("name", [n for n in LOOK_ALIKES if n == n.lower() and n.isascii()] + ["voolteam", "vool-teams",
                                  "vool-official", "v00l-team", "parad0x", "paradox-labs"])
def test_the_website_refuses_a_look_alike_public_name(tmp_path, name):
    store = Store(tmp_path / "accounts.sqlite")
    account = store.identity("github", "someone", now=NOW)
    with pytest.raises(RegistryError, match="reserved namespace"):
        store.profile(account, _profile(name), now=NOW)
    assert store.profile(account, _profile("someone-else"), now=NOW)["namespace"] == "someone-else"


@pytest.mark.parametrize("publisher", ["voolteam", "v00l-team", "paradox-labs", "official-skills", "native"])
def test_a_package_id_with_a_look_alike_publisher_is_refused(publisher):
    value = json.loads(json.dumps(GOOD))
    value["id"] = publisher + "/notes"
    value["source"]["namespace"] = publisher
    with pytest.raises(RegistryError, match="reserved publisher namespace") as refused:
        metadata(value)
    assert "own public name" in refused.value.fix


def test_the_team_publisher_still_names_its_own_packages():
    value = json.loads(json.dumps(GOOD))
    value["id"] = TEAM_PUBLISHER + "/notes"
    value["source"]["namespace"] = TEAM_PUBLISHER
    metadata(value)  # the registry admits this publisher only from the team's account
