import { BwfError } from "@bwf/schema/error"
import { Voice } from "@bwf/schema/voice"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

export const VoiceGroup = HttpApiGroup.make("bwf.voice")
  .add(
    HttpApiEndpoint.post("voice.token", "/api/voice/token", {
      payload: Voice.RoomScope,
      success: Voice.TokenResponse,
      error: [BwfError.ForbiddenError, BwfError.NotFoundError, BwfError.ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "voice.token",
        summary: "Mint voice room token",
        description: "Mint a short-lived HS256 JWT scoped to a tenant voice channel for services/voice.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "voice",
      description: "Voice room token routes.",
    }),
  )
