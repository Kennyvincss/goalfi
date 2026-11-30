// Browser check of website notifications: bell count, live ping, dropdown, inbox page, test notification.
const { chromium, devices } = require("playwright");
const { execSync } = require("node:child_process");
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
  const u = await signup("nt");
  const uid = sql(`select id from users where username='${u.username}'`);
  sql(`update users set onboarded_at=now() where id='${uid}'`);

  const sw = await fetch(B + "/sw.js");
  ok("service worker is served fresh", sw.ok && /no-cache/.test(sw.headers.get("cache-control") ?? "") && (await sw.text()).includes("showNotification"));
  const mf = await (await fetch(B + "/manifest.webmanifest")).json();
  ok("app manifest for Add to Home Screen", mf.name === "GoalFi" && mf.display === "standalone" && mf.icons.length === 2);
  const unauth = await fetch(B + "/api/notifications");
  ok("inbox needs sign-in", unauth.status === 401);

  const b = await chromium.launch();
  const errors = [];
  try {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.grantPermissions(["notifications"], { origin: B });
    await ctx.addCookies([{ name: "goalfi_session", value: u.cookie.split("=")[1], url: B }]);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    const firstCheck = page.waitForResponse((r) => r.url().includes("/api/notifications?limit=8"), { timeout: 30000 });
    await page.goto(B + "/dashboard");
    await firstCheck;
    await page.waitForTimeout(1500); // the bell's start-up checks have finished
    const bell = page.getByRole("button", { name: /^Notifications/ });
    await bell.waitFor();
    ok("bell in the header with no unread count", (await page.getByTestId("unread-count").count()) === 0);

    // Something happens while the page is open.
    sql(`insert into notifications (id,user_id,notification_type,message,link,"dedupKey") values ('ntA${S}','${uid}','EVIDENCE_APPROVED','✅ Your evidence for “Morning run” was approved','${B}/leaderboard','E2E:A:${S}')`);
    await page.getByTestId("notification-toast").waitFor({ timeout: 30000 });
    ok("pop-up appears for the new notification", (await page.getByTestId("notification-toast").innerText()).includes("Morning run"));
    ok("bell shows 1 unread", (await page.getByTestId("unread-count").innerText()) === "1");
    ok("tab title shows the count", /^\(1\) /.test(await page.title()), await page.title());
    await page.screenshot({ path: path.join(OUT, "notify-toast.png") });

    await bell.click();
    ok("dropdown lists it", await page.getByRole("menu").getByText(/Morning run/).isVisible());
    await page.screenshot({ path: path.join(OUT, "notify-dropdown.png") });
    await page.getByRole("menu").getByText(/Morning run/).click();
    await page.waitForURL(/\/leaderboard/);
    await page.waitForTimeout(800);
    ok("clicking opens the link and marks it read", (await page.getByTestId("unread-count").count()) === 0 && sql(`select read_status is not null from notifications where id='ntA${S}'`) === "t");
    ok("count gone from the title after reading", !/^\(\d+\) /.test(await page.title()), await page.title());

    // Inbox page and alert settings.
    await page.goto(B + "/notifications");
    ok("inbox page shows history", (await page.getByText(/Morning run/).isVisible()) && (await page.getByText("All caught up").isVisible()));
    // Headless Chrome reports notifications as blocked even when granted, so either state is a correct answer.
    const offer = page.getByRole("button", { name: "Turn on alerts for this device" }).or(page.getByText(/Notifications are blocked for GoalFi/));
    await offer.first().waitFor({ timeout: 10000 }).catch(() => {});
    ok("alert settings explain phone/desktop alerts for this browser", await offer.first().isVisible());
    await page.getByRole("button", { name: "Send me a test notification" }).click();
    await page.getByText(/^Sent\./).waitFor({ timeout: 10000 });
    await page.getByTestId("notification-toast").waitFor({ timeout: 30000 });
    ok("test notification pings the bell", (await page.getByTestId("notification-toast").innerText()).includes("Test notification"));
    await page.reload();
    ok("inbox shows unread with mark-all", await page.getByRole("button", { name: "Mark all read" }).isVisible());
    await page.screenshot({ path: path.join(OUT, "notify-page.png"), fullPage: true });
    await page.getByRole("button", { name: "Mark all read" }).click();
    await page.getByText("All caught up").waitFor({ timeout: 5000 });
    ok("mark all read clears unread", sql(`select count(*) from notifications where user_id='${uid}' and read_status is null`) === "0");

    // Phones: the bell fits in the mobile header.
    const m = await b.newContext({ ...devices["iPhone 13"] });
    await m.addCookies([{ name: "goalfi_session", value: u.cookie.split("=")[1], url: B }]);
    const mp = await m.newPage();
    mp.on("pageerror", (e) => errors.push(e.message));
    await mp.goto(B + "/notifications");
    ok("bell visible on a phone", await mp.getByRole("button", { name: /^Notifications/ }).isVisible());
    await mp.getByText(/Add to Home Screen/).waitFor({ timeout: 10000 }).catch(() => {});
    ok("iPhone users are told to add to Home Screen", await mp.getByText(/Add to Home Screen/).isVisible());
    await mp.screenshot({ path: path.join(OUT, "notify-phone.png") });
    ok("no client-side errors", errors.length === 0, errors.join(" | "));
  } finally {
    await b.close();
  }
})();
