# VersionBell for GitHub Actions

[![Tests](https://github.com/versionbell/versionbell-action/actions/workflows/test.yml/badge.svg)](https://github.com/versionbell/versionbell-action/actions/workflows/test.yml)

Sends the lock files of a repository to [VersionBell](https://versionbell.com) each time you release. From then on VersionBell knows which packages you ship, and writes to you when a new vulnerability affects one of them, also when nobody has touched the repository for months.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/shop-dark.png">
    <img src="docs/shop-light.png" alt="The page of an application in VersionBell, with what to update: jquery from 3.4.1 to 3.8.0 this week, lodash from 4.17.20 to 4.18.1 this month.">
  </picture>
</p>

## Set it up

1. [Open an account](https://versionbell.com/sign-up), free for one system, and confirm your address with the link in the first email. On [this page](https://versionbell.com/add?how=ci) give the application a name and press **Make the key**. For more than one repository, first tick **Several repositories will use this key**. The key sends lists and can read nothing. The job that the page then shows does the same as the one below: you need only one of them.
2. Save the key in the repository, under **Settings › Secrets and variables › Actions › New repository secret**, with the name `VERSIONBELL_API_KEY`.
3. Add this file as `.github/workflows/versionbell.yml`, with the branch you release from:

```yaml
name: VersionBell

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  packages:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: versionbell/versionbell-action@v1
        with:
          api-key: ${{ secrets.VERSIONBELL_API_KEY }}
```

It finds the lock files of npm, Yarn, pnpm, Bun, Composer, Poetry, uv, PDM, Pipenv, Bundler, Go, Cargo, Gradle, NuGet, Mix, pub and Swift, and SBOMs in CycloneDX or SPDX JSON. What the first list has is shown in VersionBell without an alert; you are alerted to what comes after.

## Stop a release that needs an update

With `fail-on` the job fails while a package needs an update today (`P1`), or today and this week (`P2`). For this the action also has to read, and the key from above cannot: under **API & MCP**, make one for **API and MCP** with **Write**. The free plan has it too. Then let the job that releases wait for this one:

```yaml
jobs:
  packages:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: versionbell/versionbell-action@v1
        with:
          api-key: ${{ secrets.VERSIONBELL_API_KEY }}
          fail-on: P2

  release:
    needs: packages
    # the rest of your job
```

```text
package-lock.json: 3 packages, 0 findings opened, 0 resolved
Shop: https://versionbell.com/systems/0ce3553e-95d3-441a-9d3f-7bcce64e5a17
P2  jquery  3.4.1 -> 3.8.0, closes 2 flaws, 1 used in attacks
Error: jquery needs an update this week.
```

Only packages with a version to go to stop it: a job that nobody can turn green again helps no one. When VersionBell does not answer, the job fails too, after five tries, whether `fail-on` is there or not.

## What is sent

- The lock file or the SBOM is sent as it is, and VersionBell reads the whole file.
- A lock file can hold the address of a private package server.
- The name of the system and the path of the file in the repository are sent with it.
- VersionBell keeps the names and versions of the packages, and whether a package is only for development.
- The file itself is not kept.

If you log in to a private package server with a password inside its address, look for it in the lock file first: the file goes out as it is.

What is not sent:

- Your source code is not sent.
- The history of the repository is not sent.
- The other secrets of your CI are not sent. Only the key for VersionBell goes with the file.
- The job sends no file that is not a lock file or an SBOM.

The action is [one file](index.mjs) without dependencies, so that you can read all of it. `v1` moves on with each new version. To stay on one that you have read, write its commit in the place of `v1`.

## Inputs and outputs

| Input | What it is | When it is left out |
|---|---|---|
| `api-key` | The key, from the secrets of the repository. | The job fails. |
| `system` | The name of the application in VersionBell. | The name of the repository. |
| `files` | The lock files and SBOMs to send, one path on each line. In it `*` stands for any text up to the next slash, `**` for any folders. A file of any other kind is refused before it is sent. | Those in the top folder and up to four folders below it. |
| `dev` | `false` leaves out the packages that are only for development. | They are sent, and marked. |
| `fail-on` | `P1` or `P2`. | No finding fails the job. |

Outputs: `packages`, how many were sent; `opened` and `resolved`, how many findings the list opened and resolved, both empty while a long list is still being compared; `urgent`, how many packages have to be updated in the time that `fail-on` sets; `page`, the address of the application in VersionBell.

For GitLab and any other CI there is [a command that sends the same files](https://versionbell.com/guide/code).

A container has more in it than your lock file says. Make an SBOM of the image in a step before, with Syft or Trivy for example, save it as `image.cdx.json`, and it is sent with the rest.

## Remove it

First delete the job from the repository. Then delete the secret VERSIONBELL_API_KEY. Last, open “API & MCP” in VersionBell and press “Revoke” next to the key. Then press “Revoke key”. In this order no job fails in between. What was sent before stays on the list.

## Licence and security

[MIT](LICENSE).

If you find a security problem, please [write to us](https://versionbell.com/security#disclosure) and do not open an issue.

VersionBell is a [Dynevia](https://dynevia.com/en/) product.
