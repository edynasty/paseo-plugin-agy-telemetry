import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const sessionStatsLeaseRpc = defineRpc({
  name: "session-stats.lease",
  input: z.object({}),
  output: z.object({
    isOwner: z.boolean(),
    ownerPluginId: z.string().nullable(),
  }),
});
