import mongoose, { Document, Schema } from 'mongoose';
import { BOARD_SWIMLANES, type BoardSwimlane } from './board.model';

/** One person's own view of a board (AUT-124): their swimlane choice over the board's default, and collapsed lanes. */
export interface IBoardView extends Document {
  board: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  /** null = follow the board's default. */
  swimlane: BoardSwimlane | null;
  collapsedLanes: string[];
  createdAt: Date;
  updatedAt: Date;
}

const boardViewSchema = new Schema<IBoardView>(
  {
    board: { type: Schema.Types.ObjectId, ref: 'Board', required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    swimlane: { type: String, enum: [...BOARD_SWIMLANES, null], default: null },
    collapsedLanes: { type: [String], default: [] },
  },
  { timestamps: true }
);

boardViewSchema.index({ board: 1, user: 1 }, { unique: true });

export const BoardView = mongoose.model<IBoardView>('BoardView', boardViewSchema);
