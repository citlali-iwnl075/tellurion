/**
 * Animated thinking-level slider (GPT / Claude / Gemini / DeepSeek skins).
 *
 * Controlled by the partner's reported value. While a switch is in flight the knob keeps the
 * user's choice optimistically and re-syncs once the switch settles, so a rejected switch snaps
 * back instead of lying about the active level.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useI18n } from '@/i18n';
import { useCodexFast } from '@/lib/codexFast';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { ClaudeLogo, EffortKnobGlyph, GeminiLogo } from './EffortIcons';
import { DeepseekMark } from '../BrandLogo';
import {
  EFFORT_BRAND_ACCENTS,
  getAccentForRatio,
  getDefaultLevelValue,
  getLevelHintKey,
  normalizeLevelId,
  type EffortBrand,
  type EffortLevel,
} from './effortBrands';
import { useEffortSliderEngine } from './useEffortSliderEngine';
import styles from './EffortSlider.module.css';

export type EffortSliderProps = {
  brand: EffortBrand;
  /** Model name shown under the level title. */
  modelLabel: string;
  levels: EffortLevel[];
  /** Level the partner currently reports. */
  value: string | null;
  /** Reset target; defaults to `medium` or the middle level. */
  defaultValue?: string | null;
  disabled?: boolean;
  /** Switch request. Return a promise so the knob re-syncs once it settles. */
  onChange: (value: string) => void | Promise<unknown>;
  /** Clicking the model line (opens the model list in the partner card). */
  onModelClick?: () => void;
  /** GPT fast mode. Without `onFastChange` the toggle shows as unavailable. */
  /** Undefined for every partner except built-in Codex. Null means its defaults. */
  codexScope?: string | null;
  fast?: boolean;
  onFastChange?: (on: boolean) => void;
  className?: string;
};

const NAV_KEYS = new Set(['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'Home', 'End']);
const cx = (...names: Array<string | false | null | undefined>) => names.filter(Boolean).join(' ');

const BoltIcon = ({ filled, size = 17 }: { filled?: boolean; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" strokeLinejoin="round" />
  </svg>
);
const UndoIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </svg>
);
const ChevronIcon = () => (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
);

export function EffortSlider({
  brand,
  modelLabel,
  levels,
  value,
  defaultValue,
  disabled = false,
  onChange,
  onModelClick,
  codexScope,
  fast: controlledFast = false,
  onFastChange: controlledChange,
  className,
}: EffortSliderProps) {
  const { t } = useI18n();
  const last = Math.max(0, levels.length - 1);
  const valueIndex = Math.max(0, levels.findIndex((level) => level.value === value));
  const resetValue = defaultValue ?? (brand === 'deepseek' ? 'high' : getDefaultLevelValue(levels));
  const resetIndex = Math.max(0, levels.findIndex((level) => level.value === resetValue));
  const lightningIndex = brand === 'gpt' ? levels.findIndex((level) => normalizeLevelId(level.value) === 'ultra') : -1;

  const [selected, setSelected] = useState(valueIndex);
  const [shown, setShown] = useState(valueIndex);
  const [zap, setZap] = useState(false);
  const pendingRef = useRef<string | null>(null);
  const [settledTick, setSettledTick] = useState(0);
  const speed = useCodexFast(brand === 'gpt' ? codexScope : undefined, modelLabel);
  const onFastChange = controlledChange ?? speed.change;
  const fast = controlledChange ? controlledFast : speed.enabled;
  const fastConnected = Boolean(onFastChange);
  const fastOn = fastConnected && fast;

  const commitRef = useRef<(index: number) => void>(() => {});
  const engine = useEffortSliderEngine({
    brand,
    levelCount: levels.length,
    selectedIndex: selected,
    shownIndex: shown,
    lightningIndex,
    fast: fastOn,
    disabled,
    onScrub: setShown,
    onRelease: (index) => commitRef.current(index),
  });
  const { snapTo } = engine;

  commitRef.current = (index: number) => {
    const next = Math.max(0, Math.min(last, index));
    setSelected(next);
    setShown(next);
    snapTo(next);
    const nextValue = levels[next]?.value;
    if (!nextValue || nextValue === value) return;
    pendingRef.current = nextValue;
    const settle = () => {
      if (pendingRef.current !== nextValue) return;
      pendingRef.current = null;
      setSettledTick((tick) => tick + 1);
    };
    Promise.resolve(onChange(nextValue)).then(settle, settle);
  };

  useEffect(() => {
    if (pendingRef.current !== null) return;
    setSelected(valueIndex);
    setShown(valueIndex);
    snapTo(valueIndex);
  }, [valueIndex, settledTick, snapTo]);

  const shownLevel = levels[shown] ?? levels[0];
  const isSpecial = last > 0 && shown === last;
  const accent = getAccentForRatio(brand, last > 0 ? shown / last : 0);
  const hintKey = shownLevel ? getLevelHintKey(shownLevel.value) : null;
  const hint = hintKey ? t(hintKey as MessageKey) : shownLevel?.description;

  const rootStyle = useMemo(
    () =>
      ({
        '--effort-accent-light': accent.light,
        '--effort-accent-dark': accent.dark,
        '--effort-ink': EFFORT_BRAND_ACCENTS[brand].ink,
      }) as CSSProperties,
    [accent.dark, accent.light, brand],
  );

  if (!shownLevel) return null;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!NAV_KEYS.has(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (disabled || engine.dragging) return;
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 1;
    if (event.key === 'Home') commitRef.current(0);
    else if (event.key === 'End') commitRef.current(last);
    else commitRef.current(selected + step);
  };

  const toggleFast = () => {
    if (!onFastChange || speed.pending || disabled) return;
    const next = !fast;
    setZap(next);
    onFastChange(next);
  };

  const resetLabel = t('effort.slider.reset', { level: levels[resetIndex]?.label ?? '' });
  const fastTitle = !fastConnected
    ? t('effort.slider.fastUnavailable')
    : fastOn
      ? t('effort.slider.fastOn')
      : t('effort.slider.fastOff');

  const corner =
    brand === 'deepseek' ? (
      <span className={styles.logo} aria-hidden="true">
        <DeepseekMark />
      </span>
    ) : brand === 'gpt' ? (
      <span className={cx(styles.cornerSlot, styles.bolt, zap && styles.zap)} onAnimationEnd={() => setZap(false)}>
        <button
          type="button"
          className={cx(styles.iconButton, 'es-icon-btn')}
          title={fastConnected && codexScope !== undefined
            ? fastTitle + ' · ' + t(codexScope === null ? 'effort.slider.fastDefault' : 'effort.slider.fastTeam')
            : fastTitle}
          aria-pressed={fastOn}
          aria-busy={speed.pending}
          aria-description={fastTitle}
          aria-label={t('effort.slider.fastMode')}
          disabled={!fastConnected || disabled || speed.pending}
          onClick={toggleFast}
        >
          <BoltIcon filled={fastOn} />
        </button>
      </span>
    ) : (
      <span className={styles.logo} aria-hidden="true">
        {brand === 'claude' ? <ClaudeLogo size={19} /> : <GeminiLogo size={19} />}
      </span>
    );

  return (
    <div
      className={cx(styles.root, className)}
      style={rootStyle}
      data-brand={brand}
      data-special={isSpecial || undefined}
      data-fast={fastOn || undefined}
      data-disabled={disabled || undefined}
      data-testid="effort-slider"
    >
      <div className={styles.header}>
        {corner}
        <div className={styles.title} lang="en" aria-hidden="true">
          {shownLevel.label}
        </div>
        <span className={cx(styles.cornerSlot, styles.reset)}>
          <button
            type="button"
            className={cx(styles.iconButton, 'es-icon-btn')}
            title={resetLabel}
            aria-label={resetLabel}
            disabled={disabled || selected === resetIndex}
            onClick={() => commitRef.current(resetIndex)}
          >
            <UndoIcon />
          </button>
        </span>
      </div>

      <button type="button" className={cx(styles.model, 'es-model-btn')} onClick={onModelClick} disabled={!onModelClick}>
        {brand === 'gpt' ? (
          <span className={styles.modelBolt} aria-hidden="true">
            <BoltIcon filled size={11} />
          </span>
        ) : null}
        <span className={styles.modelLabel}>{modelLabel}</span>
        <ChevronIcon />
      </button>

      <div
        ref={engine.trackRef}
        className={styles.track}
        data-dragging={engine.dragging || undefined}
        role="slider"
        tabIndex={0}
        aria-label={t('effort.slider.ariaLabel', { model: modelLabel })}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={shown}
        aria-valuetext={shownLevel.label}
        aria-disabled={disabled || undefined}
        onKeyDown={handleKeyDown}
        {...engine.trackHandlers}
      >
        <div className={styles.stops} aria-hidden="true">
          {levels.map((level) => (
            <i key={level.value} />
          ))}
        </div>
        <div ref={engine.fillRef} className={styles.fill} aria-hidden="true" />
        <canvas ref={engine.canvasRef} className={styles.canvas} aria-hidden="true" />
        <div className={styles.knob} aria-hidden="true">
          <EffortKnobGlyph brand={brand} className={styles.knobGlyph} />
        </div>
      </div>

      <p className={styles.caption} aria-live="polite">
        <strong lang="en">{shownLevel.label}</strong>
        {speed.failed ? <span role="alert">{t('effort.slider.fastError')}</span> : hint ? <span>{hint}</span> : null}
      </p>
    </div>
  );
}
