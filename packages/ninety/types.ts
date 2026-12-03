// Hand-written from Ninety's public API spec, only the shapes the adapter uses.
// Dates are ISO 8601 strings. Ids are exposed as `id`; the client normalizes the
// `_id` that some responses use.

// Comment on a to-do: CommentResponseDTO.
export interface NinetyComment {
  userId: string;
  text: string;
  createdDate: string;
  editedDate?: string;
  mentionedUserIds?: string[];
}

// Single to-do: TodoResponseDTO, plus the summary-only fields a read may carry.
export interface NinetyTodo {
  id: string;
  title: string;
  description?: string;
  dueDate?: string | null;
  isPersonal: boolean;
  completed: boolean;
  archived: boolean;
  teamId?: string | null;
  teamName?: string | null;
  userId: string;
  companyId: string;
  createdDate: string;
  updatedDate: string;
  comments?: NinetyComment[];
  // Not in the spec's TodoResponseDTO; tolerated if a response carries them.
  completedDate?: string | null;
  milestoneId?: string | null;
  repeat?: NinetyRepeat | null;
}

// The repeat enum of TodoSummaryResponseDTO.
export type NinetyRepeat = "Don't repeat" | "Daily" | "Weekly" | "Monthly" | "Quarterly" | "Annual";

// List row: TodoSummaryResponseDTO.
export interface NinetyTodoSummary {
  id: string;
  companyId: string;
  teamId?: string | null;
  userId: string;
  title: string;
  description?: string | null;
  dueDate?: string | null;
  ownerFirstName?: string | null;
  ownerLastName?: string | null;
  teamName?: string | null;
  originalDueDate?: string | null;
  dueDateChanged?: boolean;
  completed?: boolean;
  archived?: boolean;
  deleted?: boolean;
  createdDate?: string | null;
  completedDate?: string | null;
  archivedDate?: string | null;
  deletedDate?: string | null;
  repeat?: NinetyRepeat | null;
  seriesId?: string | null;
  milestoneId?: string | null;
}

// Query string of the to-do list: GetTodosQueryDTO.
export interface GetTodosQuery {
  teamId?: string;
  sort?: string;
  order?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  isPersonal?: boolean;
  completed?: boolean;
  archived?: boolean;
  searchText?: string;
  title?: string;
  userIds?: string[];
  dueDateFrom?: string;
  dueDateTo?: string;
}

// Body of a to-do update: UpdateTodoDTO, narrowed to the fields the adapter writes.
export interface UpdateTodo {
  title?: string;
  description?: string;
  dueDate?: string;
  completed?: boolean;
  archived?: boolean;
}

// Team: TeamResponseDTO (`_id` in the spec, exposed as `id`).
export interface NinetyTeam {
  id: string;
  name: string;
}

// User: UserResponseDTO.
export interface NinetyUser {
  id: string;
  primaryEmail?: string;
  firstName?: string;
  lastName?: string;
  role?: string;
  teamIds: string[];
}

// Rock status: RockStatusCode.
export type NinetyRockStatus = "OFF_TRACK" | "ON_TRACK" | "DONE" | "CANCELED" | "DRAFT";

// Rock: RockResponseDTO (`_id` in the spec, exposed as `id`).
export interface NinetyRock {
  id: string;
  userId: string;
  teamId: string;
  companyId: string;
  title: string;
  description?: string;
  archived: boolean;
  deleted: boolean;
  completed: boolean;
  dueDate: string;
  statusCode: NinetyRockStatus;
  completedDate?: string;
  updatedAt?: string;
  milestones?: NinetyMilestone[];
}

// Milestone: MilestoneResponseDTO (`_id` and `ownedByUserId` in the spec, exposed as `id` and `userId`).
export interface NinetyMilestone {
  id: string;
  rockId: string;
  companyId: string;
  teamId: string;
  userId: string;
  title: string;
  description?: string;
  dueDate: string;
  isDone: boolean;
  isDeleted: boolean;
  completedDate?: string;
}
