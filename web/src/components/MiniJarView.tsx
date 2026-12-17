import React from 'react';
import { Bell, Maximize2, MessageCircle } from 'lucide-react';
import type { CompanionStats } from '../lib/api';
import { MarimoOrb, type MarimoOrbState } from './MarimoOrb';

export type TimeOfDayMood = 'morning' | 'day' | 'evening' | 'night';

export function getTimeOfDayMood(date = new Date()): TimeOfDayMood {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 17) return 'day';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

interface MiniJarViewProps {
  orbState: MarimoOrbState;
  dueCount: number;
  connected: boolean;
  stats: CompanionStats | null;
  timeOfDay: TimeOfDayMood;
  onExpand: () => void;
}

export const MiniJarView: React.FC<MiniJarViewProps> = ({
  orbState,
  dueCount,
  connected,
  stats,
  timeOfDay,
  onExpand
}) => {
  const statusLabel = !connected
    ? 'Sleepy (offline)'
    : dueCount > 0
      ? `${dueCount} reminder${dueCount === 1 ? '' : 's'} due`
      : orbState === 'thinking'
        ? 'Thinking...'
        : timeOfDay === 'night'
          ? 'Quiet night'
          : timeOfDay === 'morning'
            ? 'Morning light'
            : 'Resting calmly';

  const milestoneTitle = stats
    ? `Day ${stats.daysActive || 1} · ${stats.totalNotes} notes · ${stats.memoryFactsCount} pinned`
    : undefined;

  return (
    <div className={`mini-jar-shell time-${timeOfDay}`}>
      <div className="mini-jar-glass" onDoubleClick={onExpand}>
        {/* Top glass rim + native drag handle */}
        <div
          className="mini-jar-rim"
          data-tauri-drag-region
          title="Drag jar · Double-click to open chat"
        >
          <span className="mini-jar-drag-pill" data-tauri-drag-region />
        </div>

        {/* Floating expand button on hover */}
        <button
          type="button"
          className="mini-jar-expand-btn"
          onClick={onExpand}
          title="Expand to My Marimo chat"
          aria-label="Expand to My Marimo chat"
        >
          <Maximize2 size={12} />
        </button>

        {/* Due reminder pill */}
        {dueCount > 0 && (
          <button
            type="button"
            className="mini-jar-due-pill"
            onClick={onExpand}
            title={`${dueCount} reminder${dueCount === 1 ? '' : 's'} due`}
          >
            <Bell size={10} />
            <span>{dueCount}</span>
          </button>
        )}

        {/* Water + ambient bubbles + interactive moss ball */}
        <div className="mini-jar-water">
          <span className="jar-bubble b1" aria-hidden="true" />
          <span className="jar-bubble b2" aria-hidden="true" />
          <span className="jar-bubble b3" aria-hidden="true" />

          <div className="mini-jar-moss-wrap">
            <MarimoOrb
              state={orbState}
              hasDue={dueCount > 0}
              size={76}
              interactive={true}
              titleSuffix={milestoneTitle}
            />
          </div>

          <div className="mini-jar-pebbles" aria-hidden="true">
            <span className="pebble p1" />
            <span className="pebble p2" />
            <span className="pebble p3" />
          </div>
        </div>

        <button
          type="button"
          className="mini-jar-footer"
          onClick={onExpand}
          title="Open chat"
        >
          <MessageCircle size={11} />
          <span>{statusLabel}</span>
        </button>
      </div>
    </div>
  );
};
