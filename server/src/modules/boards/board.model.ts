import mongoose, { Document, Schema } from 'mongoose';

export type BoardType = 'Kanban' | 'Scrum';
/** How a board groups its cards into rows (AUT-124). */
export type BoardSwimlane = 'none' | 'assignee' | 'parent' | 'priority';
export const BOARD_SWIMLANES: BoardSwimlane[] = ['none', 'assignee', 'parent', 'priority'];

export interface IBoardColumn {
  name: string;
  statusId: string;
  /** Additional statuses that should be displayed in this column (optional). */
  visibleStatuses?: string[];
  order: number;
  /** Work-in-progress limits (AUT-124): fewer cards than wipMin or more than wipMax is flagged. */
  wipMin?: number | null;
  wipMax?: number | null;
}

export interface IBoard extends Document {
  name: string;
  type: BoardType;
  project: mongoose.Types.ObjectId;
  columns: IBoardColumn[];
  /** Default swimlanes for everyone; each person may override it for themselves. */
  swimlane: BoardSwimlane;
  createdAt: Date;
  updatedAt: Date;
}

const boardColumnSchema = new Schema<IBoardColumn>(
  {
    name: { type: String, required: true },
    statusId: { type: String, required: true },
    visibleStatuses: { type: [String], default: [] },
    order: { type: Number, required: true, default: 0 },
    wipMin: { type: Number, min: 0, default: null },
    wipMax: { type: Number, min: 1, default: null },
  },
  { _id: false }
);

const boardSchema = new Schema<IBoard>(
  {
    name: { type: String, required: true },
    type: { type: String, enum: ['Kanban', 'Scrum'], required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    columns: { type: [boardColumnSchema], default: [] },
    swimlane: { type: String, enum: BOARD_SWIMLANES, default: 'none' },
  },
  { timestamps: true }
);

boardSchema.index({ project: 1 });

export const Board = mongoose.model<IBoard>('Board', boardSchema);
