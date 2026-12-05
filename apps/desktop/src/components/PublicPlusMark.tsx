import { Plus } from 'lucide-react';
import './plus-mark.css';

/** Public profile status comes from the server; billing details stay private. */
export function PublicPlusMark({ active }: { active?: boolean }) {
  if (!active) return null;
  return (
    <span className="plus-user-mark" title="Trlka Plus" aria-label="Trlka Plus">
      <Plus size={10} strokeWidth={3} aria-hidden="true" />
      <b>Plus</b>
    </span>
  );
}
