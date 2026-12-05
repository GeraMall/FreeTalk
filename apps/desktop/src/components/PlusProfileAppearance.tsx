import { PublicPlusMark } from './PublicPlusMark';
import './plus-profile.css';

export function PlusProfileAtmosphere() {
  return (
    <span className="profile-plus-atmosphere" aria-hidden="true">
      <span className="profile-plus-light profile-plus-light-warm" />
      <span className="profile-plus-light profile-plus-light-soft" />
    </span>
  );
}

export function PlusProfileCover() {
  return (
    <>
      <span className="profile-plus-cover-sheen" aria-hidden="true" />
      <span className="profile-plus-tag">
        <span aria-hidden="true">Trlka</span>
        <PublicPlusMark active />
      </span>
    </>
  );
}
