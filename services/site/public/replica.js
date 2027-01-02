// The app in the page: a copy of the desktop app with sample data. Nothing behind it runs.
// Every screen is a list of what the real app draws (script/record-replica.ts); this draws the same list on a canvas
// and lays buttons, fields and scrolling over it.
const WIDTH = 1344
const HEIGHT = 760
const FACES = {
  16: ["Inter-Regular", "400"],
  17: ["Inter-Medium", "500"],
  18: ["Inter-SemiBold", "600"],
  19: ["Inter-Figures", "401"],
  20: ["Inter-Label", "402"],
  21: ["JetBrainsMono-Plain", "403"],
  22: ["Inter-Italic", "404"],
}
const MONO = 21
const OTHER_FONTS = '-apple-system, "Segoe UI", "Noto Sans Symbols 2", sans-serif'
const fontOf = (face, size) => `${size}px "app ${FACES[face] ? face : 16}", ${OTHER_FONTS}`

/** Where a press leads on every screen; a + lies over the one that is open. A screen's own recording comes first. */
const PLACES = {
  Inbox: "inbox",
  Changes: "changes",
  Issues: "issues",
  "Developer portal": "portal",
  "0% launch": "launch",
  general: "general",
  "game-devs": "game-devs",
  Standup: "standup",
  store: "store-app",
  launcher: "launcher",
  server: "server",
  Settings: "settings",
  "New chat": "new-chat",
  Search: "+search",
  "Open Games": "+spaces",
}

const host = document.querySelector("#replica")
if (host) start(host)

function start(host) {
  const dark = matchMedia("(prefers-color-scheme: dark)")
  const narrow = matchMedia("(max-width: 700px)")
  /** Chosen in the app's own settings. */
  let chosen = null
  const themeNow = () => chosen ?? (dark.matches ? "dark" : "light")

  const sheet = () => {
    const canvas = document.createElement("canvas")
    const stage = document.createElement("div")
    stage.className = "stage"
    return { canvas, stage, pen: canvas.getContext("2d") }
  }
  const under = sheet()
  // Dialogs and menus have a canvas of their own, because the running store is a frame over the first one.
  const upper = sheet()
  upper.canvas.className = "upper"
  let { pen } = under
  const status = document.createElement("p")
  status.className = "unseen"
  status.setAttribute("aria-live", "polite")

  let theme = themeNow()
  let scale = 1
  let screen = null
  let layer = null
  let over = null
  let queued = false
  let spinning = 0
  let seenNow = true
  let used = false
  let storeAt = "/app/store/"
  const past = []
  const files = new Map()
  const pictures = new Map()
  const talks = new Map()
  /** What someone wrote into New chat. */
  let asked = null
  const paths = new Map()

  const load = (id) => {
    const url = `/app/${theme}/${id}.json`
    if (!files.has(url)) {
      files.set(
        url,
        fetch(url).then((r) => {
          if (!r.ok) throw new Error(`${url} ${r.status}`)
          return r.json()
        }),
      )
      files.get(url).catch(() => files.delete(url))
    }
    return files.get(url)
  }
  const picture = (name) => {
    let found = pictures.get(name)
    if (!found) {
      found = new Image()
      found.addEventListener("load", draw)
      found.src = `/app/img/${name}.webp`
      pictures.set(name, found)
    }
    return found.complete && found.naturalWidth ? found : null
  }

  // Drawing

  const dot = (n) => Math.round(n * scale) / scale
  const corners = (r, w, h) => {
    const most = Math.min(w, h) / 2
    return Array.isArray(r) ? r.map((n) => Math.min(n, most)) : Math.min(r, most)
  }
  const clipTo = (c, dx, dy) => {
    pen.beginPath()
    if (c.length > 4) pen.roundRect(c[0] + dx, c[1] + dy, c[2], c[3], c.slice(4))
    else pen.rect(c[0] + dx, c[1] + dy, c[2], c[3])
    pen.clip()
  }
  const pathOf = (d) => {
    let found = paths.get(d)
    if (!found) {
      found = new Path2D(d)
      paths.set(d, found)
    }
    return found
  }

  function text(op, dx, dy) {
    const [, x, y, w, h, words, face, size, ink, align, pitch, line] = op
    pen.font = fontOf(face, size)
    pen.fillStyle = ink
    const [up, down, caps] = face === MONO ? [1.02, 0.3, 0.73] : [0.96875, 0.2412, 0.7275]
    const natural = up + down
    const put = (s, top, tall) => {
      let base
      if (pitch < 0) base = top + (tall + caps * size) / 2
      else if (pitch > 0) {
        const extra = pitch - natural * size
        const ratio = up / natural
        base = top + (tall - pitch) / 2 + extra * (extra >= 0 ? ratio : 1 - ratio) + up * size
      } else base = top + (tall + (up - down) * size) / 2
      let shown = s
      let wide = pen.measureText(s).width
      if (!line && w > 20 && wide > w + 1.5) {
        while (shown && pen.measureText(`${shown}…`).width > w) shown = shown.slice(0, -1)
        shown += "…"
        wide = pen.measureText(shown).width
      }
      const shift = align === 1 ? Math.max(0, (w - wide) / 2) : align === 2 ? Math.max(0, w - wide) : 0
      pen.fillText(shown, x + dx + shift, dot(base + dy))
    }
    if (!line) return put(words, y, h)
    let top = y
    for (const row of rows(words, w)) {
      if (top + line > y + h + 1) break
      put(row, top, line)
      top += line
    }
  }
  /** Lines that fit in `w`, broken at spaces. Uses the font that the pen holds. */
  function rows(words, w) {
    const out = []
    for (const paragraph of words.split("\n")) {
      let row = ""
      for (let word of paragraph.split(" ")) {
        // A word that is wider than the line goes on in the next one.
        while (word.length > 1 && pen.measureText(word).width > w) {
          let fits = word.length - 1
          while (fits > 1 && pen.measureText(word.slice(0, fits)).width > w) fits--
          if (row) out.push(row)
          row = ""
          out.push(word.slice(0, fits))
          word = word.slice(fits)
        }
        const next = row ? `${row} ${word}` : word
        if (row && pen.measureText(next).width > w) {
          out.push(row)
          row = word
        } else row = next
      }
      out.push(row)
    }
    return out
  }

  /** Drops that drift through each other, as in packages/seven/controls/spinner.blood. */
  const DROPS = [
    [1, 2, 0, 0.2, 0.42],
    [2, 1, 0.35, 0.6, 0.36],
    [1, 3, 0.7, 0.1, 0.3],
    [3, 2, 0.5, 0.85, 0.26],
  ]
  const calm = matchMedia("(prefers-reduced-motion: reduce)")
  let spins = false
  function spinner([, left, top, ink], dx, dy) {
    spins = true
    const turn = calm.matches ? 0 : performance.now() / 4800
    pen.fillStyle = ink
    for (let row = 0; row < 8; row++) {
      for (let column = 0; column < 8; column++) {
        const x = (column + 0.5) / 4 - 1
        const y = (row + 0.5) / 4 - 1
        if (Math.hypot(x, y) > 1.05) continue
        let field = 0
        for (const [a, b, c, d, size] of DROPS) {
          const u = x - 0.62 * Math.cos(2 * Math.PI * (a * turn + c))
          const v = y - 0.62 * Math.sin(2 * Math.PI * (b * turn + d))
          field += (size * size) / (u * u + v * v + 0.02)
        }
        const amount = Math.min(1, Math.max(0, (field - 0.35) / 1.15))
        pen.globalAlpha = 0.13 + 0.87 * amount * amount * (3 - 2 * amount)
        pen.fillRect(left + dx + column * 2 + 0.25, top + dy + row * 2, 1.5, 1.5)
      }
    }
    pen.globalAlpha = 1
  }

  function put(op, dx, dy, bounds) {
    const clip = op.at(-1)
    if (bounds && op[0] !== "s" && (op[2] + dy > bounds[1] + bounds[3] + 40 || op[2] + dy < bounds[1] - 900)) return
    if (clip) {
      pen.save()
      clipTo(clip, dx, dy)
    }
    if (op[0] === "q") {
      const [, x, y, w, h, r, fill, border, thick, blur, drop, shade] = op
      if (shade) {
        // The shadow stays outside, because a surface can be see-through.
        pen.save()
        pen.beginPath()
        pen.rect(x + dx - 200, y + dy - 200, w + 400, h + 400)
        pen.roundRect(x + dx, y + dy, w, h, corners(r, w, h))
        pen.clip("evenodd")
        pen.shadowColor = shade
        pen.shadowBlur = blur * 2 * scale
        pen.shadowOffsetY = drop * scale
        pen.fillStyle = "#000"
        pen.beginPath()
        pen.roundRect(x + dx, y + dy, w, h, corners(r, w, h))
        pen.fill()
        pen.restore()
      }
      pen.beginPath()
      if (r === 0) pen.rect(x + dx, y + dy, w, h)
      else pen.roundRect(x + dx, y + dy, w, h, corners(r, w, h))
      if (fill) {
        pen.fillStyle = fill
        pen.fill()
      }
      if (border) {
        pen.beginPath()
        const inner = Array.isArray(r) ? r.map((n) => Math.max(0, n - thick / 2)) : Math.max(0, r - thick / 2)
        pen.roundRect(
          x + dx + thick / 2,
          y + dy + thick / 2,
          Math.max(0, w - thick),
          Math.max(0, h - thick),
          corners(inner, w - thick, h - thick),
        )
        pen.strokeStyle = border
        pen.lineWidth = thick
        pen.stroke()
      }
    } else if (op[0] === "g") {
      const [, x, y, w, h, r, from, to, down] = op
      const ramp = pen.createLinearGradient(x + dx, y + dy, down ? x + dx : x + dx + w, down ? y + dy + h : y + dy)
      ramp.addColorStop(0, from)
      ramp.addColorStop(1, to)
      pen.fillStyle = ramp
      pen.beginPath()
      pen.roundRect(x + dx, y + dy, w, h, corners(r, w, h))
      pen.fill()
    } else if (op[0] === "p") {
      const [, x, y, d, ink, thick, round, fill] = op
      pen.save()
      pen.translate(x + dx, y + dy)
      if (fill) {
        pen.fillStyle = fill
        pen.fill(pathOf(d))
      } else {
        pen.strokeStyle = ink
        pen.lineWidth = thick
        pen.lineCap = round ? "round" : "butt"
        pen.lineJoin = "round"
        pen.stroke(pathOf(d))
      }
      pen.restore()
    } else if (op[0] === "i") {
      const [, x, y, w, h, name, uv, alpha] = op
      const found = picture(name)
      if (found) {
        const { naturalWidth: nw, naturalHeight: nh } = found
        pen.globalAlpha = alpha
        pen.imageSmoothingQuality = "high"
        pen.drawImage(found, uv[0] * nw, uv[1] * nh, (uv[2] || 1) * nw, (uv[3] || 1) * nh, x + dx, y + dy, w, h)
        pen.globalAlpha = 1
      }
    } else if (op[0] === "b") {
      spinner(op, dx, dy)
    } else if (op[0] === "t") text(op, dx, dy)
    if (clip) pen.restore()
  }

  /** The list with what changes under the pointer. */
  const patched = (ops, patch) => {
    if (!patch) return ops
    const [gone, come] = patch
    const out = []
    for (let i = 0; i <= ops.length; i++) {
      for (const [at, op] of come) if (at === i) out.push(op)
      if (i < ops.length && !gone.includes(i)) out.push(ops[i])
    }
    return out
  }

  function drawOne(view, hover) {
    const draft = view.field?.value
    const hidden = new Set(view.fields.filter((f) => f.field.value).map((f) => f.hint))
    const typed = draft ? view.data.typed : null
    const paint = (op) => {
      if (op[0] !== "s") {
        if (hidden.has(op)) return
        if (op[0] === "i" && op[5] === "live") return
        put(op, 0, 0)
        return
      }
      const area = view.areas[op[1]]
      if (!area) return
      const { r, clip } = area.data
      pen.save()
      clipTo(clip, 0, 0)
      const top = area.node ? area.node.scrollTop : area.data.top
      const dy = r[1] - top
      for (const item of patched(area.ops, hover?.[op[1]])) put(item, r[0], dy, r)
      for (const item of area.more) put(item, r[0], dy, r)
      pen.restore()
    }
    for (const op of patched(typed ? patched(view.data.ops, typed) : view.data.ops, typed ? null : hover?.c)) paint(op)
  }

  function draw() {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      if (!screen) return
      for (const one of [upper, under]) {
        pen = one.pen
        pen.setTransform(scale, 0, 0, scale, 0, 0)
        pen.clearRect(0, 0, WIDTH, HEIGHT)
        if (one === under) drawOne(screen, layer ? null : over)
        else if (layer) drawOne(layer, over)
      }
      if (spins && !calm.matches && !spinning) {
        spinning = setTimeout(() => {
          spinning = 0
          if (seenNow) draw()
        }, 33)
      }
      spins = false
    })
  }

  // What can be pressed

  function place(node, r) {
    node.style.left = `${r[0]}px`
    node.style.top = `${r[1]}px`
    node.style.width = `${r[2]}px`
    node.style.height = `${r[3]}px`
    return node
  }

  function build(id, data, isLayer = false) {
    const root = document.createElement("div")
    root.className = "view"
    const view = { id, data, root, isLayer, areas: [], buttons: [], fields: [], field: null, screen: null, tail: null }
    if (isLayer) {
      root.setAttribute("role", "dialog")
      root.setAttribute("aria-label", id)
      const veil = document.createElement("button")
      veil.type = "button"
      veil.tabIndex = -1
      veil.setAttribute("aria-label", "Close")
      veil.addEventListener("click", closeLayer)
      root.append(place(veil, [0, 0, WIDTH, HEIGHT]))
    }
    data.areas.forEach((area, i) => {
      const node = document.createElement("div")
      node.className = "area"
      place(node, area.r)
      const inner = document.createElement("div")
      inner.style.height = `${area.height}px`
      node.append(inner)
      node.addEventListener("scroll", draw, { passive: true })
      const entry = {
        data: area,
        node: null,
        inner,
        ops: area.ops,
        more: [],
        tail: area.tail,
        pad: area.height - area.tail,
      }
      view.areas.push(entry)
      if (!isLayer || area.ops.length) {
        root.append(node)
        entry.box = node
      }
      entry.index = i
    })
    for (const hot of data.hots) {
      const into = hot.g >= 0 ? view.areas[hot.g].inner : root
      if (hot.field) {
        const field = document.createElement("input")
        field.type = "text"
        field.autocomplete = "off"
        field.setAttribute("aria-label", hot.l)
        const list = hot.g >= 0 ? view.areas[hot.g].ops : data.ops
        const hint = list.find((op) => op[0] === "t" && op[5] === hot.l && Math.abs(op[2] - hot.r[1]) < 12)
        if (hint) {
          place(field, [hint[1], hint[2] - 2, hot.r[2] - (hint[1] - hot.r[0]), hint[4] + 4])
          field.style.font = fontOf(hint[6], hint[7])
        } else place(field, hot.r)
        // The last field is the one that the screen is about.
        view.field = field
        view.fields.push({ field, hint })
        field.addEventListener("input", () => (id === "search" ? sift(view) : draw()))
        field.addEventListener("keydown", (event) => {
          if (event.key === "Enter" && !event.isComposing) {
            event.preventDefault()
            if (id === "search") view.picked?.button.click()
            else void send(view, field)
          } else if (id === "search" && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault()
            const list = view.buttons.filter((b) => b.y !== undefined)
            const at = list.indexOf(view.picked) + (event.key === "ArrowDown" ? 1 : -1)
            pick(view, list[Math.min(list.length - 1, Math.max(0, at))], true)
          }
        })
        into.append(field)
        continue
      }
      const button = document.createElement("button")
      button.type = "button"
      button.setAttribute("aria-label", hot.l)
      place(button, hot.r)
      const entry = { hot, button }
      const enter = () => {
        const next = placeOf(hot, view)
        if (next && next !== "reload" && !next.startsWith("theme ")) load(next.replace("+", "")).catch(() => {})
        over = hot.over ?? null
        if (id === "search" && entry.y !== undefined) pick(view, entry)
        else draw()
      }
      const leave = () => {
        if (over === (hot.over ?? null)) over = null
        draw()
      }
      button.addEventListener("pointerenter", (event) => event.pointerType === "mouse" && enter())
      button.addEventListener("pointerleave", leave)
      button.addEventListener("focus", () => button.matches(":focus-visible") && enter())
      button.addEventListener("blur", leave)
      button.addEventListener("click", () => press(hot, view))
      view.buttons.push(entry)
      into.append(button)
    }
    if (data.send) {
      const button = document.createElement("button")
      button.type = "button"
      button.setAttribute("aria-label", "Send")
      button.addEventListener("click", () => send(view, view.field))
      root.append(place(button, data.send))
    }
    view.screen = data.ops.find((op) => op[0] === "i" && op[5] === "live")
    if (view.screen) {
      const frame = document.createElement("iframe")
      frame.title = "The Open Games store, running"
      // Where someone was in the store stays when the theme or the screen changes.
      frame.src = storeAt
      frame.addEventListener("load", () => {
        storeAt = frame.contentWindow.location.pathname + frame.contentWindow.location.search
        frame.contentWindow.addEventListener("keydown", shortcut)
      })
      root.append(place(frame, view.screen.slice(1, 5)))
      if (!used) {
        // Until then the page scrolls on over the store too. The first press still reaches what is under it.
        const cover = document.createElement("div")
        cover.className = "cover"
        cover.addEventListener("click", (event) => {
          cover.remove()
          const at = frame.getBoundingClientRect()
          const grow = at.width / frame.clientWidth
          const under = frame.contentDocument?.elementFromPoint(
            (event.clientX - at.left) / grow,
            (event.clientY - at.top) / grow,
          )
          under?.closest("a, button, summary, input, label")?.click()
          frame.focus({ preventScroll: true })
        })
        root.append(place(cover, view.screen.slice(1, 5)))
      }
    }
    return view
  }

  function shortcut(event) {
    if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void openLayer("search")
    }
    if (!layer) return
    if (event.key === "Escape") closeLayer()
    if (event.key === "Tab") {
      // Tab stays in the dialog.
      const all = [...layer.root.querySelectorAll("input, button:not([hidden])")].filter((n) => n.tabIndex >= 0)
      const at = all.indexOf(document.activeElement)
      event.preventDefault()
      all.at((at + (event.shiftKey ? -1 : 1)) % all.length)?.focus()
    }
  }

  /** Puts a view on the stage, scrolled to where it was. */
  function mount(view, from) {
    ;(view.isLayer ? upper : under).stage.append(view.root)
    for (const area of view.areas) {
      if (!area.box) continue
      area.node = area.box
      // The sidebar stays where it was scrolled to.
      const same = from?.areas.find((a) => a.data.r[0] === 0 && area.data.r[0] === 0)
      area.node.scrollTop = same?.node?.scrollTop ?? area.data.top
    }
  }

  /** Only the last press counts when a screen is slow to come. */
  let asks = 0
  async function open(id, { back = false } = {}) {
    const ask = ++asks
    let data
    try {
      data = await load(id)
    } catch {
      return
    }
    if (ask !== asks) return
    if (screen && !back && screen.id !== id) past.push(screen.id)
    closeLayer()
    over = null
    const from = screen
    screen = build(id, id === "chat" && asked ? told(data) : data)
    mount(screen, from)
    from?.root.remove()
    const talk = talks.get(roomOf(id))
    if (talk) for (const item of talk) say(screen, item)
    if (used) status.textContent = `${roomOf(id).replaceAll("-", " ")} is open`
    draw()
    // What had the focus is gone with the last screen, and the shortcuts need it to be in here.
    keepFocus()
  }
  const keepFocus = () => {
    if (used && document.activeElement === document.body) host.focus({ preventScroll: true })
  }
  async function openLayer(id) {
    const ask = ++asks
    let data
    try {
      data = await load(id)
    } catch {
      return
    }
    if (ask !== asks) return
    closeLayer()
    over = null
    layer = build(id, data, true)
    upper.stage.hidden = false
    mount(layer)
    if (id === "search") sift(layer)
    layer.field?.focus({ preventScroll: true })
    draw()
  }
  function closeLayer() {
    if (!layer) return
    layer.root.remove()
    upper.stage.hidden = true
    layer = null
    over = null
    keepFocus()
    draw()
  }

  const placeOf = (hot, view) => hot.to ?? (view.id === "search" || hot.r[0] < 250 ? PLACES[hot.l] : undefined)
  function press(hot, view) {
    const to = placeOf(hot, view)
    if (hot.l === "Back" && hot.to === undefined) {
      const last = past.pop()
      if (last) void open(last, { back: true })
    } else if (to?.startsWith("theme ")) {
      chosen = to === "theme system" ? null : to.slice(6)
      void repaint()
    } else if (to === "reload") view.root.querySelector("iframe")?.contentWindow.location.reload()
    else if (to?.startsWith("+")) void openLayer(to.slice(1))
    else if (to && to !== view.id) void open(to)
    else if (layer) closeLayer()
  }

  /** Search: the rows that hold what was typed, moved up to where the others were. The dialog is as tall as they are. */
  function sift(view) {
    const words = view.field.value.trim().toLowerCase()
    const area = view.areas.find((a) => view.buttons.some((b) => b.hot.g === a.index))
    const list = view.buttons.filter((b) => b.hot.g === area.index).sort((a, b) => a.hot.r[1] - b.hot.r[1])
    const ops = area.data.ops.filter((op) => op[0] !== "q" || op[3] < 600)
    view.mark ??= area.data.ops.find((op) => op[0] === "q" && op[3] > 600)
    const middle = (op) => op[2] + (op[0] === "p" ? 8 : op[4] / 2)
    const shown = []
    let y = 0
    let end = 0
    let title = null
    /** Everything between two heights, drawn at `y`. */
    const move = (top, tall) => {
      for (const op of ops) {
        if (middle(op) < top || middle(op) >= top + tall) continue
        const moved = op.with(2, op[2] + y - top)
        shown.push(...(words && op[0] === "t" && op[1] === 42 ? bold(moved, words) : [moved]))
      }
    }
    for (const row of list) {
      const { hot, button } = row
      const [, top, , tall] = hot.r
      if (top - end > 8) title = [end, top - end]
      end = top + tall
      button.hidden = !hot.l.toLowerCase().includes(words)
      row.y = button.hidden ? undefined : y
      if (button.hidden) continue
      if (title) {
        move(...title)
        y += title[1]
        title = null
      }
      move(top, tall)
      row.y = y
      button.style.top = `${y}px`
      y += tall
    }
    const name = ops.find((op) => op[0] === "t")
    if (!y)
      shown.push(name.with(1, 0).with(2, 42).with(3, area.data.r[2]).with(5, "Nothing found").with(7, 13).with(9, 1))
    view.rows = shown
    const { data } = view
    view.whole ??= { ops: data.ops, r: area.data.r, clip: area.data.clip }
    const less = view.whole.r[3] - Math.min(view.whole.r[3], y ? y + 8 : 100)
    view.data = {
      ...data,
      ops: view.whole.ops.map((op) => {
        if (op[0] === "s" || op[3] >= WIDTH) return op
        if (op[0] === "q" && op[4] > 300) return op.with(4, op[4] - less)
        return op[2] > 500 ? op.with(2, op[2] - less) : op
      }),
    }
    const shorter = (r) => r.with(3, r[3] - less)
    area.data = { ...area.data, r: shorter(view.whole.r), clip: shorter(view.whole.clip) }
    place(area.node, area.data.r)
    area.inner.style.height = `${y + 4}px`
    area.node.scrollTop = 0
    pick(
      view,
      list.find((b) => !b.button.hidden),
    )
  }
  /** One text in parts: what was typed stands out. */
  function bold(op, words) {
    const at = op[5].toLowerCase().indexOf(words)
    if (at < 0) return [op]
    const out = []
    let x = op[1]
    for (const [part, face] of [
      [op[5].slice(0, at), op[6]],
      [op[5].slice(at, at + words.length), 18],
      [op[5].slice(at + words.length), op[6]],
    ]) {
      if (!part) continue
      pen.font = fontOf(face, op[7])
      const wide = pen.measureText(part).width
      out.push(
        op
          .with(1, x)
          .with(3, wide + 2)
          .with(5, part)
          .with(6, face),
      )
      x += wide
    }
    return out
  }
  /** The one row of the search that Enter opens. */
  function pick(view, row, scroll = false) {
    view.picked = row
    const area = view.areas.find((a) => view.buttons.some((b) => b.hot.g === a.index))
    area.ops = row ? [view.mark.with(2, row.y), ...view.rows] : view.rows
    if (scroll && row) {
      const { node } = area
      const tall = row.hot.r[3]
      if (row.y < node.scrollTop) node.scrollTop = Math.max(0, row.y - 30)
      else if (row.y + tall + 4 > node.scrollTop + node.clientHeight)
        node.scrollTop = row.y + tall + 4 - node.clientHeight
    }
    draw()
  }

  // Messages

  /** The recorded chat, with what someone wrote in the place of the question. */
  function told(recorded) {
    const data = JSON.parse(JSON.stringify(recorded), (_, value) => (value === "Ask me anything" ? asked : value))
    // The title has the whole top, the message as many lines as it needs, and what is below it moves down.
    const title = data.ops.find((op) => op[0] === "t" && op[5] === asked)
    if (title) title[3] = 900
    for (const [g, area] of data.areas.entries()) {
      const message = area.ops.find((op) => op[0] === "t" && op[5] === asked && op[1] === 16)
      if (!message) continue
      pen.font = fontOf(message[6], message[7])
      const wide = 592
      const more = (rows(asked, wide).length - 1) * 22
      const below = message[2] + 20
      const down = (op) => {
        if (op !== message && op[2] > below) op[2] += more
      }
      area.ops.forEach(down)
      for (const hot of data.hots) {
        if (hot.g !== g || hot.r[1] <= below) continue
        hot.r[1] += more
        for (const [, op] of hot.over?.[g]?.[1] ?? []) down(op)
      }
      message[3] = wide
      message[4] += more
      message[11] = 22
      area.height += more
      area.tail += more
    }
    return data
  }
  const ANSWERS = [
    "This is a copy of the app in a web page, so no model runs here. In the app I read your code, change it, and the running app on the right shows the result.",
    "Nothing runs here either. Look at Changes, Issues and the store on the right: they respond.",
  ]
  const FRIENDS = [
    "This is a copy of the app, so nobody is here to answer. In the app, your friends read this and write back.",
    "Still a copy. Open #store to see what we build.",
  ]
  /** The store is on several screens: with the running app, with its code, and so on. */
  const roomOf = (id) => id.replace(/^store-.*/, "store")
  const clock = () => new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  /** The list that messages go to, and how the last message in it was drawn. */
  function lastTalk(view, x) {
    for (const area of view.areas) {
      if (x < area.data.r[0] || x > area.data.r[0] + area.data.r[2]) continue
      const times = area.ops.filter((op) => op[0] === "t" && /^\d+:\d\d [AP]M$/.test(op[5]))
      if (!times.length || !area.box) continue
      const time = times.at(-1)
      const name = area.ops.find((op) => op[0] === "t" && op[2] === time[2] && op[1] === 48)
      const body = area.ops.find((op) => op[0] === "t" && op[2] > time[2] + 20 && op[1] === 16 && op[7] >= 14)
      return { area, time, name, body }
    }
    return null
  }
  const isBuild = (id) => !["general", "game-devs"].includes(id)

  /** Draws one message under the others, the way the app does, and returns what changes its words. */
  function say(view, { who, words, time, x }) {
    const talk = lastTalk(view, x)
    if (!talk?.name || !talk.body) return null
    const { area } = talk
    const top = area.tail + 4
    const y = top + 26
    const bot = who === "Claude Sonnet 5.6"
    const all = [...view.data.ops, ...view.areas.flatMap((a) => a.ops)]
    const more = []
    if (bot) {
      const logo = area.ops.find((op) => op[0] === "i" && op[3] === 15)
      const tile = logo && area.ops.find((op) => op[0] === "q" && op[1] === 16 && Math.abs(op[2] - logo[2] + 4.5) < 1)
      if (tile) more.push(tile.with(2, y - 2))
      if (logo) more.push(logo.with(2, y + 2.5))
    } else {
      const letter = all.find((op) => op[0] === "t" && op[5] === who[0] && op[7] === 11)
      const disc =
        letter && all.find((op) => op[0] === "q" && op[3] === 24 && Math.abs(op[2] - letter[2] + 4) < 1 && op[5] === 12)
      if (disc)
        more.push(
          disc
            .with(1, 16)
            .with(2, y - 2)
            .with(12, null),
        )
      if (letter)
        more.push(
          letter
            .with(1, 28 - letter[3] / 2)
            .with(2, y + 2)
            .with(12, null),
        )
    }
    pen.font = fontOf(talk.name[6], talk.name[7])
    const nameWide = pen.measureText(who).width
    more.push(
      talk.name
        .with(2, y)
        .with(3, nameWide + 1)
        .with(5, who),
    )
    more.push(
      talk.time
        .with(1, 48 + nameWide + 8)
        .with(2, y)
        .with(3, 90)
        .with(5, time),
    )
    const body = talk.body.with(2, y + 26).with(3, Math.min(area.data.r[2] - 32, 592))
    const at = more.length
    more.push(body.with(5, ""))
    const start = area.more.length
    area.more.push(...more)
    const write = (now) => {
      pen.font = fontOf(body[6], body[7])
      const tall = rows(now, body[3]).length * 22
      area.more[start + at] = body.with(4, Math.max(tall, 32)).with(5, now).with(11, 22)
      area.tail = y + 26 + tall + 4
      area.inner.style.height = `${area.tail + area.pad}px`
      area.node.scrollTop = area.inner.offsetHeight
      draw()
    }
    write(words)
    return write
  }

  let hurry = null
  async function send(view, field) {
    const words = field?.value.trim()
    if (!words || layer) return
    if (view.id === "new-chat") {
      asked = words
      return open("chat")
    }
    const x = field.offsetLeft
    if (!lastTalk(view, x)) return
    field.value = ""
    // An answer that is still being written comes whole, and the next message goes below it.
    hurry?.()
    const talk = talks.get(roomOf(view.id)) ?? []
    talks.set(roomOf(view.id), talk)
    const mine = { who: "Zack", words, time: clock(), x }
    talk.push(mine)
    say(view, mine)
    const build = isBuild(view.id)
    const turn = talk.filter((t) => t.who !== "Zack").length
    const lines = build ? ANSWERS : FRIENDS
    if (turn >= lines.length) return
    const answer = { who: build ? "Claude Sonnet 5.6" : "Louis", words: lines[turn], time: clock(), x }
    talk.push(answer)
    let write = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (write) write(answer.words)
      else say(view, answer)
      status.textContent = `${answer.who}: ${answer.words}`
    }
    hurry = finish
    await wait(build ? 700 : 1400)
    // On another screen it is drawn when that one is opened again.
    if (screen !== view) done = true
    if (!done && build && !calm.matches) {
      write = say(view, { ...answer, words: "" })
      const parts = answer.words.split(" ")
      for (let i = 1; i <= parts.length && !done && screen === view; i++) {
        write?.(parts.slice(0, i).join(" "))
        await wait(32)
      }
    }
    finish()
  }
  const wait = (ms) =>
    new Promise((ok) => {
      setTimeout(ok, ms)
    })

  // The page

  const fit = () => {
    const wide = host.clientWidth
    if (!wide) return
    const dense = Math.min(3, window.devicePixelRatio || 1)
    scale = (wide / WIDTH) * dense
    for (const { canvas, stage } of [under, upper]) {
      canvas.width = Math.round(WIDTH * scale)
      canvas.height = Math.round(HEIGHT * scale)
      stage.style.transform = `scale(${wide / WIDTH})`
    }
    draw()
  }
  async function repaint() {
    theme = themeNow()
    host.dataset.theme = theme
    if (!screen) return
    const { id } = screen
    const drafts = screen.fields.map((f) => f.field.value)
    const behind = layer && { id: layer.id, words: layer.field?.value }
    const tops = screen.areas.map((area) => area.node?.scrollTop)
    await open(id, { back: true })
    for (const [i, { field }] of screen.fields.entries()) field.value = drafts[i] ?? ""
    for (const [i, area] of screen.areas.entries())
      if (area.node && tops[i] !== undefined) area.node.scrollTop = tops[i]
    draw()
    if (!behind) return
    await openLayer(behind.id)
    if (!behind.words || !layer?.field) return
    layer.field.value = behind.words
    if (behind.id === "search") sift(layer)
  }

  const begin = async () => {
    await Promise.all(
      Object.entries(FACES).map(async ([id, [file]]) => {
        const face = new FontFace(`app ${id}`, `url(/app/fonts/${file}.woff2)`)
        document.fonts.add(await face.load())
      }),
    )
    host.dataset.theme = theme
    host.append(under.canvas, under.stage, upper.canvas, upper.stage, status)
    upper.stage.hidden = true
    new ResizeObserver(fit).observe(host)
    new IntersectionObserver(([entry]) => {
      seenNow = entry.isIntersecting
      if (seenNow) draw()
    }).observe(host)
    fit()
    // Another display can have more pixels for the same size.
    const watch = () => {
      const now = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      now.addEventListener(
        "change",
        () => {
          fit()
          watch()
        },
        { once: true },
      )
    }
    watch()
    await open("store-app")
    host.classList.add("ready")
    dark.addEventListener("change", () => !chosen && repaint())
    // The page scrolls through the app until someone uses it.
    host.addEventListener("pointerdown", () => {
      used = true
      host.classList.add("used")
    })
    host.addEventListener("focusin", () => {
      used = true
      host.classList.add("used")
    })
    host.tabIndex = -1
    host.addEventListener("keydown", shortcut)
    globalThis.replica = { open, openLayer, closeLayer }
  }
  const beginOnce = () => {
    if (!narrow.matches && !screen) begin().catch(() => host.replaceChildren())
  }
  beginOnce()
  narrow.addEventListener("change", beginOnce)
}
