import { Schema } from "effect"

const InvalidRequest = Schema.TaggedStruct("Bwf.InvalidRequestError", { message: Schema.String })
const NotFound = Schema.TaggedStruct("Bwf.NotFoundError", { message: Schema.String })
const ServiceUnavailable = Schema.TaggedStruct("Bwf.ServiceUnavailableError", { message: Schema.String })
const AgentCliRunnerFailure = Schema.TaggedStruct("Bwf.AgentCliRunnerError", { message: Schema.String })

export function invalidRequest(message: string, status = 400): Response {
  return Response.json(InvalidRequest.make({ message }), { status })
}

export function notFound(message: string): Response {
  return Response.json(NotFound.make({ message }), { status: 404 })
}

export function notEnabled(message: string, status = 501): Response {
  return Response.json(ServiceUnavailable.make({ message }), { status })
}

export function runnerFailed(message: string): Response {
  return Response.json(AgentCliRunnerFailure.make({ message }), { status: 502 })
}
