"""A question that asks the person's own next step, beside a sentence that only sets the scene, is advice.

Mac run of 079e667 (qwen3:8b, Dec 1): "poetry lock hangs forever on my work laptop since this morning. Where should I
start looking?" was picked a Find by the turn's judge, and the model called `machine.find_largest` on the workspace;
"Gradle sync takes ages on my desktop since yesterday's update. Any quick fix I should try first?" was admitted to the
files-and-computer loop on "my desktop", which listed processes and machine specs and answered with generic advice.
In both, the computer is only where something else misbehaves: it sits in the told sentence, and the question asks
what the person should do. Read by shape, from the asking units of the message (`execution_requirements.asked_text`,
which leaves told sentences out) and the advice reader the tool-intent gate already uses: the asked part reads as
advice only and points at no file or folder of the owner's. A question that itself names the computer or a file
("where should I look for poetry logs on my laptop?") is read as before.
"""
from __future__ import annotations


def advice_asked_beside_its_setting(text: str) -> bool:
    value = " ".join(str(text or "").split())
    if not value:
        return False
    try:
        from core.execution_requirements import asked_text

        asked = " ".join(str(asked_text(value) or "").split())
    except Exception:
        return False
    if not asked or asked == value:
        return False
    from core.runtime_execution_tools import looks_like_advice_only_execution_prompt

    if not looks_like_advice_only_execution_prompt(asked):
        return False
    from core.clean_loop.route import points_at_files

    return not points_at_files(asked)
