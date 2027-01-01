import type { AccountCheckinRecord } from "../shared/contracts";
import { asStringRecord } from "./accounts";
import {
  accountHttpRoute,
  resolveHttpRequest,
  type CheckinExecutionContext,
} from "./checkin-utils";
import { executeCodeBuddy } from "./remote-checkin.mjs";

// Use the same session selection, rejection handling and claim rules as the
// standalone runner, while keeping the daemon's HTTP transport and proxy route.
export function executeCodeBuddyCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  return executeCodeBuddy(
    ctx,
    asStringRecord(ctx.config.env),
    accountHttpRoute(ctx.account),
    resolveHttpRequest(ctx.deps),
  );
}
