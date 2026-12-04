/* PR URLs, prefs, and reading pull requests from GitHub's GraphQL API.
 *
 * Polling only asks for what the badge and menu show. The PR body, comments
 * and deployments, which can be hundreds of kilobytes, are read once, when a
 * PR's tree opens. Requests go straight to api.github.com with a token from
 * the prefs or, by default, the one `gh auth token` prints. */
"use strict";

const PREF_ROOT = "extensions.zenprtabs.";
const PREFS = {
  token: ["string", ""],
  ghPath: ["string", ""],
  autoTree: ["bool", true],
  previewEnvironments: ["string", "^preview"],
  productionEnvironments: ["string", "^production"],
  // Only until a deployment exists. Not "Vercel CI", which runs tests.
  deployChecks: ["string", "^(vercel|netlify)\\s+[-–—]\\s|deploy"],
  pollSeconds: ["int", 60],
};

function pref(name) {
  const [type, fallback] = PREFS[name];
  const key = PREF_ROOT + name;
  if (type === "bool") {
    return Services.prefs.getBoolPref(key, fallback);
  }
  if (type === "int") {
    return Services.prefs.getIntPref(key, fallback);
  }
  return Services.prefs.getStringPref(key, fallback);
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?=[/?#]|$)/i;

/** The pull request a URL points at, or null. */
function parsePr(url) {
  const match = PR_URL.exec(url ?? "");
  if (!match) {
    return null;
  }
  const [, owner, repo, number] = match;
  return {
    owner,
    repo,
    number: Number(number),
    key: `${owner}/${repo}#${number}`.toLowerCase(),
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
  };
}

/** The pull request a key (owner/repo#number) names. */
function prFromKey(key) {
  const [, owner, repo, number] = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key) ?? [];
  return owner ? parsePr(`https://github.com/${owner}/${repo}/pull/${number}`) : null;
}

const checks = urls => `statusCheckRollup { state contexts(first: 100) { nodes { __typename
  ... on CheckRun { name status conclusion${urls ? " detailsUrl" : ""} }
  ... on StatusContext { context state${urls ? " targetUrl" : ""} } } } }`;
// A merged PR's deploy is its merge commit's production deployments, which
// Vercel, Netlify and GitHub Actions environments all record; before the first
// one appears, the deploy statuses those services post on the commit.
const deployments = `deployments(last: 20) { nodes { environment createdAt latestStatus { state logUrl } } }`;
const STATUS_FIELDS = `state isDraft mergedAt mergeStateStatus reviewDecision baseRefName
  commits(last: 1) { nodes { commit { ${checks(false)} } } }
  mergeCommit { oid ${checks(true)} ${deployments} }`;
// The default branch since a merge, for deploys a later commit took over.
const LATER_COMMITS = since => `defaultBranchRef { target { ... on Commit {
  history(first: 30, since: ${JSON.stringify(since)}) { nodes { oid committedDate ${checks(false)} ${deployments} } } } } }`;
const DETAIL_FIELDS = `body comments(last: 50) { nodes { body } }
  commits(last: 1) { nodes { commit { ${checks(true)}
    deployments(last: 20) { nodes { environment createdAt latestStatus { state environmentUrl } } } } } }`;

const REQUEST_TIMEOUT_MS = 20_000;
const GH_TIMEOUT_MS = 30_000; // long enough to answer a keychain prompt
const BATCH = 4; // PRs per request; batches run in parallel, which beats one large query
const FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"]);
const DEPLOYING = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING"]);
const SENTRY_ISSUE = /https:\/\/[\w.-]*sentry\.io\/[^\s)<>"'\]]*?issues\/\d+\/?/g;
const MAX_SENTRY = 3;

/** Checks by name; a check that ran more than once keeps its latest run. */
function checksOf(commit) {
  const byName = new Map();
  for (const c of commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    const check =
      c.__typename === "CheckRun"
        ? { name: c.name, url: c.detailsUrl, failed: FAILED.has(c.conclusion), pending: c.status !== "COMPLETED" }
        : { name: c.context, url: c.targetUrl, failed: FAILED.has(c.state), pending: ["PENDING", "EXPECTED"].includes(c.state) };
    byName.set(check.name, check);
  }
  return [...byName.values()];
}

/**
 * A commit's deploys, by name: its production deployments, newest per
 * environment (INACTIVE means a later deploy replaced it, so it shipped), and
 * its deploy statuses still running, for a project whose deployment GitHub
 * doesn't list yet. With no deployments at all, its deploy statuses.
 */
function deploysOf(commit) {
  const production = patternPref("productionEnvironments");
  const byEnvironment = new Map();
  const nodes = [...(commit?.deployments?.nodes ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const d of nodes) {
    if (production.test(d.environment) && !byEnvironment.has(d.environment)) {
      const state = d.latestStatus?.state ?? "PENDING";
      byEnvironment.set(d.environment, {
        name: d.environment,
        url: d.latestStatus?.logUrl ?? null,
        failed: FAILED.has(state),
        pending: DEPLOYING.has(state),
      });
    }
  }
  const pattern = patternPref("deployChecks");
  const statuses = checksOf(commit).filter(c => pattern.test(c.name));
  if (!byEnvironment.size) {
    return statuses;
  }
  // A failed status doesn't count here: Vercel reports a build it cancelled as failed.
  return [...byEnvironment.values(), ...statuses.filter(c => c.pending)];
}

/**
 * What the badge and menu show. For an open or draft PR, `ci` is its checks;
 * for a merged one, its deploy (the merge commit's deploy checks), with
 * `phase` saying which.
 */
function summarizeStatus(pr) {
  const state = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  if (state === "merged") {
    const deploys = deploysOf(pr.mergeCommit);
    const failing = deploys.filter(c => c.failed);
    const pending = deploys.filter(c => c.pending);
    // Other checks that failed on the merge commit, such as Vercel CI. Not the
    // badge, which is the deploy, but the menu and the tree offer them.
    const deployPattern = patternPref("deployChecks");
    const failedAfterMerge = checksOf(pr.mergeCommit).filter(c => c.failed && !deployPattern.test(c.name));
    const failedAfterMergeUrl = failedAfterMerge.find(c => c.url?.startsWith("https://"))?.url ?? null;
    return {
      state,
      phase: "deploy",
      ci: !deploys.length ? null : failing.length ? "failure" : pending.length ? "pending" : "success",
      failing: failing.map(c => c.name),
      pending: pending.map(c => c.name),
      failedAfterMerge: failedAfterMerge.map(c => c.name),
      failedAfterMergeUrl,
      actionUrl: [...failing, ...pending].find(c => c.url?.startsWith("https://"))?.url ?? failedAfterMergeUrl,
      mergedAt: pr.mergedAt,
      mergeOid: pr.mergeCommit?.oid ?? null,
    };
  }
  const commit = pr.commits?.nodes?.[0]?.commit;
  const checks = checksOf(commit);
  return {
    state,
    phase: "checks",
    // Drafts can't merge by design; their icon already says so.
    conflict: state === "open" && pr.mergeStateStatus === "DIRTY",
    blockers: state === "open" ? blockersOf(pr) : [],
    ci:
      { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" }[
        commit?.statusCheckRollup?.state
      ] ?? null,
    failing: checks.filter(c => c.failed).map(c => c.name),
    pending: checks.filter(c => c.pending).map(c => c.name),
    actionUrl: null, // the failing check's URL comes with the details
    mergedAt: null,
    base: pr.baseRefName,
  };
}

const patterns = new Map();

/** What keeps an open PR from merging, besides its checks and conflicts, in words for the menu. */
function blockersOf(pr) {
  const blockers = [];
  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    blockers.push("needs approval");
  } else if (pr.reviewDecision === "CHANGES_REQUESTED") {
    blockers.push("changes requested");
  } else if (pr.mergeStateStatus === "BLOCKED") {
    blockers.push("blocked by branch rules");
  }
  if (pr.mergeStateStatus === "BEHIND") {
    blockers.push(`behind ${pr.baseRefName}`);
  }
  return blockers;
}

/** A case-insensitive pattern pref, falling back to its default when it doesn't parse. */
function patternPref(name) {
  const source = pref(name);
  let cached = patterns.get(name);
  if (cached?.source !== source) {
    let pattern;
    try {
      pattern = new RegExp(source, "i");
    } catch {
      pattern = new RegExp(PREFS[name][1], "i");
    }
    cached = { source, pattern };
    patterns.set(name, cached);
  }
  return cached.pattern;
}

/** window.gZenPrTabs of every other open browser window. */
function* otherWindowApps() {
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (win !== window && !win.closed && win.gZenPrTabs) {
      yield win.gZenPrTabs;
    }
  }
}

function summarizeDetails(pr) {
  const commit = pr.commits?.nodes?.[0]?.commit;
  const environments = patternPref("previewEnvironments");
  const previews = new Map();
  const deployments = [...(commit?.deployments?.nodes ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const d of deployments) {
    const url = d.latestStatus?.environmentUrl;
    if (url && environments.test(d.environment) && !previews.has(d.environment) && !FAILED.has(d.latestStatus.state)) {
      previews.set(d.environment, url);
    }
  }
  const text = [pr.body ?? "", ...(pr.comments?.nodes ?? []).map(c => c.body ?? "")].join("\n");
  return {
    previews: [...previews.values()],
    failedCheckUrl: checksOf(commit).find(c => c.failed && c.url?.startsWith("https://"))?.url ?? null,
    sentry: [...new Set(text.match(SENTRY_ISSUE) ?? [])].slice(0, MAX_SENTRY),
  };
}

class GitHub {
  #token = null; // a promise
  #tokenValue = null;
  #ghPath = null;
  #warned = new Set();
  #pausedUntil = 0;

  /**
   * The token this window got from gh, for other windows to reuse instead of
   * running gh again. The string, never the promise: a promise from a window
   * that has since closed never settles.
   */
  token() {
    return this.#tokenValue;
  }

  /** PR key -> status, or null when GitHub couldn't return that PR. Throws when nothing could be read. */
  async readStatus(prs) {
    const unique = [...new Map(prs.map(pr => [pr.key, pr])).values()];
    const batches = [];
    for (let i = 0; i < unique.length; i += BATCH) {
      batches.push(unique.slice(i, i + BATCH));
    }
    const results = await Promise.allSettled(batches.map(batch => this.#read(batch, STATUS_FIELDS, summarizeStatus)));
    if (results.length && results.every(r => r.status === "rejected")) {
      throw results[0].reason;
    }
    const infos = new Map(results.flatMap(r => (r.status === "fulfilled" ? [...r.value] : [])));
    await this.#resolveSuperseded(unique, infos).catch(e => this.warnOnce(e));
    return infos;
  }

  /**
   * A merge's own deploy is often cancelled because the next merge started a
   * newer one, which then ships both. A deploy that failed on the merge commit
   * counts as shipped when a later commit on the default branch deployed the
   * same project, and as deploying while that later deploy runs.
   */
  async #resolveSuperseded(prs, infos) {
    const byRepo = new Map();
    for (const pr of prs) {
      const info = infos.get(pr.key);
      if (info?.phase === "deploy" && info.failing.length && info.mergedAt) {
        const repo = `${pr.owner}/${pr.repo}`;
        byRepo.set(repo, [...(byRepo.get(repo) ?? []), { pr, info }]);
      }
    }
    await Promise.all(
      [...byRepo.values()].map(async entries => {
        const { owner, repo } = entries[0].pr;
        const since = entries.map(e => e.info.mergedAt).sort()[0];
        const { data } = await this.#graphql(
          `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${LATER_COMMITS(since)} } }`
        );
        const commits = data?.repository?.defaultBranchRef?.target?.history?.nodes ?? []; // newest first
        for (const { info } of entries) {
          // By time, not position: GitHub can date a merge commit a few seconds before the merge itself.
          const later = commits.filter(c => c.oid !== info.mergeOid && c.committedDate >= info.mergedAt);
          const stillFailing = [];
          for (const name of info.failing) {
            const newest = later.map(c => deploysOf(c).find(deploy => deploy.name === name)).find(Boolean);
            if (!newest || newest.failed) {
              stillFailing.push(name);
            } else if (newest.pending) {
              info.pending.push(name);
            }
          }
          info.failing = stillFailing;
          info.ci = stillFailing.length ? "failure" : info.pending.length ? "pending" : "success";
          if (!stillFailing.length && !info.pending.length) {
            info.actionUrl = null;
          }
        }
      })
    );
  }

  /** The previews, failing check and Sentry links a PR's tree opens. */
  async readDetails(pr) {
    return (await this.#read([pr], DETAIL_FIELDS, summarizeDetails)).get(pr.key) ?? null;
  }

  async #read(prs, fields, summarize) {
    const query = `query {${prs
      .map(
        (pr, i) =>
          `p${i}: repository(owner: ${JSON.stringify(pr.owner)}, name: ${JSON.stringify(pr.repo)}) { pullRequest(number: ${pr.number}) { ${fields} } }`
      )
      .join("\n")}}`;
    const { data } = await this.#graphql(query);
    return new Map(
      prs.map((pr, i) => {
        const node = data?.[`p${i}`]?.pullRequest;
        return [pr.key, node ? summarize(node) : null];
      })
    );
  }

  async #graphql(query, retried = false) {
    if (Date.now() < this.#pausedUntil) {
      throw new Error("GitHub rate limit reached: waiting for it to reset");
    }
    const token = await this.#getToken(retried);
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 && !retried && !pref("token")) {
      this.#token = this.#tokenValue = null; // gh may have refreshed its login since
      return this.#graphql(query, true);
    }
    this.#notePause(response);
    const json = await response.json().catch(() => null);
    // A batch with one inaccessible PR still answers 200, with data for the rest.
    if (!response.ok || !json?.data) {
      throw new Error(`GitHub answered ${response.status}${json?.message ? `: ${json.message}` : ""}`);
    }
    return json;
  }

  /** Pauses reading after GitHub says the rate limit is spent, until it resets. */
  #notePause(response) {
    const retryAfter = Number(response.headers.get("retry-after"));
    if ((response.status === 403 || response.status === 429) && retryAfter > 0) {
      this.#pausedUntil = Date.now() + retryAfter * 1000;
    } else if (response.headers.get("x-ratelimit-remaining") === "0") {
      this.#pausedUntil = Number(response.headers.get("x-ratelimit-reset")) * 1000 || Date.now() + 60_000;
    }
  }

  async #getToken(fresh = false) {
    const configured = pref("token");
    if (configured) {
      return configured;
    }
    if (!this.#token) {
      let shared = null;
      for (const app of fresh ? [] : otherWindowApps()) {
        shared ??= app.github?.token?.() ?? null;
      }
      const token = (shared ? Promise.resolve(shared) : this.#ghToken()).then(
        value => (this.#tokenValue = value),
        e => {
          if (this.#token === token) {
            this.#token = null;
          }
          throw e;
        }
      );
      this.#token = token;
    }
    return this.#token;
  }

  async #ghToken() {
    const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
    const proc = await Subprocess.call({
      command: await this.#findGh(Subprocess),
      arguments: ["auth", "token", "--hostname", "github.com"],
      environmentAppend: true,
      stderr: "pipe",
    });
    const readAll = async pipe => {
      let text = "";
      for (let chunk; (chunk = await pipe.readString()); ) {
        text += chunk;
      }
      return text;
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, GH_TIMEOUT_MS);
    const [stdout, stderr] = await Promise.all([readAll(proc.stdout), readAll(proc.stderr)]).finally(() => clearTimeout(timer));
    const { exitCode } = await proc.wait();
    const token = stdout.trim();
    if (timedOut) {
      throw new Error(`gh auth token didn't answer within ${GH_TIMEOUT_MS / 1000} s`);
    }
    if (exitCode !== 0 || !token) {
      throw new Error(`gh auth token failed: ${stderr.trim() || `exit ${exitCode}`}`);
    }
    return token;
  }

  async #findGh(Subprocess) {
    const configured = pref("ghPath");
    if (configured) {
      return configured;
    }
    if (!this.#ghPath) {
      // Apps started from the Dock or Finder don't get the shell's PATH.
      const path = [Services.env.get("PATH"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin"]
        .filter(Boolean)
        .join(":");
      this.#ghPath = await Subprocess.pathSearch("gh", { PATH: path }).catch(() => null);
    }
    if (!this.#ghPath) {
      throw new Error(`gh not found: install the GitHub CLI or set ${PREF_ROOT}token`);
    }
    return this.#ghPath;
  }

  /** Logs each distinct problem once, so a missing gh doesn't flood the console every poll. */
  warnOnce(error) {
    const message = String(error?.message ?? error);
    if (!this.#warned.has(message)) {
      this.#warned.add(message);
      console.warn(`zen-pr-tabs: ${message}`);
    }
  }
}
