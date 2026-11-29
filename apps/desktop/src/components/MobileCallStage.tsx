import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Participant } from '@freetalk/protocol';
import { MicOff, MoreHorizontal } from 'lucide-react';
import { t } from '../lib/app-language';
import { CachedMediaImage } from './CachedMedia';
import './mobile-call-stage.css';

export interface MobileCallPerson {
  participant: Participant;
  camera?: MediaStream;
  speaking: boolean;
  status: string;
  pending?: boolean;
}

export function MobileCallStage({
  people,
  selfId,
  direct,
  renderVideo,
  onActions,
}: {
  people: MobileCallPerson[];
  selfId: string;
  direct: boolean;
  renderVideo(person: MobileCallPerson): ReactNode;
  onActions(id: string, anchor: HTMLButtonElement): void;
}) {
  const [preferredMain, setPreferredMain] = useState<string>();
  const [position, setPosition] = useState({ x: 1, y: 1 });
  const stageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<
    | {
        pointer: number;
        x: number;
        y: number;
        left: number;
        top: number;
        width: number;
        height: number;
        moved: boolean;
      }
    | undefined
  >(undefined);
  const suppressClick = useRef(false);
  const hasCamera = people.some((person) => person.camera);
  const pair = direct && people.length <= 2;
  const remote = people.find((person) => person.participant.id !== selfId);
  const fallback = remote ?? people[0];
  const preferred = people.find(
    (person) => person.participant.id === preferredMain && person.camera,
  );
  const main = preferred ?? fallback;
  const video = pair && hasCamera;
  // A previous self-focus must not survive a camera-off or a group/solo transition.
  useEffect(() => {
    if (!video || !preferred) setPreferredMain(undefined);
  }, [video, preferred]);

  const avatar = (person: MobileCallPerson) => (
    <span className={`mobile-call-avatar${person.speaking ? ' speaking' : ''}`}>
      {person.participant.avatar ? (
        <CachedMediaImage src={person.participant.avatar} alt="" />
      ) : (
        person.participant.name.slice(0, 1).toLocaleUpperCase()
      )}
    </span>
  );
  const identity = (person: MobileCallPerson) => (
    <span className="mobile-call-identity">
      <strong>{person.participant.name}</strong>
      <small>{person.participant.id === selfId ? t('вы') : t(person.status)}</small>
    </span>
  );

  if (!main) return null;
  if (!video) {
    return (
      <div className={`mobile-voice-stage ${pair ? 'solo' : 'list'}`} role="list">
        {(pair ? [main] : people).map((person) => (
          <article className="mobile-voice-person" role="listitem" key={person.participant.id}>
            {avatar(person)}
            {identity(person)}
            {person.participant.muted && <MicOff size={18} aria-label={t('Микрофон выключен')} />}
            {person.participant.id !== selfId && !person.pending && (
              <button
                type="button"
                className="mobile-call-person-actions"
                aria-label={t('Управление участником {p0}', { p0: person.participant.name })}
                onClick={(event) => onActions(person.participant.id, event.currentTarget)}
              >
                <MoreHorizontal size={20} />
              </button>
            )}
          </article>
        ))}
      </div>
    );
  }

  return (
    <div className="mobile-video-stage" ref={stageRef} aria-label={t('Видеозвонок')}>
      {people.map((person) => {
        const focused = person.participant.id === main.participant.id;
        const swap = () => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          if (!focused) setPreferredMain(person.participant.id);
        };
        return (
          <div
            key={person.participant.id}
            className={`mobile-video-person ${focused ? 'main' : 'pip'}${person.camera ? ' has-camera' : ''}`}
            data-participant-id={person.participant.id}
            style={
              focused
                ? undefined
                : ({ '--pip-x': position.x, '--pip-y': position.y } as CSSProperties)
            }
            role={focused ? 'group' : 'button'}
            tabIndex={focused ? undefined : 0}
            aria-label={
              focused
                ? person.participant.name
                : t('Раскрытая камера {p0}', { p0: person.participant.name })
            }
            onClick={swap}
            onKeyDown={(event) => {
              if (focused) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                suppressClick.current = false;
                swap();
              }
              const movement: Record<string, [number, number]> = {
                ArrowLeft: [-0.1, 0],
                ArrowRight: [0.1, 0],
                ArrowUp: [0, -0.1],
                ArrowDown: [0, 0.1],
              };
              const delta = movement[event.key];
              if (!delta) return;
              event.preventDefault();
              setPosition((current) => ({
                x: Math.max(0, Math.min(1, current.x + delta[0])),
                y: Math.max(0, Math.min(1, current.y + delta[1])),
              }));
            }}
            onPointerDown={(event) => {
              if (focused || event.button !== 0) return;
              const stage = stageRef.current?.getBoundingClientRect();
              const tile = event.currentTarget.getBoundingClientRect();
              if (!stage) return;
              suppressClick.current = false;
              drag.current = {
                pointer: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                left: tile.left - stage.left - 12,
                top: tile.top - stage.top - 12,
                width: Math.max(1, stage.width - tile.width - 24),
                height: Math.max(
                  1,
                  stage.height -
                    tile.height -
                    24 -
                    (parseFloat(getComputedStyle(stageRef.current!).paddingBottom) || 0),
                ),
                moved: false,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const state = drag.current;
              if (!state || state.pointer !== event.pointerId) return;
              const dx = event.clientX - state.x;
              const dy = event.clientY - state.y;
              if (Math.hypot(dx, dy) > 6) state.moved = true;
              if (!state.moved) return;
              setPosition({
                x: Math.max(0, Math.min(1, (state.left + dx) / state.width)),
                y: Math.max(0, Math.min(1, (state.top + dy) / state.height)),
              });
            }}
            onPointerUp={() => {
              suppressClick.current = Boolean(drag.current?.moved);
              drag.current = undefined;
            }}
            onPointerCancel={() => {
              suppressClick.current = true;
              drag.current = undefined;
            }}
          >
            {person.camera ? renderVideo(person) : avatar(person)}
            {identity(person)}
          </div>
        );
      })}
    </div>
  );
}
