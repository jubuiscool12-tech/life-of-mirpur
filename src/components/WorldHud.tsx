import React, { useRef, useState } from 'react';
import {
  Camera,
  Car,
  Layers,
  Map as MapIcon,
  Maximize2,
  RotateCcw,
  Settings2,
  Sun,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { TextureQuality } from '../three/textures';
import { CITY_THEMES } from '../three/themes';
import type { CameraMode, MovementMode, ThemeId } from '../types/world';

export interface WorldHudStats {
  x: number;
  z: number;
  speedKmh: number;
  fps: number;
  stamina: number;
  health: number;
  nearCar: boolean;
  nearCarLabel: string;
  activeCarLabel: string;
  toastText: string;
  toastSeq: number;
}

interface WorldHudProps {
  themeId: ThemeId;
  onThemeChange: (id: ThemeId) => void;
  movementMode: MovementMode;
  onToggleVehicle: () => void;
  onHorn: () => void;
  cameraMode: CameraMode;
  onCameraModeChange: (mode: CameraMode) => void;
  textureQuality: TextureQuality;
  onTextureQualityChange: (q: TextureQuality) => void;
  shadowsEnabled: boolean;
  onToggleShadows: () => void;
  muted: boolean;
  onToggleMute: () => void;
  onResetSpawn: () => void;
  radarCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  radarSize: number;
  onOpenMap: () => void;
  onJoystickChange: (jx: number, jy: number) => void;
  onTouchSprintChange: (pressed: boolean) => void;
  onTouchJumpChange: (pressed: boolean) => void;
  dataSource: 'local-geojson' | 'overpass' | 'fallback';
  featureCounts: Record<string, number>;
  stats: WorldHudStats;
}

const LEGEND_ITEMS: Array<{ key: string; label: string; color: string }> = [
  { key: 'hospital', label: 'Hospital', color: '#dc2626' },
  { key: 'school', label: 'School', color: '#d97742' },
  { key: 'tin_shed', label: 'Tin Shed', color: '#7e93a8' },
  { key: 'commercial', label: 'Commercial', color: '#f2c9a5' },
  { key: 'residential_apt', label: 'Residential', color: '#dce7df' },
  { key: 'canal_water', label: 'Canal', color: '#1e7e98' },
  { key: 'bridge', label: 'Bridge', color: '#9ca3af' },
  { key: 'park', label: 'Park', color: '#4d9954' },
];

const THEME_OPTIONS: ThemeId[] = ['day', 'market', 'dusk'];

export const WorldHud: React.FC<WorldHudProps> = ({
  themeId,
  onThemeChange,
  movementMode,
  onToggleVehicle,
  onHorn,
  cameraMode,
  onCameraModeChange,
  textureQuality,
  onTextureQualityChange,
  shadowsEnabled,
  onToggleShadows,
  muted,
  onToggleMute,
  onResetSpawn,
  radarCanvasRef,
  radarSize,
  onOpenMap,
  onJoystickChange,
  onTouchSprintChange,
  onTouchJumpChange,
  dataSource,
  featureCounts,
  stats,
}) => {
  const theme = CITY_THEMES[themeId];
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const joyRef = useRef<HTMLDivElement | null>(null);
  const [joyKnob, setJoyKnob] = useState({ x: 0, y: 0, active: false });

  const sourceLabel =
    dataSource === 'overpass'
      ? 'OSM Live'
      : dataSource === 'local-geojson'
        ? 'OSM Local'
        : 'Fallback';
  const sourceBadgeClass =
    dataSource === 'overpass'
      ? 'border-emerald-500/50 text-emerald-300'
      : dataSource === 'local-geojson'
        ? 'border-sky-400/50 text-sky-300'
        : 'border-amber-400/50 text-amber-300';

  const updateJoystick = (clientX: number, clientY: number) => {
    const el = joyRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const maxR = rect.width * 0.38;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    setJoyKnob({ x: dx, y: dy, active: true });
    onJoystickChange(dx / maxR, dy / maxR);
  };

  const resetJoystick = () => {
    setJoyKnob({ x: 0, y: 0, active: false });
    onJoystickChange(0, 0);
  };

  const inVehicle = movementMode === 'vehicle';

  return (
    <div className="pointer-events-none fixed inset-0 z-10 select-none">
      {/* Top-Left Compact OSM Source Badge + Collapsible Legend (NO map selector UI) */}
      <div className="fixed top-3 left-3 sm:top-5 sm:left-5 flex flex-col items-start gap-1.5">
        <div className="flex items-center gap-1.5">
          <span
            className={`rounded-lg border bg-slate-950/85 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider shadow-md ${sourceBadgeClass}`}
          >
            {sourceLabel}
          </span>
          <button
            type="button"
            onClick={() => setLegendOpen((o) => !o)}
            aria-label="Toggle map legend"
            className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/85 px-2 py-1 text-[10px] font-semibold text-slate-200 shadow-md transition-colors hover:bg-slate-900 cursor-pointer"
          >
            <Layers className="h-3 w-3 text-slate-300" />
            <span>Legend</span>
          </button>
        </div>

        {legendOpen && (
          <div className="pointer-events-auto w-44 rounded-xl border border-slate-800/90 bg-slate-950/92 p-2.5 text-slate-100 shadow-xl">
            <div className="grid grid-cols-1 gap-1">
              {LEGEND_ITEMS.map((item) => {
                const count = featureCounts[item.key] || 0;
                return (
                  <div
                    key={item.key}
                    className="flex items-center justify-between text-[11px]"
                  >
                    <span className="flex items-center gap-2 text-slate-200">
                      <span
                        className="inline-block h-2.5 w-2.5 rounded-[3px] border border-white/20"
                        style={{ backgroundColor: item.color }}
                      />
                      {item.label}
                    </span>
                    <span className="font-mono-tabular text-[10px] text-slate-400">
                      {count}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Top-Right Open-World Map Access + Mute */}
      <div className="fixed top-3 right-3 sm:top-5 sm:right-5 flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenMap}
          aria-label="Open full map"
          title="Open Map (Tab / G)"
          className="pointer-events-auto inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-950/88 px-3 text-xs font-semibold text-slate-100 shadow-lg transition-colors hover:bg-slate-900 cursor-pointer"
        >
          <MapIcon className="h-3.5 w-3.5 text-sky-400" />
          <span>Map</span>
        </button>
        <button
          type="button"
          onClick={onToggleMute}
          aria-label={muted ? 'Unmute audio' : 'Mute audio'}
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
          className="pointer-events-auto flex h-9 w-9 items-center justify-center rounded-xl border border-slate-700/80 bg-slate-950/85 text-slate-200 shadow-lg transition-colors hover:bg-slate-900 cursor-pointer"
        >
          {muted ? (
            <VolumeX className="h-4 w-4 text-slate-400" />
          ) : (
            <Volume2 className="h-4 w-4 text-emerald-400" />
          )}
        </button>
      </div>

      {/* Brief floating status popup (e.g. location jump) */}
      {stats.toastText && (
        <div
          key={stats.toastSeq}
          className="fixed top-16 left-1/2 -translate-x-1/2 rounded-xl border border-sky-400/50 bg-slate-950/90 px-4 py-1.5 text-xs sm:text-sm font-bold tracking-tight text-sky-200 shadow-xl"
        >
          {stats.toastText}
        </div>
      )}

      {/* Contextual Enter/Exit Car Prompt (bottom-center) */}
      {(inVehicle || stats.nearCar) && (
        <div className="pointer-events-auto fixed bottom-6 left-1/2 -translate-x-1/2 hidden sm:block">
          <button
            type="button"
            onClick={onToggleVehicle}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700/80 bg-slate-950/88 px-3.5 py-1.5 text-xs font-medium text-slate-100 shadow-md cursor-pointer transition-colors hover:bg-slate-900"
          >
            <Car className="h-3.5 w-3.5 text-amber-400" />
            <span>
              {inVehicle
                ? `Exit ${stats.activeCarLabel}`
                : `Enter ${stats.nearCarLabel}`}
            </span>
            <kbd className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono-tabular text-slate-300">
              F
            </kbd>
          </button>
        </div>
      )}

      {/* Bottom-Left GTA-Style Rotating Minimap + Health & Stamina Bars */}
      <div className="fixed bottom-3 left-3 sm:bottom-5 sm:left-5 flex flex-col items-start gap-2">
        <div
          ref={joyRef}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            updateJoystick(e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (!joyKnob.active) return;
            updateJoystick(e.clientX, e.clientY);
          }}
          onPointerUp={(e) => {
            e.currentTarget.releasePointerCapture(e.pointerId);
            resetJoystick();
          }}
          onPointerCancel={resetJoystick}
          aria-label="Movement joystick"
          className="pointer-events-auto relative flex h-24 w-24 items-center justify-center rounded-full border border-slate-700/80 bg-slate-950/75 shadow-md sm:hidden"
        >
          <div
            style={{
              transform: `translate3d(${joyKnob.x}px, ${joyKnob.y}px, 0)`,
            }}
            className="h-9 w-9 rounded-full bg-white/90 shadow-sm"
          />
        </div>

        <button
          type="button"
          onClick={onOpenMap}
          aria-label="Click to open interactive Mirpur map"
          title="Click to open full map (Tab / G)"
          className="pointer-events-auto group relative overflow-hidden rounded-xl border-2 border-slate-900/90 bg-slate-950 text-left shadow-xl transition-all hover:border-sky-400/80 cursor-pointer"
        >
          <canvas
            ref={radarCanvasRef}
            width={radarSize}
            height={radarSize}
            style={{ width: radarSize, height: radarSize }}
            className="block"
          />
          <span className="pointer-events-none absolute top-1.5 right-1.5 flex h-5 w-5 items-center justify-center rounded-md bg-slate-950/80 text-slate-200 opacity-85 transition-opacity group-hover:opacity-100">
            <Maximize2 className="h-3 w-3" />
          </span>
          <div className="grid grid-cols-2 gap-1 bg-slate-950 p-1">
            <div
              className="h-1.5 overflow-hidden rounded-[2px] bg-emerald-950"
              title="Health"
            >
              <div
                className="h-full bg-emerald-500 transition-[width] duration-150"
                style={{ width: `${Math.max(0, Math.min(100, stats.health))}%` }}
              />
            </div>
            <div
              className="h-1.5 overflow-hidden rounded-[2px] bg-sky-950"
              title="Stamina"
            >
              <div
                className={`h-full transition-[width] duration-75 ${
                  stats.stamina < 20 ? 'bg-amber-400' : 'bg-sky-400'
                }`}
                style={{ width: `${Math.max(0, Math.min(100, stats.stamina))}%` }}
              />
            </div>
          </div>
        </button>
      </div>

      {/* Bottom-Right Minimal GTA Area/Speed Readout & Compact Settings Toggle */}
      <div className="fixed bottom-3 right-3 sm:bottom-5 sm:right-5 flex flex-col items-end gap-2">
        {settingsOpen && (
          <div
            className={`pointer-events-auto w-60 rounded-xl border p-3 shadow-xl ${theme.hudPanelBg} ${theme.hudBorder} ${theme.hudText}`}
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold tracking-tight">
                Game Settings
              </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                aria-label="Close settings"
                className={`rounded-md p-1 cursor-pointer ${theme.hudInactiveBtn}`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="space-y-2.5">
              <div>
                <div
                  className={`mb-1 text-[10px] font-medium uppercase tracking-wider ${theme.hudMuted}`}
                >
                  Time &amp; Lighting
                </div>
                <div
                  className={`grid grid-cols-3 gap-0.5 rounded-lg border p-0.5 ${theme.hudBorder}`}
                >
                  {THEME_OPTIONS.map((id) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onThemeChange(id)}
                      className={`rounded-md px-1.5 py-1 text-[11px] font-medium cursor-pointer ${
                        themeId === id ? theme.hudActiveBtn : theme.hudInactiveBtn
                      }`}
                    >
                      {CITY_THEMES[id].label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onCameraModeChange(cameraMode === 'chase' ? 'top' : 'chase')
                  }
                  className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium cursor-pointer ${theme.hudBorder} ${theme.hudInactiveBtn}`}
                >
                  <Camera className="h-3 w-3" />
                  <span>{cameraMode === 'chase' ? '3rd Person' : 'Top View'}</span>
                </button>
                <button
                  type="button"
                  onClick={onToggleShadows}
                  className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium cursor-pointer ${theme.hudBorder} ${
                    shadowsEnabled ? theme.hudActiveBtn : theme.hudInactiveBtn
                  }`}
                >
                  <Sun className="h-3 w-3" />
                  <span>{shadowsEnabled ? 'Shadows On' : 'Shadows Off'}</span>
                </button>
              </div>

              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onTextureQualityChange(
                      textureQuality === 'standard' ? '4k' : 'standard'
                    )
                  }
                  className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium cursor-pointer ${theme.hudBorder} ${
                    textureQuality === '4k'
                      ? theme.hudActiveBtn
                      : theme.hudInactiveBtn
                  }`}
                >
                  {textureQuality === '4k' ? '4K PBR' : 'Std PBR'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onResetSpawn();
                    setSettingsOpen(false);
                  }}
                  className={`inline-flex flex-1 items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium cursor-pointer ${theme.hudBorder} ${theme.hudInactiveBtn}`}
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Respawn</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Mobile Action Buttons */}
        <div className="pointer-events-auto flex items-center gap-1.5 sm:hidden">
          {inVehicle && (
            <button
              type="button"
              onClick={onHorn}
              className="flex h-11 items-center justify-center rounded-full border border-slate-700/80 bg-slate-950/85 px-3 text-[11px] font-semibold text-amber-300 shadow-md"
            >
              Horn
            </button>
          )}
          {(inVehicle || stats.nearCar) && (
            <button
              type="button"
              onClick={onToggleVehicle}
              className="flex h-11 items-center gap-1 rounded-full border border-slate-700/80 bg-slate-950/85 px-3 text-xs font-semibold text-amber-400 shadow-md"
            >
              <Car className="h-4 w-4" />
              <span>{inVehicle ? 'Exit' : stats.nearCarLabel}</span>
            </button>
          )}
          <button
            type="button"
            onPointerDown={() => onTouchSprintChange(true)}
            onPointerUp={() => onTouchSprintChange(false)}
            onPointerCancel={() => onTouchSprintChange(false)}
            className="flex h-11 w-13 items-center justify-center rounded-full border border-slate-700/80 bg-slate-950/85 text-[11px] font-semibold text-sky-300 shadow-md"
          >
            Run
          </button>
          {!inVehicle && (
            <button
              type="button"
              onPointerDown={() => onTouchJumpChange(true)}
              onPointerUp={() => onTouchJumpChange(false)}
              onPointerCancel={() => onTouchJumpChange(false)}
              className="flex h-11 w-13 items-center justify-center rounded-full border border-slate-700/80 bg-slate-950/85 text-[11px] font-semibold text-white shadow-md"
            >
              Jump
            </button>
          )}
        </div>

        {/* Sleek Corner Readout + Settings Icon */}
        <div className="flex items-center gap-2">
          <div className="rounded-lg border border-slate-800/80 bg-slate-950/82 px-3 py-1.5 text-right text-slate-100 shadow-md">
            <div className="flex items-center justify-end gap-2">
              {inVehicle && (
                <span className="font-mono-tabular text-xs font-bold text-amber-400">
                  {stats.speedKmh.toFixed(0)} km/h
                </span>
              )}
              <span className="text-xs font-semibold tracking-tight">
                Mirpur 1216
              </span>
              <span className="font-mono-tabular text-[10px] text-slate-400">
                {stats.fps} fps
              </span>
            </div>
            <div className="hidden text-[10px] text-slate-400 sm:block">
              {inVehicle
                ? 'WASD Drive · Shift Boost · Space Drift · H Horn · F Exit'
                : 'WASD Move · Drag Look · Shift Sprint · Space Jump · F Car'}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen((o) => !o)}
            aria-label="Toggle game settings"
            title="Settings"
            className="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-lg border border-slate-800/80 bg-slate-950/82 text-slate-200 shadow-md transition-colors hover:bg-slate-900 cursor-pointer"
          >
            <Settings2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
