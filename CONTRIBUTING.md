# Contributing to Harbour

Thank you for wanting to improve Harbour. This page says what licence your contribution is
under, how to sign it off, and how to send it.

## Your contribution's licence: inbound = outbound

Harbour is licensed under the GNU Affero General Public License, version 3 or (at your option)
any later version (`AGPL-3.0-or-later`, see [`LICENSE`](LICENSE)). Anything you contribute is
licensed under the same terms: the licence the project gives out is the licence it takes in.

There is no contributor licence agreement (CLA) and no copyright assignment. You keep the
copyright in your work; you license it to everyone under `AGPL-3.0-or-later`, exactly as
Harbour is licensed to you.

New source files start with the licence tag on their first line (second, under a `#!`
shebang), in the file's own comment syntax:

```js
// SPDX-License-Identifier: AGPL-3.0-or-later
```

`node scripts/codemods/add-spdx-header.mjs` adds it. `tests/unit/licence.test.js` lists any
source file without it as a warning, and each release adds it to any file still missing it.

## Sign off every commit (Developer Certificate of Origin)

Each commit must carry a `Signed-off-by` line with your real name and an email address you can
be reached at. It certifies the Developer Certificate of Origin below. `git commit -s` adds it:

```
Signed-off-by: Your Name <you@example.com>
```

If you forgot, `git commit --amend -s` fixes the last commit, and
`git rebase --signoff main` fixes every commit on your branch.

## How to send a change

1. Open an issue first for anything bigger than a small fix, so we can agree the shape before
   you write it.
2. Fork [`JKershaw/Harbour`](https://github.com/JKershaw/Harbour), make your change on a branch,
   and run the tests (`npm run test:unit`, then `npx playwright test`; `CLAUDE.md` and
   `README.md` say how to set up).
3. Open a pull request against `JKershaw/Harbour` with signed-off commits.

Harbour is developed in the maintainer's working repository, and each release is exported into
the public repository. So an accepted pull request is not merged on GitHub: the maintainer
applies it in the working repository with you as the commit author and your `Signed-off-by`
kept, and it ships in the next release. The pull request is then closed with a note saying
which release carries it.

## The Developer Certificate of Origin

The text below is reproduced verbatim from <https://developercertificate.org/>.

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```
