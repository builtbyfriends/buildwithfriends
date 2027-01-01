const DESKTOP_SCHEME = "bwf:"

/**
 * Allows OAuth redirect URIs for:
 * - HTTPS callbacks on the BWF web app domain
 * - Loopback callbacks (`127.0.0.1` / `localhost`) for the native desktop app PKCE flow
 * - Custom desktop deep link (`bwf://auth/callback`)
 */
export function isAllowedRedirectURI(redirectURI: string, appDomain: string): boolean {
  if (!URL.canParse(redirectURI)) return false
  const url = new URL(redirectURI)

  if (url.protocol === DESKTOP_SCHEME) {
    return url.hostname.toLowerCase() === "auth" && url.pathname === "/callback"
  }

  const host = url.hostname.toLowerCase()
  if (url.protocol === "http:" && (host === "127.0.0.1" || host === "localhost")) {
    return true
  }

  return url.protocol === "https:" && host === appDomain.toLowerCase()
}
