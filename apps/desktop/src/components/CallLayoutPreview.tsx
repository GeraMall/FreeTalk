import { useEffect, useState } from 'react';
import type { ComponentProps } from 'react';
import { RoomView } from './RoomView';
import { defaultSettings } from '../lib/settings';

const noop = () => {};
const people = [
  { id: 'preview-self', name: 'Вы', muted: false, isOwner: true, connectedAt: 1 },
  { id: 'preview-peer', name: 'Алексей', muted: false, isOwner: false, connectedAt: 2 },
  { id: 'preview-third', name: 'Анна', muted: false, isOwner: false, connectedAt: 3 },
];

// Deliberately isolated, synthetic local media. Only present in dev or explicit
// design-preview builds; never authenticates, connects or uses a real camera.
export default function CallLayoutPreview() {
  const query = new URLSearchParams(location.search);
  const [mode, setMode] = useState(query.get('call-mode') ?? 'voice');
  const [muted, setMuted] = useState(false);
  const [stream, setStream] = useState<MediaStream>();
  const [chat, setChat] = useState(false);
  const [landscape, setLandscape] = useState(false);
  const frame = query.has('call-preview-frame');
  useEffect(() => {
    if (!frame) return;
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 960;
    const ctx = canvas.getContext('2d')!;
    const draw = () => {
      const gradient = ctx.createLinearGradient(0, 0, 720, 960);
      gradient.addColorStop(0, '#1b384c');
      gradient.addColorStop(1, '#63849b');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 720, 960);
      ctx.fillStyle = '#e2cbb7';
      ctx.beginPath();
      ctx.arc(360, 350, 115, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#293750';
      ctx.beginPath();
      ctx.ellipse(360, 780, 240, 290, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#d9e8ef';
      ctx.font = '26px sans-serif';
      ctx.fillText('Пример видео · ' + new Date().toLocaleTimeString(), 34, 920);
    };
    draw();
    const timer = setInterval(draw, 250);
    const media = canvas.captureStream(4);
    setStream(media);
    return () => {
      clearInterval(timer);
      media.getTracks().forEach((track) => track.stop());
    };
  }, [frame]);

  if (!frame)
    return (
      <div
        style={{
          height: '100dvh',
          display: 'grid',
          gridTemplateRows: 'auto 1fr',
          gap: 16,
          padding: 20,
          overflow: 'auto',
        }}
      >
        <header style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <strong>TRLKA · Мобильные звонки</strong>
          {Object.entries({
            voice: 'Голос',
            video: 'Камеры',
            self: 'Своя камера',
            group: 'Участники',
          }).map(([value, label]) => (
            <button key={value} onClick={() => setMode(value)} className="secondary-button">
              {label}
            </button>
          ))}
          <button className="secondary-button" onClick={() => setLandscape((value) => !value)}>
            Повернуть
          </button>
          <small>Локальный предпросмотр интерфейса</small>
        </header>
        <iframe
          title="Предпросмотр мобильного звонка"
          src={`?call-preview-frame&embedded&call-mode=${mode}`}
          style={{
            width: landscape ? 700 : 390,
            height: landscape ? 390 : 760,
            maxWidth: '100%',
            maxHeight: '100%',
            justifySelf: 'center',
            borderRadius: 24,
            border: '1px solid #34445b',
            background: '#07111c',
          }}
        />
      </div>
    );
  const camera = mode === 'video' || mode === 'self';
  const group = mode === 'group';
  const props: ComponentProps<typeof RoomView> = {
    conversation: true,
    conversationType: group ? 'group' : 'direct',
    conversationHidden: true,
    roomId: 'PREVIEW12345',
    selfId: people[0]!.id,
    participants: group ? people : people.slice(0, 2),
    peerState: Object.fromEntries(
      people
        .slice(1)
        .map((person) => [person.id, { connection: 'connected', speaking: false, hasAudio: true }]),
    ),
    localSpeaking: false,
    localVideo: {
      source: camera ? 'camera' : 'none',
      cameraEnabled: camera,
      screenEnabled: false,
      screenAudioEnabled: false,
      cameraStream: camera ? stream : undefined,
    },
    remoteVideos: mode === 'video' ? { [people[1]!.id]: { camera: stream } } : {},
    videoBusy: false,
    muted,
    roomStartedAt: Date.now() - 65000,
    reactions: [],
    roomChatMessages: [],
    screenFocusMode: false,
    signalingState: 'connected',
    reconnectAttempt: 0,
    settings: defaultSettings(),
    inviteCopied: false,
    turnAvailable: true,
    recordingState: { phase: 'idle' },
    recordingBannerMessage: '',
    devices: { inputs: [], outputs: [], cameras: [] },
    onCopyInvite: noop,
    onMute: () => setMuted((value) => !value),
    onCamera: () => setMode(camera ? 'voice' : 'video'),
    onInputDevice: noop,
    onOutputDevice: noop,
    onCameraDevice: noop,
    onCameraBackground: noop,
    onScreen: noop,
    onReaction: noop,
    onRoomChatSend: () => true,
    onScreenFocusChange: noop,
    onSettings: noop,
    onRecording: noop,
    onRecordingBannerClose: noop,
    onLeave: () => setMode('voice'),
    onPeerVolume: noop,
    onScreenVolume: noop,
    onPeerMute: noop,
    onModerationMute: noop,
    onOpenConversationChat: () => setChat(true),
  };
  return (
    <div
      className={`mobile-conversation-call-workspace mobile-${group ? 'group' : 'direct'}-call-workspace call-expanded`}
      style={{ height: '100dvh' }}
    >
      <div
        hidden={query.has('embedded')}
        style={{
          position: 'fixed',
          zIndex: 1000,
          top: 38,
          left: 12,
          right: 12,
          display: query.has('embedded') ? 'none' : 'flex',
          justifyContent: 'center',
          gap: 4,
        }}
      >
        {Object.entries({ voice: 'Голос', video: 'Камеры', self: 'Своя', group: 'Трое' }).map(
          ([value, label]) => (
            <button
              key={value}
              onClick={() => setMode(value)}
              style={{ padding: '8px 10px', fontSize: 12 }}
            >
              {label}
            </button>
          ),
        )}
      </div>
      <RoomView {...props} />
      {chat && (
        <aside
          style={{
            position: 'fixed',
            zIndex: 1100,
            inset: '45% 8px 8px',
            background: '#142031',
            padding: 24,
            borderRadius: 18,
          }}
        >
          <button onClick={() => setChat(false)}>Вернуться в звонок</button>
          <p>Переписка во время звонка</p>
          <input aria-label="Сообщение" placeholder="Написать сообщение…" />
        </aside>
      )}
    </div>
  );
}
