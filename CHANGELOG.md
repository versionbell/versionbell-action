# Changes

## 1.0.0

First version.

- Finds the lock files of a repository, and SBOMs in CycloneDX or SPDX JSON, and sends them to VersionBell at each release.
- `fail-on` stops a release that needs an update today (`P1`), or this week too (`P2`).
