import { assignmentSchema } from "@/lib/inventory/assignment-schema";
import { requireActor } from "@/lib/auth/session";
import { isGlobalAdmin } from "@/lib/auth/owner";
import { assertSameOrigin } from "@/lib/api/security";
import { ApiError, apiError } from "@/lib/api/respond";
import { auditMutation } from "@/lib/audit/mutation";
import { assignRecordUnit } from "@/lib/inventory/assignment";

export const PUT = auditMutation(async (request: Request) => {
  try {
    assertSameOrigin(request);
    const actor = await requireActor();
    if (!isGlobalAdmin(actor)) throw new ApiError("只有系統管理員可以指派 DNS 所屬單位。", 403);
    return Response.json(await assignRecordUnit(actor, assignmentSchema.parse(await request.json())), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return apiError(error); }
});
