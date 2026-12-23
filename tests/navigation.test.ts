import { describe, expect, it } from "vitest";
import { isNavActive, workspaceNavigation } from "@/lib/client/navigation";

describe("workspace navigation", () => {
  const items = (admin: boolean, systemAdmin: boolean) => workspaceNavigation(admin, systemAdmin).flatMap((group) => group.items);
  it("keeps unit workflows flat without exposing management links", () => {
    expect(items(false, false).map((item) => item.href)).toEqual(["/dns", "/requests/new", "/requests", "/guide"]);
    expect(items(false, false).find((item) => item.href === "/requests")?.label).toBe("申請紀錄");
  });
  it("only exposes unit management to unit or global administrators", () => {
    expect(workspaceNavigation(false, false, true)[0].items.find((item) => item.href === "/units")?.label).toBe("單位管理");
    expect(items(true, false).some((item) => item.href === "/units")).toBe(false);
    expect(items(true, true).find((item) => item.href === "/units")?.label).toBe("單位管理");
    expect(workspaceNavigation(false, false).map((group) => group.id)).toEqual(["applications", "help"]);
  });
  it("separates zone management from global administration", () => {
    expect(items(true, false).map((item) => item.href)).toContain("/zones");
    expect(items(true, false).map((item) => item.href)).not.toContain("/admin/application-policy");
    expect(items(true, false).map((item) => item.href)).not.toContain("/inventory");
    expect(items(true, false).find((item) => item.href === "/zones")?.label).toBe("DNS 紀錄");
    expect(items(true, false).filter((item) => item.href.startsWith("/admin")).map((item) => item.href)).toEqual(["/admin/deletion-protection"]);
    expect(items(true, true).map((item) => item.href)).toEqual(expect.arrayContaining(["/admin/users", "/admin/application-policy", "/activity"]));
    expect(items(true, true).map((item) => item.href)).toContain("/admin/inspection-events");
    expect(items(true, false).map((item) => item.href)).not.toContain("/admin/inspection-events");
  });
  it("selects only the relevant route, including zone detail pages", () => {
    const navigation = items(false, false);
    expect(navigation.filter((item) => isNavActive("/requests/new", item)).map((item) => item.href)).toEqual(["/requests/new"]);
    expect(items(true, true).filter((item) => isNavActive("/zones/example.com", item)).map((item) => item.href)).toEqual(["/zones"]);
    expect(navigation.filter((item) => isNavActive("/zones-other", item))).toEqual([]);
  });
  it("separates applying from reviewing", () => {
    expect(workspaceNavigation(true, false).map((group) => group.id)).toEqual(["workflow", "applications", "review", "settings", "help"]);
    expect(workspaceNavigation(true, false).find((group) => group.id === "review")?.items.map((item) => item.label)).toEqual(["申請審核", "DNS 狀態"]);
    expect(workspaceNavigation(false, false).find((group) => group.id === "applications")?.items.map((item) => item.href)).toEqual(["/dns", "/requests/new", "/requests"]);
  });
  it("keeps group IDs and routes unique", () => {
    const groups = workspaceNavigation(true, true);
    const routes = items(true, true).map((item) => item.href);
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
    expect(new Set(routes).size).toBe(routes.length);
  });
  it("removes messaging and inspection notification links for every role", () => {
    for (const [admin, systemAdmin] of [[false, false], [true, false], [true, true]]) {
      const navigation = workspaceNavigation(admin, systemAdmin);
      expect(navigation.some((group) => group.id === "collaboration")).toBe(false);
      expect(items(admin, systemAdmin).map((item) => item.href)).not.toContain("/contact");
      expect(items(admin, systemAdmin).map((item) => item.href)).not.toContain("/inspections");
    }
  });
});

it("links the usage guide last for every role", () => {
  for (const [admin, systemAdmin, unitAdmin] of [[false, false, false], [false, false, true], [true, false, false], [true, true, true]]) {
    const groups = workspaceNavigation(admin, systemAdmin, unitAdmin);
    expect(groups.at(-1)?.items).toEqual([{ href: "/guide", label: "使用說明", icon: "guide" }]);
  }
});

it("exposes user DNS workflows to system administrators", () => {
  const routes = workspaceNavigation(true, true, true).flatMap((group) => group.items).map((item) => item.href);
  expect(routes).toContain("/dns"); expect(routes).toContain("/requests/new"); expect(routes).not.toContain("/requests/claim");
  expect(routes).toContain("/units"); expect(routes).toContain("/requests");
});

it("places DNS and personal history under applications for administrators", () => {
  const groups = workspaceNavigation(true, true);
  expect(groups.find(group => group.id === "applications")?.items.map(item => item.href)).toEqual(["/dns", "/requests/new", "/requests/history"]);
  expect(groups.find(group => group.id === "workflow")?.items.some(item => item.href === "/dns")).toBe(false);
});

it("hides ownership claim applications for every role while paused", () => {
  for (const [admin, systemAdmin, unitAdmin] of [[false, false, false], [false, false, true], [true, false, false], [true, true, true]]) {
    expect(workspaceNavigation(admin, systemAdmin, unitAdmin).flatMap(group => group.items).map(item => item.href)).not.toContain("/requests/claim");
  }
});
