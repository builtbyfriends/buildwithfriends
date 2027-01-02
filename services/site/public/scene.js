// A random scene for each visit, never the one shown last. The browser keeps only the last scene's name.
const scenes = ["valley", "rooftops", "coast", "yard", "orbit"]
let last = null
try {
  last = localStorage.getItem("scene")
} catch {
  // Without storage any scene will do.
}
const rest = scenes.filter((name) => name !== last)
const scene = rest[Math.floor(Math.random() * rest.length)]
document.documentElement.dataset.scene = scene
try {
  localStorage.setItem("scene", scene)
} catch {
  // The next visit may show the same scene.
}
