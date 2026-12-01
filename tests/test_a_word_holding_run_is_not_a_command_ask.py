"""The task router hears a command ask by its shape, not by a word.

iMac gate 43 on the installed 7eaa8608c: "if a penguin wore roller skates, could it outrun me?" held "run " inside
"outrun", was classed shell_guidance, and the model, offered only sandbox.run_command, asked approval to `echo` the
question.

Real app, Dec 1: "I'm training for my first 5K run in eight weeks. How many days a week should a beginner run?" held
"run" as a noun and as the verb of a question, was classed shell_guidance, and the model asked approval to `echo`
the question. A command ask opens a clause with run or execute, names a command, a script, a flag or a path, or
says command, shell or terminal; a sentence that only holds the word "run" is advice."""
from __future__ import annotations

import pytest

from core.task_router import _asks_for_a_command, classify


@pytest.mark.parametrize("text", [
    "could a cheetah outrun a horse over a mile?",
    "in a nutshell, why is the sky blue?",
    "my brother is a frontrunner in the race, any tips for cheering?",
    "what does a hermit crab do with an empty seashell?",
    "I'm training for my first 5K run in eight weeks. How many days a week should a beginner run?",
    "after a long run my knees ache, should I stretch before or after?",
    "how far can a fox run in one night?",
])
def test_a_sentence_that_only_holds_the_word_is_not_a_command_ask(text):
    assert not _asks_for_a_command(text)
    assert classify(text)["task_class"] != "shell_guidance"


@pytest.mark.parametrize("text", [
    "run ls in my downloads folder",
    "please execute the cleanup script",
    "what command shows disk usage?",
    "open a shell and list the files",
    "how do I open the terminal on a mac?",
    "Run `git status` for me",
    "how do I run ./build.sh",
    "run the test suite in my project and tell me which tests fail",
])
def test_command_asks_still_read_as_such(text):
    assert _asks_for_a_command(text)
