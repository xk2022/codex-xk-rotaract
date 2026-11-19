import type { ClubPatch, ManagedClub, Me } from "./api";

export type ClubDraft = {
  name: string;
  description: string;
  contactEmail: string;
  website: string;
  emailVisible: boolean;
  websiteVisible: boolean;
};

export function clubDraft(club: ManagedClub): ClubDraft {
  return {
    name: club.name,
    description: club.description ?? "",
    contactEmail: club.contactEmail ?? "",
    website: club.website ?? "",
    emailVisible: club.contactVisibility.email,
    websiteVisible: club.contactVisibility.website,
  };
}

/** Build a versioned PATCH from edited fields, preserving unseen social consent. */
export function clubChanges(
  base: ManagedClub,
  draft: ClubDraft,
  canRename: boolean,
): ClubPatch | null {
  const previous = clubDraft(base);
  const patch: ClubPatch = { version: base.version };
  if (canRename && draft.name !== previous.name) patch.name = draft.name;
  if (draft.description !== previous.description)
    patch.description = draft.description;
  if (draft.contactEmail !== previous.contactEmail)
    patch.contactEmail = draft.contactEmail || null;
  if (draft.website !== previous.website) patch.website = draft.website || null;
  if (
    draft.emailVisible !== previous.emailVisible ||
    draft.websiteVisible !== previous.websiteVisible
  ) {
    patch.contactVisibility = {
      email: draft.emailVisible,
      website: draft.websiteVisible,
      socialLinks: [...base.contactVisibility.socialLinks],
    };
  }
  return Object.keys(patch).length > 1 ? patch : null;
}

/** Explicit conflict recovery keeps only edits made against the previous base. */
export function rebaseClubDraft(
  base: ManagedClub,
  draft: ClubDraft,
  latest: ManagedClub,
  canRename: boolean,
): ClubDraft {
  const previous = clubDraft(base);
  const rebased = clubDraft(latest);
  for (const key of [
    "description",
    "contactEmail",
    "website",
    "emailVisible",
    "websiteVisible",
  ] as const) {
    // Assign each value with its original type rather than coercing it.
    if (draft[key] !== previous[key]) Object.assign(rebased, { [key]: draft[key] });
  }
  if (canRename && draft.name !== previous.name) rebased.name = draft.name;
  return rebased;
}

export function effectiveRoles(me: Me, now = Date.now()): Me["roles"] {
  return me.roles.filter(
    (role) => Date.parse(role.startsAt) <= now && now < Date.parse(role.endsAt),
  );
}

export function canRenameClub(
  me: Me,
  club: ManagedClub,
  now = Date.now(),
): boolean {
  return effectiveRoles(me, now).some(
    ({ role, scope }) =>
      (scope.scopeType === "club" &&
        scope.scopeId === club.id &&
        ["club_president", "club_secretary", "club_backup"].includes(role)) ||
      (role === "district_manager" &&
        scope.scopeType === "district" &&
        scope.scopeId === club.districtId),
  );
}

/** Current grants control whether a previously loaded managed form may remain visible. */
export function canManageClub(me: Me, club: ManagedClub, now = Date.now()): boolean {
  return effectiveRoles(me, now).some(({ role, scope }) =>
    (scope.scopeType === "club" && scope.scopeId === club.id &&
      ["club_president", "club_secretary", "club_backup", "club_manager"].includes(role)) ||
    (role === "district_manager" && scope.scopeType === "district" && scope.scopeId === club.districtId),
  );
}
