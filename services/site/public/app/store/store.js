// The sample store: pages without a server. Buttons that would buy, claim or redeem do nothing.
// It sits in a copy of the app, and looks the way that one is set.
const theme = window.frameElement?.closest("[data-theme]")?.dataset.theme
if (theme) document.documentElement.dataset.theme = theme

document.addEventListener("submit", (event) => {
  if (event.target.method !== "get") event.preventDefault()
})
addEventListener("DOMContentLoaded", () => {
  const asked = new URLSearchParams(location.search).get("q")?.trim()
  const results = document.querySelector(".og-results")
  if (!asked || !results) return
  for (const field of document.querySelectorAll("input[name=q]")) field.value = asked
  for (const game of results.querySelectorAll("article")) {
    if (!game.textContent.toLowerCase().includes(asked.toLowerCase())) game.remove()
  }
  const left = results.querySelectorAll("article").length
  results.querySelector(".og-results__count .mono").textContent = left
  results.querySelector(".og-results__count .muted").textContent = left === 1 ? "game" : "games"
  if (!left) results.querySelector(".tray").remove()
})
