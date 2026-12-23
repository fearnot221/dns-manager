import { redirect } from "next/navigation";
import { InventoryWorkbench } from "@/components/admin/inventory-workbench";
import { PageHeader } from "@/components/ui";
import { isGlobalAdmin, isOwner } from "@/lib/auth/owner";
import { canAccessZoneManagement } from "@/lib/auth/permissions";
import { requireActor } from "@/lib/auth/session";

export const metadata = { title: "DNS 狀態" };

export default async function DnsStatusPage() {
  const actor = await requireActor();
  if (!canAccessZoneManagement(actor)) redirect("/requests");

  return (
    <div className="content">
      <PageHeader title="DNS 狀態" />
      <InventoryWorkbench systemAdmin={isGlobalAdmin(actor)} canDeleteInspections={isOwner(actor)} />
    </div>
  );
}
