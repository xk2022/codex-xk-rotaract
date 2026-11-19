import { describe, expect, it } from "vitest";
import type { ManagedClub, Me } from "./api";
import {
  canRenameClub,
  canManageClub,
  clubChanges,
  clubDraft,
  effectiveRoles,
  rebaseClubDraft,
} from "./organizationModel";

const club: ManagedClub = {
  id: "club-a",
  name: "合成測試社",
  clubTypeCode: "ROTARACT",
  districtId: "district-a",
  logoAssetId: null,
  description: "原始介紹",
  contactEmail: "club@example.test",
  website: "https://example.test",
  socialLinks: ["https://example.test/social"],
  contactVisibility: { email: false, website: true, socialLinks: [true] },
  status: "active",
  version: 4,
};
const now = Date.parse("2026-11-19T00:00:00Z");
const grant = (
  role: string,
  scopeType = "club",
  scopeId = "club-a",
  startsAt = "2026-07-01T00:00:00Z",
  endsAt = "2027-07-01T00:00:00Z",
): Me["roles"][number] => ({
  role,
  scope: { scopeType, scopeId },
  startsAt,
  endsAt,
});
const me = (roles: Me["roles"]) => ({ roles }) as Me;

describe("社團草稿與競爭更新", () => {
  it("只送真正修改欄位，空聯絡值使用 null，未修改不建立 PATCH", () => {
    expect(clubChanges(club, clubDraft(club), true)).toBeNull();
    expect(
      clubChanges(club, { ...clubDraft(club), contactEmail: "" }, false),
    ).toEqual({ version: 4, contactEmail: null });
    const noContacts = { ...club, description: null, contactEmail: null, website: null };
    expect(clubChanges(noContacts, clubDraft(noContacts), true)).toBeNull();
  });

  it("普通管理者即使有舊名稱草稿也不會送出名稱", () => {
    const draft = { ...clubDraft(club), name: "新名稱", description: "新介紹" };
    expect(clubChanges(club, draft, false)).toEqual({
      version: 4,
      description: "新介紹",
    });
    expect(clubChanges(club, draft, true)).toEqual({
      version: 4,
      name: "新名稱",
      description: "新介紹",
    });
  });

  it("公開設定修改保留未編輯的社群連結與逐筆同意", () => {
    expect(
      clubChanges(club, { ...clubDraft(club), emailVisible: true }, false),
    ).toEqual({
      version: 4,
      contactVisibility: { email: true, website: true, socialLinks: [true] },
    });
  });

  it("409 明確重新讀取後，只將本人編輯欄位套用最新版本", () => {
    const draft = { ...clubDraft(club), description: "本人草稿" };
    const latest = {
      ...club,
      version: 5,
      contactEmail: "other@example.test",
      website: "https://new.example.test",
      name: "另一人已改名稱",
    };
    const rebased = rebaseClubDraft(club, draft, latest, true);
    expect(rebased).toMatchObject({
      description: "本人草稿",
      contactEmail: "other@example.test",
      website: "https://new.example.test",
      name: "另一人已改名稱",
    });
    expect(clubChanges(latest, rebased, true)).toEqual({
      version: 5,
      description: "本人草稿",
    });
  });

  it("公開設定衝突保留最新的未編輯開關與社群同意，不覆寫他人變更", () => {
    const latest = {
      ...club,
      version: 5,
      socialLinks: ["https://example.test/new", "https://example.test/second"],
      contactVisibility: { email: false, website: false, socialLinks: [false, true] },
    };
    const draft = { ...clubDraft(club), emailVisible: true };
    const rebased = rebaseClubDraft(club, draft, latest, true);
    expect(clubChanges(latest, rebased, true)).toEqual({
      version: 5,
      contactVisibility: { email: true, website: false, socialLinks: [false, true] },
    });
  });

  it("保留草稿時再次核對名稱權限，失去職務不帶回舊名稱修改", () => {
    const draft = { ...clubDraft(club), name: "未儲存名稱", description: "草稿" };
    const latest = { ...club, version: 5, name: "目前名稱" };
    expect(rebaseClubDraft(club, draft, latest, false)).toMatchObject({
      name: "目前名稱",
      description: "草稿",
    });
  });
});

describe("有效職務與名稱編輯範圍", () => {
  it("名稱只可由有效本社社長、秘書、備援或本區管理者修改", () => {
    for (const role of ["club_president", "club_secretary", "club_backup"])
      expect(canRenameClub(me([grant(role)]), club, now)).toBe(true);
    expect(
      canRenameClub(me([grant("district_manager", "district", "district-a")]), club, now),
    ).toBe(true);
    for (const roles of [
      [],
      [grant("club_manager")],
      [grant("club_secretary", "club", "club-b")],
      [grant("district_manager", "district", "district-b")],
      [grant("permission_admin", "platform", "platform")],
    ]) expect(canRenameClub(me(roles), club, now)).toBe(false);
  });

  it("任期起點生效、終點失效；未來、過期與無效日期均不可用", () => {
    const roles = [
      grant("club_secretary", "club", "club-a", "2026-11-19T00:00:00Z"),
      grant("club_president", "club", "club-a", "2026-07-01T00:00:00Z", "2026-11-19T00:00:00Z"),
      grant("club_backup", "club", "club-a", "2026-11-20T00:00:00Z"),
      grant("district_manager", "district", "district-a", "invalid"),
    ];
    expect(effectiveRoles(me(roles), now)).toEqual([roles[0]]);
    expect(canRenameClub(me(roles.slice(1)), club, now)).toBe(false);
  });
});

it("loaded management data loses eligibility immediately when current grants are revoked", () => {
  expect(canManageClub(me([grant("club_manager")]), club, now)).toBe(true);
  expect(canManageClub(me([]), club, now)).toBe(false);
  expect(canManageClub(me([grant("club_manager", "club", "club-b")]), club, now)).toBe(false);
  expect(canManageClub(me([grant("district_manager", "district", "district-a")]), club, now)).toBe(true);
});
