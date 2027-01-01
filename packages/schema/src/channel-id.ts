import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { statics } from "./schema.js"

/** `Channel.ID`, on its own so `Tenant` can name a channel without importing `Channel` back. */
export const ChannelID = Schema.String.check(Schema.isPattern(/^chn_[a-z0-9]+$/u)).pipe(
  Schema.brand("Bwf.Channel.ID"),
  Schema.annotate({ identifier: "Bwf.Channel.ID" }),
  statics((schema) => {
    const create = () => schema.make("chn_" + ascending())
    return { create }
  }),
)
export type ChannelID = typeof ChannelID.Type
