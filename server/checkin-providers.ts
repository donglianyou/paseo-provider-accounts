import { getAccountCheckinCapability, type AccountCheckinRecord } from "../shared/contracts";
import { executeCodeBuddyCheckin } from "./checkin-codebuddy";
import { executeMiniMaxCheckin } from "./checkin-minimax";
import { decryptQoderAuthUser, executeQoderCheckin } from "./checkin-qoder";
import { executeRelayCheckin } from "./checkin-relay";
import { decryptTraeAuthBlob, executeTraeCheckin } from "./checkin-trae";
import {
  makeRecord,
  type CheckinExecutionContext,
  type CheckinProviderDeps,
} from "./checkin-utils";

export {
  decryptQoderAuthUser,
  decryptTraeAuthBlob,
  type CheckinExecutionContext,
  type CheckinProviderDeps,
};

export async function executeAccountCheckin(
  ctx: CheckinExecutionContext,
): Promise<AccountCheckinRecord> {
  const capability = getAccountCheckinCapability(ctx.account);
  if (!capability.supported || !capability.kind) {
    return makeRecord(ctx, null, "unsupported", {
      message: "Daily check-in is not supported for this account.",
    });
  }

  switch (capability.kind) {
    case "codebuddy":
      return executeCodeBuddyCheckin(ctx);
    case "minimax":
      return executeMiniMaxCheckin(ctx);
    case "qoder":
    case "qoder-cn":
      return executeQoderCheckin(ctx);
    case "trae-cn":
      return executeTraeCheckin(ctx);
    case "relay":
      return executeRelayCheckin(ctx);
  }
}
