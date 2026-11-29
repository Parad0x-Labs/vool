---
description: How VOOL updates itself, what happens to your data, and version compatibility.
---

# Updates and migration

## How updates work

VOOL updates itself on macOS and Linux: with **Go online on its own** on (Settings →
Privacy & Permissions), it shows a notice and installs a new version with one press.

Getting to v0.8:

* **From 0.7.5, 0.7.6 or 0.7.7:** the update notice comes by itself when **Go online on its
  own** is on. Press **Update**.
* **From 0.7.4 or 0.7.3 on a Mac:** turn on **Go online on its own** and press **Check for
  updates** once in the header update menu, then **Update**.
* **From 0.7.4 or older on Linux, or 0.7.2 and older on a Mac:** download v0.8 from the
  [releases page](https://github.com/Parad0x-Labs/vool/releases) and install it over your
  current version.

Your chats and settings live in your profile, outside the app.

With "Go online on its own" on, VOOL checks for a new version when it starts and once a
day, and shows a notice without a Check press. With it off, VOOL fetches nothing and the
header says **Update checks off**.

A signed update package runs a verified pipeline with automatic rollback:

1. **Download** — verified against a signed manifest.
2. **Staged install** — the new version is installed beside the old one.
3. **Migration** — your data is migrated to the new store version. If migration fails, your
   data is restored to the previous version and the app restarts on it: *"Your data was
   restored to the previous version."*
4. **Health check** — the new version must prove it can serve before the old one is retired.
5. **Swap** — atomic; the previous version is kept as the rollback target.

On Linux, the tarball install updates the same way. The new version is installed next to
the running one, and `current` switches to it in one step. If the new version is not
healthy, VOOL switches back to the previous one by itself. A manual **Roll back to** *version*
is offered on the Mac and for source installs, but not yet for the Linux tarball install. It
keeps your current chats, memory, keys and settings.

If an update fails, VOOL puts the old version back, keeps checking for newer versions and
skips only the one that failed. If any stage fails, the app is left as it was — the failure message names the stage
(`verification_failed`, `insufficient_disk_space`, …) and each stage has its own recovery
sentence.

## Data compatibility

* Your profile, chats, receipts and settings live outside the app bundle, so replacing the
  app never replaces your data.
* The local store refuses to open **downgrade**: a database written by a newer VOOL will not
  be silently read by an older one — it says so and refuses, because guessing an unknown
  store layout would corrupt it. Reinstall the newer version to read new data.
* Update-installed files and the update state itself are recorded under your profile with
  receipts, so "what version touched my data" is answerable after the fact.

## Beta channel

v0.8 is a **beta** (see [Release status](../trust/release-status.md)).
Updates are signed by the pinned publisher key and checked before they install. Every macOS
build is signed with the same VOOL publisher certificate, so macOS keeps Calendar, Contacts,
Files and microphone permissions from one update to the next. The app is not notarized by
Apple, so macOS asks you to confirm the very first open. Coming from a build before 0.8, macOS
asks for each permission once more, a single time.
