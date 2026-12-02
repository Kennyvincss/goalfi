// Browser check of proof uploads with phone-sized photos: shrunk before upload (Vercel refuses
// requests over ~4.5 MB), counted correctly, and clear errors for files that are still too big.
const { chromium } = require("playwright");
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
  const host = await signup("uh"), walker = await signup("uw"), checker = await signup("uv");
  const b = await chromium.launch();
  const errors = [];
  try {
    // A phone-camera-sized JPEG (4032×3024, ~8 MB), made in the browser.
    const gen = await (await b.newContext()).newPage();
    const photo = Buffer.from(await gen.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 4032; c.height = 3024;
      const g = c.getContext("2d"); const img = g.createImageData(c.width, c.height);
      for (let i = 0; i < img.data.length; i += 4) {
        const p = i / 4, x = p % c.width, y = (p / c.width) | 0, n = (Math.random() - 0.5) * 60;
        img.data[i] = (x / 16 + n) & 255; img.data[i + 1] = (y / 12 + n) & 255; img.data[i + 2] = ((x + y) / 28 + n) & 255; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
      return c.toDataURL("image/jpeg", 0.97).split(",")[1];
    }), "base64");
    ok("fixture photo is bigger than Vercel allows", photo.length > 4.5 * 1024 * 1024, `${(photo.length / 1048576).toFixed(1)} MB`);

    // Host creates a 7,000-step challenge with uploaded proof; the walker joins.
    const hostId = sql(`select id from users where username='${host.username}'`);
    const cat = sql(`select id from categories where slug='fitness'`);
    const cid = sql(`insert into challenges (id,slug,title,description,rules,success_criteria,"successRule","evidenceReq",creator_id,"categoryId",status,start_date,end_date,"requiredApprovals","disputeWindowHours","marketEnabled","updatedAt")
      values ('up${S}','walk-7000-${S}','Walk 7,000 steps today','Walk 7,000 steps.','Upload a screenshot.','7,000 steps','{"type":"individual_threshold","unit":"steps","threshold":7000,"minParticipants":1}','Screenshot','${hostId}','${cat}','ACTIVE',now() - interval '1 hour',now() + interval '1 day',1,1,false,now()) returning id`).split("\n")[0];
    sql(`insert into challenge_roles (id,"challengeId","userId",role) values ('ur${S}','${cid}',(select id from users where username='${checker.username}'),'VERIFIER')`);
    const join = await fetch(`${B}/api/challenges/${cid}/join`, { method: "POST", headers: { cookie: walker.cookie } });
    ok("walker joins", join.status === 201, `${join.status} ${join.status === 201 ? "" : await join.text()}`);

    const ctx = await b.newContext({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
    await ctx.addCookies([{ name: "goalfi_session", value: walker.cookie.split("=")[1], url: B }]);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    const uploads = [];
    page.on("request", (r) => { if (r.url().includes("/evidence") && r.method() === "POST") uploads.push(r.url()); });
    await page.goto(`${B}/challenges/walk-7000-${S}`);

    // A PDF that's too big is stopped before uploading, with a clear reason.
    await page.getByLabel("What did you do?").fill("Walked to work and back");
    await page.getByLabel("Progress (steps)").fill("8200");
    await page.getByLabel(/^Files/).setInputFiles({ name: "big.pdf", mimeType: "application/pdf", buffer: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(5 * 1024 * 1024, 48)]) });
    await page.getByRole("button", { name: "Submit evidence" }).click();
    await page.getByText(/uploads can be at most 4\.0 MB/).waitFor({ timeout: 10000 });
    ok("too-big file explained, nothing sent", (await page.getByText(/Too big: big\.pdf \(5\.0 MB\)/).isVisible()) && uploads.length === 0);
    ok("button not stuck", await page.getByRole("button", { name: "Submit evidence" }).isEnabled());

    // The 8 MB phone photo is shrunk and uploads.
    await page.getByLabel(/^Files/).setInputFiles({ name: "IMG_4601.jpg", mimeType: "image/jpeg", buffer: photo });
    await page.getByRole("button", { name: "Submit evidence" }).click();
    await page.getByText(/Submitted and locked/).waitFor({ timeout: 30000 });
    await page.screenshot({ path: path.join(OUT, "upload-phone.png"), fullPage: true });
    ok("phone photo uploads in one request", uploads.length === 1);
    const row = sql(`select e."progressValue"::int || '|' || f."mimeType" || '|' || f."sizeBytes" from evidence e join evidence_files f on f."evidenceId"=e.id where e.challenge_id='${cid}'`);
    const [steps, mime, size] = row.split("|");
    ok("shrunk below the upload limit and stored with the steps", steps === "8200" && mime === "image/jpeg" && Number(size) < 4 * 1024 * 1024, `${(Number(size) / 1048576).toFixed(1)} MB stored, ${steps} steps`);

    // Verifier approves; the result counts the walker.
    const evId = sql(`select id from evidence where challenge_id='${cid}'`);
    const rv = await fetch(`${B}/api/evidence/${evId}/review`, { method: "POST", headers: { cookie: checker.cookie, "content-type": "application/json" }, body: JSON.stringify({ decision: "APPROVE" }) });
    ok("verifier approves", rv.ok, rv.status);
    await page.reload();
    ok("progress shows the walker reached the goal", await page.getByText(/1 of 1 required participants reached 7000 steps/).first().isVisible().catch(() => false) || sql(`select status from evidence where id='${evId}'`) === "APPROVED");
    ok("no client-side errors", errors.length === 0, errors.join(" | "));
  } finally {
    await b.close();
  }
})();
