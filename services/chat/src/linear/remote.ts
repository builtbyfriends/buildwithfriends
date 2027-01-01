export * as LinearRemote from "./remote.js"

import { Schema } from "effect"

const Ref = Schema.NullOr(Schema.Struct({ id: Schema.String }))
const Page = Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) })
const page = <S extends Schema.Top>(node: S) => Schema.Struct({ nodes: Schema.Array(node), pageInfo: Page })
const optionalText = Schema.NullOr(Schema.String)

const State = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.String,
  position: Schema.Number,
})

const Comment = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  issue: Ref,
  user: Schema.NullOr(Schema.Struct({ id: Schema.String, displayName: Schema.String, name: Schema.String })),
  externalUser: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
  botActor: Schema.NullOr(Schema.Struct({ name: optionalText, userDisplayName: optionalText })),
})
export type Comment = typeof Comment.Type

const Issue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  url: Schema.String,
  title: Schema.String,
  description: optionalText,
  priority: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  archivedAt: optionalText,
  trashed: Schema.NullOr(Schema.Boolean),
  team: Schema.Struct({ id: Schema.String }),
  state: State,
  assignee: Ref,
  parent: Ref,
  project: Ref,
  labels: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String })) }),
  attachments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ url: Schema.String })) }),
})
export type Issue = typeof Issue.Type

const IssueWithComments = Schema.Struct({ ...Issue.fields, comments: page(Comment) })
export type IssueWithComments = typeof IssueWithComments.Type

const Label = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.String,
  isGroup: Schema.Boolean,
  retiredBy: Ref,
  parent: Ref,
  team: Ref,
})
export type Label = typeof Label.Type

const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  icon: Schema.NullOr(Schema.String),
  status: State,
})
export type Project = typeof Project.Type

const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  displayName: Schema.String,
  email: optionalText,
})
export type User = typeof User.Type

const ProjectTexts = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  updatedAt: Schema.String,
  documentContent: Schema.NullOr(Schema.Struct({ updatedAt: Schema.String })),
  externalLinks: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({ id: Schema.String, label: Schema.String, url: Schema.String, updatedAt: Schema.String }),
    ),
  }),
  projectUpdates: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ id: Schema.String, updatedAt: Schema.String })),
  }),
})
export type ProjectTexts = typeof ProjectTexts.Type

const InProject = Schema.Struct({
  project: Ref,
  issue: Schema.NullOr(Schema.Struct({ identifier: Schema.String, project: Ref })),
})
const Document = Schema.Struct({
  ...InProject.fields,
  id: Schema.String,
  title: Schema.String,
  url: Schema.String,
  updatedAt: Schema.String,
  /** A page inside of another document says only which one that is. */
  parentDocument: Schema.NullOr(InProject),
})
export type Document = typeof Document.Type

const Update = Schema.Struct({
  body: Schema.String,
  health: Schema.String,
  createdAt: Schema.String,
  user: Schema.NullOr(Schema.Struct({ displayName: Schema.String })),
})
export type Update = typeof Update.Type

const stateFields = `id name type position`
const commentFields = `id body createdAt updatedAt issue{id} user{id name displayName} externalUser{id name} botActor{name userDisplayName}`
const issueFields = `id identifier url title description priority createdAt updatedAt archivedAt trashed
  team{id} state{${stateFields}} assignee{id} parent{id} project{id}
  labels(first:50){nodes{id}} attachments(first:20){nodes{url}}`
const labelFields = `id name color isGroup retiredBy{id} parent{id} team{id}`
const projectFields = `id name description icon status{${stateFields}}`
const pageFields = `pageInfo{hasNextPage endCursor}`

/** Each document with the shape of its answer. */
export const account = {
  document: `query{viewer{id name displayName} organization{id name urlKey}
    teams(first:250){nodes{id key name issueCount}}}`,
  data: Schema.Struct({
    viewer: Schema.Struct({ id: Schema.String, name: Schema.String, displayName: Schema.String }),
    organization: Schema.Struct({ id: Schema.String, name: Schema.String, urlKey: Schema.String }),
    teams: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String, issueCount: Schema.Int }),
      ),
    }),
  }),
}

export const catalog = {
  document: `query($team:String!,$teamID:ID!){
    team(id:$team){key name issueCount states(first:100){nodes{${stateFields}}}}
    projectStatuses(first:100){nodes{${stateFields}}}
    newest:issues(first:1,includeArchived:true,orderBy:createdAt,filter:{team:{id:{eq:$teamID}}}){nodes{identifier}}
    issueLabels(first:250,filter:{or:[{team:{id:{eq:$teamID}}},{team:{null:true}}]}){nodes{${labelFields}} ${pageFields}}
    projects(first:100,filter:{accessibleTeams:{some:{id:{eq:$teamID}}}}){nodes{${projectFields}} ${pageFields}}
    users(first:250){nodes{id name displayName email} ${pageFields}}
  }`,
  data: Schema.Struct({
    team: Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      issueCount: Schema.Int,
      states: Schema.Struct({ nodes: Schema.Array(State) }),
    }),
    projectStatuses: Schema.Struct({ nodes: Schema.Array(State) }),
    newest: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ identifier: Schema.String })) }),
    issueLabels: page(Label),
    projects: page(Project),
    users: page(User),
  }),
}

export const moreLabels = {
  document: `query($teamID:ID!,$after:String){
    issueLabels(first:250,after:$after,filter:{or:[{team:{id:{eq:$teamID}}},{team:{null:true}}]}){nodes{${labelFields}} ${pageFields}}
  }`,
  data: Schema.Struct({ issueLabels: page(Label) }),
}

export const moreProjects = {
  document: `query($teamID:ID!,$after:String){
    projects(first:100,after:$after,filter:{accessibleTeams:{some:{id:{eq:$teamID}}}}){nodes{${projectFields}} ${pageFields}}
  }`,
  data: Schema.Struct({ projects: page(Project) }),
}

export const moreUsers = {
  document: `query($after:String){users(first:250,after:$after){nodes{id name displayName email} ${pageFields}}}`,
  data: Schema.Struct({ users: page(User) }),
}

/** Which texts the projects have, and when each changed. The texts themselves are read only when they did. */
export const projectTexts = {
  document: `query($teamID:ID!,$after:String){
    projects(first:50,after:$after,filter:{accessibleTeams:{some:{id:{eq:$teamID}}}}){
      nodes{id url updatedAt documentContent{updatedAt} externalLinks(first:50){nodes{id label url updatedAt}}
        projectUpdates(first:20){nodes{id updatedAt}}} ${pageFields}
    }
  }`,
  data: Schema.Struct({ projects: page(ProjectTexts) }),
}

const inProject = `project{id} issue{identifier project{id}}`
export const documents = {
  document: `query($teamID:ID!,$after:String){
    documents(first:100,after:$after,filter:{or:[
      {project:{accessibleTeams:{some:{id:{eq:$teamID}}}}},{issue:{team:{id:{eq:$teamID}}}},
      {parentDocument:{or:[{project:{accessibleTeams:{some:{id:{eq:$teamID}}}}},{issue:{team:{id:{eq:$teamID}}}}]}}
    ]}){nodes{id title url updatedAt ${inProject} parentDocument{${inProject}}} ${pageFields}}
  }`,
  data: Schema.Struct({ documents: page(Document) }),
}

export const documentTexts = {
  document: `query($ids:[ID!]){documents(first:20,filter:{id:{in:$ids}}){nodes{id content}}}`,
  data: Schema.Struct({
    documents: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, content: optionalText })) }),
  }),
}

export const projectText = {
  document: `query($id:String!){project(id:$id){content
    projectUpdates(first:20){nodes{body health createdAt user{displayName}}}}}`,
  data: Schema.Struct({
    project: Schema.Struct({
      content: optionalText,
      projectUpdates: Schema.Struct({ nodes: Schema.Array(Update) }),
    }),
  }),
}

/** One page of the import, in the order that people gave the issues by hand. */
export const importPage = {
  document: `query($teamID:ID!,$after:String){
    issues(first:50,after:$after,sort:[{manual:{order:Ascending}}],filter:{team:{id:{eq:$teamID}}}){
      nodes{${issueFields} comments(first:50){nodes{${commentFields}} ${pageFields}}} ${pageFields}
    }
  }`,
  data: Schema.Struct({ issues: page(IssueWithComments) }),
}

/** Archiving does not count as an update in Linear, so it is asked for by itself. */
export const changes = {
  document: `query($teamID:ID!,$since:DateTimeOrDuration!,$after:String){
    issues(first:50,after:$after,includeArchived:true,orderBy:updatedAt,
      filter:{team:{id:{eq:$teamID}},or:[{updatedAt:{gt:$since}},{archivedAt:{gt:$since}}]}){
      nodes{${issueFields}} ${pageFields}
    }
  }`,
  data: Schema.Struct({ issues: page(Issue) }),
}

export const changedComments = {
  document: `query($teamID:ID!,$since:DateTimeOrDuration!,$after:String){
    comments(first:100,after:$after,orderBy:updatedAt,filter:{updatedAt:{gt:$since},issue:{team:{id:{eq:$teamID}}}}){
      nodes{${commentFields}} ${pageFields}
    }
  }`,
  data: Schema.Struct({ comments: page(Comment) }),
}

export const issueComments = {
  document: `query($issueID:ID!,$after:String){
    comments(first:100,after:$after,filter:{issue:{id:{eq:$issueID}}}){nodes{${commentFields}} ${pageFields}}
  }`,
  data: Schema.Struct({ comments: page(Comment) }),
}

export const issue = {
  document: `query($id:ID!){issues(first:1,includeArchived:true,filter:{id:{eq:$id}}){
    nodes{${issueFields} comments(first:50){nodes{${commentFields}} ${pageFields}}}
  }}`,
  data: Schema.Struct({ issues: Schema.Struct({ nodes: Schema.Array(IssueWithComments) }) }),
}

const issuePayload = Schema.Struct({ issue: Issue })
export const createIssue = {
  document: `mutation($input:IssueCreateInput!){result:issueCreate(input:$input){issue{${issueFields}}}}`,
  data: Schema.Struct({ result: issuePayload }),
}
export const updateIssue = {
  document: `mutation($id:String!,$input:IssueUpdateInput!){result:issueUpdate(id:$id,input:$input){issue{${issueFields}}}}`,
  data: Schema.Struct({ result: issuePayload }),
}

const done = Schema.Struct({ result: Schema.Struct({ success: Schema.Boolean }) })
export const archiveIssue = {
  document: `mutation($id:String!){result:issueArchive(id:$id){success}}`,
  data: done,
}
export const unarchiveIssue = {
  document: `mutation($id:String!){result:issueUnarchive(id:$id){success}}`,
  data: done,
}
/** Moves an issue to Linear's trash, where it can be restored for 30 days. */
export const deleteIssue = { document: `mutation($id:String!){result:issueDelete(id:$id){success}}`, data: done }
export const linkURL = {
  document: `mutation($issueID:String!,$url:String!){result:attachmentLinkURL(issueId:$issueID,url:$url){success}}`,
  data: done,
}

const commentPayload = Schema.Struct({ result: Schema.Struct({ comment: Schema.Struct({ body: Schema.String }) }) })
export const createComment = {
  document: `mutation($input:CommentCreateInput!){result:commentCreate(input:$input){comment{body}}}`,
  data: commentPayload,
}
export const updateComment = {
  document: `mutation($id:String!,$input:CommentUpdateInput!){result:commentUpdate(id:$id,input:$input){comment{body}}}`,
  data: commentPayload,
}
export const deleteComment = { document: `mutation($id:String!){result:commentDelete(id:$id){success}}`, data: done }

const labelPayload = Schema.Struct({ result: Schema.Struct({ issueLabel: Label }) })
export const createLabel = {
  document: `mutation($input:IssueLabelCreateInput!){result:issueLabelCreate(input:$input){issueLabel{${labelFields}}}}`,
  data: labelPayload,
}
export const updateLabel = {
  document: `mutation($id:String!,$input:IssueLabelUpdateInput!){result:issueLabelUpdate(id:$id,input:$input){issueLabel{${labelFields}}}}`,
  data: labelPayload,
}
/** A retired label stays on the issues that have it and can be brought back in Linear. */
export const retireLabel = { document: `mutation($id:String!){result:issueLabelRetire(id:$id){success}}`, data: done }

const projectPayload = Schema.Struct({ result: Schema.Struct({ project: Project }) })
export const createProject = {
  document: `mutation($input:ProjectCreateInput!){result:projectCreate(input:$input){project{${projectFields}}}}`,
  data: projectPayload,
}
export const updateProject = {
  document: `mutation($id:String!,$input:ProjectUpdateInput!){result:projectUpdate(id:$id,input:$input){project{${projectFields}}}}`,
  data: projectPayload,
}
