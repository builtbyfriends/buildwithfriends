export * as AuthSubjects from "./subjects.js"

import { createSubjects } from "@openauthjs/openauth/subject"
import { z } from "zod"

export const subjects = createSubjects({
  user: z.object({
    userID: z.string(),
    email: z.string(),
    name: z.string(),
    avatarURL: z.string().optional(),
  }),
})
