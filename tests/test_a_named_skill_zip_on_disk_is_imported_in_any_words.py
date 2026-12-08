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


# The clean files loop runs before the skill lane. On main e7a7e77d it took the English "Could you pull in the
# skill from <path> so I can use it?" and read the zip as a file; the import card never came. A named package on
# disk leaves that loop, whatever the words, so the skill lane gets it.
_LOOP_ASKS = (
    "Could you pull in the skill from {p} so I can try it?",
    "what does {p} do once it's in?",
    "set up {p}",
    "Pourrais-tu installer {p} ?",
    "Ich möchte {p} benutzen",
    "Puoi caricare {p}?",
)


def _loop_decision(text: str):
    from core.clean_loop.route import decide

    return decide(
        text,
        source_context={"surface": "desktop", "_owner_local": True, "client_host": "127.0.0.1"},
        session_id="named-zip-loop",
        resolve_brain=lambda: object(),
        env={},
        file_words=lambda: {"skill", "zip", "downloads", "test", "notes", "helper", "log", "rota"},
        document_match=lambda _ask: True,
    )


@pytest.mark.parametrize("seed", range(len(_LOOP_ASKS)))
def test_the_files_loop_leaves_a_named_skill_package_to_the_skill_lane(_own_home, seed):
    rng = random.Random(f"named-zip-loop-{seed}")
    shown = _package_in_downloads(_own_home, rng)
    decision = _loop_decision(_LOOP_ASKS[seed].format(p=shown))
    assert decision.admit is False
    # A turn the trust check already declines ("red_turn") leaves the loop before this gate; either way the
    # skill lane gets it.
    assert decision.reason in {"skill_package_named", "red_turn"}


def test_the_files_loop_still_takes_a_plain_zip_question(_own_home):
    folder = _own_home / "Downloads"
    folder.mkdir()
    (folder / "garden-receipts.zip").write_bytes(_zip([("receipts/march.txt", b"compost 12.50")]))
    decision = _loop_decision("what's inside ~/Downloads/garden-receipts.zip?")
    assert decision.reason != "skill_package_named"
