import { HttpApi, OpenApi } from "effect/http-api"
import { ChangeGroup } from "./groups/change.js"
import { AttentionGroup } from "./groups/attention.js"
import { ChannelGroup } from "./groups/channel.js"
import { GitHubGroup } from "./groups/github.js"
import { InviteLinkGroup } from "./groups/invite-link.js"
import { ProjectGroup } from "./groups/project.js"
import { RunGroup } from "./groups/run.js"
import { SourceGroup } from "./groups/source.js"
import { TenantGroup } from "./groups/tenant.js"
import { TriageGroup } from "./groups/triage.js"
import { BraidGroup } from "./groups/braid.js"
import { VoiceGroup } from "./groups/voice.js"
import { AuthMiddleware } from "./middleware/auth.js"

export const BwfApi = HttpApi.make("bwf")
  .add(TenantGroup)
  .add(InviteLinkGroup)
  .add(ChannelGroup)
  .add(ProjectGroup)
  .add(VoiceGroup)
  .add(GitHubGroup)
  .add(BraidGroup)
  .add(ChangeGroup)
  .add(SourceGroup)
  .add(RunGroup)
  .add(AttentionGroup)
  .add(TriageGroup)
  .middleware(AuthMiddleware)
  .annotateMerge(
    OpenApi.annotations({
      title: "BWF Control Plane API",
      version: "0.1.0",
      description: "Control plane API for Build with Friends tenants, channels, voice tokens, and GitHub access.",
    }),
  )
