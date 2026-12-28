// VersionBell for GitHub Actions: sends the lock files and SBOMs of a repository to VersionBell and, when asked to, fails
// while a package has to be updated now. One file, no dependencies. README.md says what is sent.
import { appendFileSync, globSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const VERSION = "1.0.0";

/** Where package managers write the exact version of every package. Files like package.json have version ranges. */
export const LOCK_FILES = [
  "Cargo.lock",
  "Gemfile.lock",
  "Package.resolved",
  "Pipfile.lock",
  "bun.lock",
  "composer.lock",
  "gems.locked",
  "go.mod",
  "gradle.lockfile",
  "mix.lock",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "packages.lock.json",
  "pdm.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "pubspec.lock",
  "uv.lock",
  "yarn.lock",
];
/** CycloneDX and SPDX, by the names their tools give: bom.json, shop.cdx.json, shop.spdx.json. */
export const SBOMS = /^(?:bom|.+\.(?:bom|cdx|spdx))\.json$/;
/** Lists that VersionBell reads too, for whoever names them in `files`: pip's, go.sum, and the second files of Gradle and NuGet. */
const ALSO = /^(?:.*[-_.])?(?:requirements|constraints).*\.(?:txt|lock)$|^go\.sum$|\.lockfile$|^packages\..+\.lock\.json$|^pnpm-lock\.yml$/i;
/** What an SBOM says of itself, whatever its name. */
const IS_SBOM = /"bomFormat"\s*:\s*"CycloneDX"|"spdxVersion"\s*:\s*"SPDX-|"@context"\s*:\s*"[^"]*spdx/i;
/** Copies of other people's packages. Hidden folders are left out as well. */
const SKIPPED = ["node_modules", "vendor"];
const DEPTH = 4;

const TRIES = 5;
/** VersionBell compares a long list in the background. The job waits this long for the end. */
const COMPARE_MS = 10 * 60_000;

/** The lock files and SBOMs below a folder, as paths from there. */
export function findFiles(root, folder = "", depth = DEPTH) {
  const found = [];
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (depth > 0 && !entry.name.startsWith(".") && !SKIPPED.includes(entry.name)) found.push(...findFiles(root, path, depth - 1));
    } else if (entry.isFile() && (LOCK_FILES.includes(entry.name) || SBOMS.test(entry.name))) found.push(path);
  }
  return found.sort();
}

/** The files somebody named. A name that leads to nothing is a mistake, and is said. */
export function namedFiles(root, names) {
  const found = new Set();
  for (const name of names) {
    const here = globSync(name.replaceAll("\\", "/"), { cwd: root, withFileTypes: true }).filter((entry) => entry.isFile());
    if (!here.length) throw new Error(`files: there is no ${name} here.`);
    for (const entry of here) found.add(relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  }
  return [...found].sort();
}

/** Whether a file is one of those this action sends. Nothing else leaves, also when somebody names it in `files` by mistake. */
export function isList(path, body) {
  const name = path.split("/").at(-1);
  return LOCK_FILES.includes(name) || ALSO.test(name) || IS_SBOM.test(body.toString("utf8"));
}

/** The inputs, as GitHub hands them over. */
export function settings(env) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  const key = input("api-key");
  if (!key) throw new Error("api-key is empty. Add your key to the secrets of the repository, then pass it on: api-key: ${{ secrets.VERSIONBELL_API_KEY }}");
  const failOn = input("fail-on").toUpperCase();
  if (!["", "P1", "P2"].includes(failOn)) throw new Error(`fail-on is ${input("fail-on")}. It can be P1 (today) or P2 (today and this week).`);
  const system = input("system") || (env.GITHUB_REPOSITORY ?? "").split("/").at(-1);
  if (!system) throw new Error("system is empty. Write the name of the application in VersionBell.");
  const address = input("url") || "https://versionbell.com";
  if (!URL.canParse(address) || !/^https?:$/.test(new URL(address).protocol))
    throw new Error("url is not the address of VersionBell. Leave it out for https://versionbell.com");
  const { protocol, hostname } = new URL(address);
  if (protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname))
    throw new Error("url has to begin with https://. Over http:// anybody on the way could read the key.");
  return {
    key,
    system,
    urgent: { "": [], P1: ["P1"], P2: ["P1", "P2"] }[failOn],
    files: input("files")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    dev: input("dev").toLowerCase() !== "false",
    api: `${address.replace(/\/+$/, "")}/api/v1`,
  };
}

/** One request; again after a pause when VersionBell asks for one, or cannot be reached. A refusal is an error in its words. */
async function call({ api, key }, path, { body, wait }) {
  const host = new URL(api).host;
  for (let left = TRIES - 1; ; left--) {
    let res;
    try {
      res = await fetch(api + path, {
        method: body ? "POST" : "GET",
        // The key and the files are for this address, not for one that it names.
        redirect: "manual",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${key}`,
          "user-agent": `versionbell-action/${VERSION}`,
          ...(body && { "content-type": "application/octet-stream" }),
        },
        body,
      });
    } catch (err) {
      if (left === 0) throw new Error(`${host} could not be reached (${err.cause?.code ?? err.message}).`);
      await wait(5_000);
      continue;
    }
    const answer = await res.json().catch(() => null);
    if (res.ok && answer) return answer;
    if (left > 0 && (res.status === 429 || res.status >= 502)) {
      await wait(Math.min(Number(res.headers.get("retry-after")) || 10, 120) * 1_000);
      continue;
    }
    throw new Error(answer?.error?.message ?? `${host} gave no answer that can be read (HTTP ${res.status}).`);
  }
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const query = (values) => new URLSearchParams(values).toString();

/** What has to be done about a line of the update plan now: its urgent findings that the version to install closes. */
export function urgentUpdate({ component, target, install, check, findings, kev, items }, urgent) {
  const left = new Set([...(check?.stillAffected ?? []).map((v) => v.vulnId), ...(check?.unknown ?? [])]);
  const closed = target ? items.filter((f) => urgent.includes(f.priority) && !left.has(f.vulnId)) : [];
  if (!closed.length) return null;
  const closes = install?.closes ?? findings;
  return {
    priority: closed[0].priority,
    name: component.name,
    version: component.version ?? "version not known",
    target,
    file: component.location,
    closes: `${closes < findings ? `${closes} of ` : ""}${count(findings, "flaw")}${kev ? `, ${kev} used in attacks` : ""}`,
    ids: closed.map((f) => f.vulnId),
  };
}

/** Sends the files and says what came of them. Returns the exit code. */
export async function run({ env = process.env, log = console.log, wait = pause } = {}) {
  const say = (level, text, title) => log(`::${level}${title ? ` title=${inProperty(title)}` : ""}::${inMessage(text)}`);
  const print = (text) => log(inLog(text));
  const root = resolve(env.GITHUB_WORKSPACE || ".");
  let given, files;
  try {
    given = settings(env);
    files = given.files.length ? namedFiles(root, given.files) : findFiles(root);
    if (!files.length)
      throw new Error("There is no lock file and no SBOM here. Is actions/checkout the step before this one? If yours has another name, write it in files.");
  } catch (err) {
    say("error", err.message);
    return 1;
  }
  const { key, system, urgent } = given;
  log(`::add-mask::${key}`);
  if (env.GITHUB_EVENT_NAME?.startsWith("pull_request"))
    say("warning", `This job runs for a pull request, and the list of ${system} has to say what runs. Send only the branch you release from.`);

  const total = { packages: 0, opened: 0, resolved: 0 };
  const compared = (answer) => {
    total.opened += answer?.findingsOpened ?? 0;
    total.resolved += answer?.findingsResolved ?? 0;
    return `${count(answer?.findingsOpened ?? 0, "finding")} opened, ${answer?.findingsResolved ?? 0} resolved`;
  };
  const running = [];
  let page = "";
  let failed = 0;
  for (const file of files) {
    try {
      const body = readFileSync(join(root, file));
      if (!isList(file, body)) throw new Error("This is neither a lock file nor an SBOM in CycloneDX or SPDX JSON. It was not sent.");
      const answer = await call(given, `/inventory/depfile?${query({ system, path: file, ...(!given.dev && { dev: "false" }) })}`, { body, wait });
      page = answer.url ?? page;
      total.packages += answer.packages;
      if (answer.status === "matching") running.push({ file, id: answer.importId });
      print(`${file}: ${count(answer.packages, "package")}, ${answer.status === "matching" ? "being compared" : compared(answer)}`);
      for (const text of answer.warnings ?? []) say("warning", text, file);
    } catch (err) {
      failed++;
      say("error", err.message, file);
    }
  }
  if (page) print(`${system}: ${page}`);

  let updates = null;
  if (urgent.length && !failed) {
    try {
      const until = Date.now() + COMPARE_MS;
      for (const { file, id } of running) {
        let answer;
        while ((answer = await call(given, `/imports/${id}`, { wait })).status === "running") {
          if (Date.now() > until) throw new Error("VersionBell is still comparing the packages. Run this job again in a few minutes.");
          await wait(3_000);
        }
        if (answer.status !== "done") throw new Error(`The packages of ${file} could not be compared. Run this job again.`);
        print(`${file}: ${compared(answer.summary)}`);
      }
      const plan = await call(given, `/reports/update-plan?${query({ system, limit: "1000" })}`, { wait });
      updates = plan.items.map((item) => urgentUpdate(item, urgent)).filter(Boolean);
    } catch (err) {
      failed++;
      say("error", err.message);
    }
  }
  /** A long list is still being compared, and without fail-on nobody waits for it: how many findings there are is not known. */
  const comparing = running.length > 0 && !updates;
  const headline = updates && whatNeeds(updates, system, urgent);
  for (const u of updates ?? []) print(`${u.priority}  ${u.name}  ${u.version} -> ${u.target}, closes ${u.closes}`);
  if (updates?.length) say("error", headline, system);
  else if (updates) print(headline);

  if (env.GITHUB_OUTPUT)
    appendFileSync(
      env.GITHUB_OUTPUT,
      Object.entries({ ...total, ...(comparing && { opened: "", resolved: "" }), urgent: updates?.length ?? "", page })
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary({ system, page, files, total, comparing, updates, headline, failed }));
  return failed || updates?.length ? 1 : 0;
}

/** The first thing to know, in one line. */
function whatNeeds(updates, system, urgent) {
  const today = updates.filter((u) => u.priority === "P1").length;
  const week = updates.length - today;
  if (!updates.length) return `Nothing in ${system} needs an update ${urgent.includes("P2") ? "this week" : "today"}.`;
  const first = today || week;
  return `${first === 1 ? `${updates[0].name} needs` : `${first} packages need`} an update ${today ? `today${week ? `, and ${week} more this week` : ""}` : "this week"}.`;
}

/** What the page of the run on GitHub shows. */
function summary({ system, page, files, total, comparing, updates, headline, failed }) {
  const plain = (text) =>
    String(text)
      .replace(/[\r\n]+/g, " ")
      .replace(/[\\`*_[\]<|]/g, "\\$&");
  const paragraphs = [
    `### ${page ? `[${plain(system)}](${page})` : plain(system)}`,
    `${count(total.packages, "package")} in ${count(files.length, "file")}${failed ? ", with errors: see the log" : ""}. ${comparing ? "VersionBell is still comparing them." : `${count(total.opened, "finding")} opened, ${total.resolved} resolved.`}`,
  ];
  if (headline) paragraphs.push(`**${plain(headline)}**`);
  if (updates?.length)
    paragraphs.push(
      [
        "| | Package | Update | Closes | File |",
        "|---|---|---|---|---|",
        ...updates.map(
          (u) =>
            `| ${u.priority} | ${plain(u.name)} | ${plain(`${u.version} -> ${u.target}`)} | ${u.closes}: ${u.ids.map(plain).join(", ")} | ${plain(u.file ?? "")} |`,
        ),
      ].join("\n"),
    );
  return `${paragraphs.join("\n\n")}\n`;
}

/**
 * A line of the log. A file or a package can have any name, and GitHub takes "::error::" at the start of a line, and "##[error]"
 * anywhere in it, for an order.
 */
export const inLog = (text) =>
  text
    .replace(/[\r\n]+/g, " ")
    .replaceAll("##[", "## [")
    .replace(/^(?=\s*::)/, "./");
const inMessage = (text) => String(text).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const inProperty = (text) => inMessage(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await run();
