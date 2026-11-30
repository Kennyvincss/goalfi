// Browser check of the launch-safety features: emergency stop, health check, rules page,
// data export and account deletion.
const { chromium } = require("playwright");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const B = process.env.E2E_BASE_URL ?? "http://localhost:3100";
const OUT = process.env.E2E_OUT_DIR ?? require("node:os").tmpdir();
const ok = (n, c, x) => { console.log(`${c ? "PASS" : "FAIL"} ${n}`, x ?? ""); if (!c) process.exitCode = 1; };
const S = Date.now().toString().slice(-5);
const sql = (q) => execSync(`psql -At ${process.env.DATABASE_URL}`, { input: q }).toString().trim();
async function signup(name) {
  const username = `${name}${S}`;
  const r = await fetch(B + "/api/auth/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, email: `${username}@example.com`, password: "correct horse battery" }) });
  return { username, cookie: r.headers.get("set-cookie").split(";")[0] };
}
(async () => {
  const admin = await signup("ad"), user = await signup("us");
  sql(`update users set role='PLATFORM_ADMIN' where username='${admin.username}'`);
  sql(`delete from platform_settings where key='emergency.stop'`);

  // Health check for uptime monitors.
  sql(`insert into platform_settings (key,value,"updatedAt") values ('scheduler.lastRun', jsonb_build_object('at', to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"')), now())
       on conflict (key) do update set value=excluded.value, "updatedAt"=now()`);
  let h = await fetch(B + "/api/health");
  ok("health is 200 when the scheduler ran recently", h.status === 200 && (await h.json()).ok === true);
  sql(`update platform_settings set value=jsonb_build_object('at','2020-01-01T00:00:00Z') where key='scheduler.lastRun'`);
  h = await fetch(B + "/api/health");
  ok("health is 503 when the scheduler stopped", h.status === 503 && /last ran/.test((await h.json()).scheduler));

  const r403 = await fetch(B + "/api/admin/emergency", { method: "POST", headers: { cookie: user.cookie, "content-type": "application/json" }, body: JSON.stringify({ paused: true, reason: "nope nope" }) });
  ok("only platform admins can use the emergency stop", r403.status === 403);

  const b = await chromium.launch();
  const errors = [];
  try {
    const actx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await actx.addCookies([{ name: "goalfi_session", value: admin.cookie.split("=")[1], url: B }]);
    const page = await actx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(B + "/admin");
    ok("admin shows the emergency stop and override cards", (await page.getByRole("heading", { name: "Emergency stop" }).isVisible()) && (await page.getByText("Overrides waiting for approval").isVisible()));
    ok("status page lists the new launch checks", (await page.getByText("Launch: email alerts").isVisible()) && (await page.getByText("Launch: second admin").isVisible()) && (await page.getByText("Launch: uptime monitor").isVisible()));
    await page.getByLabel("Reason for the emergency stop").fill("Checking a pricing problem");
    await page.getByLabel("I want to pause GoalFi now").check();
    await page.getByRole("button", { name: "Turn on emergency stop" }).click();
    await page.getByText("Emergency stop is ON").waitFor({ timeout: 10000 });
    ok("banner appears on every page", await page.getByText(/GoalFi is paused for an emergency:/).first().isVisible());
    await page.screenshot({ path: path.join(OUT, "admin-emergency.png"), fullPage: true });
    h = await fetch(B + "/api/health");
    ok("health reports the emergency stop", (await h.json()).emergencyStop === true);
    await page.goto(B + "/markets");
    ok("banner on the markets page", await page.getByText(/Checking a pricing problem/).first().isVisible());
    await page.goto(B + "/admin");
    await page.getByRole("button", { name: "Turn off and resume GoalFi" }).click();
    await page.getByRole("button", { name: "Turn on emergency stop" }).waitFor({ timeout: 10000 });
    await page.goto(B + "/markets");
    ok("banner gone after resuming", (await page.getByText(/GoalFi is paused for an emergency/).count()) === 0);
    ok("both changes are in the audit log", sql(`select count(*) from audit_logs where action in ('platform.emergency_stop','platform.emergency_resume') and "actorId" = (select id from users where username='${admin.username}')`) === "2");

    await page.goto(B + "/rules");
    ok("rules page explains the unusual cases", (await page.getByRole("heading", { name: "Unusual cases" }).isVisible()) && (await page.getByText(/second platform admin must approve/).isVisible()));
    ok("footer links to the rules", await page.getByRole("link", { name: "How results are decided" }).isVisible());
    await page.screenshot({ path: path.join(OUT, "rules.png"), fullPage: true });

    // Data export and account deletion as a normal user.
    const uctx = await b.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    await uctx.addCookies([{ name: "goalfi_session", value: user.cookie.split("=")[1], url: B }]);
    const up = await uctx.newPage();
    up.on("pageerror", (e) => errors.push(e.message));
    await up.goto(B + "/settings#data");
    const [dl] = await Promise.all([up.waitForEvent("download"), up.getByRole("link", { name: "Download my data" }).click()]);
    const file = path.join(OUT, dl.suggestedFilename());
    await dl.saveAs(file);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    ok("export downloads my data as JSON", data.profile?.username === user.username && !("passwordHash" in data.profile), dl.suggestedFilename());
    await up.getByRole("button", { name: "Delete my account…" }).click();
    const del = up.getByRole("button", { name: "Delete my account forever" });
    ok("delete stays disabled until the username is typed", await del.isDisabled());
    await up.getByLabel(/Type your username/).fill(user.username);
    await up.screenshot({ path: path.join(OUT, "delete-account.png"), fullPage: true });
    await del.click();
    await up.waitForURL(/\?deleted=1/, { timeout: 10000 });
    const me = await fetch(B + "/api/me", { headers: { cookie: user.cookie } });
    ok("signed out and the old session no longer works", (await me.json()).user === null);
    const row = sql(`select username || '|' || coalesce(email,'') from users where username like 'deleted_%' and deleted_at > now() - interval '5 minutes' order by deleted_at desc limit 1`);
    ok("account anonymized", /^deleted_[0-9a-f]{8}\|$/.test(row), row);
    const login = await fetch(B + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: user.username, email: `${user.username}@example.com`, password: "correct horse battery" }) });
    ok("can't sign in to a deleted account", login.status >= 400, login.status);
    ok("no client-side errors", errors.length === 0, errors.join(" | "));
  } finally {
    sql(`delete from platform_settings where key='emergency.stop'`);
    await b.close();
  }
})();
