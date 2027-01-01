export declare function envOrDefault(name: string, fallback: string): string

export declare const BWF_CF: {
  accountId: () => string
  hyperdriveId: () => string
  authKvId: () => string
  githubAppId: () => string
  compatibilityDate: string
  compatibilityFlags: string[]
  observability: {
    enabled: boolean
    redactQueryString: boolean
    logs: {
      enabled: boolean
      persist: boolean
      destinations: string[]
    }
    traces: {
      enabled: boolean
      persist: boolean
      destinations: string[]
    }
  }
}
