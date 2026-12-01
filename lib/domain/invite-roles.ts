import type { UserRole } from "@prisma/client";

// U11: the roles an admin can invite or assign on /admin/uzivatele.
export const INVITE_ROLES = ["CREDITOR", "AGENCY_MEMBER", "ATTORNEY", "SUPPORT", "ADMIN"] as const satisfies readonly UserRole[];
