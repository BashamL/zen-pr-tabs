# Zen PR Tabs

Pull request status on [Zen](https://zen-browser.app) tabs. A tab showing a GitHub PR
gets the PR icon in place of the favicon, coloured by state, with a badge in the corner
for its checks. Opening a PR also opens its preview, its first failing check and the
Sentry issues it links, right under it, and closing the PR tab closes them again.

<img src="docs/tabs.png" width="389" alt="Five GitHub PR tabs in Zen's sidebar. An open PR with passing checks shows a green PR icon with a green check badge, and its Vercel preview tab sits under it. An open PR with failing checks has a red badge with a cross on its icon and its failing check open under it. Below them, a grey draft icon, a purple merged icon and a red closed icon.">

## What it shows

| Icon colour | PR state |
| --- | --- |
| Green | Open |
| Grey | Draft |
| Purple | Merged |
| Red | Closed |

On an open PR, a badge in the corner says whether it can merge:

| Badge | Means |
| --- | --- |
| Green with a check | Checks pass and nothing blocks the merge |
| Black with a check (white in dark mode) | Checks pass, but the PR needs an approval, has changes requested, is behind its base branch or is held by branch rules |
| Black with a dot (white in dark mode) | No checks, and one of the above blocks the merge |
| Amber, pulsing | Checks are running |
| Red with a cross | A check failed, or the PR has merge conflicts |

Right-click the tab to see which: "Failing: lint", "Needs approval, behind uat" or
"Merge conflicts with main". Drafts can't merge by design, so their badge shows only the
checks. Where Zen draws its sound or mute bubble on the icon (the collapsed sidebar and
Essentials), the badge steps aside until the sound stops.

On a merged PR, the same badge shows the deploy: amber while it deploys, green once it's
live, red if it failed. It reads the merge commit's production deployments, which
Vercel, Netlify and GitHub Actions environments all record, so a project the deploy
skipped doesn't count. Until the first deployment appears, it reads the deploy statuses
those services post on the commit ("Vercel – web", not "Vercel CI", which runs tests).
When a deploy was cancelled because the next merge started a newer one, the PR counts as
deployed once that newer deploy succeeds, since it ships both.

A check that fails on the merge commit after the merge, such as Vercel CI, doesn't
change the deploy badge. The menu shows it ("Failed after merge: Vercel CI"), and the
first time you look at the PR after it failed, its page opens under the PR, for a day
after the merge.

Status refreshes every minute, when you switch to the tab, and as soon as a PR starts
loading. It also works on tabs Zen has unloaded, where GitHub's own favicon never
changes. Closed PRs, merged PRs whose deploy has finished, and PRs GitHub can't show you
(deleted, or in a repository you can't read) are checked every ten minutes instead.

Polling pauses while the window is hidden or you've been away for ten minutes, and
catches up the moment you're back. Windows share their GitHub login and what they've
read: a PR open in several windows is asked for once, and its badge updates in all of
them together.

If GitHub doesn't answer within 20 seconds, that read is dropped and the next poll tries
again. If you hit GitHub's rate limit, reading pauses until the limit resets.

Right-click a PR tab for:

- the failing or running checks by name, what blocks the merge, or for a merged PR
  what's still deploying or failed (click a failing check or deploy to open it)
- **Open PR Tree**, to open what isn't open yet, for example once a preview is ready
- **Close PR Tree**
- **Refresh PR Status**

## The PR tree

The first time you look at a PR that is open or a draft, these open as tabs right after
it. A PR you open in the background waits until you switch to it.

- each preview deployment GitHub knows about for the PR's latest commit, from any
  environment whose name starts with "Preview", which is how Vercel names them
- the first failing check, when one fails
- up to three Sentry issues linked in the PR description or comments

With [Zen Tree Tabs](https://github.com/Ludonope/zen-tree-tabs) installed, they nest
under the PR. Without it, they sit right after it. If GitHub doesn't answer while the
tree loads, it tries again the next time you switch to the PR.

A tree belongs to the tab that opened it. Closing that tab closes the tree too, as one
close: a single **Reopen Closed Tab** brings the PR and its tree back together. If the
tab moves on to another page or another PR, the tree stays open and still closes with
the tab. While another tab shows the same PR, the tree stays. A pinned tab is never
closed. PRs that were already open when you install the add-on don't open trees on their
own; use **Open PR Tree** for those.

Zen keeps a copy of each tab in every window. The badge and the tree's links show on
every copy, and closing the PR in any window closes its tree in all of them.

## Install

1. In `about:config`, set `xpinstall.signatures.required` to `false` and
   `extensions.experiments.enabled` to `true`. The add-on changes Zen's own tab strip,
   which takes a WebExtension experiment API, and Mozilla only signs those for its own
   add-ons. Turning off signature checks applies to every add-on in the profile, so
   only install `.xpi` files you trust.
2. Download `zen-pr-tabs-<version>.xpi` from
   [Releases](https://github.com/BashamL/zen-pr-tabs/releases), or build it with
   `tools/build.sh`.
3. In `about:addons`, click the gear and choose **Install Add-on From File…**.

It can also run as a [Sine](https://github.com/CosmoCreeper/Sine) mod
(`BashamL/zen-pr-tabs`), with Sine's "Enable installing JS from unofficial sources"
turned on.

## Signing in to GitHub

The add-on uses your [GitHub CLI](https://cli.github.com) login, so it sees what
`gh auth login` sees, private repositories included. It asks `gh auth token` for the
token once, keeps it in memory (new windows reuse it), and calls GitHub's API directly.
When GitHub rejects the token, it asks `gh` again, in case you've logged in since. If
`gh` doesn't answer within 30 seconds (it can wait on a keychain prompt), the next read
tries again. It
looks for `gh` on your `PATH`, then in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`
and `/snap/bin`, since Zen started from the Dock or Finder doesn't get your shell's
`PATH`.

Without `gh`, put a token in `extensions.zenprtabs.token`. A fine-grained token with
read access to pull requests, commit statuses and deployments is enough. The token is
stored in your profile in plain text.

## Settings

All in `about:config`:

| Pref | Default | What it does |
| --- | --- | --- |
| `extensions.zenprtabs.autoTree` | `true` | Open a PR's tree when you open the PR |
| `extensions.zenprtabs.previewEnvironments` | `^preview` | Which deployment environments count as previews (a regular expression, case-insensitive) |
| `extensions.zenprtabs.productionEnvironments` | `^production` | Which deployment environments count as a merged PR's deploy (a regular expression, case-insensitive) |
| `extensions.zenprtabs.deployChecks` | `^(vercel\|netlify)\s+[-–—]\s\|deploy` | Which statuses on a merge commit count as its deploy before a deployment appears (a regular expression, case-insensitive) |
| `extensions.zenprtabs.pollSeconds` | `60` | How often status refreshes (at least 15) |
| `extensions.zenprtabs.ghPath` | | Full path to `gh`, when it isn't found on its own |
| `extensions.zenprtabs.token` | | GitHub token, used instead of `gh` |

A monorepo can report several preview environments per PR. To open only one, narrow
`previewEnvironments`, for example to `web` for an environment named "Preview – web".

## Development

```sh
tools/dev.sh --fresh          # throwaway Zen profile with the add-on loaded from src/
ZTT_SRC=~/zen-tree-tabs/src tools/dev.sh   # the same, with Zen Tree Tabs alongside
tools/marionette.py evalf tools/reload.js  # reload the script and stylesheet in every window
tools/marionette.py eval 'return gBrowser.tabs.length'
tools/build.sh                # dist/zen-pr-tabs-<version>.xpi
tools/test.sh                 # the tests, in their own throwaway Zen
tools/test.sh tree            # only the tests whose name contains "tree"
```

`tools/test.sh` starts a separate Zen on Marionette port 2831, runs `tests/run.js` and
quits. GitHub is a stub answering from fixtures in that file, and `gh` is
`tests/fake-gh`, so the tests need no login and give the same result every run. They
cover the badge, the menu, reading (caching, timeouts, rate limits, the shared `gh`
token), the PR tree, Zen's synced windows, the sound bubble and `stop()`. Set `ZTT_SRC`
to run them with Zen Tree Tabs loaded too.

`dev.sh` finds Zen as `zen-browser` on Linux or in `/Applications` on macOS; set
`ZEN_BIN` otherwise. Polling skips a window that's hidden, which includes the dev window
while other windows cover it on macOS. Loading a PR still reads it, and **Refresh PR
Status** reads them all.

Layout:

- `src/chrome/pr-tabs.uc.js`: the entry point, shared by the add-on and Sine
  - `pr-tabs/github.js`: PR URLs, prefs, and reading PRs through `gh` or a token
  - `pr-tabs/badge.js`: the icon and status badge on a tab
  - `pr-tabs/tree.js`: opening and closing a PR's related tabs
  - `pr-tabs/controller.js`: tab events, polling, the context menu
- `src/chrome/pr-tabs.css`: all the styling
- `src/experiment/parent.js`: the add-on loader
- `tests/run.js`: the tests, with the GitHub stub

## Credits

The PR icons are [Octicons](https://github.com/primer/octicons) by GitHub, MIT licensed.
