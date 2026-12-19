import { getPaseoClient } from "@getpaseo/plugin/client";
import * as checkin from "../shared/remote-checkin";

export * from "../shared/remote-checkin";
export const discoverFleetCheckinCatalog = checkin.discoverFleetCheckinCatalog.bind(
  null,
  getPaseoClient,
);
export const runRemoteHostCheckinViaPaseoClient = checkin.runRemoteHostCheckinViaPaseoClient.bind(
  null,
  getPaseoClient,
);
export const runScheduledRemoteCheckin = checkin.runScheduledRemoteCheckin.bind(
  null,
  getPaseoClient,
);
export const runFleetCheckin = checkin.runFleetCheckin.bind(null, getPaseoClient);
export const readRemoteCheckinAccounts = checkin.readRemoteCheckinAccounts.bind(
  null,
  getPaseoClient,
);
