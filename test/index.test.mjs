// The action, in front of a VersionBell that answers what each test says: node --test
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { findFiles, inLog, namedFiles, run, settings, urgentUpdate, VERSION } from "../index.mjs";

const KEY = "vb_the-key-nobody-may-see";
const PAGE = "https://versionbell.com/systems/1";

let web;
let base;
/** What came in, and what goes back: a test changes it. */
let got;
let answers;
let folder;

before(async () => {
  web = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const { pathname, searchParams } = new URL(req.url, base);
    const request = {
      method: req.method,
      path: pathname.replace("/api/v1", ""),
      query: Object.fromEntries(searchParams),
      headers: req.headers,
      body: Buffer.concat(parts),
    };
    got.push(request);
    const kind = { "/inventory/depfile": "send", "/reports/update-plan": "plan" }[request.path] ?? "compared";
    const { status = 200, headers, body } = answers[kind](request);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((done) => web.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${web.address().port}`;
});
after(() => web.close());

beforeEach(() => {
  got = [];
  folder = mkdtempSync(join(tmpdir(), "versionbell-action-"));
  answers = {
    send: () => ({ body: { importId: "i1", status: "done", packages: 3, findingsOpened: 1, findingsResolved: 2, warnings: [], url: PAGE } }),
    compared: () => ({ body: { status: "done", summary: { findingsOpened: 7, findingsResolved: 0 } } }),
    plan: () => ({ body: { items: [] } }),
  };
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const put = (path, text = "{}") => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
};
const refuse = (status, message, headers) => () => ({ status, headers, body: { error: { code: "x", message } } });
const lodash = (more = {}) => ({
  component: { name: "lodash", version: "4.17.20", location: "package-lock.json" },
  priority: "P1",
  findings: 2,
  kev: 1,
  target: "4.18.1",
  install: { closes: 2 },
  check: { stillAffected: [], unknown: [] },
  items: [
    { vulnId: "CVE-2021-23337", priority: "P1" },
    { vulnId: "CVE-2020-28500", priority: "P4" },
  ],
  ...more,
});

/** Runs it as GitHub does: the inputs in the environment, two files to write to. */
async function act(inputs = {}, env = {}) {
  const [outputs, summary, waits, lines] = [join(folder, ".outputs"), join(folder, ".summary"), [], []];
  const given = Object.entries({ "api-key": KEY, url: base, dev: "true", ...inputs }).map(([name, value]) => [`INPUT_${name.toUpperCase()}`, value]);
  const code = await run({
    env: {
      GITHUB_WORKSPACE: folder,
      GITHUB_REPOSITORY: "example/shop",
      GITHUB_EVENT_NAME: "push",
      GITHUB_OUTPUT: outputs,
      GITHUB_STEP_SUMMARY: summary,
      ...Object.fromEntries(given),
      ...env,
    },
    log: (line) => lines.push(line),
    wait: async (ms) => void waits.push(ms),
  });
  const read = (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  return {
    code,
    waits,
    lines,
    log: lines.join("\n"),
    summary: read(summary),
    outputs: Object.fromEntries(
      read(outputs)
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split(/=(.*)/s).slice(0, 2)),
    ),
  };
}

describe("the files", () => {
  it("are those in which package managers write exact versions, and SBOMs, down to four folders", () => {
    for (const path of [
      "package-lock.json",
      "go.mod",
      "api/composer.lock",
      "a/b/c/d/uv.lock",
      "a/b/c/d/e/uv.lock",
      "image.cdx.json",
      "bom.json",
      "sbom/shop.spdx.json",
    ])
      put(path);
    for (const path of ["package.json", "requirements.txt", "notbom.json", "node_modules/x/yarn.lock", "vendor/x/composer.lock", ".cache/yarn.lock"]) put(path);
    assert.deepEqual(findFiles(folder), [
      "a/b/c/d/uv.lock",
      "api/composer.lock",
      "bom.json",
      "go.mod",
      "image.cdx.json",
      "package-lock.json",
      "sbom/shop.spdx.json",
    ]);
  });

  it("can be named one by one, or with a *", () => {
    for (const path of ["requirements.txt", "apps/a/yarn.lock", "apps/b/yarn.lock", "yarn.lock"]) put(path);
    assert.deepEqual(namedFiles(folder, ["requirements.txt", "apps/*/yarn.lock"]), ["apps/a/yarn.lock", "apps/b/yarn.lock", "requirements.txt"]);
    assert.throws(() => namedFiles(folder, ["poetry.lock"]), /files: there is no poetry\.lock here\./);
  });

  it("with ** also from the folders below, and a hidden one by its whole name", () => {
    for (const path of ["yarn.lock", "apps/a/yarn.lock", "apps/a/b/yarn.lock", ".tools/yarn.lock"]) put(path);
    assert.deepEqual(namedFiles(folder, ["apps/**/yarn.lock"]), ["apps/a/b/yarn.lock", "apps/a/yarn.lock"]);
    assert.deepEqual(namedFiles(folder, [".tools/yarn.lock"]), [".tools/yarn.lock"]);
    assert.throws(() => namedFiles(folder, ["*/tools.lock"]), /there is no \*\/tools\.lock here/);
  });

  it("are lists of packages: what somebody names by mistake stays here", async () => {
    put(".env", "TOKEN=nobody-may-see-this");
    put("bom.json", '{"parts": ["a screw of a customer"]}');
    put("requirements.txt", "django==5.2.1\n");
    put("image.json", '{"bomFormat": "CycloneDX", "components": []}');
    const { code, log } = await act({ files: ".env\nbom.json\nrequirements.txt\nimage.json" });
    assert.equal(code, 1);
    assert.deepEqual(got.map((g) => g.query.path).sort(), ["image.json", "requirements.txt"]);
    assert.match(log, /^::error title=\.env::This is neither a lock file nor an SBOM/m);
    assert.match(log, /^::error title=bom\.json::This is neither a lock file nor an SBOM/m);
    assert.doesNotMatch(log, /nobody-may-see-this|screw/);
  });

  it("are missed aloud", async () => {
    const { code, log } = await act();
    assert.equal(code, 1);
    assert.match(log, /^::error::There is no lock file and no SBOM here\./m);
    assert.deepEqual(got, []);
  });
});

describe("sending", () => {
  it("sends each file as it is, under the name of the repository and its own path", async () => {
    put("package-lock.json", '{"lockfileVersion": 3, "name": "perché"}\n');
    put("api/composer.lock", "{}");
    const { code, log, outputs, summary } = await act();
    assert.equal(code, 0);
    assert.deepEqual(
      got.map((g) => [g.method, g.path, g.query]),
      [
        ["POST", "/inventory/depfile", { system: "shop", path: "api/composer.lock" }],
        ["POST", "/inventory/depfile", { system: "shop", path: "package-lock.json" }],
      ],
    );
    assert.equal(got[1].body.toString("utf8"), '{"lockfileVersion": 3, "name": "perché"}\n');
    assert.equal(got[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(got[0].headers["user-agent"], `versionbell-action/${VERSION}`);
    assert.match(log, /^package-lock\.json: 3 packages, 1 finding opened, 2 resolved$/m);
    assert.match(log, new RegExp(`^shop: ${PAGE}$`, "m"));
    assert.deepEqual(outputs, { packages: "6", opened: "2", resolved: "4", urgent: "", page: PAGE });
    assert.match(summary, new RegExp(`^### \\[shop\\]\\(${PAGE}\\)\\n\\n6 packages in 2 files\\. 2 findings opened, 4 resolved\\.`));
  });

  it("asks GitHub to hide the key before anything else, and writes it nowhere", async () => {
    put("yarn.lock");
    const { lines, summary } = await act();
    assert.equal(lines[0], `::add-mask::${KEY}`);
    assert.ok(![...lines.slice(1), summary].some((l) => l.includes(KEY)));
  });

  it("takes another name, and leaves out what is only for development", async () => {
    put("yarn.lock");
    await act({ system: "Shop front", dev: "false" });
    assert.deepEqual(got[0].query, { system: "Shop front", path: "yarn.lock", dev: "false" });
  });

  it("says what VersionBell says of a file it refuses, sends the others and fails", async () => {
    put("a/yarn.lock");
    put("b/yarn.lock");
    answers.send = (g) =>
      g.query.path === "a/yarn.lock"
        ? refuse(400, "yarn.lock is not a lock file\nwe can read: 50% is missing")()
        : { body: { status: "done", packages: 1, findingsOpened: 0, findingsResolved: 0, warnings: ["Two entries have no version."], url: PAGE } };
    const { code, log } = await act({ "fail-on": "P2" });
    assert.equal(code, 1);
    assert.match(log, /^::error title=a\/yarn\.lock::yarn\.lock is not a lock file%0Awe can read: 50%25 is missing$/m);
    assert.match(log, /^b\/yarn\.lock: 1 package, 0 findings opened, 0 resolved$/m);
    assert.match(log, /^::warning title=b\/yarn\.lock::Two entries have no version\.$/m);
    // Not all of the list is there: what it says of urgent updates could be wrong.
    assert.ok(!got.some((g) => g.path === "/reports/update-plan"));
  });

  it("waits as long as it is asked to, and not for ever", async () => {
    put("yarn.lock");
    let left = 2;
    const sent = answers.send;
    answers.send = (g) => (left-- > 0 ? refuse(429, "Too many requests", { "retry-after": "31" })() : sent(g));
    assert.deepEqual((({ code, waits }) => ({ code, waits }))(await act()), { code: 0, waits: [31_000, 31_000] });
    answers.send = refuse(503, "Too many files are being read");
    const { code, waits, log } = await act();
    assert.equal(code, 1);
    assert.deepEqual(waits, [10_000, 10_000, 10_000, 10_000]);
    assert.match(log, /Too many files are being read/);
  });

  it("says which host does not answer, or answers something else", async () => {
    put("yarn.lock");
    assert.match((await act({ url: "http://127.0.0.1:9" })).log, /::127\.0\.0\.1:9 could not be reached \(.+\)\./);
    answers.send = () => ({ status: 404, body: "<html>Not found</html>" });
    assert.match((await act()).log, /gave no answer that can be read \(HTTP 404\)\./);
  });

  it("does not follow an answer that sends it to another address", async () => {
    put("yarn.lock");
    answers.send = () => ({ status: 307, headers: { location: `${base}/elsewhere` }, body: "" });
    const { code, log } = await act();
    assert.equal(code, 1);
    assert.match(log, /gave no answer that can be read \(HTTP 307\)\./);
    assert.equal(got.length, 1);
  });

  it("warns on a pull request, whose packages nobody runs yet", async () => {
    put("yarn.lock");
    assert.match((await act({}, { GITHUB_EVENT_NAME: "pull_request" })).log, /^::warning::This job runs for a pull request/m);
    assert.doesNotMatch((await act()).log, /::warning/);
  });
});

describe("fail-on", () => {
  it("fails while a package has to be updated in that time, and says which, to what and why", async () => {
    put("package-lock.json");
    answers.plan = () => ({
      body: {
        items: [
          lodash(),
          lodash({
            component: { name: "jquery", version: "3.4.1", location: "package-lock.json" },
            target: "3.8.0",
            kev: 0,
            items: [{ vulnId: "CVE-2020-11023", priority: "P2" }],
          }),
        ],
      },
    });
    const week = await act({ "fail-on": "P2" });
    assert.equal(week.code, 1);
    assert.deepEqual(got.at(-1).query, { system: "shop", limit: "1000" });
    assert.match(week.log, /^P1 {2}lodash {2}4\.17\.20 -> 4\.18\.1, closes 2 flaws, 1 used in attacks$/m);
    assert.match(week.log, /^P2 {2}jquery {2}3\.4\.1 -> 3\.8\.0, closes 2 flaws$/m);
    assert.match(week.log, /^::error title=shop::lodash needs an update today, and 1 more this week\.$/m);
    assert.equal(week.outputs.urgent, "2");
    assert.match(week.summary, /\| P1 \| lodash \| 4\.17\.20 -> 4\.18\.1 \| 2 flaws, 1 used in attacks: CVE-2021-23337 \| package-lock\.json \|/);
    const today = await act({ "fail-on": "p1" });
    assert.match(today.log, /^::error title=shop::lodash needs an update today\.$/m);
    assert.equal(today.outputs.urgent, "1");
  });

  it("gives GitHub no order that somebody has hidden in a name", async () => {
    put("package-lock.json");
    answers.plan = () => ({
      body: { items: [lodash({ component: { name: "a\n::stop-commands::x", version: "1 ##[add-mask]e", location: "package-lock.json" } })] },
    });
    const { lines } = await act({ "fail-on": "P1" });
    assert.ok(lines.includes("P1  a ::stop-commands::x  1 ## [add-mask]e -> 4.18.1, closes 2 flaws, 1 used in attacks"), lines.join("\n"));
    assert.ok(
      lines.every((line) => !line.includes("\n") && !/^\s*::(?!add-mask::vb_|error )/.test(line)),
      lines.join("\n"),
    );
    assert.equal(inLog(" ::error::a/package-lock.json: 3 packages"), "./ ::error::a/package-lock.json: 3 packages");
    assert.equal(inLog("api/composer.lock: 3 packages"), "api/composer.lock: 3 packages");
  });

  it("lets everything else through", async () => {
    put("package-lock.json");
    answers.plan = () => ({ body: { items: [lodash({ priority: "P3", items: [{ vulnId: "CVE-2021-23337", priority: "P3" }] })] } });
    const { code, log, outputs } = await act({ "fail-on": "P2" });
    assert.equal(code, 0);
    assert.match(log, /^Nothing in shop needs an update this week\.$/m);
    assert.equal(outputs.urgent, "0");
  });

  it("does not ask for what no version mends", () => {
    assert.equal(urgentUpdate(lodash({ target: null }), ["P1"]), null);
    assert.equal(urgentUpdate(lodash({ check: { stillAffected: [{ vulnId: "CVE-2021-23337" }], unknown: [] } }), ["P1"]), null);
    assert.equal(urgentUpdate(lodash({ check: { stillAffected: [], unknown: ["CVE-2021-23337"] } }), ["P1"]), null);
    assert.equal(urgentUpdate(lodash({ install: { closes: 1 } }), ["P1"]).closes, "1 of 2 flaws, 1 used in attacks");
  });

  it("waits until a long list has been compared", async () => {
    put("package-lock.json");
    answers.send = () => ({ body: { importId: "i9", status: "matching", packages: 900, findingsOpened: 0, findingsResolved: 0, warnings: [], url: PAGE } });
    let turns = 2;
    answers.compared = () => ({ body: turns-- > 0 ? { status: "running" } : { status: "done", summary: { findingsOpened: 7, findingsResolved: 1 } } });
    const { code, log, waits, outputs } = await act({ "fail-on": "P1" });
    assert.equal(code, 0);
    assert.deepEqual(waits, [3_000, 3_000]);
    assert.match(log, /^package-lock\.json: 900 packages, being compared$/m);
    assert.match(log, /^package-lock\.json: 7 findings opened, 1 resolved$/m);
    assert.equal(outputs.opened, "7");
    answers.compared = () => ({ body: { status: "failed" } });
    assert.match((await act({ "fail-on": "P1" })).log, /^::error::The packages of package-lock\.json could not be compared\./m);
  });

  it("without it nothing is asked after the files are sent, and a number that nobody knows yet is not 0", async () => {
    put("package-lock.json");
    await act();
    assert.equal(got.length, 1);
    answers.send = () => ({ body: { importId: "i9", status: "matching", packages: 900, findingsOpened: 0, findingsResolved: 0, warnings: [], url: PAGE } });
    const { outputs, summary } = await act();
    assert.equal(got.length, 2);
    assert.deepEqual(outputs, { packages: "900", opened: "", resolved: "", urgent: "", page: PAGE });
    assert.match(summary, /900 packages in 1 file\. VersionBell is still comparing them\./);
  });
});

describe("the inputs", () => {
  it("say what is wrong with them", () => {
    const env = (values) => ({
      GITHUB_REPOSITORY: "example/shop",
      ...Object.fromEntries(Object.entries({ "api-key": KEY, ...values }).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
    });
    assert.throws(() => settings(env({ "api-key": "" })), /api-key is empty/);
    assert.throws(() => settings(env({ "fail-on": "high" })), /fail-on is high\. It can be P1/);
    assert.throws(() => settings(env({ url: "versionbell" })), /url is not the address/);
    assert.throws(() => settings(env({ url: "http://versionbell.example" })), /url has to begin with https:\/\/\./);
    assert.equal(settings(env({ url: "http://localhost:8080/" })).api, "http://localhost:8080/api/v1");
    assert.throws(() => settings({ ...env({}), GITHUB_REPOSITORY: "" }), /system is empty/);
    assert.deepEqual(settings(env({})), { key: KEY, system: "shop", urgent: [], files: [], dev: true, api: "https://versionbell.com/api/v1" });
  });

  it("are the ones that action.yml declares, and so are the outputs", async () => {
    const yml = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
    const code = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
    const names = (part) =>
      [
        ...yml
          .split(`\n${part}:\n`)[1]
          .split(/\n(?=\S)/)[0]
          .matchAll(/^ {2}([\w-]+):$/gm),
      ].map((m) => m[1]);
    assert.deepEqual(names("inputs").sort(), [...new Set([...code.matchAll(/input\("([\w-]+)"\)/g)].map((m) => m[1]))].sort());
    put("yarn.lock");
    assert.deepEqual(names("outputs").sort(), Object.keys((await act()).outputs).sort());
  });
});
