import { useEffect, useReducer } from 'react';
import type { LocalVideoState } from './video-manager';

export function liveVideoStream(stream?: MediaStream) {
  if (!stream) return undefined;
  return stream.getVideoTracks().some((track) => track.readyState === 'live') ? stream : undefined;
}

// Tracks may end without a new React state object (camera unplugged, remote track
// removed). Geometry must follow live tracks, not the last non-null stream.
export function useLiveCallMedia(
  local: LocalVideoState,
  remote: Record<string, Partial<Record<'camera' | 'screen', MediaStream>>>,
) {
  const [revision, update] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const streams = new Set(
      [
        local.cameraStream,
        local.screenStream,
        ...Object.values(remote).flatMap(Object.values),
      ].filter((stream): stream is MediaStream => Boolean(stream)),
    );
    const tracks = new Set([...streams].flatMap((stream) => stream.getVideoTracks()));
    for (const stream of streams) {
      stream.addEventListener('removetrack', update);
      stream.addEventListener('addtrack', update);
      stream.addEventListener('inactive', update);
    }
    for (const track of tracks) track.addEventListener('ended', update);
    return () => {
      for (const stream of streams) {
        stream.removeEventListener('removetrack', update);
        stream.removeEventListener('addtrack', update);
        stream.removeEventListener('inactive', update);
      }
      for (const track of tracks) track.removeEventListener('ended', update);
    };
  }, [local.cameraStream, local.screenStream, remote, revision]);
  return {
    local: {
      camera: local.cameraEnabled ? liveVideoStream(local.cameraStream) : undefined,
      screen: local.screenEnabled ? liveVideoStream(local.screenStream) : undefined,
    },
    remote: Object.fromEntries(
      Object.entries(remote).map(([id, media]) => [
        id,
        {
          camera: liveVideoStream(media.camera),
          screen: liveVideoStream(media.screen),
        },
      ]),
    ),
  };
}
