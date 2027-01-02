import { capture } from "/analytics.js"

const box = document.querySelector(".beta")
const form = box.querySelector("form")
const button = form.querySelector("button")
const wrong = box.querySelector(".wrong")

form.addEventListener("submit", async (event) => {
  event.preventDefault()
  button.disabled = true
  wrong.textContent = ""
  const status = await fetch(form.action, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: form.email.value }),
  }).then(
    (response) => response.status,
    () => 0,
  )
  button.disabled = false
  if (status === 204) {
    box.dataset.joined = ""
    box.querySelector(".said").focus()
    capture("beta_joined")
    return
  }
  wrong.textContent = status === 400 ? "Check the email address." : "That didn't work. Try again in a minute."
  form.email.focus()
})
