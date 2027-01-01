export * as LinearMap from "./map.js"

import type { Issue } from "@bwf/schema/issue"
import type { Project } from "@bwf/schema/project"

export interface State {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly position: number
}

/** A team names its states as it likes, so a started state is read by its name. */
export function issueStatus(state: State): Issue.Status {
  if (state.type === "completed") return "done"
  if (state.type === "canceled" || state.type === "duplicate") return "canceled"
  if (state.type !== "started") return "queued"
  if (/review|approv|feedback|\bqa\b/iu.test(state.name)) return "needs_you"
  if (/block|hold|stuck|waiting/iu.test(state.name)) return "blocked"
  return "working"
}

/** The state to set for a status, or none when the team has no such state and Linear is best left as it is. */
export function stateFor(
  states: ReadonlyArray<State>,
  status: Issue.Status,
  current: State | undefined,
): State | undefined {
  if (current && issueStatus(current) === status) return current
  const ordered = states.toSorted((a, b) => a.position - b.position)
  const order = ["unstarted", "backlog", "started", "completed", "canceled"]
  const match = ordered
    .filter((state) => issueStatus(state) === status && order.includes(state.type))
    .toSorted((a, b) => order.indexOf(a.type) - order.indexOf(b.type))[0]
  if (match) return match
  // Waiting for a person and blocked are both work that has started.
  if (current?.type === "started") return undefined
  return ordered.find((state) => state.type === "started")
}

export function projectStatus(type: string): Project.Status {
  if (type === "started") return "in_progress"
  if (type === "paused" || type === "completed" || type === "canceled") return type
  return "planned"
}

export function projectStatusFor(
  statuses: ReadonlyArray<State>,
  status: string,
  current: State | undefined,
): State | undefined {
  if (current && projectStatus(current.type) === status) return current
  const order = ["planned", "backlog"]
  return statuses
    .filter((item) => projectStatus(item.type) === status)
    .toSorted((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.position - b.position)[0]
}

export function pullRequest(urls: ReadonlyArray<string>): string | undefined {
  return urls.find((url) => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/u.test(url))
}

export function slug(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .slice(0, 48)
    .replaceAll(/^-+|-+$/gu, "")
  return cleaned || "project"
}

/** Our icons, each with the names of the Linear icons that show the same thing. */
export const PROJECT_ICONS = {
  bell: "AlarmClock Subscribe Notified",
  bolt: "Bolt Storm ElectricPlug Battery",
  book: "Book BookOpen Bookmark Education NotePad",
  bot: "Robot Ai AiApp Agent Brain",
  branch: "GitHub GitLab Subgroup Union Routing Direction Sign",
  briefcase: "Briefcase Bank DollarBill MoneyStack",
  bug: "Bug",
  calendar: "Calendar CrossedOutCalendar RecurringIssueCalendar FromDate CompletedDate Created Updated",
  camera: "Camera CameraAi Video",
  card: "CreditCard Dollar Euro Bitcoin Ethereum Solana",
  cart: "Cart Basket Shop",
  chart: "Chart BarChart PieChart Rank Estimate EstimateOutline Dashboard Spreadsheet",
  checklist: "Checklist Process MyIssues",
  chip: "Chip",
  clock: "ClockOutline Watch Hourglass Speedometer",
  cloud: "Cloud Umbrella",
  code: "CodeBlock Hack Function",
  coffee: "Coffee Cookie",
  compass: "Compass Binocular Radar AirTag",
  computer: "Computer Mac MacOS DesktopWindow Tablet VisionPro",
  crown: "Crown",
  cube: "Cube Box BoxOpen Brick Factory Crane Wall",
  database: "Database",
  edit: "Write WritingAI Signature Eraser Feather",
  face: "Face FaceHeartEyes FaceStarEyes FaceTongue FaceFlatSmile FaceSunglasses FaceMonocle FaceSurprise UnhappyFace FaceTired FaceMask FaceId",
  file: "Page AiDocument TextParagraph TextBlock Policy",
  flag: "MilestoneNone MilestoneStatusPlanned MilestoneStatusStarted MilestoneStatusDone Golf",
  flame: "Fire",
  flask: "Chemist Dna",
  folder: "Folder FolderOpen",
  gamepad: "Joystick Dice PokerCard",
  gift: "Present",
  globe: "World Africa Europe NorthAmerica SouthAmerica Asia Australia Network Chrome Firefox Edge",
  headphones: "Headphones Earbuds Hear",
  heart: "Heart Health",
  home: "Home Garage",
  image: "Image ViewFinder",
  inbox: "Inbox Email",
  issues: "IssueStatusTriage IssueStatusBacklog IssueStatusTodo IssueStatusStarted IssueStatusReview IssueStatusDone",
  key: "Auth0 OnePassword",
  leaf: "Leaf Tree PalmTree Flower WindTurbine",
  "light-bulb": "LightBulb Flashlight MagicWand",
  link: "Link Connected",
  lock: "Lock",
  megaphone: "Megaphone",
  message: "Chat Comment Conversation Blockquote UserFeedback Discord Slack MicrosoftTeams Intercom",
  mic: "Mic",
  moon: "Moon",
  music: "MusicKey MusicTape Boombox",
  paint: "Paint Brush DesignTools Figma",
  paperclip: "Attachment",
  person: "CurrentUser Creator ProjectLead AppUser AvatarEmpty Members Astronaut",
  phone: "MobilePhone Android Apple",
  plane: "Airplane",
  reload: "Refresh Recycle Cycle",
  rocket: "Rocket",
  server: "Server Modem",
  settings: "Gears Automation",
  shield: "Shield SafetyKit",
  star: "Favorite Asterisk",
  sun: "Sun",
  tag: "Label",
  target: "Initiative Pointer",
  terminal: "Terminal Comodore",
  trash: "Trash",
  trophy: "Stadium SoccerBall Basketball AmericanFootBall TennisBall BowlingBall Dumbbell",
  voice: "Sound Speaker",
  warning: "Alert Cone ConstructionBarrier Extinguisher",
  wrench: "Wrench",
}

const iconKey = (name: string) => name.replaceAll(/[^a-z0-9]/giu, "").toLowerCase()

const projectIcons = new Map(
  Object.entries(PROJECT_ICONS).flatMap(([icon, names]) =>
    names.split(" ").map((name) => [iconKey(name), icon] as const),
  ),
)

/** A project in Linear can have an emoji for an icon, which comes as its short name: `:rocket:`. */
export function projectIcon(name: string | null): string | undefined {
  return name === null ? undefined : projectIcons.get(iconKey(name))
}
