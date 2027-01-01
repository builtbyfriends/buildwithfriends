export function openWebSocket(url, headers) {
  return new WebSocket(url, { headers })
}
