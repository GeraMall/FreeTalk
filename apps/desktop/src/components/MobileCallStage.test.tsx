// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileCallStage, type MobileCallPerson } from './MobileCallStage';

afterEach(cleanup);
const people: MobileCallPerson[] = ['self', 'peer'].map((id, index) => ({
  participant: {
    id,
    name: id === 'self' ? 'Вы' : 'Алексей',
    muted: false,
    connectedAt: index,
    isOwner: !index,
  },
  speaking: false,
  status: 'Слушает',
}));
const camera = {} as MediaStream;
function stage(members = people, direct = true) {
  return (
    <MobileCallStage
      people={members}
      selfId="self"
      direct={direct}
      onActions={vi.fn()}
      renderVideo={({ participant }) => <video data-testid={`video-${participant.id}`} />}
    />
  );
}

describe('mobile direct call presentation', () => {
  it('shows the remote circular avatar for voice and a list after another participant joins', () => {
    const page = render(stage());
    expect(page.container.querySelectorAll('.solo .mobile-call-avatar')).toHaveLength(1);
    expect(page.getByText('Алексей')).toBeTruthy();
    page.rerender(
      stage([
        ...people,
        { ...people[1]!, participant: { ...people[1]!.participant, id: 'third', name: 'Анна' } },
      ]),
    );
    expect(page.container.querySelectorAll('.list .mobile-voice-person')).toHaveLength(3);
  });
  it('starts with the remote camera, keeps both video nodes when swapped, returns to voice on off', () => {
    const cameras = people.map((person) => ({ ...person, camera }));
    const page = render(stage(cameras));
    const selfVideo = page.getByTestId('video-self');
    const remoteVideo = page.getByTestId('video-peer');
    expect(remoteVideo.closest('.main')).toBeTruthy();
    fireEvent.click(page.getByRole('button', { name: 'Раскрытая камера Вы' }));
    expect(selfVideo.closest('.main')).toBeTruthy();
    expect(page.getByTestId('video-peer')).toBe(remoteVideo);
    expect(page.getByTestId('video-self')).toBe(selfVideo);
    page.rerender(stage());
    expect(page.container.querySelector('.mobile-video-stage')).toBeNull();
    expect(page.container.querySelector('.solo')).toBeTruthy();
    page.rerender(stage(cameras));
    expect(page.getByTestId('video-peer').closest('.main')).toBeTruthy();
  });
  it('moves self camera back into PiP when its focused camera stops', () => {
    const page = render(stage(people.map((person) => ({ ...person, camera }))));
    fireEvent.click(page.getByRole('button', { name: 'Раскрытая камера Вы' }));
    page.rerender(stage([people[0]!, { ...people[1]!, camera }]));
    expect(page.getByTestId('video-peer').closest('.main')).toBeTruthy();
    expect(page.container.querySelector('.pip .mobile-call-avatar')).toBeTruthy();
  });
  it('keeps PiP inside stage for keyboard movement and allows keyboard expansion', () => {
    const page = render(stage(people.map((person) => ({ ...person, camera }))));
    const pip = page.getByRole('button', { name: 'Раскрытая камера Вы' });
    for (let i = 0; i < 30; i++) fireEvent.keyDown(pip, { key: 'ArrowLeft' });
    expect(pip.style.getPropertyValue('--pip-x')).toBe('0');
    for (let i = 0; i < 30; i++) fireEvent.keyDown(pip, { key: 'ArrowDown' });
    expect(pip.style.getPropertyValue('--pip-y')).toBe('1');
    fireEvent.keyDown(pip, { key: 'Enter' });
    expect(page.getByTestId('video-self').closest('.main')).toBeTruthy();
  });
});
