/* PR URLs, prefs, and reading pull requests from GitHub's GraphQL API, either
 * through the gh CLI (its own login) or with a token from the prefs. */
"use strict";

const PREF_ROOT = "extensions.zenprtabs.";
const PREFS = {
  token: ["string", ""],
  ghPath: ["string", ""],
  autoTree: ["bool", true],
  previewEnvironments: ["string", "^preview"],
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

const PR_FIELDS = `
  state isDraft
  body
  comments(last: 50) { nodes { body } }
  commits(last: 1) { nodes { commit {
    statusCheckRollup { state contexts(first: 100) { nodes { __typename
      ... on CheckRun { name status conclusion detailsUrl }
      ... on StatusContext { context state targetUrl } } } }
    deployments(last: 20) { nodes { environment createdAt latestStatus { state environmentUrl } } }
  } } }`;

const SENTRY_ISSUE = /https:\/\/[\w.-]*sentry\.io\/[^\s)<>"'\]]*?issues\/\d+\/?/g;
const MAX_SENTRY = 3;
const FAILED_CHECK = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR"]);

/** What the tabs need to know about one PR. */
function summarize(pr) {
  const commit = pr.commits?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup;
  const checks = (rollup?.contexts?.nodes ?? []).map(c =>
    c.__typename === "CheckRun"
      ? { name: c.name, url: c.detailsUrl, failed: FAILED_CHECK.has(c.conclusion), pending: c.status !== "COMPLETED" }
      : { name: c.context, url: c.targetUrl, failed: FAILED_CHECK.has(c.state), pending: ["PENDING", "EXPECTED"].includes(c.state) }
  );
  const ci =
    { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" }[rollup?.state] ?? null;

  let environments;
  try {
    environments = new RegExp(pref("previewEnvironments"), "i");
  } catch {
    environments = new RegExp(PREFS.previewEnvironments[1], "i");
  }
  const previews = new Map();
  const deployments = [...(commit?.deployments?.nodes ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const d of deployments) {
    const url = d.latestStatus?.environmentUrl;
    if (url && environments.test(d.environment) && !previews.has(d.environment) && !FAILED_CHECK.has(d.latestStatus.state)) {
      previews.set(d.environment, url);
    }
  }

  const text = [pr.body ?? "", ...(pr.comments?.nodes ?? []).map(c => c.body ?? "")].join("\n");
  const sentry = [...new Set(text.match(SENTRY_ISSUE) ?? [])].slice(0, MAX_SENTRY);

  return {
    state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open",
    ci,
    failing: checks.filter(c => c.failed).map(c => c.name),
    pending: checks.filter(c => c.pending).map(c => c.name),
    failedCheckUrl: checks.find(c => c.failed && c.url?.startsWith("https://"))?.url ?? null,
    previews: [...previews.values()],
    sentry,
  };
}

class GitHub {
  #ghPath = null;
  #warned = new Set();

  /** PR key -> summary, or null when GitHub couldn't return that PR. Throws when nothing could be read. */
  async read(prs) {
    const unique = [...new Map(prs.map(pr => [pr.key, pr])).values()];
    if (!unique.length) {
      return new Map();
    }
    const query = `query {${unique
      .map(
        (pr, i) =>
          `p${i}: repository(owner: ${JSON.stringify(pr.owner)}, name: ${JSON.stringify(pr.repo)}) { pullRequest(number: ${pr.number}) {${PR_FIELDS}} }`
      )
      .join("\n")}}`;
    const { data } = await this.#graphql(query);
    const result = new Map();
    unique.forEach((pr, i) => {
      const node = data?.[`p${i}`]?.pullRequest;
      result.set(pr.key, node ? summarize(node) : null);
    });
    return result;
  }

  async #graphql(query) {
    const token = pref("token");
    return token ? this.#viaToken(query, token) : this.#viaGh(query);
  }

  async #viaToken(query, token) {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json) {
      throw new Error(`GitHub answered ${response.status}`);
    }
    return json;
  }

  async #viaGh(query) {
    const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
    const command = await this.#findGh(Subprocess);
    const proc = await Subprocess.call({
      command,
      arguments: ["api", "graphql", "-f", `query=${query}`],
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
    const [stdout, stderr] = await Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const { exitCode } = await proc.wait();
    // gh exits non-zero when one PR in the batch is missing, but still prints the rest.
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error(`gh exited ${exitCode}: ${stderr.trim() || "no output"}`);
    }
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
