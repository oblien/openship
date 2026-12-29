import { describe, expect, it } from "vitest";
import { hasOrganizationRole, isGrantRestricted } from "./access-grants";

describe("organization access", () => {
  it.each([
    ["owner", true, true, false],
    ["admin", true, false, false],
    ["member", false, false, false],
    ["restricted", false, false, true],
  ] as const)("separates %s duties from resource grants", (role, admin, owner, restricted) => {
    expect(hasOrganizationRole({ role }, "admin")).toBe(admin);
    expect(hasOrganizationRole({ role }, "owner")).toBe(owner);
    expect(hasOrganizationRole({ role }, "member")).toBe(!restricted);
    expect(isGrantRestricted({ role })).toBe(restricted);
    const scoped = { role, tokenScope: { tokenId: "limited" } };
    expect(hasOrganizationRole(scoped, "admin")).toBe(false);
    expect(hasOrganizationRole(scoped, "owner")).toBe(false);
    expect(hasOrganizationRole(scoped, "member")).toBe(false);
    expect(isGrantRestricted(scoped)).toBe(true);
  });

  it("denies organization administration for missing or unknown membership", () => {
    for (const actor of [null, undefined, {}, { role: "unexpected" }, { role: "constructor" }]) {
      expect(hasOrganizationRole(actor, "admin")).toBe(false);
      expect(hasOrganizationRole(actor, "owner")).toBe(false);
      expect(hasOrganizationRole(actor, "member")).toBe(false);
    }
  });
});
