// Counts page views and beta sign-ups, without cookies and without the email address.
const KEY = "phc_nfg8TngmuWmkisTRrerxtQSWd72WUqsDnHh2tPvsQCbs"
const HOST = "https://us.i.posthog.com"

const waiting = []
let client = null

export function capture(event) {
  if (client) client.capture(event)
  else waiting.push(event)
}

// Only the live site counts.
if (location.hostname === "buildwithfriends.dev") load()

function load() {
  const script = document.createElement("script")
  script.async = true
  script.src = `${HOST.replace(".i.posthog.com", "-assets.i.posthog.com")}/static/array.js`
  script.addEventListener("load", () => {
    if (!window.posthog?.init) return
    client = window.posthog
    client.init(KEY, {
      api_host: HOST,
      persistence: "memory",
      person_profiles: "identified_only",
      autocapture: false,
      capture_pageview: true,
      disable_session_recording: true,
    })
    for (const event of waiting.splice(0)) client.capture(event)
  })
  document.head.append(script)
}
