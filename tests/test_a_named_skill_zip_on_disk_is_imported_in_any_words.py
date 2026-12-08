"""A message that names a skill zip on disk is read as bringing it in, whatever the words around the path.

Real app (0.8.0, and main d2007c948 on the Mac, qwen3:8b): a full path to a skill zip with "import this skill" went
to a model that said it could not import; a French ask was refused in English; an English one was read as an EXPORT
because "package ... skill" matched inside the folder name "vool-skill-test". The lane read the words and never the
file. Wording, folder names and skill names here are built at random.
"""
from __future__ import annotations

import random

import pytest

from tests.test_skill_import_hardening import _agent, _context, _own_home, _skill_md, _zip


def _lane(chat: str, text: str):
    from core.agent_runtime.fast_paths_skill import maybe_handle_skill_request

    return maybe_handle_skill_request(_agent(), text, session_id=chat, source_context=_context(chat))


_ASKS = (
    "Could you package up {p} into my VOOL?",
    "bring {p} in please",
    "Importe {p} stp",
    "Bitte {p} hinzufügen",
    "Por favor, añade {p}",
    "Proszę dodać {p}",
    "load {p} as a new one",
    "{p} <- this one, set it up for me",
)


def _package_in_downloads(home, rng) -> str:
    folder = home / "Downloads" / rng.choice(("vool-skill-test", "skill-exports", "packaged-skill-bits", "mixed"))
    folder.mkdir(parents=True, exist_ok=True)
    slug = rng.choice(("seed-swap-notes", "bin-day-helper", "choir-rota", "bike-fix-log"))
    path = folder / f"{slug}.zip"
    path.write_bytes(_zip([(f"{slug}/SKILL.md", _skill_md(slug, "Answer in two short lines."))]))
    return "~/Downloads/" + folder.name + "/" + path.name


@pytest.mark.parametrize("seed", range(len(_ASKS)))
def test_a_named_skill_zip_is_brought_in_in_any_words(_own_home, seed):
    rng = random.Random(f"named-zip-{seed}")
    shown = _package_in_downloads(_own_home, rng)
    from core.agent_runtime.fast_paths_skill import named_skill_package

    text = _ASKS[seed].format(p=shown)
    assert named_skill_package(text) == shown
    reply = _lane(f"named-zip-{seed}", text)
    assert reply is not None
    assert reply["reason"].startswith("skill_import"), reply


def test_a_zip_that_is_no_skill_package_is_not_claimed(_own_home):
    from core.agent_runtime.fast_paths_skill import named_skill_package

    folder = _own_home / "Downloads"
    folder.mkdir()
    (folder / "holiday-photos.zip").write_bytes(_zip([("beach/IMG_0001.txt", b"not a picture")]))
    assert named_skill_package("what is in ~/Downloads/holiday-photos.zip?") == ""


def test_a_skill_zip_outside_the_readable_folders_is_not_read(_own_home, tmp_path):
    from core.agent_runtime.fast_paths_skill import named_skill_package

    hidden = _own_home / ".stash"
    hidden.mkdir()
    (hidden / "x.zip").write_bytes(_zip([("x/SKILL.md", _skill_md("x", "Body."))]))
    assert named_skill_package("import ~/.stash/x.zip") == ""


def test_a_missing_zip_is_read_as_before(_own_home):
    from core.agent_runtime.fast_paths_skill import named_skill_package

    assert named_skill_package("import this skill ~/Downloads/not-there.zip") == ""
