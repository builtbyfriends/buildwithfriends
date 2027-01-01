import { startSttProvider } from "./stt.ts"
import type { SttProviderHandle, SttServerOptions } from "./stt.ts"
import { startTriageProvider } from "./triage.ts"
import type { TriageProviderHandle, TriageServerOptions } from "./triage.ts"

export type LoopbackProvidersOptions = {
  triage?: TriageServerOptions
  stt?: SttServerOptions
}

export type LoopbackProvidersEnv = {
  TRIAGE_API_BASE_URL: string
  TRIAGE_API_KEY: string
  TRIAGE_MODEL: string
  STT_API_BASE_URL: string
  STT_API_KEY: string
  STT_MODEL: string
}

export type LoopbackProviders = {
  triage: TriageProviderHandle
  stt: SttProviderHandle
  env: () => LoopbackProvidersEnv
  resetAll: () => void
  stopAll: () => void
}

export function startLoopbackProviders(options: LoopbackProvidersOptions = {}): LoopbackProviders {
  const triage = startTriageProvider(options.triage)
  const stt = startSttProvider(options.stt)

  return {
    triage,
    stt,
    env: () => ({
      TRIAGE_API_BASE_URL: triage.url,
      TRIAGE_API_KEY: triage.apiKey,
      TRIAGE_MODEL: triage.model,
      STT_API_BASE_URL: stt.url,
      STT_API_KEY: stt.apiKey,
      STT_MODEL: stt.model,
    }),
    resetAll() {
      triage.reset()
      stt.reset()
    },
    stopAll() {
      triage.stop()
      stt.stop()
    },
  }
}
