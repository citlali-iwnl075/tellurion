import { useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { useModelName } from '@/lib/modelNames';
import type { Partner as WirePartner } from '../../../../../protocol/index';
import type { Effort, Partner } from '@/mock/data';
import { useAllPartners, useCustomPartnerRecords } from '@/lib/customPartners';
import { serviceBridge } from '@/lib/service';
import { InactivePartners, PartnerActions } from './PartnerAccess';
import { AcpAgents } from './AcpAgents';
import { CustomPartnerDialog } from './CustomPartnerDialog';
import { fitEffort } from '@/lib/effortLevels';
import { setPartnerDefaults, usePartners } from '@/lib/partnerSettings';
import { EffortSlider } from './effort/EffortSlider';
import { BRAND, ModelSelect, openSelect } from './PartnerCard';
import { PartnerBadge } from './Partner';
import { PartnerToolSwitches } from './PartnerToolSwitches';
import { PartnerDailyLimit } from './PartnerDailyLimit';
import { usePartnerHealth } from '@/lib/partnerHealth';
import '@/styles/partnerHealth.css';

const NICKNAME_MAX = 20;

/** Nickname editor behind the pen; model and thinking level sit on the row itself. */
function NicknameEditor({ partner, base, onDone }: { partner: Partner; base: Partner; onDone: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(partner.nickname);
  const trimmed = name.trim();

  const saveName = () => {
    // Empty or unchanged-from-original means "use the original name".
    setPartnerDefaults(partner.id, { nickname: trimmed && trimmed !== base.nickname ? trimmed : undefined });
  };

  return (
    <div className="ps-editor">
      <label className="ps-field">
        <span className="ps-label">{t('partner.nickname')}</span>
        <input
          className="ps-input"
          value={name}
          maxLength={NICKNAME_MAX}
          placeholder={base.nickname}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              saveName();
              onDone();
            }
          }}
          autoFocus
        />
      </label>

      <div className="ps-actions">
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            setPartnerDefaults(partner.id, { nickname: undefined, model: undefined, effort: undefined });
            setName(base.nickname);
          }}
        >
          {t('partner.restore')}
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="btn sm primary"
          onClick={() => {
            saveName();
            onDone();
          }}
        >
          {t('partner.done')}
        </button>
      </div>
    </div>
  );
}

/**
 * Partner page: each partner's nickname, default model and default thinking level.
 * Teams start from these; a team's avatar card can change model and level for that team only.
 */
export function PartnerSettingsList({ partners: given, note = true }: { note?: boolean; partners?: Partner[] }) {
  const { t } = useI18n();
  const modelName = useModelName();
  const all = useAllPartners();
  const bases = given ?? all;
  const partners = usePartners(bases);
  const records = useCustomPartnerRecords();
  const health = usePartnerHealth();
  const [editing, setEditing] = useState<string | null>(null);
  // Custom API partners: add / edit / delete in a dialog (null = add, a record = edit).
  const [dialog, setDialog] = useState<WirePartner | null | undefined>(undefined);
  const canAdd = !given && !!serviceBridge()?.createPartner;
  const selects = useRef(new Map<string, HTMLSelectElement>());
  // The model line on the slider opens the same dropdown as the card head.
  const openModels = (id: string) => openSelect(selects.current.get(id));

  return (
    <div className="ps-list">
      <div className="ps-grid">
      {partners.map((p) => {
        const base = bases.find((b) => b.id === p.id)!;
        const record = records.find((r) => r.id === p.id);
        const open = editing === p.id;
        const state = health?.rows.find((r) => r.partnerId === p.id)?.state;
        const sub = `${p.product}${p.nickname !== base.nickname ? ` · ${base.nickname}` : ''}`;
        return (
          <div key={p.id} className={`ps-item${open ? ' open' : ''}`}>
            <div className="ps-row">
              <PartnerBadge partner={p} size="md" />
              <div className="ps-main">
                <button
                  type="button"
                  className="ps-name"
                  aria-expanded={open}
                  aria-label={t('partner.edit', { name: p.nickname })}
                  onClick={() => {
                    if (record) setDialog(record);
                    else setEditing(open ? null : p.id);
                  }}
                >
                  {p.nickname}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M4 20h4L19 9l-4-4L4 16v4z" />
                  </svg>
                </button>
                <span className="ps-sub" title={sub}>
                  {sub}
                </span>
                {state ? <span className="ps-health" data-state={state}>{t(`health.state.${state}`)}</span> : null}
              </div>
              <ModelSelect
                partner={p}
                onPick={(model) => setPartnerDefaults(p.id, { model })}
                selectRef={(el) => {
                  if (el) selects.current.set(p.id, el);
                  else selects.current.delete(p.id);
                }}
              />
              {record ? (
                <button type="button" className="btn ghost sm ps-edit" onClick={() => setDialog(record)}>
                  {t('customPartner.edit')}
                </button>
              ) : null}
            </div>
            {open ? <NicknameEditor partner={p} base={base} onDone={() => setEditing(null)} /> : null}
            {/* The starfield slider from the old app, shown directly so a level change animates. */}
            {p.efforts.length === 0 ? (
              <p className="ps-noeffort">{t('partner.noEffort')}</p>
            ) : (
            <EffortSlider
              className="ps-slider"
              codexScope={p.id === 'codex' ? null : undefined}
              brand={BRAND[p.provider]}
              modelLabel={modelName(p.model)}
              levels={p.efforts.map((e) => ({ value: e, label: e }))}
              value={p.effort}
              defaultValue={fitEffort(base.effort, p.efforts)}
              onChange={(v) => setPartnerDefaults(p.id, { effort: v as Effort })}
              onModelClick={() => openModels(p.id)}
            />
            )}
            {/* S192 (#124): per-partner tool delivery switches (only claude / codex get deliveries; others render nothing). */}
            <PartnerToolSwitches partnerId={p.id} />
            {/* S402: per-partner daily quota limit (1..100 % of the weekly quota per local day, or off). */}
            <PartnerDailyLimit partnerId={p.id} />
            {!given && <PartnerActions partner={p} />}
          </div>
        );
      })}
      {canAdd ? (
        <button type="button" className="ps-add" onClick={() => setDialog(null)}>
          <span aria-hidden="true">+</span>
          {t('settings.partnerList.add')}
        </button>
      ) : null}
      </div>
      {!given && <InactivePartners />}
      {!given && <AcpAgents />}
      {!given && serviceBridge()?.setPartnerAccess && partners.length > 0 && <p className="partner-card-note">{t('partnerAccess.hint')}</p>}
      {dialog !== undefined ? <CustomPartnerDialog record={dialog ?? undefined} onClose={() => setDialog(undefined)} /> : null}
      {note || !partners.length ? <p className="partner-card-note">{partners.length ? t('partner.defaultsNote') : t('partnerAccess.empty')}</p> : null}
    </div>
  );
}
