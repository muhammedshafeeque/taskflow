/**
 * Board work-in-progress limits and personal board views (AUT-124).
 *
 * A column may have a minimum and a maximum number of cards. Moving a card on a board into a column that is
 * already at its maximum follows the project's rules mode: "enforce" refuses the move, "log" lets it through
 * with a warning. A column is counted the way the board shows it: on a Scrum board, the cards in the moved
 * issue's sprint; on a Kanban board, every issue of the project in the column's statuses.
 */
import mongoose from 'mongoose';
import { Board, type IBoardColumn, type BoardSwimlane } from './board.model';
import { BoardView } from './boardView.model';
import { Issue } from '../issues/issue.model';
import { Project } from '../projects/project.model';
import { ApiError } from '../../utils/ApiError';
import type { BoardViewBody } from './boards.validation';

export interface WipWarning {
  board: string;
  column: string;
  limit: number;
  /** Cards in the column after the move. */
  count: number;
}

const columnStatuses = (c: Pick<IBoardColumn, 'statusId' | 'visibleStatuses'>) =>
  c.visibleStatuses && c.visibleStatuses.length ? c.visibleStatuses : [c.statusId];

/**
 * Checks a status change made on a board against the destination column's maximum. Returns a warning when the
 * column goes over its limit in "log" mode, throws 409 in "enforce" mode, and returns null when within limits.
 */
export async function checkWipOnMove(
  boardId: string,
  issue: { _id: unknown; project: unknown; status?: string; sprint?: unknown },
  toStatus: string
): Promise<WipWarning | null> {
  if (!mongoose.isValidObjectId(boardId)) return null;
  const board = await Board.findById(boardId).select('name type project columns').lean();
  if (!board || String(board.project) !== String(issue.project)) return null;
  const column = board.columns.find((c) => columnStatuses(c).includes(toStatus));
  if (!column || column.wipMax == null) return null;
  const statuses = columnStatuses(column);
  // Moving within the same column doesn't add a card to it.
  if (issue.status && statuses.includes(issue.status)) return null;

  const filter: Record<string, unknown> = { project: issue.project, status: { $in: statuses }, _id: { $ne: issue._id } };
  if (board.type === 'Scrum') {
    if (!issue.sprint) return null; // Scrum boards only show sprint work.
    filter.sprint = issue.sprint;
  }
  const count = (await Issue.countDocuments(filter)) + 1;
  if (count <= column.wipMax) return null;

  const project = await Project.findById(issue.project).select('rulesEnforcementMode').lean();
  const mode = (project as { rulesEnforcementMode?: string } | null)?.rulesEnforcementMode ?? 'enforce';
  if (mode === 'enforce') {
    throw new ApiError(409, `"${column.name}" is at its limit of ${column.wipMax} card${column.wipMax === 1 ? '' : 's'}. Finish or move a card out first.`);
  }
  return { board: board.name, column: column.name, limit: column.wipMax, count };
}

export interface BoardViewResult {
  /** What this person sees: their own choice, else the board's default. */
  swimlane: BoardSwimlane;
  boardSwimlane: BoardSwimlane;
  /** Their own choice, or null when they follow the board. */
  mine: BoardSwimlane | null;
  collapsedLanes: string[];
}

export async function getView(boardId: string, userId: string): Promise<BoardViewResult | null> {
  const board = await Board.findById(boardId).select('swimlane').lean();
  if (!board) return null;
  const view = await BoardView.findOne({ board: boardId, user: userId }).lean();
  const boardSwimlane = (board.swimlane ?? 'none') as BoardSwimlane;
  const mine = (view?.swimlane ?? null) as BoardSwimlane | null;
  return { swimlane: mine ?? boardSwimlane, boardSwimlane, mine, collapsedLanes: view?.collapsedLanes ?? [] };
}

export async function saveView(boardId: string, userId: string, input: BoardViewBody): Promise<BoardViewResult | null> {
  if (!(await Board.exists({ _id: boardId }))) return null;
  const set: Record<string, unknown> = {};
  if (input.swimlane !== undefined) set.swimlane = input.swimlane;
  if (input.collapsedLanes !== undefined) set.collapsedLanes = [...new Set(input.collapsedLanes)];
  await BoardView.findOneAndUpdate({ board: boardId, user: userId }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true });
  return getView(boardId, userId);
}
