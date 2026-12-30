import adapters from "./provider-adapters.json";
import vendors from "./vendor-endpoints.json";
import { createBillingResolver } from "./billing-registry.mjs";

export const billingTarget = createBillingResolver(vendors, adapters.billing);
export const quotaUnitsPerUsd = adapters.quotaUnitsPerUsd;
