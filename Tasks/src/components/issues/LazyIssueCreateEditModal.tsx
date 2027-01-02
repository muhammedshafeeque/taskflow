import { Suspense } from 'react';
import { lazyNamed } from '../../lib/lazyPage';
import type { IssueCreateEditModalProps } from './IssueCreateEditModal';

const Modal = lazyNamed(() => import('./IssueCreateEditModal'), 'IssueCreateEditModal');

/** The new / edit issue dialog, with its rich text editor, loads the first time it opens (AUT-418). */
export function LazyIssueCreateEditModal(props: IssueCreateEditModalProps) {
  if (!props.modal) return null;
  return (
    <Suspense fallback={null}>
      <Modal {...props} />
    </Suspense>
  );
}
