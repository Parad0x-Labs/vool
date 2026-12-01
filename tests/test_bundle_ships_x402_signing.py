"""The downloads can sign the x402 payments VOOL builds itself on Base.

A Crypto Pilot wallet pays an x402 offer in USDC on Base with an EIP-3009 authorization that VOOL builds
(core/wallet/x402_sdk.py) and signs with eth-account, from the `evm` extra. Without that extra in a package, the
"x402 on Base" payment channel answers "not usable on this install" in the shipped app while every source checkout
with the extra passes. Both bundles install from the lock's export of the project's extras, so both must name
`evm`, and the lock must carry eth-account. The Solana payments need nothing beyond solders, a base dependency.
"""
from __future__ import annotations

import re
from pathlib import Path

import tomllib

REPO = Path(__file__).resolve().parents[1]
LINUX_BUILD = REPO / "installer" / "bundle" / "build_linux_bundle.sh"


def _lock_names() -> set[str]:
    lock = tomllib.loads((REPO / "uv.lock").read_text(encoding="utf-8"))
    return {package["name"] for package in lock["package"]}


def test_the_macos_bundle_installs_the_evm_extra_from_the_lock() -> None:
    from ops.macos_locked_requirements import EXTRAS

    assert "evm" in EXTRAS, "the Mac bundle dropped EVM signing: the Base x402 channel would be unusable in the app"
    assert "eth-account" in _lock_names()


def test_the_linux_bundle_exports_the_evm_extra_from_the_lock() -> None:
    script = LINUX_BUILD.read_text(encoding="utf-8")
    export = script.split("uv export", 1)[1].split("--output-file", 1)[0]
    assert re.search(r"--extra evm\b", export), "the Linux bundle dropped EVM signing: the Base x402 channel would be unusable in the app"


def test_the_solana_payment_builder_needs_only_a_base_dependency() -> None:
    project = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    assert any(re.match(r"solders\b", dependency) for dependency in project["dependencies"]), "solders left the base install"
