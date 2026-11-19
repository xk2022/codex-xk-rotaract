import assert from "node:assert/strict";
import { chromium } from "playwright";

// This script mutates only an explicitly designated, local synthetic fixture.
// Credentials stay in memory; no storage state, trace or screenshots are saved.
const base = new URL(process.env.BASE_URL || "https://localhost:5173/");
assert.ok(
  base.protocol === "https:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname),
  "Use the local HTTPS live entrance for synthetic organization verification",
);
assert.ok(
  process.env.LIVE_ALLOW_SYNTHETIC_FIXTURES === "true",
  "Set LIVE_ALLOW_SYNTHETIC_FIXTURES=true only for the isolated synthetic database",
);
function required(key) {
  assert.ok(process.env[key], `Set ${key} for the synthetic fixture`);
  return process.env[key];
}
const reviewer = {
  identifier: required("LIVE_REVIEWER_EMAIL"),
  password: required("LIVE_REVIEWER_PASSWORD"),
};
const secretary = {
  identifier: required("LIVE_ORG_SECRETARY_EMAIL"),
  password: required("LIVE_ORG_SECRETARY_PASSWORD"),
};
const otherSecretary = {
  identifier: required("LIVE_ORG_FOREIGN_EMAIL"),
  password: required("LIVE_ORG_FOREIGN_PASSWORD"),
};
assert.ok(
  [reviewer, secretary, otherSecretary].every((actor) => actor.identifier.toLowerCase().endsWith("@example.test")),
  "All synthetic fixture accounts must use example.test addresses",
);
const clubId = required("LIVE_CLUB_ID");
const secondClubId = required("LIVE_ORG_SECOND_CLUB_ID");
const foreignClubId = process.env.LIVE_ORG_FOREIGN_CLUB_ID || secondClubId;
assert.notEqual(clubId, secondClubId, "The two synthetic clubs must differ");
assert.notEqual(clubId, foreignClubId, "Foreign club must exist outside the first secretary's scope");
const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const member = {
  identifier: `org-${suffix}@example.test`,
  password: `Browser_${crypto.randomUUID()}!`,
  callName: `Org${suffix}`,
};
const errors = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});
const contexts = [];
const step = (name) => console.log(`R6 STEP: ${name}`);
let grant;
let president;
let revoked = false;

const url = (path) => new URL(`api/v1${path}`, base).href;
async function participant() {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 1000 },
  });
  contexts.push(context);
  context.setDefaultTimeout(12000);
  context.setDefaultNavigationTimeout(20000);
  const page = await context.newPage();
  page.on("pageerror", () => errors.push("browser pageerror"));
  return { context, page };
}
async function request(actor, path, method = "GET", data, status = 200) {
  const headers = { Origin: base.origin };
  if (method !== "GET") {
    const csrf = await actor.context.request.get(url("/csrf-token"));
    assert.equal(csrf.status(), 200, "CSRF endpoint rejected synthetic session");
    headers["X-CSRF-Token"] = (await csrf.json()).csrfToken;
    if (method === "POST") headers["Idempotency-Key"] = crypto.randomUUID();
  }
  const response = await actor.context.request.fetch(url(path), { method, headers, data });
  assert.equal(response.status(), status, `${method} ${path} returned unexpected status`);
  return status === 204 ? undefined : response.json();
}
async function login(actor, credentials) {
  await actor.page.goto(`${base.href}#/login`);
  await actor.page.getByLabel("Email、電話或會員代號").fill(credentials.identifier);
  await actor.page.getByLabel("密碼", { exact: true }).fill(credentials.password);
  const pending = actor.page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/api/v1/sessions") && r.request().method() === "POST",
  );
  await actor.page.getByRole("button", { name: "登入", exact: true }).click();
  assert.equal((await pending).status(), 200, "Synthetic user login failed");
  await actor.page.getByRole("button", { name: "登出", exact: true }).waitFor();
  return request(actor, "/me");
}
async function logout(actor) {
  const pending = actor.page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/api/v1/sessions/current") && r.request().method() === "DELETE",
  );
  await actor.page.getByRole("button", { name: "登出", exact: true }).click();
  assert.equal((await pending).status(), 204, "Synthetic user logout failed");
  await actor.page.getByRole("button", { name: "登入", exact: true }).waitFor();
}
async function managed(actor, id) {
  const projection = await request(actor, `/clubs/${id}?view=managed`);
  assert.equal(projection.projection, "managed");
  assert.equal(projection.data.id, id);
  return projection.data;
}
async function allManaged(actor) {
  const result = [];
  for (let page = 1; ; page++) {
    const value = await request(actor, `/organization-overview?page=${page}&pageSize=100`);
    result.push(...value.items);
    if (result.length >= value.total) return result;
    assert.ok(value.items.length, "Organization overview pagination stopped before total");
  }
}
async function organization(actor, id) {
  const expected = await managed(actor, id);
  await actor.page.getByRole("button", { name: "社團資料管理", exact: true }).click();
  const region = actor.page.getByRole("region", { name: "社團設定", exact: true });
  await region.waitFor();
  // A wrapping label's text includes its select options; use the unique label
  // prefix within this region instead of an exact text-content match.
  const scopeSelect = region.getByLabel("管理社團");
  try {
    await scopeSelect.selectOption(id);
  } catch (error) {
    console.error("Organization selector diagnostics", {
      selects: await region.locator("select").count(),
      matchingLabels: await scopeSelect.count(),
      busy: await region.getAttribute("aria-busy"),
      alerts: await region.getByRole("alert").count(),
      emptyScopes: await region.getByText("目前沒有可管理的社團。", { exact: true }).count(),
    });
    throw error;
  }
  await region.getByLabel("社團介紹").waitFor();
  await until(actor.page, async () =>
    (await scopeSelect.inputValue()) === id &&
    await region.getByRole("button", { name: "儲存社團資料", exact: true }).isVisible() &&
    (await region.getByRole("heading", { name: expected.name, exact: true }).count()) === 1 &&
    (await region.getByText(`資料版本：${expected.version}`, { exact: true }).count()) === 1,
  );
  return region;
}
async function until(page, predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await page.waitForTimeout(50);
  }
  throw new Error("UI did not reach the expected organization state");
}
async function save(actor, region, id, status = 200) {
  const pending = actor.page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith(`/api/v1/clubs/${id}`) && r.request().method() === "PATCH",
  );
  await region.getByRole("button", { name: "儲存社團資料", exact: true }).click();
  const response = await pending;
  assert.equal(response.status(), status, "Organization save returned unexpected status");
  const data = await response.json();
  if (status === 200) await until(actor.page, async () =>
    await region.getByRole("button", { name: "儲存社團資料", exact: true }).isDisabled(),
  );
  return { data, body: response.request().postDataJSON() };
}
function hasRole(me, role, id) {
  const now = Date.now();
  return me.roles.some((r) => r.role === role && r.scope.scopeType === "club" &&
    r.scope.scopeId === id && Date.parse(r.startsAt) <= now && now < Date.parse(r.endsAt));
}
async function forbiddenClub(actor, id) {
  await request(actor, `/clubs/${id}?view=public`); // Verify it is an existing public club.
  await request(actor, `/clubs/${id}?view=managed`, "GET", undefined, 403);
  await request(actor, `/clubs/${id}`, "PATCH", {
    version: 0, description: `unauthorized-${suffix}`,
  }, 403);
}

try {
  step("participants initialize");
  president = await participant();
  const primary = await participant();
  const foreign = await participant();
  const newManager = await participant();
  const presidentMe = await login(president, reviewer);
  assert.ok(hasRole(presidentMe, "club_president", clubId), "Reviewer requires a current club president grant");
  const secretaryMe = await login(primary, secretary);
  const foreignMe = await login(foreign, otherSecretary);
  assert.ok(hasRole(secretaryMe, "club_secretary", clubId), "First fixture requires a current club secretary grant");
  assert.ok(hasRole(foreignMe, "club_secretary", secondClubId), "Second fixture requires a current club secretary grant");
  step("three fixture roles confirmed");

  // The server-derived list must allow switching only between granted scopes.
  const scopes = await allManaged(president);
  assert.ok(scopes.some((c) => c.id === clubId) && scopes.some((c) => c.id === secondClubId),
    "Reviewer needs both managed clubs for scope-switch verification");
  const primaryScopes = await allManaged(primary);
  assert.ok(primaryScopes.some((c) => c.id === clubId));
  assert.ok(!primaryScopes.some((c) => c.id === secondClubId));
  assert.ok(!primaryScopes.some((c) => c.id === foreignClubId));
  let presidentRegion = await organization(president, clubId);
  presidentRegion = await organization(president, secondClubId);
  const secondName = (await managed(president, secondClubId)).name;
  assert.ok(await presidentRegion.getByLabel("社團名稱", { exact: true }).inputValue() === secondName);
  assert.ok((await managed(president, secondClubId)).id === secondClubId);
  await organization(president, clubId);
  step("authorized scope switching complete");

  // Both clubs' secretaries can save their own club and cannot edit the other.
  await forbiddenClub(primary, secondClubId);
  if (foreignClubId !== secondClubId) await forbiddenClub(primary, foreignClubId);
  await forbiddenClub(foreign, clubId);
  step("cross-club GET/PATCH denials complete");
  const socialFixture = await managed(president, clubId);
  await request(president, `/clubs/${clubId}`, "PATCH", {
    version: socialFixture.version,
    socialLinks: ["https://example.test/social-public", "https://example.test/social-private"],
    contactVisibility: { ...socialFixture.contactVisibility, socialLinks: [true, false] },
  });
  step("nonempty social fixture prepared");
  let region = await organization(primary, clubId);
  assert.ok((await region.innerText()).includes("秘書"), "Current secretary role and term must be shown");
  await region.getByText("目前有效職務與任期：", { exact: true }).waitFor();
  assert.equal(await region.getByLabel("管理社團").locator(`option[value="${foreignClubId}"]`).count(), 0);
  const original = await managed(primary, clubId);
  const description = `R6 persisted introduction ${suffix}`;
  const contactEmail = `club-${suffix}@example.test`;
  const website = `https://example.test/club-${suffix}`;
  await region.getByLabel("社團介紹").fill(description);
  await region.getByLabel("社團聯絡 Email", { exact: true }).fill(contactEmail);
  await region.getByLabel("社團網站", { exact: true }).fill(website);
  await region.getByLabel("公開社團 Email", { exact: true }).check();
  await region.getByLabel("公開社團網站", { exact: true }).uncheck();
  const saved = await save(primary, region, clubId);
  step("primary secretary saved own club");
  assert.ok(!Object.hasOwn(saved.body, "name"), "Unchanged club name must not be sent");
  assert.deepEqual(saved.data.socialLinks, original.socialLinks);
  assert.deepEqual(saved.data.contactVisibility.socialLinks, original.contactVisibility.socialLinks);
  const visible = await request(primary, `/clubs/${clubId}?view=public`);
  assert.ok(visible.data.contactEmail === contactEmail);
  assert.ok(!Object.hasOwn(visible.data, "website"), "Hidden website must be omitted by public projection");
  let foreignRegion = await organization(foreign, secondClubId);
  const secondDescription = `R6 second club ${suffix}`;
  await foreignRegion.getByLabel("社團介紹").fill(secondDescription);
  await save(foreign, foreignRegion, secondClubId);
  step("second secretary saved own club");
  await logout(foreign);
  await login(foreign, otherSecretary);
  foreignRegion = await organization(foreign, secondClubId);
  await until(foreign.page, async () =>
    await foreignRegion.getByLabel("社團介紹").inputValue() === secondDescription,
  );
  await primary.page.reload();
  step("primary page reloaded");
  region = await organization(primary, clubId);
  await until(primary.page, async () => await region.getByLabel("社團介紹").inputValue() === description);
  await logout(primary);
  await login(primary, secretary);
  region = await organization(primary, clubId);
  await until(primary.page, async () => await region.getByLabel("社團介紹").inputValue() === description);
  assert.ok(await region.getByLabel("社團聯絡 Email", { exact: true }).inputValue() === contactEmail);
  assert.ok(await region.getByLabel("社團網站", { exact: true }).inputValue() === website);
  assert.equal((await managed(primary, clubId)).version, saved.data.version);
  console.log("PASS organization: both secretaries save their own club; reload/relogin persistence; cross-club managed GET/PATCH 403; authorized scope switching");

  // Two current sessions read the same version. No automatic retry may overwrite
  // another editor's field or another contactVisibility flag.
  const staleVersion = (await managed(primary, clubId)).version;
  const otherView = await managed(president, clubId);
  assert.equal(otherView.version, staleVersion);
  const draft = `R6 retained draft ${suffix}`;
  await region.getByLabel("社團介紹").fill(draft);
  await region.getByLabel("公開社團 Email", { exact: true }).uncheck();
  step("conflicting local draft prepared");
  await primary.page.getByRole("button", { name: "社團資料管理", exact: true }).click();
  const prompt = primary.page.waitForEvent("dialog");
  const leave = primary.page.getByRole("button", { name: "會員名冊", exact: true }).click();
  const dialog = await prompt;
  assert.ok(dialog.message().includes("尚未儲存"), "Leaving a draft must ask before discarding it");
  await dialog.dismiss();
  await leave;
  step("draft navigation guard confirmed");
  assert.ok(await region.getByLabel("社團介紹").inputValue() === draft);
  const otherWebsite = `https://example.test/concurrent-${suffix}`;
  await request(president, `/clubs/${clubId}`, "PATCH", {
    version: otherView.version,
    website: otherWebsite,
    contactVisibility: { ...otherView.contactVisibility, website: true },
  });
  const conflict = await save(primary, region, clubId, 409);
  step("real conflict response received");
  assert.equal(conflict.data.code, "VERSION_CONFLICT");
  await until(primary.page, async () => await region.getByRole("button", { name: "讀取最新並保留草稿", exact: true }).isVisible());
  assert.ok(await region.getByLabel("社團介紹").inputValue() === draft);
  assert.ok(!(await region.getByLabel("公開社團 Email", { exact: true }).isChecked()));
  assert.equal((await managed(primary, clubId)).version, staleVersion + 1,
    "A conflict must not trigger an automatic overwrite");
  await region.getByRole("button", { name: "讀取最新並保留草稿", exact: true }).click();
  step("explicit draft rebase requested");
  await until(primary.page, async () => await region.getByLabel("社團網站", { exact: true }).inputValue() === otherWebsite);
  assert.ok(await region.getByLabel("社團介紹").inputValue() === draft);
  assert.ok(await region.getByLabel("公開社團網站", { exact: true }).isChecked());
  assert.ok(!(await region.getByLabel("公開社團 Email", { exact: true }).isChecked()));
  const merged = await save(primary, region, clubId);
  assert.equal(merged.body.version, staleVersion + 1);
  assert.ok(!Object.hasOwn(merged.body, "website"), "Unedited website must not be sent after rebasing the draft");
  assert.ok(merged.data.website === otherWebsite && merged.data.description === draft);
  assert.ok(merged.data.contactVisibility.website && !merged.data.contactVisibility.email);
  assert.deepEqual(merged.data.socialLinks, original.socialLinks);
  assert.deepEqual(merged.data.contactVisibility.socialLinks, original.contactVisibility.socialLinks);
  await primary.page.setViewportSize({ width: 360, height: 800 });
  assert.equal(await primary.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Organization form overflows at 360px");
  await primary.page.setViewportSize({ width: 1440, height: 1000 });
  console.log("PASS organization: real two-session 409 retains draft; explicit latest read preserves other editor's website, visibility and social links; 360px");

  // Create and admit a synthetic member through the same public API. A normal
  // club president can grant/revoke an unprivileged club_manager without MFA.
  await request(newManager, "/accounts", "POST", {
    name: "R6 合成管理者", callName: member.callName,
    email: member.identifier, password: member.password,
  }, 201);
  step("synthetic manager account registered");
  const managerMe = await login(newManager, member);
  const application = await request(newManager, "/join-applications", "POST", {
    clubId, message: "R6 synthetic scope and revocation verification",
  }, 201);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  await request(president, `/join-applications/${application.id}/approve`, "POST", {
    version: application.version, startsOn: today,
  });
  step("synthetic membership approved");
  const local = today.split("-").map(Number);
  const yearEnd = local[0] + (local[1] >= 7 ? 1 : 0);
  grant = await request(president, "/role-grants", "POST", {
    accountId: managerMe.account.id,
    role: "club_manager", scope: { scopeType: "club", scopeId: clubId }, permissions: [],
    startsAt: new Date(`${today}T00:00:00+08:00`).toISOString(),
    endsAt: new Date(`${yearEnd}-07-01T00:00:00+08:00`).toISOString(),
    reason: "R6 synthetic revocation verification",
  }, 201);
  step("synthetic manager legally granted");
  await newManager.page.getByRole("button", { name: "重新整理權限", exact: true }).click();
  await newManager.page.getByRole("button", { name: "社團資料管理", exact: true }).waitFor();
  const managerRegion = await organization(newManager, clubId);
  step("manager editor open");
  await managerRegion.getByLabel("社團介紹").fill(`revoked draft ${suffix}`);

  // Re-querying the roster clears the old private detail before rendering the
  // server's new, omitted-field projection.
  await primary.page.getByRole("button", { name: "會員名冊", exact: true }).click();
  await primary.page.getByLabel("搜尋姓名或 call name").fill(member.callName);
  await primary.page.getByRole("button", { name: "搜尋", exact: true }).click();
  const memberRow = primary.page.locator(".live-row").filter({ hasText: member.callName });
  await memberRow.getByRole("button", { name: "查看詳情", exact: true }).click();
  const detail = primary.page.getByRole("region", { name: "會員詳情", exact: true });
  await detail.waitFor();
  step("roster initial contact projection visible");
  assert.ok((await detail.innerText()).includes(member.identifier));
  const currentMember = (await request(newManager, "/me")).member;
  await request(newManager, "/me/privacy", "PATCH", {
    version: currentMember.version, phoneVisible: false, emailVisible: false,
  });
  await primary.page.getByRole("button", { name: "重新整理名冊", exact: true }).click();
  step("roster privacy refresh requested");
  await detail.waitFor({ state: "detached" });
  await memberRow.getByRole("button", { name: "查看詳情", exact: true }).click();
  await detail.waitFor();
  assert.ok(!(await detail.innerText()).includes(member.identifier), "Roster refresh retained a hidden member email");
  const projected = await request(primary, `/members/${managerMe.member.id}`);
  assert.ok(!Object.hasOwn(projected, "email") && !Object.hasOwn(projected, "phone"));
  const list = await request(primary, `/members?clubId=${clubId}&keyword=${encodeURIComponent(member.callName)}`);
  assert.ok(list.items.length > 0);
  assert.ok(list.items.every((m) => !Object.hasOwn(m, "email") && !Object.hasOwn(m, "phone")));
  const filtered = primary.page.waitForResponse((r) => {
    const target = new URL(r.url());
    return target.pathname.endsWith("/api/v1/members") && target.searchParams.get("clubId") === secondClubId;
  });
  await primary.page.getByLabel("篩選名冊社團").selectOption(secondClubId);
  assert.equal((await filtered).status(), 200, "A legitimate cross-club directory filter must remain allowed");
  await detail.waitFor({ state: "detached" });
  await memberRow.waitFor({ state: "detached" });
  step("roster privacy and cross-club filter complete");

  const oldClub = await managed(newManager, clubId);
  await request(president, `/role-grants/${grant.id}/revoke`, "POST", {
    version: grant.version, reason: "R6 synthetic revocation verification completed",
  });
  revoked = true;
  step("manager grant revoked");
  await request(newManager, `/clubs/${clubId}`, "PATCH", { version: oldClub.version, description: `denied after revocation ${suffix}` }, 403);
  await request(newManager, `/clubs/${clubId}`, "PATCH", { version: oldClub.version, description: `denied retry ${suffix}` }, 403);
  await request(newManager, `/clubs/${clubId}?view=managed`, "GET", undefined, 403);
  // Fault injection aborts only the overview transport; /me and all authorization
  // decisions still come from the real API. A successful /me revocation must
  // remove cached management data even if the next overview cannot be fetched.
  const overviewPattern = "**/api/v1/organization-overview*";
  let abortedOverviews = 0;
  await newManager.page.route(overviewPattern, async (route) => {
    abortedOverviews++;
    await route.abort("failed");
  });
  step("revocation fault injection: overview transport abort enabled");
  try {
    await newManager.page.getByRole("button", { name: "重新整理權限", exact: true }).click();
    await until(newManager.page, async () =>
      abortedOverviews > 0 && await newManager.page.getByLabel("社團介紹").count() === 0,
    );
    assert.equal(await managerRegion.locator("form").count(), 0, "Overview network failure retained the revoked editor");
    assert.ok(!(await managerRegion.innerText()).includes(`revoked draft ${suffix}`), "Overview network failure retained the revoked draft");
  } finally {
    await newManager.page.unroute(overviewPattern);
  }
  const restoredOverview = newManager.page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/api/v1/organization-overview"),
  );
  await newManager.page.getByRole("button", { name: "重新整理權限", exact: true }).click();
  const restoredResponse = await restoredOverview;
  assert.equal(restoredResponse.status(), 200, "Restored overview must use the real API");
  assert.equal((await restoredResponse.json()).total, 0);
  await managerRegion.getByText("目前沒有可管理的社團。", { exact: true }).waitFor();
  const afterRevoke = await request(newManager, "/me");
  assert.ok(!hasRole(afterRevoke, "club_manager", clubId));
  assert.ok(!(await allManaged(newManager)).some((c) => c.id === clubId));
  assert.ok((await managed(president, clubId)).description === draft, "Revoked draft modified the club");
  assert.deepEqual(errors, []);
  console.log("PASS organization: real registration/admission/grant/revoke; next write and retry 403; roster refresh removes private email");
  console.log("PASS organization fault injection: real /me revocation clears editor/draft while overview transport is aborted; restored overview confirms no managed scope");
} catch (error) {
  // Playwright action diagnostics can quote fill values. Redact both raw and
  // JSON-escaped credentials before an error leaves this process.
  let diagnostic = String(error?.stack || error);
  for (const value of [reviewer, secretary, otherSecretary, member].flatMap((actor) => [actor.identifier, actor.password])) {
    diagnostic = diagnostic.split(value).join("[redacted]");
    diagnostic = diagnostic.split(JSON.stringify(value).slice(1, -1)).join("[redacted]");
  }
  throw new Error(diagnostic);
} finally {
  if (grant && !revoked && president) {
    try {
      await request(president, `/role-grants/${grant.id}/revoke`, "POST", {
        version: grant.version, reason: "R6 synthetic fixture cleanup after interrupted verification",
      });
    } catch {
      console.error("Synthetic manager cleanup did not complete; revoke the test grant before reusing the fixture");
    }
  }
  for (const context of contexts) await context.close();
  await browser.close();
}
