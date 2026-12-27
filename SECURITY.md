# Security

Omnicast converts files on your computer. It does not upload files, does not
need an account and does not call a server to convert anything. The only network
action is the update check and download from the project's GitHub release page.
That makes the parser code, the bundled tools and the update flow the parts
worth protecting.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.6.x (latest release) | Yes |
| Older releases | No, please update first |

Supported builds are the Windows 10/11 64-bit installer (`Omnicast-Setup-<version>.exe`)
and the macOS Intel disk image (`Omnicast-<version>-mac-x64.dmg`) from the latest
GitHub release. Fixes ship in the next patch release.

## How to report a vulnerability

Report it privately through GitHub's private vulnerability reporting:

**[Report a vulnerability](https://github.com/Exoric1/Omnicast/security/advisories/new)**

You can also open the repository's **Security** tab and choose **Report a
vulnerability**. Please do not open a public issue, discussion or pull request
for a security problem until a fix is released.

Do not attach passwords, private documents or personal files. If a crafted file
shows the problem, send the smallest sample that still reproduces it, or describe
how to make one.

## What to include

- The Omnicast version from **About**, and your Windows or macOS version.
- Which tool or conversion is involved (for example PDF to text, archive
  extraction, OCR, update check).
- Steps to reproduce, what you expected and what happened.
- The message shown in the app, and the relevant lines from the local error log
  (`logs/omnicast.log` in the app data folder, opened by **Open error log**). The
  log does not record full file paths, but read it before you send it.
- Any idea you have for the fix, if you have one.

## What to expect

- A reply to acknowledge the report within 5 working days.
- An initial assessment (accepted, needs more information, or not a security
  issue) within 10 working days.
- A fix in the next patch release when the report is accepted. You will be
  credited in the release notes unless you ask not to be.
- This is a small project with one maintainer, so these times are a best effort.
  There is no bug bounty.

## In scope

- Code in this repository: file parsing and conversion, archive extraction,
  path handling, the Electron main process, the preload bridge and the renderer.
- The update flow: reading the release feed, checking the signature and hash of
  a download, and launching the downloaded installer or disk image.
- The bundled tools and libraries, when the problem is reachable through
  Omnicast (for example a malicious document that crashes or escapes the app).

## Not in scope

- Windows SmartScreen or macOS Gatekeeper warnings. The builds are not signed
  with a paid certificate and the Mac app is not notarized; see the README for
  how to open them.
- Problems that need an attacker who can already read or write your files or run
  code on your computer.
- Missing hardening headers on GitHub, or vulnerabilities in GitHub itself.
- Reports made only from an automated scanner with no working example.

## Dependencies

Omnicast pins patched versions of its dependencies and keeps npm overrides in
`package.json` where an upstream package has not moved yet. If you find a
vulnerable dependency that is reachable from the app, report it the same way.
