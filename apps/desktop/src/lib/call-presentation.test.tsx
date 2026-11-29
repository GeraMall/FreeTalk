// @vitest-environment jsdom
import { act, renderHook, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useLiveCallMedia } from './call-presentation';
import type { LocalVideoState } from './video-manager';

afterEach(cleanup);
const idle: LocalVideoState = {
  source: 'none',
  cameraEnabled: false,
  screenEnabled: false,
  screenAudioEnabled: false,
};
function media() {
  const track = Object.assign(new EventTarget(), { readyState: 'live' });
  const tracks = [track];
  const stream = Object.assign(new EventTarget(), { getVideoTracks: () => tracks });
  return { track, tracks, stream: stream as unknown as MediaStream };
}

describe('call presentation follows active media', () => {
  it('clears ended remote camera without requiring a signaling update', () => {
    const camera = media();
    const screen = media();
    const remote = { peer: { camera: camera.stream, screen: screen.stream } };
    const { result } = renderHook(() => useLiveCallMedia(idle, remote));
    expect(result.current.remote.peer.camera).toBe(camera.stream);
    act(() => {
      camera.track.readyState = 'ended';
      camera.track.dispatchEvent(new Event('ended'));
    });
    expect(result.current.remote.peer.camera).toBeUndefined();
    expect(result.current.remote.peer.screen).toBe(screen.stream);
  });
  it('returns to voice when the last camera track is removed and handles replacement ending', () => {
    const camera = media();
    const remote = { peer: { camera: camera.stream } };
    const { result } = renderHook(() => useLiveCallMedia(idle, remote));
    act(() => {
      camera.tracks.length = 0;
      camera.stream.dispatchEvent(new Event('removetrack'));
    });
    expect(result.current.remote.peer.camera).toBeUndefined();
    const replacement = media().track;
    act(() => {
      camera.tracks.push(replacement);
      camera.stream.dispatchEvent(new Event('addtrack'));
    });
    expect(result.current.remote.peer.camera).toBe(camera.stream);
    act(() => {
      replacement.readyState = 'ended';
      replacement.dispatchEvent(new Event('ended'));
    });
    expect(result.current.remote.peer.camera).toBeUndefined();
  });
  it('does not keep a local camera tile from a stale stream after camera is disabled', () => {
    const camera = media();
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useLiveCallMedia({ ...idle, cameraEnabled: enabled, cameraStream: camera.stream }, {}),
      { initialProps: { enabled: true } },
    );
    expect(result.current.local.camera).toBe(camera.stream);
    rerender({ enabled: false });
    expect(result.current.local.camera).toBeUndefined();
  });
});
